'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./trae-ai-lines/guard-core');
const { redact } = require('./privacy');

const DEFAULT_MIN_AI_RATIO = 80;
const THRESHOLD_SETTING = 'tokenEfficiency.aiLines.minimumAiRatio';

/** 延续原插件的 50–100 整数边界，非法配置不能令提交校验失效。 */
function minimumAiRatio(vscode, cwd) {
  const resource = cwd ? vscode.Uri.file(cwd) : undefined;
  const value = vscode.workspace.getConfiguration('tokenEfficiency', resource).get('aiLines.minimumAiRatio', DEFAULT_MIN_AI_RATIO);
  return Number.isInteger(value) && value >= 50 && value <= 100 ? value : DEFAULT_MIN_AI_RATIO;
}

/** 错误提示不带绝对路径、Git 标准错误或仓库配置正文。 */
function guardError(error) {
  if (/不属于本插件/.test(error?.message || '')) return '已存在其他来源的 Git 钩子，未覆盖；请先手动处理钩子冲突。';
  if (/受限模式/.test(error?.message || '')) return '工作区处于受限模式，请信任工作区后操作提交校验。';
  if (/未安装/.test(error?.message || '')) return '当前仓库未安装校验钩子，请先开启提交校验。';
  if (/已不可用/.test(error?.message || '')) return '仓库状态已不可用，请刷新后重试。';
  if (/更新版本/.test(error?.message || '')) return '仓库钩子来自更新版本，未覆盖。';
  return '提交校验配置读写失败，请检查 Git 仓库、钩子冲突及 ai-ratio-guard.json 配置。';
}

/** 配置是阈值的唯一来源；命令和配置事件串行写入，避免互相覆盖。 */
function createAiLinesGuard(vscode, { onChange = () => {} } = {}) {
  let disposed = false;
  let queue = Promise.resolve();
  const repositories = new Map();
  const key = cwd => crypto.createHash('sha256').update(cwd).digest('hex');
  const name = cwd => redact(path.basename(cwd));
  const trusted = () => vscode.workspace.isTrusted !== false;
  const assertTrusted = () => { if (!trusted()) throw new Error('工作区处于受限模式，请信任工作区后操作提交校验。'); };
  const schedule = action => {
    const pending = queue.then(async () => {
      if (disposed) return;
      return action();
    });
    queue = pending.catch(() => {});
    return pending;
  };

  async function getStates() {
    if (disposed) return [];
    if (!trusted()) return [{ error: '工作区处于受限模式，提交校验暂不可用。' }];
    let states;
    try { states = await core.getGuardStates(vscode); }
    catch (error) { return [{ error: guardError(error) }]; }
    if (disposed) return [];
    repositories.clear();
    return states.map(state => {
      const id = key(state.cwd);
      repositories.set(id, state.cwd);
      const configuredThreshold = minimumAiRatio(vscode, state.cwd);
      return { cwd: id, name: name(state.cwd), installed: state.installed, configured: state.configured,
        enabled: state.enabled, masterOn: state.masterOn, importOn: state.importOn,
        threshold: state.installed ? state.threshold : configuredThreshold, configuredThreshold,
        thresholdMismatch: Boolean(state.installed && state.threshold !== configuredThreshold),
        error: state.error ? guardError(state) : undefined };
    });
  }

  function locations(id) {
    assertTrusted();
    if (id === undefined) return core.actionLocations(vscode);
    const cwd = repositories.get(id);
    if (!cwd) throw new Error('仓库状态已不可用，请刷新后重试。');
    const result = core.actionLocations(vscode, cwd);
    if (!result.length) throw new Error('仓库状态已不可用，请刷新后重试。');
    return result;
  }

  function write(location, changes = {}) {
    assertTrusted();
    if (location.error) throw new Error(location.error);
    if (fs.existsSync(path.join(location.hooks, core.SCRIPT))) {
      const source = fs.readFileSync(path.join(location.hooks, core.SCRIPT), 'utf8');
      if (core.hookVersion(source) > core.HOOK_VERSION) throw new Error('仓库钩子来自更新版本，未覆盖。');
    }
    core.writeHooks(location.hooks, minimumAiRatio(vscode, location.cwd), location.cwd, changes);
  }

  async function sync() {
    if (!trusted()) return;
    const states = await core.getGuardStates(vscode);
    if (disposed) return;
    for (const state of states) {
      if (state.error || !state.installed) continue;
      try {
        const source = fs.readFileSync(path.join(state.hooks, core.SCRIPT), 'utf8');
        if (core.hookVersion(source) > core.HOOK_VERSION) continue;
        if (state.threshold === minimumAiRatio(vscode, state.cwd) && core.hookVersion(source) === core.HOOK_VERSION
          && state.configured && (state.enabled || !state.masterOn)) continue;
        // 只升级已识别的钩子，保留总开关及批量开关，不安装到新仓库。
        write(state, { enabled: Boolean(state.masterOn), importOn: Boolean(state.importOn) });
      } catch (error) { vscode.window.showWarningMessage(`${name(state.cwd)}：${guardError(error)}`); }
    }
    if (!disposed) await onChange();
  }

  async function perform(action, id) {
    const locs = locations(id);
    if (!locs.length) { vscode.window.showWarningMessage('当前工作区没有 Git 仓库。'); return []; }
    const first = action === 'enableAll' ? {} : core.locationState(locs[0]);
    if (action === 'import' && !first.installed) throw new Error('请先开启提交校验，当前仓库未安装钩子。');
    const enable = action === 'enableAll' || !first.enabled;
    const results = [];
    for (const location of locs) {
      try {
        const state = core.locationState(location);
        if (action === 'import' && !state.installed) throw new Error('当前仓库未安装校验钩子。');
        write(location, action === 'import' ? { importOn: !first.importOn } : { enabled: enable });
        results.push({ cwd: key(location.cwd), name: name(location.cwd), status: action === 'enableAll' && state.enabled ? 'alreadyEnabled' : 'enabled' });
      } catch (error) {
        if (action !== 'enableAll') throw error;
        results.push({ cwd: key(location.cwd), name: name(location.cwd), status: 'failed', error: guardError(error) });
      }
    }
    if (!disposed) {
      await onChange();
      const failed = results.filter(result => result.status === 'failed').length;
      const message = action === 'enableAll' ? `工作区提交校验：已开启 ${results.length - failed}/${results.length} 个仓库，失败 ${failed} 个。`
        : action === 'import' ? `批量导入校验已${first.importOn ? '关闭' : '开启'}。` : `AI 占比提交校验已${enable ? '开启' : '关闭'}，阈值由扩展配置控制。`;
      vscode.window[failed ? 'showWarningMessage' : 'showInformationMessage'](message);
    }
    return results;
  }

  return {
    getStates,
    sync: () => schedule(sync),
    toggle: id => schedule(() => perform('toggle', id)),
    enableAll: () => schedule(() => perform('enableAll')),
    toggleImport: id => schedule(() => perform('import', id)),
    configureThreshold: () => vscode.commands.executeCommand('workbench.action.openSettings', `@id:${THRESHOLD_SETTING}`),
    dispose() { disposed = true; repositories.clear(); },
  };
}

module.exports = { createAiLinesGuard, minimumAiRatio, guardError, DEFAULT_MIN_AI_RATIO, THRESHOLD_SETTING };
