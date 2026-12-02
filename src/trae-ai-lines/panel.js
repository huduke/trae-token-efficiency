// 基于 bobchen Trae AI Lines 0.2.46（MIT）整合，授权及修改说明见本目录 NOTICE.md。
'use strict';

function panelHtml(data) {
  const nonce = require('crypto').randomBytes(18).toString('hex');
  const initialData = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>Git AI Lines · 详情</title>
<style nonce="${nonce}">
/* 与效能页保持同一套间距 / 圆角标尺，两个页面视觉一致 */
:root { color-scheme: light dark; --te-1: 4px; --te-2: 8px; --te-3: 12px; --te-4: 16px; --te-5: 20px; --te-6: 24px; --te-radius: 6px; }
* { box-sizing: border-box; }
body { margin: 0; color: var(--vscode-foreground, #d4d4d4); background: var(--vscode-editor-background, #1e1e1e); font-family: var(--vscode-font-family, sans-serif); font-size: var(--vscode-font-size, 13px); line-height: 1.6; }
main { max-width: 1040px; margin: 0 auto; padding: var(--te-6) var(--te-5) var(--te-5); }
header { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--te-4); margin-bottom: var(--te-5); }
h1 { font-size: 22px; font-weight: 600; line-height: 1.3; margin: 0 0 var(--te-1); letter-spacing: -.4px; }
.muted, dt, .label { color: var(--vscode-descriptionForeground, #aaa); }
.subtitle { font-size: 12px; }
.actions { display: flex; gap: var(--te-2); flex-wrap: wrap; }
button { font: inherit; font-size: .92em; padding: 5px 12px; border: 1px solid transparent; border-radius: var(--te-radius); cursor: pointer; color: var(--vscode-button-foreground, #fff); background: var(--vscode-button-background, #0e639c); white-space: nowrap; transition: background .15s ease; }
button:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
button.secondary { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); }
button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
button:focus-visible { outline: 2px solid var(--vscode-focusBorder, #007fd4); outline-offset: 2px; }
button:disabled { opacity: .6; cursor: wait; }
button[data-needs-install="true"]:disabled { cursor: not-allowed; }
section { border-top: 1px solid var(--vscode-panel-border, #454545); padding: var(--te-4) 0 var(--te-5); }
.section-head { display: flex; gap: var(--te-3); align-items: baseline; justify-content: space-between; margin-bottom: var(--te-3); }
h2 { font-size: 14px; font-weight: 600; margin: 0; }
.metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--te-4); }
.value { margin-top: var(--te-1); font-size: 34px; font-weight: 600; line-height: 1.25; font-variant-numeric: tabular-nums; }
.unit { font-size: 12px; font-weight: 400; color: var(--vscode-descriptionForeground, #aaa); margin-left: 7px; }
.ai { color: var(--vscode-textLink-foreground, #75beff); }
.git { display: flex; flex-direction: column; justify-content: flex-end; gap: var(--te-1); }
.git-value { font: 600 20px/1.5 var(--vscode-editor-font-family, monospace); font-variant-numeric: tabular-nums; }
.adds { color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b); }
.dels { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
.hint { font-size: 12px; margin: var(--te-3) 0 0; line-height: 1.55; }
.error { border-left: 3px solid var(--vscode-inputValidation-errorBorder, #be1100); background: var(--vscode-inputValidation-errorBackground, #412b2b); padding: var(--te-2) var(--te-3); margin: 0 0 var(--te-4); overflow-wrap: anywhere; border-radius: 0 var(--te-radius) var(--te-radius) 0; }
.error[hidden], [hidden] { display: none; }
.guard + .guard { margin-top: var(--te-4); padding-top: var(--te-3); border-top: 1px dashed var(--vscode-panel-border, #454545); }
.repo { margin-bottom: var(--te-2); font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; overflow-wrap: anywhere; }
.guard-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--te-2) var(--te-4); }
.setting { margin-top: var(--te-1); font-weight: 600; }
.guard-actions { margin-top: var(--te-3); }
.batch-result { margin: var(--te-3) 0; overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: 90px minmax(0, 1fr); margin: 0; gap: var(--te-2) var(--te-4); }
dd { margin: 0; overflow-wrap: anywhere; }
.path { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; }
footer { border-top: 1px solid var(--vscode-panel-border, #454545); padding-top: var(--te-3); font-size: 11px; display: flex; justify-content: space-between; gap: var(--te-3); flex-wrap: wrap; }
@media (max-width: 720px) { main { padding: var(--te-4) var(--te-4) var(--te-4); } header { flex-direction: column; gap: var(--te-3); } header .actions { width: 100%; } }
@media (max-width: 570px) { .value { font-size: 28px; } .metrics { gap: var(--te-3); } .guard-grid { grid-template-columns: 1fr; } dl { grid-template-columns: 76px minmax(0, 1fr); gap: var(--te-2); } }
</style></head><body><main>
<header><div><h1>Git AI Lines</h1><div class="muted subtitle">统计详情 · <span id="date">—</span></div></div>
<div class="actions"><button id="refresh" type="button">立即刷新</button><button id="diagnose" class="secondary" type="button">运行诊断</button><button id="configure" class="secondary" type="button">配置</button></div></header>
<div id="error" class="error" role="alert" hidden></div>
<section><div class="section-head"><h2>今日提交</h2><span class="muted subtitle">按事件入库日期 · 本机全部归因</span></div>
<div class="metrics"><div><div class="label">AI 提交行数</div><div class="value ai"><span id="committed-ai">—</span><span class="unit">行</span></div></div>
<div><div class="label">总提交行数</div><div class="value"><span id="committed-total">—</span><span class="unit">行</span></div></div>
<div><div class="label">提交次数</div><div class="value"><span id="commits">—</span><span class="unit">次</span></div></div></div></section>
<section><div class="section-head"><h2>未提交</h2><span id="pending-status" class="muted subtitle">读取中</span></div>
<div class="metrics"><div><div class="label">AI 行数</div><div class="value ai"><span id="pending-ai">—</span><span class="unit">行</span></div></div>
<div><div class="label">总行数</div><div class="value"><span id="pending-total">—</span><span class="unit">行</span></div></div>
<div class="git"><div class="label">git diff · 原始行数</div><div class="git-value"><span id="git-adds" class="adds">—</span> / <span id="git-dels" class="dels">—</span></div></div></div>
<p class="muted hint">总行数按 .git-ai-ignore 过滤，包含未暂存改动；部分暂存时不能视为本次提交的精确归因。git diff 保留未过滤的新增 / 删除行数。</p></section>
<section><div class="section-head"><h2>提交校验</h2><span id="guard-summary" class="muted subtitle">正在读取校验状态…</span></div>
<div class="actions"><button id="guard-enable-all" type="button" data-guard-action="guardEnableAll" disabled>开启工作区全部仓库校验</button></div>
<div id="guard-batch-result" class="batch-result" role="status" hidden></div><div id="guards" class="guard-actions"></div>
<p class="muted hint">阈值在扩展配置中修改，默认 80%，不在状态栏显示；达到阈值即通过。支持来源可确认的部分暂存；未确认行仅计入总新增，已确认 AI 占全部新增达到阈值即通过，其他未暂存文件不影响；新仓库需手动开启校验。批量导入规则：暂存新增超过 10,000 且少于 50,000 行，AI 不足 5,000 行时拦截；此规则使用未过滤的暂存行数。</p></section>
<section><div class="section-head"><h2>数据与刷新</h2></div><dl>
<dt>统计工作区</dt><dd id="workspace" class="path">—</dd>
<dt>已提交来源</dt><dd id="commit-source">—</dd>
<dt>刷新方式</dt><dd id="source">—</dd><dt>最近更新</dt><dd id="updated-at">尚未完成刷新</dd>
<dt>自动刷新</dt><dd>每 30 秒，与状态栏同步</dd></dl></section>
<footer class="muted"><span>固定详情页 · 可直接截图</span><span id="version"></span></footer>
</main><script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const text = (id, value) => { document.getElementById(id).textContent = value == null ? '—' : String(value); };
const el = (tag, className, value) => { const n = document.createElement(tag); n.className = className; if (value != null) n.textContent = String(value); return n; };
function loading(value) { const b = document.getElementById('refresh'); b.disabled = !!value; b.textContent = value ? '刷新中…' : '立即刷新'; b.setAttribute('aria-busy', String(!!value)); }
function diagnosing(value) { const b = document.getElementById('diagnose'); b.disabled = !!value; b.textContent = value ? '诊断中…' : '运行诊断'; b.setAttribute('aria-busy', String(!!value)); }
function changingGuard(value) { for (const b of document.querySelectorAll('[data-guard-action]')) { b.disabled = !!value || b.dataset.needsInstall === 'true' || b.dataset.unavailable === 'true'; b.setAttribute('aria-busy', String(!!value)); } }
function render(d) {
  text('date', d.date); text('version', 'v' + d.version);
  text('committed-ai', d.committed?.ai); text('committed-total', d.committed?.total); text('commits', d.committed?.commits);
  text('pending-ai', d.pending?.ai); text('pending-total', d.pending?.total);
  text('git-adds', d.diff ? '+' + d.diff.adds : null); text('git-dels', d.diff ? '-' + d.diff.dels : null);
  text('pending-status', d.pending ? '当前工作区' : !d.workspace ? '未打开工作区' : d.refreshing && !d.updatedAt ? '读取中' : 'AI 查询不可用');
  text('workspace', d.workspace || '未打开工作区');
  text('source', !d.updatedAt ? '待读取' : d.manual ? '手动刷新' : '自动刷新');
  text('commit-source', d.updatedAt ? d.dataSource : null);
  text('updated-at', d.updatedAt ? new Date(d.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '尚未完成刷新');
  const error = document.getElementById('error'); error.hidden = !d.error;
  error.textContent = d.error ? '刷新失败：' + d.error + (d.updatedAt ? '。当前保留上次成功的数据。' : '') : '';
  const repos = d.guards.filter(g => g.cwd);
  const failures = d.guards.filter(g => g.error).length;
  text('guard-summary', d.guardsLoading ? '正在读取校验状态…' : repos.length ? '已开启 ' + repos.filter(g => g.enabled).length + '/' + repos.length + ' 个仓库' + (failures ? '，' + failures + ' 项读取失败' : '') : failures ? '校验状态读取失败' : '暂无 Git 仓库');
  document.getElementById('guard-enable-all').dataset.unavailable = String(d.guardsLoading || !repos.length);
  const batch = document.getElementById('guard-batch-result'); batch.replaceChildren();
  batch.hidden = !d.guardBatchResult?.length;
  if (!batch.hidden) {
    const results = d.guardBatchResult;
    const added = results.filter(r => r.status === 'enabled').length;
    const existing = results.filter(r => r.status === 'alreadyEnabled').length;
    const failed = results.filter(r => r.status === 'failed').length;
    batch.append(el('div', 'setting', '上次批量开启：本次开启 ' + added + ' 个，原已开启 ' + existing + ' 个，失败 ' + failed + ' 个'));
    for (const r of results) batch.append(el('div', r.status === 'failed' ? 'error' : 'muted hint', (r.status === 'failed' ? '开启失败：' : r.status === 'alreadyEnabled' ? '原已开启：' : '已开启：') + (r.name || '仓库') + (r.error ? ' · ' + r.error : '')));
  }
  const container = document.getElementById('guards'); container.replaceChildren();
  if (!d.guards.length) container.append(el('div', 'muted', d.guardsLoading ? '正在读取校验状态…' : '当前工作区没有可用的 Git 仓库'));
  for (const g of d.guards) {
    const section = el('div', 'guard'); section.append(el('div', 'repo', g.name || '工作区'));
    if (g.error) { section.append(el('div', 'error', '读取校验状态失败：' + g.error)); container.append(section); continue; }
    if (g.thresholdMismatch) section.append(el('div', 'error', '配置阈值 ' + g.configuredThreshold + '% 尚未同步，钩子实际阈值仍为 ' + g.threshold + '%。请检查钩子冲突或版本，再重新加载窗口。'));
    const grid = el('div', 'guard-grid');
    const state = !g.installed ? '未安装 / 未识别' : g.enabled ? '已开启' : g.masterOn ? '未生效（入口不可用）' : '已关闭';
    const bulk = !g.installed ? '未安装' : !g.importOn ? '已关闭' : g.enabled ? '已开启' : '已配置开启（总校验未生效）';
    const fields = [['AI 占比校验', state], ['占比阈值', g.threshold + '%' + (g.configured ? '' : '（配置值）')], ['批量导入校验', bulk]];
    for (const [label, value] of fields) { const cell = el('div', ''); cell.append(el('div', 'label', label), el('div', 'setting', value)); grid.append(cell); }
    const actions = el('div', 'actions guard-actions');
    for (const [type, label] of [['guardToggle', g.enabled ? '关闭校验' : '开启校验'], ['guardSetThreshold', '配置阈值'], ['guardToggleImport', g.importOn ? '关闭批量校验' : '开启批量校验']]) {
      const button = el('button', 'secondary', label); button.type = 'button'; button.dataset.guardAction = type;
      button.dataset.needsInstall = String(!g.installed && type === 'guardToggleImport');
      if (button.dataset.needsInstall === 'true') button.title = '请先开启校验';
      button.addEventListener('click', () => { changingGuard(true); vscode.postMessage({ type, cwd: g.cwd }); });
      actions.append(button);
    }
    section.append(grid, actions); container.append(section);
  }
  changingGuard(d.guardBusy);
  loading(d.refreshing);
  diagnosing(d.diagnosing);
}
document.getElementById('refresh').addEventListener('click', () => { loading(true); vscode.postMessage({ type: 'refresh' }); });
document.getElementById('configure').addEventListener('click', () => vscode.postMessage({ type: 'configure' }));
document.getElementById('diagnose').addEventListener('click', () => { diagnosing(true); vscode.postMessage({ type: 'diagnose' }); });
document.getElementById('guard-enable-all').addEventListener('click', () => { changingGuard(true); vscode.postMessage({ type: 'guardEnableAll' }); });
window.addEventListener('message', event => { const m = event.data; if (m?.type === 'data') render(m.data); else if (m?.type === 'loading') loading(m.value); else if (m?.type === 'diagnosing') diagnosing(m.value); });
render(${initialData});
vscode.postMessage({ type: 'ready' });
</script></body></html>`;
}

function createDetailsPanel(vscode, { version, getSnapshot, getGuardStates, refresh, diagnose, commandPrefix = 'tokenEfficiency.aiLines' }) {
  let panel;
  let guards = null;
  let readingGuards;
  let readAgain = false;
  let guardBusy = false;
  let guardBatchResult = null;
  const data = () => ({ ...getSnapshot(), version, guards: guards || [], guardsLoading: guards === null, guardBusy, guardBatchResult });
  const post = () => { if (panel) panel.webview.postMessage({ type: 'data', data: data() }); };
  const update = () => {
    if (!panel) return Promise.resolve();
    const target = panel;
    if (readingGuards) readAgain = true;
    else {
      const pending = Promise.resolve().then(() => getGuardStates(vscode))
        .then(states => { if (panel === target) guards = states; })
        .catch(e => { if (panel === target) guards = [{ error: String(e.message || e) }]; })
        .finally(() => {
          if (readingGuards === pending) readingGuards = undefined;
          if (panel !== target) return;
          if (readAgain) { readAgain = false; return update(); }
          post();
        });
      readingGuards = pending;
    }
    post();
    return readingGuards;
  };
  return {
    open() {
      if (panel) { panel.reveal(); update(); return; }
      const opened = vscode.window.createWebviewPanel(`${commandPrefix}.details`, 'Git AI Lines · 详情',
        vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
      panel = opened;
      const messages = opened.webview.onDidReceiveMessage(async message => {
        if (panel !== opened) return;
        try {
          if (message?.type === 'ready') {
            if (guards === null) await (readingGuards || update());
            else post();
          }
          else if (message?.type === 'refresh') await refresh();
          else if (message?.type === 'diagnose') await diagnose();
          else if (message?.type === 'configure') await vscode.commands.executeCommand(`${commandPrefix}.configure`);
          else if (['guardToggle', 'guardSetThreshold', 'guardToggleImport', 'guardEnableAll'].includes(message?.type)) {
            if (guardBusy) return;
            guardBusy = true;
            if (message.type === 'guardEnableAll') guardBatchResult = null;
            post();
            try {
              if (message.type === 'guardEnableAll') {
                guardBatchResult = await vscode.commands.executeCommand(`${commandPrefix}.guardEnableAll`);
              } else {
                if (typeof message.cwd !== 'string' || !guards?.some(g => g.cwd === message.cwd && !g.error)) {
                  throw new Error('仓库状态已不可用，请刷新后重试');
                }
                await vscode.commands.executeCommand(`${commandPrefix}.${message.type}`, message.cwd);
              }
            } finally {
              guardBusy = false;
              post();
            }
          }
        } catch (e) { vscode.window.showErrorMessage('Git AI Lines：' + e.message); }
      });
      const closed = opened.onDidDispose(() => {
        if (panel === opened) { panel = undefined; guards = null; readingGuards = undefined; readAgain = false; }
        messages.dispose(); closed.dispose();
      });
      opened.webview.html = panelHtml(data());
    },
    update,
    updateSnapshot: post,
    setRefreshing(value) { if (panel) panel.webview.postMessage({ type: 'loading', value }); },
    setDiagnosing(value) { if (panel) panel.webview.postMessage({ type: 'diagnosing', value }); },
    dispose() { panel?.dispose(); }
  };
}

module.exports = { createDetailsPanel, panelHtml };
