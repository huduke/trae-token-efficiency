'use strict';

/**
 * 扩展入口：状态栏展示当天加权 Token 效能，明细页支持多种本地日期范围。
 */

const vscode = require('vscode');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const {
  dayRange, rangeForSelection, withDecryptedDb, collect,
} = require('./collector');
const { normalizeExcludedAgentNames, DEFAULT_EXCLUDED_AGENT_NAMES } = require('./agent-filter');
const { createContributionStore } = require('./ai-contribution');
const { createLocalContributionCollector } = require('./local-contribution');
const { createAttributionDiagnostics } = require('./attribution-diagnostics');
const { createQueueSource } = require('./queue-source');
const { collectPersonalUsage } = require('./personal-usage');
const { readWorkspaceSnapshot } = require('./git-lines');
const { activateAiLines } = require('./ai-lines-integration');
const { billingCycleRange, rangeWithinCycle, readUsageSettings, withCycleQuotas, USAGE_SETTING_KEYS } = require('./usage-quota');
const {
  calculate, statusText, tooltip, detailHtml, isDetailViewType,
  evaluateStatus, statusThemeId, baselineForRange,
  DEFAULT_INPUT_WEIGHT, DEFAULT_BASELINE_INTERACTIONS, DEFAULT_BASELINE_EFFICIENCY,
} = require('./metrics');

const DB_RELATIVE = path.join('Library', 'Application Support', 'Trae CN', 'ModularData', 'ai-agent', 'database.db');
const DEFAULT_REFRESH_SEC = 30;
const DETAIL_VIEW_TYPE = 'tokenEfficiency.details'; // createWebviewPanel 用；tab 匹配统一走 metrics.isDetailViewType
let commandPrefix = 'tokenEfficiency';
let extensionId = 'huduke.trae-token-efficiency';
let detailViewType = DETAIL_VIEW_TYPE;
let stopped = true;

let statusItem;
let detailsPanel;
let timer;
let lastData = null;
let lastEff = null;
let lastBaseline = null;
let lastUpdated = null;
let lastError = null;
let activeRangeSelection = 'today';
let refreshing = false;
let baselineRefreshPending = false;
let queueSourceIndex = null;
let secretStorage;
const DATABASE_KEY = 'tokenEfficiency.databaseKey';
let lastGitLines = null;
let lastPersonalUsage = null;
let lastRangeUsage = null;
let aiLinesIntegration = null;
let localContributionStore = null;
let attributionDiagnostics = null;
let activeQueryRange = null;

/** 打开数据库：优先 node:sqlite（Node 22+），否则返回不可用原因。 */
function openDatabase(dbPath) {
  try {
    // eslint-disable-next-line node/no-unsupported-features/node-builtins
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    return { db, error: null };
  } catch (e) {
    return { db: null, error: `node:sqlite 不可用：${e.message}` };
  }
}

/** 只允许明细页使用的固定范围或经过格式校验的自定义范围。 */
function normalizeRangeSelection(selection) {
  if (selection === 'today' || selection === '7' || selection === '30' || selection === 'month') return selection;
  if (selection && typeof selection === 'object' && selection.kind === 'custom') {
    return { kind: 'custom', start: String(selection.start || ''), end: String(selection.end || '') };
  }
  throw new Error('统计范围无效');
}

/** 打开本扩展全部设置，作为页面统一配置入口；保留原命令标识兼容已有调用。 */
async function configureBaseline() {
  try {
    await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${extensionId}`);
  } catch (error) {
    vscode.window.showErrorMessage(`打开扩展配置失败：${error.message}`);
  }
}

async function configureUsage() {
  try {
    await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${extensionId} usage`);
  } catch (error) {
    vscode.window.showErrorMessage(`打开周期与额度配置失败：${error.message}`);
  }
}

async function configureAgentStatistics() {
  try {
    await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${extensionId} excludedAgentNames`);
  } catch (error) {
    vscode.window.showErrorMessage(`打开统计Agent配置失败：${error.message}`);
  }
}

async function configureDatabaseKey() {
  const value = await vscode.window.showInputBox({
    title: '设置本机数据库密钥', password: true, ignoreFocusOut: true,
    prompt: '输入你有权使用的 64 位十六进制密钥。留空清除已保存的密钥。',
    validateInput: text => !text || /^[a-f0-9]{64}$/i.test(text.trim()) ? undefined : '需要 64 位十六进制字符',
  });
  if (value === undefined) return;
  if (value.trim()) await secretStorage.store(DATABASE_KEY, value.trim());
  else await secretStorage.delete(DATABASE_KEY);
  await refresh();
}

/** 复用宿主已发现的 Git 仓库，不扫描用户目录。 */
function workspaceRepositories() {
  const roots = (vscode.workspace.workspaceFolders || []).filter(folder => !folder.uri.scheme || folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
  try {
    const git = vscode.extensions?.getExtension('vscode.git')?.exports;
    for (const repo of git?.getAPI(1)?.repositories || []) {
      if (repo.rootUri.scheme === 'file') roots.push(repo.rootUri.fsPath);
    }
  } catch { /* 内置 Git 未激活时只使用明确的工作区路径 */ }
  return [...new Set(roots)];
}

async function refresh(selection = activeRangeSelection, { forceContribution = false } = {}) {
  if (stopped) return;
  const now = new Date();
  let nextSelection, range;
  try {
    nextSelection = normalizeRangeSelection(selection);
    range = rangeForSelection(nextSelection, now);
  } catch (error) {
    vscode.window.showErrorMessage(error.message);
    return;
  }
  const changed = !activeQueryRange || range.start !== activeQueryRange.start || range.end !== activeQueryRange.end;
  activeRangeSelection = nextSelection;
  activeQueryRange = range;
  if (changed) {
    lastData = null;
    lastEff = null;
    lastPersonalUsage = null;
    lastRangeUsage = null;
    lastUpdated = null;
    lastError = null;
  }
  // 贡献率独立刷新，Token 数据库缺失或慢查询不阻断它；日期切换不丢弃。
  void localContributionStore?.refresh(range, { force: forceContribution });
  if (changed) renderPanel();
  if (refreshing) {
    if (changed) baselineRefreshPending = true;
    return;
  }
  refreshing = true;
  statusItem.text = '$(loading~spin) 效能 ...';
  statusItem.color = undefined; // 加载中不表示任何达标状态
  lastPersonalUsage = null;
  lastRangeUsage = null;
  try {
    try {
      lastGitLines = vscode.workspace.isTrusted === false
        ? { error: '工作区处于受限模式，当前改动暂不可用' }
        : await readWorkspaceSnapshot(workspaceRepositories(), now);
    } catch {
      lastGitLines = { ...(lastGitLines || {}), error: '工作区改动读取失败，将在下次刷新重试', stale: Boolean(lastGitLines) };
    }
    if (stopped) return;
    const config = vscode.workspace.getConfiguration('tokenEfficiency');
    const src = config.get('databasePath', '') || path.join(os.homedir(), DB_RELATIVE);
    if (!fs.existsSync(src)) throw new Error('请在扩展设置中选择 Trae SQLite 数据库或快照。');
    const keyHex = await secretStorage.get(DATABASE_KEY);
    const excludedAgentNames = normalizeExcludedAgentNames(config.get('excludedAgentNames', DEFAULT_EXCLUDED_AGENT_NAMES));
    const usageSettings = readUsageSettings(config);
    const cycle = billingCycleRange(now, usageSettings.cycleStartDay);
    const usageRange = rangeWithinCycle(range, cycle);
    const today = dayRange(now);
    // 日志读取异步执行，完成后冻结本轮判定；当天与历史使用相同的排队规则。
    const queueSource = queueSourceIndex ? await queueSourceIndex.refresh() : undefined;
    if (stopped) return;
    const snapshot = withDecryptedDb(src, (decrypted, databaseSnapshot) => {
      const { db, error } = openDatabase(decrypted);
      if (!db) throw new Error(error);
      try {
        // 范围用量只读当前席位周期内的日期；顶部效能查询仍保留原范围。
        let rangeUsage;
        try { rangeUsage = usageRange ? collectPersonalUsage(db, usageRange) : { calls: 0, groups: [], outsideCycle: true }; }
        catch { rangeUsage = { startDate: usageRange.startDate, endDate: usageRange.endDate, error: '查询范围用量读取失败，请刷新重试' }; }
        rangeUsage = { ...rangeUsage, requestedRange: { startDate: range.startDate, endDate: range.endDate }, cycle };
        let personalUsage;
        try {
          const cycleUsage = usageRange?.start === cycle.start && usageRange?.end === cycle.end && !rangeUsage.error
            ? rangeUsage : collectPersonalUsage(db, cycle);
          personalUsage = withCycleQuotas(cycleUsage, usageSettings, cycle);
        }
        catch { personalUsage = { error: '本地个人用量读取失败，当前数据库结构可能不兼容' }; }
        const panelData = collect(db, range, queueSource, { excludedAgentNames });
        // 明细页切换到历史范围时，状态栏仍保持当天口径。
        const todayData = range.start === today.start && range.end === today.end
          ? panelData
          : collect(db, today, queueSource, { excludedAgentNames });
        // 状态栏和明细页共用快照来源，让用户能确认已读取最近提交的增量。
        const source = databaseSnapshot.committedFrames
          ? `本地主库 + 已提交 WAL（${databaseSnapshot.committedFrames} 帧）`
          : '本地一致快照（无 WAL 已提交增量）';
        panelData.sources.database = source;
        todayData.sources.database = source;
        return { panelData, todayData, personalUsage, rangeUsage };
      } finally {
        db.close();
      }
    }, keyHex);

    const weight = config.get('noteAttributionWeight', DEFAULT_INPUT_WEIGHT);
    const inputMode = config.get('inputTokenMode', 'exact');
    if (stopped) return;
    if (range.start !== activeQueryRange.start || range.end !== activeQueryRange.end) return;
    const panelEff = calculate(snapshot.panelData, weight, inputMode);
    const todayEff = calculate(snapshot.todayData, weight, inputMode);
    const baseline = readBaseline(config);

    lastData = snapshot.panelData;
    lastPersonalUsage = snapshot.personalUsage;
    lastRangeUsage = snapshot.rangeUsage;
    lastEff = panelEff;
    lastBaseline = baseline;
    lastError = null;
    statusItem.text = statusText(todayEff, snapshot.todayData.agentInteractions, baseline);
    // 状态色统一为三档：红=提醒、黄=预警、绿=安全；两项取更需关注者（红 > 黄 > 绿）。
    // codicon 方向箭头已在 statusText 中表达，颜色仅作辅助，不单靠颜色传达状态。
    const effState = evaluateStatus(todayEff.value, baseline.efficiency, 'lower').state;
    const intState = evaluateStatus(snapshot.todayData.agentInteractions, baseline.interactions, 'higher').state;
    const states = [effState, intState];
    const worst = states.includes('worse') ? 'worse' : states.includes('near') ? 'near' : states.includes('better') ? 'better' : null;
    const colorId = worst ? statusThemeId(worst) : null;
    statusItem.color = colorId ? new vscode.ThemeColor(colorId) : undefined;
    const stamp = now.toLocaleTimeString('zh-CN', { hour12: false });
    lastUpdated = stamp;
    statusItem.tooltip = tooltip(snapshot.todayData, todayEff, stamp, baseline);
    renderPanel();
  } catch (e) {
    if (stopped) return;
    if (range.start !== activeQueryRange.start || range.end !== activeQueryRange.end) return;
    lastError = e && e.message ? e.message : String(e);
    statusItem.text = '$(warning) 效能不可用';
    statusItem.color = undefined; // 不可用是未知态，不沿用上次的状态色
    statusItem.tooltip = `读取失败：${lastError}\n\n点击重试`;
    renderPanel();
  } finally {
    refreshing = false;
    // 设置修改若发生在异步采集中，完成后补刷一次，避免被刷新互斥丢弃。
    if (!stopped && baselineRefreshPending) {
      baselineRefreshPending = false;
      void refresh();
    }
  }
}

/** 读取基准配置；缺省用内置默认值，配置值需为正数。 */
function readBaseline(config) {
  const pick = (key, fallback) => {
    const v = config.get(key, fallback);
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
  };
  return {
    interactions: pick('baselineInteractionsPerPerson', DEFAULT_BASELINE_INTERACTIONS),
    efficiency: pick('baselineTokenEfficiency', DEFAULT_BASELINE_EFFICIENCY),
  };
}

function renderPanel() {
  if (stopped || !detailsPanel || !detailsPanel.visible) return;
  // 无数据或采集失败时也可显示有效配置，返回明细页时读取最新值。
  lastBaseline = readBaseline(vscode.workspace.getConfiguration('tokenEfficiency'));
  // 切换日期时只展示当前范围的提交。
  const state = localContributionStore?.state;
  const gitCommits = activeQueryRange && state?.range?.start === activeQueryRange.start && state.range.end === activeQueryRange.end ? state : undefined;
  detailsPanel.webview.html = detailHtml(lastData, lastEff, lastBaseline, lastUpdated, lastError, activeRangeSelection, { queryRange: activeQueryRange, gitCommits, contribution: gitCommits, attributionDiagnostics: attributionDiagnostics?.state, gitLines: lastGitLines, personalUsage: lastPersonalUsage || (lastError ? { error: '本地数据库读取失败，个人用量暂不可用' } : null), rangeUsage: lastRangeUsage || (lastError ? { error: '本地数据库读取失败，查询范围用量暂不可用' } : null) });
}

/** 找出当前所有明细页 tab（按 viewType 匹配，兼容宿主前缀）。 */
function findDetailTabs() {
  if (!vscode.window.tabGroups || !vscode.window.tabGroups.all) return [];
  const tabs = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      // 总包使用独立视图身份，避免清理仍在运行的旧独立扩展标签。
      const viewType = input && input.viewType;
      if (detailViewType === DETAIL_VIEW_TYPE ? isDetailViewType(viewType)
        : viewType === detailViewType || viewType === `mainThreadWebview-${detailViewType}`) tabs.push(tab);
    }
  }
  return tabs;
}

/**
 * 确保只有一个明细页。
 * 注意：Trae/VSCode 给 webview 标签的 viewType 加了 mainThreadWebview- 前缀，
 * findDetailTabs 用 isDetailViewType 兼容；有且仅有一个存活面板时复用，否则清理后重建唯一一个。
 */
async function ensureSingleDetailTab() {
  if (stopped) return;
  const tabs = findDetailTabs();
  const alive = !!detailsPanel && detailsPanel.visible !== false && detailsPanel.visible !== null;

  // 唯一一个存活面板且引用在 → 直接复用，不闪不重建
  if (alive && tabs.length === 1) {
    detailsPanel.reveal(vscode.ViewColumn.One, true);
    return;
  }

  // 否则清掉全部残留标签与旧引用，重建唯一一个
  if (detailsPanel) {
    try { detailsPanel.dispose(); } catch { /* 面板可能已关闭。 */ }
    detailsPanel = null;
  }
  if (tabs.length && vscode.window.tabGroups.close) {
    try { await vscode.window.tabGroups.close(tabs, true); }
    catch { /* 标签可能已关闭。 */ }
  }
  if (stopped) return;

  detailsPanel = vscode.window.createWebviewPanel(
    detailViewType, 'Token 效能明细', vscode.ViewColumn.One, { enableScripts: true }
  );
  detailsPanel.webview.onDidReceiveMessage((message) => {
    if (!message) return;
    if (message.type === 'ai-lines-details') { aiLinesIntegration?.showDetails(); return; }
    if (message.type === 'usage-configure') { void configureUsage(); return; }
    if (message.type === 'refresh-data') { void refresh(activeRangeSelection, { forceContribution: true }); return; }
    if (message.type === 'attribution-diagnose') { void attributionDiagnostics?.run(); return; }
    if (message.type === 'baseline-configure') {
      void configureBaseline();
      return;
    }
    if (message.type !== 'range-change') return;
    try {
      refresh(normalizeRangeSelection(message.selection));
    } catch (e) {
      lastError = e && e.message ? e.message : String(e);
      renderPanel();
    }
  });
  detailsPanel.onDidChangeViewState(event => {
    // 从设置页返回时同步最新基准，隐藏期间不强制切回明细页。
    if (event.webviewPanel.visible) renderPanel();
  });
  detailsPanel.onDidDispose(() => { detailsPanel = null; });
  detailsPanel.reveal(vscode.ViewColumn.One, true);
}

/** 默认显示状态栏入口，尊重用户手动隐藏；隐藏时继续刷新，命令和明细页仍可使用。 */
function updateStatusBarVisibility() {
  if (stopped) return;
  if (vscode.workspace.getConfiguration('tokenEfficiency').get('showStatusBar', true)) statusItem.show();
  else statusItem.hide();
}

function activate(context, options = {}) {
  stopped = false;
  activeQueryRange = null;
  lastGitLines = null;
  lastPersonalUsage = null;
  lastRangeUsage = null;
  secretStorage = context.secrets;
  commandPrefix = options.commandPrefix || 'tokenEfficiency';
  detailViewType = `${commandPrefix}.details`;
  extensionId = context.extension?.id || 'huduke.trae-token-efficiency';
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 9998);
  statusItem.name = '本地 Token 效能与 Git 统计';
  // 点击状态栏：先刷新数据，再打开明细页
  statusItem.command = `${commandPrefix}.showDetails`;
  // 资源创建后立即登记，初始化失败时总扩展可以完整回收部分资源。
  context.subscriptions.push(statusItem, { dispose: deactivate });
  updateStatusBarVisibility();
  aiLinesIntegration = activateAiLines(context, { commandPrefix });
  attributionDiagnostics = createAttributionDiagnostics(vscode, { onChange: renderPanel });
  if (vscode.workspace.onDidChangeWorkspaceFolders) context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => attributionDiagnostics?.invalidate()));

  queueSourceIndex = createQueueSource({
    logsRoot: path.join(os.homedir(), 'Library', 'Application Support', 'Trae CN', 'logs'),
    cacheDirectory: path.join(context.globalStorageUri.fsPath, 'queue-source-v1'),
  });

  const localContributionCollector = createLocalContributionCollector({
    storageDirectory: path.join(context.globalStorageUri.fsPath, 'ai-contribution-v2'),
    legacyDirectory: path.join(context.globalStorageUri.fsPath, 'git-lines-v1'),
  });
  localContributionStore = createContributionStore({
    client: { query: async (range, query) => {
      if (!query.trusted) throw new Error('工作区处于受限模式，本地个人提交暂不可用');
      return localContributionCollector.query(range, query.folders);
    } },
    getEmail: () => ({ folders: workspaceRepositories(), trusted: vscode.workspace.isTrusted !== false }),
    getSource: () => 'local', onChange: renderPanel,
  });
  const register = (name, handler) => context.subscriptions.push(vscode.commands.registerCommand(`${commandPrefix}.${name}`, handler));
  register('refresh', () => refresh(activeRangeSelection, { forceContribution: true }));
  register('configureBaseline', configureBaseline);
  register('configureUsage', configureUsage);
  register('configureAgentStatistics', configureAgentStatistics);
  register('configureStatusBar', () => vscode.commands.executeCommand('workbench.action.openSettings', '@id:tokenEfficiency.showStatusBar'));
  register('configureDatabaseKey', configureDatabaseKey);
  register('showDetails', async () => {
    await refresh();
    await ensureSingleDetailTab();
    renderPanel();
  });

  const baselineChanged = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('tokenEfficiency.aiLines.minimumAiRatio')) attributionDiagnostics?.invalidate();
    if (stopped) return;
    if (event.affectsConfiguration('tokenEfficiency.showStatusBar')) updateStatusBarVisibility();
    if (!['databasePath', 'baselineTokenEfficiency', 'baselineInteractionsPerPerson', 'excludedAgentNames', ...USAGE_SETTING_KEYS]
      .some(key => event.affectsConfiguration(`tokenEfficiency.${key}`))) return;
    if (refreshing) baselineRefreshPending = true;
    else void refresh();
  });
  context.subscriptions.push(baselineChanged);

  const config = vscode.workspace.getConfiguration('tokenEfficiency');
  const sec = config.get('refreshInterval', DEFAULT_REFRESH_SEC);
  timer = setInterval(() => refresh(), Math.max(10, sec) * 1000);
  refresh();
}

function deactivate() {
  if (stopped) return;
  stopped = true;
  baselineRefreshPending = false;
  localContributionStore?.dispose();
  localContributionStore = null;
  attributionDiagnostics?.dispose();
  attributionDiagnostics = null;
  aiLinesIntegration?.dispose();
  aiLinesIntegration = null;
  clearInterval(timer);
  if (detailsPanel) {
    const panel = detailsPanel;
    detailsPanel = null;
    panel.dispose();
  }
}

module.exports = { activate, deactivate, refresh };
