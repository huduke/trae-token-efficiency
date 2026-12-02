'use strict';

const path = require('node:path');
const core = require('./trae-ai-lines/guard-core');
const { inspectCommit } = require('./trae-ai-lines/hooks/check-ai-ratio');
const { minimumAiRatio } = require('./ai-lines-guard');
const { redact } = require('./privacy');

/** 只展示仓库相对路径；控制字符转为可见文本，绝对路径和凭据不进入页面。 */
function safeRelativeFile(file) {
  if (typeof file !== 'string' || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)
    || file.split(/[\\/]/).includes('..')) return '[路径不可展示]';
  return redact(file).replace(/[\x00-\x1f\x7f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).slice(0, 1024);
}

/** 用户主动排查才读取当前暂存区；只使用内置代码，绝不执行仓库内的钩子。 */
function createAttributionDiagnostics(vscode, { onChange = () => {}, inspect = inspectCommit, discover = core.getGuardStates } = {}) {
  let state = { kind: 'idle' }, disposed = false, generation = 0, pending = null;
  const workspaceKey = () => JSON.stringify((vscode.workspace.workspaceFolders || []).map(folder => folder.uri.fsPath));
  const allowed = () => !disposed && vscode.workspace.isTrusted !== false;
  const update = value => { if (!disposed) { state = value; onChange(); } };
  async function collect() {
    if (!allowed()) { update({ kind: 'error', message: '工作区处于受限模式，请信任工作区后排查。' }); return; }
    const version = generation, key = workspaceKey();
    const current = () => allowed() && version === generation && key === workspaceKey();
    update({ kind: 'loading' });
    try {
      const locations = await discover(vscode), repositories = [];
      for (const location of locations) {
        if (!current()) return;
        const name = redact(path.basename(location.cwd || '未知仓库'));
        if (location.error) { repositories.push({ name, kind: 'error', message: '仓库状态读取失败，请确认 Git 可用后重试。' }); continue; }
        // 宿主可能继承其他 Git 进程环境；诊断始终读取所选仓库的常规索引。
        const env = { ...process.env };
        for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'AI_RATIO_OFF', 'AI_RATIO_MIN', 'GIT_AI_CWD']) delete env[key];
        const report = await inspect({ cwd: location.cwd, env,
          minimumPercent: location.installed ? undefined : minimumAiRatio(vscode, location.cwd) });
        if (!current()) return;
        repositories.push({ ...report, name, files: report.files?.map(file => ({ ...file, file: safeRelativeFile(file.file) })) });
      }
      if (current()) update({ kind: 'ready', repositories, checkedAt: Date.now() });
    } catch { if (current()) update({ kind: 'error', message: '暂存归因读取失败，请确认 Git 和本地归因记录可用后重试。' }); }
    finally {
      if (!disposed && version === generation && state.kind === 'loading') update({ kind: 'idle' });
    }
  }
  return {
    get state() { return state; },
    run() {
      if (disposed) return Promise.resolve();
      if (pending) return pending;
      pending = collect().finally(() => { pending = null; });
      return pending;
    },
    invalidate() { generation++; update({ kind: 'idle' }); },
    dispose() { disposed = true; generation++; state = { kind: 'idle' }; },
  };
}

module.exports = { createAttributionDiagnostics, safeRelativeFile };
