'use strict';

const path = require('node:path');
const { AiLinesCounter, localDate, uncommitted, gitDiffStat } = require('./trae-ai-lines/lib');
const { createDetailsPanel } = require('./trae-ai-lines/panel');
const { createAiLinesGuard, guardError } = require('./ai-lines-guard');
const { redact } = require('./privacy');

/** 行数和效能分别持有状态栏；提交阈值只在设置和明细页出现。 */
function activateAiLines(context, { commandPrefix = 'tokenEfficiency' } = {}) {
  const vscode = require('vscode');
  const prefix = `${commandPrefix}.aiLines`;
  const disposables = [];
  let disposed = false;
  let refreshing;
  let refreshAgain = false;
  let diagnosing = false;
  let snapshot = null;
  let error = null;
  let details;
  const counter = new AiLinesCounter({ appRoot: vscode.env?.appRoot });
  const output = vscode.window.createOutputChannel('Token 效能 · Git AI Lines');
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 9999);
  item.name = 'Git AI Lines';
  item.command = `${prefix}.showDetails`;
  item.text = '$(robot) AI —';
  disposables.push(item, output);
  const guard = createAiLinesGuard(vscode, { onChange: () => details?.update() });
  const currentWorkspace = () => (vscode.workspace.workspaceFolders || []).find(folder => !folder.uri.scheme || folder.uri.scheme === 'file')?.uri.fsPath || null;
  const trusted = () => vscode.workspace.isTrusted !== false;
  const getSnapshot = () => {
    const date = localDate(), cwd = currentWorkspace();
    const sameDay = snapshot?.date === date, sameWorkspace = snapshot?.cwd === cwd;
    // 原始路径仅在闭包内用来防止跨仓库串值，不发送到页面或诊断。
    return { date, workspace: cwd ? redact(path.basename(cwd)) : null,
      committed: sameDay ? snapshot.committed : null,
      pending: sameWorkspace && trusted() ? snapshot.pending : null,
      diff: sameWorkspace && trusted() ? snapshot.diff : null,
      updatedAt: sameDay && sameWorkspace ? snapshot.updatedAt : null,
      dataSource: snapshot?.dataSource, manual: snapshot?.manual,
      error, refreshing: Boolean(refreshing), diagnosing };
  };
  const visibility = () => {
    if (disposed) return;
    if (vscode.workspace.getConfiguration('tokenEfficiency').get('aiLines.showStatusBar', true)) item.show();
    else item.hide();
  };
  const render = () => {
    if (disposed) return;
    const data = getSnapshot(), sums = data.committed;
    item.text = sums ? `$(robot) AI ${sums.ai} / ${sums.total} 行` : '$(robot) AI —';
    const pending = data.pending;
    item.tooltip = new vscode.MarkdownString(`**Git AI Lines · ${data.date}**\n\n`
      + `**今日提交**\n\n`
      + (sums ? `今日 AI 提交 ${sums.ai} / 总提交 ${sums.total} 行 · ${sums.commits} 次提交\n\n` : '今日提交归因暂不可用\n\n')
      + `**未提交**\n\n`
      + (pending ? `未提交 AI ${pending.ai} / 总 ${pending.total} 行（含未暂存）\n\n` : '未提交 AI 归因未确认\n\n')
      + (data.diff ? `git diff：+${data.diff.adds} / -${data.diff.dels} 行\n\n` : '')
      + (error ? `${error}\n\n` : '')
      + '提交统计按本机事件入库日期归日，不同于个人提交时间累计；每 30 秒刷新。\n\n'
      + `[展开详情](command:${prefix}.showDetails)`);
    item.tooltip.isTrusted = { enabledCommands: [`${prefix}.showDetails`] };
  };

  async function collect(manual) {
    item.text = '$(loading~spin) AI 行数…';
    details?.setRefreshing(true);
    const cwd = currentWorkspace();
    try {
      await counter.poll();
      if (disposed) return;
      const pending = cwd && trusted() ? await uncommitted(cwd) : null;
      if (disposed) return;
      const diff = pending && pending.gitAdds != null ? { adds: pending.gitAdds, dels: pending.gitDels }
        : cwd && trusted() ? await gitDiffStat(cwd) : null;
      if (disposed) return;
      snapshot = { date: counter.day || localDate(), cwd, committed: counter.sums(), pending, diff,
        updatedAt: new Date().toISOString(), manual: Boolean(manual), dataSource: 'Trae 本机 git_ai_commit_attribution，按事件入库日期归日' };
      error = !trusted() ? '工作区处于受限模式，未查询工作区 Git 或执行提交校验。'
        : counter.lastRead?.invalid ? `提交记录中存在 ${counter.lastRead.invalid} 条不完整归因，今日提交保持未知。`
          : counter.lastRead?.errors?.length ? '本地提交记录读取失败，今日提交保持未知。' : null;
    } catch {
      error = 'AI 行数读取失败；如有上次成功结果则保留，请刷新重试。';
    } finally {
      if (!disposed) { render(); await details?.update(); }
    }
  }

  function refresh(manual = false) {
    if (disposed) return Promise.resolve();
    if (refreshing) { refreshAgain = true; return refreshing; }
    // 先登记任务再执行，避免初始快照把加载中误判成空闲。
    refreshing = Promise.resolve().then(async () => {
      do { refreshAgain = false; await collect(manual); } while (refreshAgain && !disposed);
    }).finally(() => {
      refreshing = undefined;
      if (!disposed) { details?.updateSnapshot(); details?.setRefreshing(false); }
    });
    return refreshing;
  }

  async function diagnose() {
    if (disposed || diagnosing) return;
    diagnosing = true;
    details?.setDiagnosing(true);
    try {
      await refresh(true);
      if (disposed) return;
      const data = getSnapshot();
      output.clear(); output.show();
      output.appendLine(`Git AI Lines · ${data.date}`);
      output.appendLine(`今日提交：${data.committed ? JSON.stringify(data.committed) : '未确认'}`);
      output.appendLine(`未提交：${data.pending ? JSON.stringify(data.pending) : '未确认'}`);
      output.appendLine(`提交记录：已读取 ${counter.lastRead?.files?.length || 0} 个，失败 ${counter.lastRead?.errors?.length || 0} 个，不完整归因 ${counter.lastRead?.invalid || 0} 条`);
      for (const state of await guard.getStates()) output.appendLine(`${state.name || '工作区'}：${state.error || `提交校验${state.enabled ? '开启' : '关闭'}，配置阈值 ${state.threshold}%`}`);
      output.appendLine('提交占比按暂存新增行逐行核对来源；未确认行仅计入总新增，已确认 AI 占全部新增达到阈值即通过。');
    } finally { diagnosing = false; if (!disposed) details?.setDiagnosing(false); }
  }

  details = createDetailsPanel(vscode, { version: context.extension?.packageJSON.version || require('../package.json').version,
    getSnapshot, getGuardStates: () => guard.getStates(), refresh: () => refresh(true), diagnose, commandPrefix: prefix });
  const run = action => async (...args) => {
    if (disposed) return;
    try { return await action(...args); }
    catch (failure) { if (!disposed) vscode.window.showErrorMessage(`Git AI Lines：${guardError(failure)}`); }
  };
  const register = (name, handler) => disposables.push(vscode.commands.registerCommand(`${prefix}.${name}`, run(handler)));
  const showDetails = () => { if (!disposed) { details.open(); void refresh(true); } };
  register('refresh', () => refresh(true));
  register('showDetails', showDetails);
  register('diagnose', diagnose);
  register('configure', () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension?.id || 'huduke.trae-token-efficiency'} aiLines`));
  register('guardSetThreshold', () => guard.configureThreshold());
  register('guardToggle', id => guard.toggle(id));
  register('guardEnableAll', () => guard.enableAll());
  register('guardToggleImport', id => guard.toggleImport(id));
  const changed = run(async () => { await guard.sync(); await refresh(); });
  disposables.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('tokenEfficiency.aiLines.showStatusBar')) visibility();
    if (event.affectsConfiguration('tokenEfficiency.aiLines.minimumAiRatio')) void changed();
  }));
  if (vscode.workspace.onDidChangeWorkspaceFolders) disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(changed));
  if (vscode.workspace.onDidGrantWorkspaceTrust) disposables.push(vscode.workspace.onDidGrantWorkspaceTrust(changed));
  const timer = setInterval(() => { void refresh(); }, 30000);
  const integration = { refresh, showDetails, dispose() {
    if (disposed) return;
    disposed = true; refreshAgain = false; clearInterval(timer); guard.dispose(); details.dispose();
    for (const disposable of disposables.splice(0)) disposable.dispose();
  } };
  context.subscriptions.push(integration);
  visibility();
  void refresh();
  void changed().then(() => {
    if (disposed || !trusted()) return;
    try {
      const api = vscode.extensions?.getExtension('vscode.git')?.exports?.getAPI(1);
      if (api?.onDidOpenRepository) disposables.push(api.onDidOpenRepository(changed));
      if (api?.onDidCloseRepository) disposables.push(api.onDidCloseRepository(changed));
    } catch { /* 内置 Git 不可用时保留工作区事件和命令入口。 */ }
  });
  return integration;
}

module.exports = { activateAiLines };
