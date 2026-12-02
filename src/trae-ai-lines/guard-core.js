// 基于 bobchen Trae AI Lines 0.2.46（MIT）整合，授权及修改说明见本目录 NOTICE.md。
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const SCRIPT = 'check-ai-ratio.js';
const ENTRY = 'pre-commit';
const REFERENCE_ENTRY = 'reference-transaction';
const LEGACY_TRANSACTION_PRECOMMIT = new Set([
  '#!/bin/sh\n# managed by ai-ratio-guard\nAI_RATIO_GIT_PID=$PPID exec node "$(dirname "$0")/check-ai-ratio.js" --pre-commit',
  '#!/bin/sh\n# managed by ai-ratio-guard\nAI_RATIO_HOOK_PARENT=$PPID exec node "$(dirname "$0")/check-ai-ratio.js" --pre-commit'
]);
const LEGACY_REFERENCE_HOOKS = new Set([
  [
    '#!/bin/sh', '# managed by ai-ratio-guard', '[ "$1" = prepared ] || exit 0',
    'git_dir=$(git rev-parse --absolute-git-dir 2>/dev/null) || exit 0',
    'ticket="$git_dir/ai-ratio-commit-$PPID"', '[ -f "$ticket" ] || exit 0',
    'exec node "$(dirname "$0")/check-ai-ratio.js" --reference-transaction "$ticket"'
  ].join('\n'),
  [
    '#!/bin/sh', '# managed by ai-ratio-guard', '[ "$1" = prepared ] || exit 0',
    'git_dir=$(git rev-parse --absolute-git-dir 2>/dev/null) || exit 0',
    'command -v node >/dev/null 2>&1 || exit 0',
    'for ticket in "$git_dir"/ai-ratio-commit-*; do',
    '  [ -f "$ticket" ] || continue',
    '  AI_RATIO_HOOK_PARENT=$PPID exec node "$(dirname "$0")/check-ai-ratio.js" --reference-transaction "$git_dir"',
    'done'
  ].join('\n')
]);
const MARKER = '.ai-ratio-off';
const IMPORT_MARKER = '.ai-ratio-import-off';
const SETTINGS = 'ai-ratio-guard.json';
const SCRIPT_OWNER = '// AI-ratio pre-commit hook (installed and managed by the ai-ratio-guard extension).';
const LEGACY_SCRIPT_HASHES = new Set([
  '44ac70916b63da611910d4010d5af4c13d33ce1ba5957547050e281476d4dbeb',
  '0465203c17b4a4976b843085b4baa86e6d79cb7aca3ec54c75fc3925e87f81ad'
]);
const HOOK_VERSION = 38; // 钩子模板版本。
const DEFAULT_PCT = 80;

const T = { foreignHook: ' 已存在且不属于本插件，请先手动处理' };

function gitExtension(vscode) {
  return vscode.extensions?.getExtension('vscode.git');
}

function gitApi(vscode) {
  const extension = gitExtension(vscode);
  try { return extension?.isActive ? extension.exports.getAPI(1) : null; }
  catch { return null; } // Git 不可用时使用明确的工作区目录。
}

const gitActivations = new WeakMap();
function activateGit(vscode) {
  const extension = gitExtension(vscode);
  if (!extension || extension.isActive) return null;
  if (gitActivations.has(vscode)) return gitActivations.get(vscode);
  const pending = Promise.resolve().then(() => extension.activate())
    .catch(e => { console.error('[guard] built-in Git activation failed:', e.message || e); })
    .finally(() => { gitActivations.delete(vscode); });
  gitActivations.set(vscode, pending);
  return pending;
}

function repositoryInputs(vscode) {
  const inputs = new Map();
  const add = (uri, required) => {
    if (!uri?.fsPath || (uri.scheme && uri.scheme !== 'file')) return;
    const folder = path.resolve(uri.fsPath);
    const previous = inputs.get(folder);
    inputs.set(folder, { folder, required: required || !!previous?.required });
  };
  for (const folder of vscode.workspace.workspaceFolders || []) add(folder.uri, false);
  for (const repo of gitApi(vscode)?.repositories || []) add(repo.rootUri, true);
  return [...inputs.values()];
}

function discoveryFailure(folder, required, error) {
  const detail = error.stderr?.toString().trim() || error.message || String(error);
  if (!required && (error.code === 128 || error.status === 128)
    && /not a git repository/i.test(detail)) return null;
  return { cwd: folder, error: `Git: ${detail}` };
}

function uniqueLocations(states) {
  const seen = new Set();
  return states.filter(state => {
    if (!state || seen.has(state.cwd)) return false;
    seen.add(state.cwd);
    return true;
  });
}

function locate({ folder, required }) {
  const options = { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LC_ALL: 'C' } };
  try {
    const cwd = execFileSync('git', ['-C', folder, 'rev-parse', '--show-toplevel'], options).trim();
    const hooks = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-path', 'hooks'], options).trim();
    return { cwd, hooks: path.resolve(cwd, hooks) };
  } catch (e) { return discoveryFailure(folder, required, e); }
}

function locateAll(vscode) {
  return uniqueLocations(repositoryInputs(vscode).map(locate));
}

function locationState(location) {
  if (location.error) throw new Error(location.error);
  return readState(location.hooks, location.cwd);
}

function realPath(folder) {
  try { return fs.realpathSync(folder); }
  catch { return path.resolve(folder); }
}

function actionLocations(vscode, cwd) {
  if (cwd === undefined) return locateAll(vscode);
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return [];
  const root = realPath(cwd);
  const inputs = repositoryInputs(vscode).filter(({ folder }) => {
    const relative = path.relative(root, realPath(folder));
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  });
  inputs.sort((a, b) => Number(b.folder === cwd) - Number(a.folder === cwd));
  for (const input of inputs) {
    const location = locate(input);
    if (location && realPath(location.cwd) === root) return [location];
  }
  return [];
}

const guardQueries = new WeakMap();
function getGuardStates(vscode) {
  const inputs = repositoryInputs(vscode);
  const key = JSON.stringify(inputs);
  const current = guardQueries.get(vscode);
  if (current && current.key === key) return current.pending;
  const activation = activateGit(vscode);
  const query = activation
    ? activation.then(() => readGuardStates(repositoryInputs(vscode)))
    : readGuardStates(inputs);
  const pending = query.finally(() => {
    if (guardQueries.get(vscode)?.pending === pending) guardQueries.delete(vscode);
  });
  guardQueries.set(vscode, { key, pending });
  return pending;
}

async function readGuardStates(inputs) {
  const states = await Promise.all(inputs.map(async ({ folder, required }) => {
    const result = await new Promise(resolve => execFile('git', ['-C', folder, 'rev-parse',
      '--show-toplevel', '--git-path', 'hooks', '--git-common-dir'],
    { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C' } },
    (error, stdout) => resolve({ error, stdout })));
    if (result.error) return discoveryFailure(folder, required, result.error);
    const [cwd, hooks, common] = result.stdout.trimEnd().split(/\r?\n/);
    const l = { cwd, hooks: path.resolve(folder, hooks) };
    try { return { ...l, ...readState(l.hooks, cwd, path.resolve(folder, common)) }; }
    catch (e) { return { ...l, error: e.message }; }
  }));
  return uniqueLocations(states);
}

function normalizeHook(src) {
  return src.replace(/\r\n/g, '\n').trimEnd();
}

function managedEntry(src) {
  return normalizeHook(src) === normalizeHook(fs.readFileSync(path.join(__dirname, 'hooks', ENTRY), 'utf8'));
}

function hookVersion(src) {
  return Number(/^\/\/ guard-v(\d+):/m.exec(src)?.[1] || 0);
}

function retireReferenceHook(hooks) {
  const file = path.join(hooks, REFERENCE_ENTRY);
  try {
    if (fs.lstatSync(file).isFile() && LEGACY_REFERENCE_HOOKS.has(normalizeHook(fs.readFileSync(file, 'utf8')))) {
      fs.unlinkSync(file);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[guard] could not retire the preview reference hook:', error.message);
  }
}

function managedScript(src) {
  if (!src.split(/\r?\n/).includes(SCRIPT_OWNER)) return false;
  if (/^\/\/ guard-v\d+:/m.test(src)) return true;
  const normalized = src.replace(/\r\n/g, '\n').trimEnd()
    .replace(/^(const MIN_AI_RATIO = parseFloat\(process\.env\.AI_RATIO_MIN \|\| ')[\d.]+('\);)$/m,
      '$1__AI_RATIO__$2');
  return LEGACY_SCRIPT_HASHES.has(require('crypto').createHash('sha256').update(normalized).digest('hex'));
}

function commonDir(hooks, cwd) {
  if (!cwd) return path.dirname(hooks);
  const dir = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'],
    { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  return path.resolve(cwd, dir);
}

function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function entryReady(hooks) {
  try {
    const entry = path.join(hooks, ENTRY);
    const st = fs.statSync(entry);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(entry, fs.constants.X_OK);
    const src = fs.readFileSync(entry, 'utf8');
    return !src.includes('\r\n') && managedEntry(src);
  } catch { return false; }
}

function usesLegacySettings(src) {
  const tag = /^\/\/ guard-v(\d+):/m.exec(src);
  return !tag || Number(tag[1]) < 9 || src.includes('__AI_RATIO__');
}

function readState(hooks, cwd, resolvedCommonDir) {
  let threshold = DEFAULT_PCT;
  let installed = false;
  let legacy = false;
  try {
    const src = fs.readFileSync(path.join(hooks, SCRIPT), 'utf8');
    installed = managedScript(src);
    legacy = installed && usesLegacySettings(src);
    const m = /AI_RATIO_MIN \|\| '([\d.]+)'\)/.exec(src);
    if (m) threshold = Math.round(parseFloat(m[1]) * 100);
  } catch { /* 尚未安装。 */ }
  const dir = resolvedCommonDir || commonDir(hooks, cwd);
  const config = path.join(dir, SETTINGS);
  let settings;
  try { settings = JSON.parse(fs.readFileSync(config, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') { e.message = `${config}: ${e.message}`; throw e; }
  }
  const masterOn = settings ? settings.enabled : legacy && !fs.existsSync(path.join(hooks, MARKER));
  const importOn = settings ? settings.importOn : installed && !fs.existsSync(path.join(hooks, IMPORT_MARKER));
  return {
    installed,
    configured: !!settings || legacy,
    masterOn,
    enabled: installed && entryReady(hooks) && !!masterOn,
    threshold: settings && Number.isFinite(settings.threshold) ? settings.threshold : installed ? threshold : DEFAULT_PCT,
    importOn: !!importOn
  };
}

function writeHooks(hooks, pct, cwd, changes = {}) {
  const entry = path.join(hooks, ENTRY);
  if (fs.existsSync(entry)) {
    const source = fs.readFileSync(entry, 'utf8');
    if (!managedEntry(source) && !LEGACY_TRANSACTION_PRECOMMIT.has(normalizeHook(source))) {
      throw new Error(entry + T.foreignHook);
    }
  }
  const script = path.join(hooks, SCRIPT);
  const existing = fs.existsSync(script) ? fs.readFileSync(script, 'utf8') : '';
  if (fs.existsSync(script) && !managedScript(existing)) {
    throw new Error(script + T.foreignHook);
  }
  const s = readState(hooks, cwd);
  const settings = Object.assign({ enabled: s.configured ? !!s.masterOn : !s.installed,
    threshold: pct, importOn: s.configured || s.installed ? s.importOn : true }, changes);
  fs.mkdirSync(hooks, { recursive: true });
  const tpl = f => fs.readFileSync(path.join(__dirname, 'hooks', f));
  const originalRatio = /AI_RATIO_MIN \|\| '([\d.]+)'\)/.exec(existing);
  const fallback = originalRatio ? originalRatio[1] : '0.80';
  const checker = tpl(SCRIPT).toString('utf8')
    .replace(/(AI_RATIO_MIN \|\| ')__AI_RATIO__('\))/, `$1${fallback}$2`);
  if (!fs.existsSync(script) || fs.readFileSync(script, 'utf8') !== checker) writeAtomic(script, checker);
  if (!fs.existsSync(entry) || !fs.readFileSync(entry).equals(tpl(ENTRY))) writeAtomic(entry, tpl(ENTRY));
  fs.chmodSync(entry, 0o755);
  writeAtomic(path.join(commonDir(hooks, cwd), SETTINGS), JSON.stringify(settings) + '\n');
  const previousVersion = hookVersion(existing);
  if (previousVersion >= 24 && previousVersion <= 28) retireReferenceHook(hooks);
}


module.exports = { getGuardStates, actionLocations, locateAll, locationState, readState, writeHooks, managedScript, hookVersion, HOOK_VERSION, SCRIPT };
