'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { dayRange } = require('./collector');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const integer = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const emailKey = value => typeof value === 'string' && /^[^\s@]+@[^\s@]+$/.test(value.trim()) ? hash(value.trim().toLowerCase()) : null;

/** 禁止外部 diff 和守护进程自启动；所有参数走 execFile，绝不拼接 shell。 */
function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => execFile(command, args, {
    ...options, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 12 * 1024 * 1024,
    env: { ...process.env, ...options.env, GIT_OPTIONAL_LOCKS: '0', _GITAI_INTERNAL_DISABLE_WRAPPER_DAEMON_AUTOSPAWN: 'true' },
  }, (error, stdout) => error ? reject(new Error(`${path.basename(command)} 查询失败（${error.code || '未知错误'}）`)) : resolve(stdout)));
}

function findRuntime(root) {
  const runtime = path.join(root, 'tob-git-ai-runtime');
  const exe = process.platform === 'win32' ? 'git-ai.exe' : 'git-ai';
  try {
    const versions = fs.readdirSync(runtime).filter(x => /^\d+\.\d+\.\d+$/.test(x)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      for (const platform of fs.readdirSync(path.join(runtime, version))) {
        const bin = path.join(runtime, version, platform, 'host', exe);
        try { fs.accessSync(bin, fs.constants.X_OK); return bin; } catch { /* 尝试下一平台目录 */ }
      }
    }
  } catch { /* 未安装时保留未知 */ }
  return null;
}

function runtimeHomes(root) {
  const homes = [root];
  try { homes.push(...fs.readdirSync(root, { withFileTypes: true }).filter(x => x.isDirectory() && x.name !== 'tob-git-ai-runtime').map(x => path.join(root, x.name))); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('git-ai 数据目录不可读'); }
  return homes;
}

/** 使用 Trae 的租户守护进程，离线时不运行 status，以免污染原有归因环境。 */
function daemonEnvironment(root, commonDir) {
  const homes = process.env.GIT_AI_DAEMON_HOME ? [process.env.GIT_AI_DAEMON_HOME] : runtimeHomes(root);
  const live = [];
  for (const home of homes) {
    try {
      const pid = JSON.parse(fs.readFileSync(path.join(home, 'internal/daemon/daemon.pid.json'), 'utf8')).pid;
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try { process.kill(pid, 0); } catch (error) { if (error.code !== 'EPERM') continue; }
      live.push(home);
    } catch { /* 不读取不存在或损坏的实例 */ }
  }
  const matches = live.filter(home => commonDir && fs.existsSync(path.join(commonDir, 'trae-ai-tob', `checkpoint-lifecycle-${hash(home)}`)));
  const home = matches.length === 1 ? matches[0] : live.length === 1 ? live[0] : null;
  if (!home) return null;
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\tob-git-ai-${hash(home).slice(0, 16)}-control`
    : path.join(os.tmpdir(), `tob-git-ai-d-${hash(home).slice(0, 16)}`, 'control.sock');
  return { GIT_AI_DAEMON_HOME: home, GIT_AI_DAEMON_CONTROL_SOCKET: process.env.GIT_AI_DAEMON_HOME && process.env.GIT_AI_DAEMON_CONTROL_SOCKET || socket,
    GIT_AI_NOTES_REF: 'refs/notes/ai-tob' };
}

/** ai_additions 是累计编辑量；当前净 AI 行只由净新增减人工、未知桶得到。 */
function settledStats(value) {
  const s = value?.stats || value;
  if (!s || !['git_diff_added_lines', 'human_additions', 'unknown_additions'].every(k => integer(s[k]))) return null;
  const ai = s.git_diff_added_lines - s.human_additions - s.unknown_additions;
  return ai >= 0 ? { total: s.git_diff_added_lines, ai, human: s.human_additions, unknown: s.unknown_additions } : null;
}

/** 支持 NUL 路径及重命名格式，不按空白切分文件名。 */
function parseNumstat(output) {
  const parts = output.split('\0'), files = [];
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i]);
    if (!m) throw new Error('Git 行数格式不可识别');
    let name = m[3];
    if (!name) { i++; name = parts[++i]; }
    if (!name) throw new Error('Git 文件名缺失');
    files.push({ name, adds: m[1] === '-' ? null : Number(m[1]), deletes: m[2] === '-' ? null : Number(m[2]) });
  }
  return files;
}

function lineCount(buffer) {
  if (!buffer.length) return 0;
  if (buffer.subarray(0, 8000).includes(0)) return null;
  let n = buffer[buffer.length - 1] === 10 ? 0 : 1;
  for (const byte of buffer) if (byte === 10) n++;
  return n;
}

/** 未跟踪文件与无首个提交的仓库按已保存文本计数，不跟随符号链接。 */
function fileLines(root, names) {
  return names.map(name => {
    const filename = path.resolve(root, name);
    if (!filename.startsWith(root + path.sep)) throw new Error('Git 返回了仓库外路径');
    const stat = fs.lstatSync(filename);
    if (stat.isSymbolicLink()) return { name, adds: 1, deletes: 0 };
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('部分新增文件过大或不是普通文件，行数未确认');
    return { name, adds: lineCount(fs.readFileSync(filename)), deletes: 0 };
  });
}

function partition(files, stats, excluded = new Set()) {
  const selected = files.filter(file => !excluded.has(file.name));
  const total = selected.reduce((n, file) => n + (file.adds || 0), 0);
  const deletes = selected.reduce((n, file) => n + (file.deletes || 0), 0);
  const valid = stats && stats.total <= total;
  return { total, deletes, ai: valid ? stats.ai : null, nonAi: valid ? total - stats.ai : null,
    human: valid ? stats.human : null, unknown: valid ? stats.unknown + Math.max(0, total - stats.total) : null,
    binaryFiles: selected.filter(file => file.adds === null).length,
    reason: !stats ? 'git-ai 当前归因不可用，不能将全部改动算作非 AI' : !valid ? 'Git 与 git-ai 尚未同步，归因暂未确认' : '' };
}

async function inspectRepository(cwd, { run = runCommand, root, bin } = {}) {
  const git = args => run('git', args, { cwd });
  const repository = path.resolve((await git(['rev-parse', '--show-toplevel'])).trim());
  cwd = repository;
  const commonDir = path.resolve(repository, (await git(['rev-parse', '--git-common-dir'])).trim());
  let identity = null;
  try { identity = emailKey((await git(['config', '--get', 'user.email'])).trim()); } catch { /* 缺少身份时不累计他人提交 */ }
  let hasHead = true;
  try { await git(['rev-parse', '--verify', 'HEAD']); } catch { hasHead = false; }
  let files;
  if (hasHead) {
    const [diff, untracked] = await Promise.all([
      git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', '--no-relative', 'HEAD', '--']),
      git(['ls-files', '--others', '--exclude-standard', '-z']),
    ]);
    files = [...parseNumstat(diff), ...fileLines(repository, untracked.split('\0').filter(Boolean))];
  } else {
    const names = (await git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    files = fileLines(repository, [...new Set(names)].filter(name => fs.existsSync(path.join(repository, name))));
  }
  let stats = null, attributionReason = '';
  const daemon = bin ? daemonEnvironment(root, commonDir) : null;
  if (daemon) {
    try { stats = settledStats(JSON.parse(await run(bin, ['status', '--json'], { cwd, env: daemon }))); }
    catch { attributionReason = 'git-ai 当前查询失败，将在下次刷新重试'; }
  } else attributionReason = bin ? 'git-ai 守护进程未运行或租户不明确' : '未找到 Trae git-ai 运行时';
  const current = partition(files, stats);
  if (!stats && attributionReason) current.reason = attributionReason;
  const ignoreFile = path.join(repository, '.git-ai-ignore');
  let pending = null;
  if (fs.existsSync(ignoreFile)) {
    try {
      const ignored = await git(['ls-files', '--cached', '--others', '--ignored', '--full-name', `--exclude-from=${ignoreFile}`, '-z']);
      pending = { ...partition(files, stats, new Set(ignored.split('\0').filter(Boolean))), configured: true };
    } catch { pending = { configured: true, total: null, ai: null, nonAi: null, reason: '.git-ai-ignore 过滤失败，估算暂不可用' }; }
  }
  const stagedFiles = parseNumstat(await git(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z']));
  const staged = stagedFiles.reduce((n, file) => n + (file.adds || 0), 0);
  return { repository, commonDir, identity, hasHead, stats, display: { name: path.basename(repository), current, pending, staged } };
}

function recordValid(record) {
  return record && /^[a-f0-9]{40,64}$/.test(record.hash) && /^[a-f0-9]{64}$/.test(record.identity)
    && integer(record.time) && integer(record.order) && integer(record.ai) && integer(record.total) && record.ai <= record.total
    && (!record.amendedFrom || /^[a-f0-9]{40,64}$/.test(record.amendedFrom));
}

/** 同一提交重试/多实例去重，amend 的旧提交作为替代关系保留。 */
function mergeRecords(records) {
  const merged = new Map();
  for (const record of records) {
    if (!recordValid(record)) continue;
    const previous = merged.get(record.hash);
    if (!previous || record.order >= previous.order) merged.set(record.hash, { ...record, amendedFrom: record.amendedFrom || previous?.amendedFrom || '' });
  }
  return [...merged.values()];
}

function sumRecords(records, range, identities) {
  const superseded = new Set(records.filter(r => identities.has(r.identity)).map(r => r.amendedFrom).filter(Boolean));
  const selected = records.filter(r => identities.has(r.identity) && r.time >= range.start && r.time < range.end && !superseded.has(r.hash));
  return { ai: selected.reduce((n, r) => n + r.ai, 0), nonAi: selected.reduce((n, r) => n + r.total - r.ai, 0),
    total: selected.reduce((n, r) => n + r.total, 0), commits: selected.length };
}

function eventRecord(row) {
  const e = JSON.parse(row.event_json), p = typeof e.params === 'string' ? JSON.parse(e.params) : e.params;
  const record = { hash: p?.commit_hash, amendedFrom: p?.amended_from_commit_hash || '', identity: emailKey(p?.commit_author_email),
    time: p?.commit_timestamp ?? p?.commit_time, order: e.local_time_ms || row.created_at * 1000,
    ai: p?.total_ai_committed_added_lines, total: p?.total_lines_added };
  return recordValid(record) ? record : null;
}

/** 多个工作区文件夹可能指向同一仓库，按仓库根目录只采一次。 */
async function inspectWorkspace(folders, root, run, warnings) {
  const repositories = [], discovered = new Set();
  const bin = findRuntime(root);
  for (const folder of [...new Set(folders)]) {
    try {
      // 先解析根目录，嵌套工作区只查询一次守护进程。
      const canonical = path.resolve((await run('git', ['rev-parse', '--show-toplevel'], { cwd: folder })).trim());
      if (discovered.has(canonical)) continue;
      discovered.add(canonical);
      const repo = await inspectRepository(canonical, { run, root, bin });
      repositories.push(repo);
    } catch { warnings.push(`${path.basename(folder)}：未取得 Git 工作区行数`); }
  }
  return { repositories, bin };
}

/** 仅查询当前工作区，历史提交由范围贡献采集器统一读取。 */
async function readWorkspaceSnapshot(folders, now = new Date()) {
  const warnings = [];
  const { repositories } = await inspectWorkspace(folders, path.join(os.homedir(), '.trae-cn/.git-ai-tob'), runCommand, warnings);
  return { date: dayRange(now).startDate, repositories: repositories.map(repo => repo.display), warnings };
}

/** 每个宿主独立写账本并合并其他宿主，避免多窗口互相覆盖；不保存路径、邮箱或正文。 */
function createGitLineCollector({ storageDirectory, root = path.join(os.homedir(), '.trae-cn/.git-ai-tob'), run = runCommand } = {}) {
  const writer = `${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`;
  let records = [], latest = null;
  async function refresh(folders = [], now = new Date()) {
    const range = dayRange(now), warnings = [], identities = new Set();
    let ledgerFailed = false, eventSources = 0, missingCommits = 0;
    try {
      if (storageDirectory && fs.existsSync(storageDirectory)) {
        for (const entry of fs.readdirSync(storageDirectory).filter(name => name.endsWith('.json'))) {
          try {
            const data = JSON.parse(fs.readFileSync(path.join(storageDirectory, entry), 'utf8'));
            if (data.version !== 1 || !Array.isArray(data.records) || data.records.some(r => !recordValid(r))) throw new Error('损坏');
            records.push(...data.records);
          } catch { ledgerFailed = true; }
        }
      }
    } catch { ledgerFailed = true; }
    if (ledgerFailed) warnings.push('部分已提交账本不可读，保留已确认小计');
    try { const key = emailKey((await run('git', ['config', '--global', '--get', 'user.email'])).trim()); if (key) identities.add(key); } catch { /* 可从项目配置取得身份 */ }
    const { repositories, bin } = await inspectWorkspace(folders, root, run, warnings);
    for (const repo of repositories) if (repo.identity) identities.add(repo.identity);
    try {
      const { DatabaseSync } = require('node:sqlite');
      for (const home of runtimeHomes(root)) {
        const filename = path.join(home, 'internal/datafinder-db');
        if (!fs.existsSync(filename)) continue;
        let db;
        try {
          db = new DatabaseSync(filename, { readOnly: true });
          db.exec('PRAGMA busy_timeout = 1000');
          const rows = db.prepare(`SELECT event_json, created_at FROM datafinder_events WHERE created_at >= ? AND created_at < ?
            AND CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.event') END = 'git_ai_commit_attribution'
            ORDER BY created_at, id`).all(range.start, range.end);
          eventSources++;
          for (const row of rows) {
            try { const record = eventRecord(row); if (!record) throw new Error('无效'); records.push(record); }
            catch { warnings.push('部分 git-ai 提交事件不完整，未计入已确认小计'); }
          }
        } catch { warnings.push('部分 git-ai 提交事件库不可读，保留账本并在下次重试'); }
        finally { db?.close(); }
      }
    } catch { warnings.push('git-ai 本地提交记录不可用'); }
    records = mergeRecords(records);
    // 事件可能已清理，用当前工作区中本人的当日提交及原生 note 补齐，不把无 note 提交算作人工。
    for (const repo of repositories.filter(r => r.hasHead && r.identity)) {
      try {
        const text = await run('git', ['log', '--branches', '--remotes', 'HEAD', `--since-as-filter=@${range.start}`, '--format=%H%x00%ct%x00%ae'], { cwd: repo.repository });
        const known = new Set(records.map(r => r.hash));
        for (const line of text.trim().split('\n').filter(Boolean)) {
          const [commit, stamp, email] = line.split('\0'), time = Number(stamp), identity = emailKey(email);
          if (identity !== repo.identity || time < range.start || time >= range.end || !/^[a-f0-9]{40,64}$/.test(commit) || known.has(commit)) continue;
          try {
            if (!bin) throw new Error('缺少运行时');
            await run('git', ['notes', '--ref=refs/notes/ai-tob', 'list', commit], { cwd: repo.repository });
            const data = JSON.parse(await run(bin, ['stats', commit, '--json'], { cwd: repo.repository,
              env: { GIT_AI_NOTES_REF: 'refs/notes/ai-tob' } }));
            const stats = settledStats(data);
            if (!stats) throw new Error('无归因');
            records.push({ hash: commit, time, identity, order: time * 1000, ai: stats.ai, total: stats.total, amendedFrom: '' });
            known.add(commit);
          } catch { missingCommits++; }
        }
      } catch { warnings.push(`${repo.display.name}：当日个人提交历史不可读`); }
    }
    records = mergeRecords(records).filter(r => r.time >= range.start - 35 * 86400);
    if (missingCommits) warnings.push(`当前工作区 ${missingCommits} 次个人提交缺少 git-ai 归因，仅展示已确认小计`);
    if (!identities.size) warnings.push('未取得个人 Git 邮箱配置，已提交个人归因未确认');
    try {
      if (!storageDirectory) throw new Error('未配置账本目录');
      fs.mkdirSync(storageDirectory, { recursive: true, mode: 0o700 });
      const filename = path.join(storageDirectory, writer), temporary = filename + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, records }), { mode: 0o600 });
      fs.renameSync(temporary, filename);
    } catch { warnings.push('已提交累计账本保存失败，当前小计仍可用，重启后的保留未保证'); }
    const sums = sumRecords(records, range, identities);
    const available = identities.size > 0 && (eventSources > 0 || records.some(r => identities.has(r.identity)));
    latest = { date: range.startDate, repositories: repositories.map(r => r.display),
      committed: { ...(available ? sums : { ai: null, nonAi: null, total: null, commits: null }), missingCommits,
        partial: true, coverage: '本机已观测的个人提交归因；按提交时间归日、提交哈希去重、amend 替换。历史已清理且未被账本记录的提交可能缺失。' },
      warnings: [...new Set(warnings)], currentNote: '当前工作区为已保存文件相对 HEAD 的净新增（含未跟踪、未暂存，不限今天开始的改动）；删除单列。非 AI 包含未归因，不能等同纯人工。',
      pendingNote: '存在 .git-ai-ignore 时，按其规则过滤当前全部待提交改动；含未暂存，部分暂存不能据此作为本次提交精确值。',
      source: 'git-ai status 净归因 + Git diff；提交累计来自本地 datafinder 事件、Git notes 及持久账本，不修改钩子或业务代码' };
    return latest;
  }
  return { refresh, get latest() { return latest; } };
}

module.exports = { readWorkspaceSnapshot, createGitLineCollector, inspectRepository, settledStats, parseNumstat, partition,
  lineCount, eventRecord, mergeRecords, sumRecords, emailKey, recordValid, findRuntime, daemonEnvironment, runCommand, runtimeHomes };
