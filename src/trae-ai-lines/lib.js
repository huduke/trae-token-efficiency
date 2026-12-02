// 基于 bobchen Trae AI Lines 0.2.46（MIT）整合，授权及修改说明见本目录 NOTICE.md。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_BUSY_MS = 1500;
const ATTRIBUTION_QUERY = "SELECT event_json, created_at FROM datafinder_events "
  + "WHERE created_at >= ? "
  + "AND CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.event') END = 'git_ai_commit_attribution' "
  + "ORDER BY created_at, id";

function localDate(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function databaseFiles(root, errors) {
  const homes = [root];
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) homes.push(path.join(root, entry.name));
    }
  } catch (e) {
    if (e.code !== 'ENOENT') errors.push({ file: root, message: e.message });
  }
  const files = [];
  for (const home of homes) {
    const file = path.join(home, 'internal', 'datafinder-db');
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && stat.size) files.push(file);
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') errors.push({ file, message: e.message });
    }
  }
  return files.sort();
}

async function readAttribution(file, appRoot, since) {
  let sqlite;
  if (appRoot) {
    try { sqlite = require(path.join(appRoot, 'node_modules', '@vscode', 'sqlite3')); }
    catch { /* 无宿主绑定时使用内置 SQLite。 */ }
  }
  if (!sqlite) {
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); }
    catch { throw new Error('当前 Trae 环境没有可用的 SQLite 读取组件'); }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = ' + DB_BUSY_MS);
      return db.prepare(ATTRIBUTION_QUERY).all(since);
    } finally { db.close(); }
  }

  const db = await new Promise((resolve, reject) => {
    const connection = new sqlite.Database(file, sqlite.OPEN_READONLY,
      error => error ? reject(error) : resolve(connection));
  });
  try {
    db.configure('busyTimeout', DB_BUSY_MS);
    return await new Promise((resolve, reject) =>
      db.all(ATTRIBUTION_QUERY, since, (error, rows) => error ? reject(error) : resolve(rows)));
  } finally {
    await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
  }
}

class AiLinesCounter {
  constructor({ appRoot, root = path.join(os.homedir(), '.trae-cn', '.git-ai-tob') } = {}) {
    this.appRoot = appRoot;
    this.root = root;
    this.day = localDate();
    this.lastRead = { files: [], errors: [], invalid: 0 };
    this.totals = null;
  }

  async poll() {
    const report = { files: [], errors: [], invalid: 0 };
    const now = new Date();
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
    const rows = [];
    for (const file of databaseFiles(this.root, report.errors)) {
      try {
        for (const row of await readAttribution(file, this.appRoot, since)) rows.push(row);
        report.files.push(file);
      } catch (e) {
        report.errors.push({ file, message: e.message });
      }
    }

    this.day = localDate();
    const commits = new Map();
    const superseded = new Set();
    for (const row of rows) {
      if (localDate(new Date(row.created_at * 1000)) !== this.day) continue;
      let event, payload;
      try {
        event = JSON.parse(row.event_json);
        payload = typeof event.params === 'string' ? JSON.parse(event.params) : event.params;
      } catch { report.invalid++; continue; }

      const { commit_hash: hash, amended_from_commit_hash: old, total_ai_committed_added_lines: ai,
        total_lines_added: total } = payload ?? {};
      if (!hash || typeof hash !== 'string' || !Number.isSafeInteger(ai)
        || !Number.isSafeInteger(total) || ai < 0 || ai > total) {
        report.invalid++;
        continue;
      }
      if (typeof old === 'string' && old && old !== hash) superseded.add(old);
      const order = Number(event.local_time_ms) || row.created_at * 1000;
      if (!commits.has(hash) || order >= commits.get(hash).order) commits.set(hash, { ai, total, order });
    }
    for (const hash of superseded) commits.delete(hash);
    this.totals = report.files.length && !report.errors.length && !report.invalid
      ? { ai: 0, total: 0, commits: commits.size } : null;
    if (this.totals) {
      for (const { ai, total } of commits.values()) {
        this.totals.ai += ai;
        this.totals.total += total;
      }
    }
    this.lastRead = report;
    return report;
  }

  sums() {
    return this.totals;
  }
}

async function gitDiffStat(cwd) {
  const { execFile } = require('child_process');
  const run = (args, dir = cwd) => new Promise(resolve =>
    execFile('git', args, { cwd: dir, timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
      (e, out) => resolve(e ? null : out)));
  const top = await run(['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const root = top.trim();
  const out = await run(['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--numstat', '-z', '--no-relative'], root);
  if (out === null) return null;
  let adds = 0, dels = 0;
  const files = [];
  const records = out.split('\0');
  for (let i = 0; i < records.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(records[i]);
    if (!m) continue;
    let name = m[3];
    if (!name) { i++; name = records[++i]; } // 重命名依次给出旧路径和新路径。
    if (m[1] === '-') continue; // 二进制文件不计行数。
    const n = Number(m[1]);
    adds += n;
    dels += Number(m[2]);
    files.push({ name, adds: n });
  }
  let total = adds;
  const ignoreFile = path.join(root, '.git-ai-ignore');
  if (fs.existsSync(ignoreFile)) {
    const ignored = await run(['ls-files', '--cached', '--ignored', '--full-name',
      `--exclude-from=${ignoreFile}`, '-z'], root);
    if (ignored === null) return null; // 过滤失败时由调用方处理未知状态。
    const paths = new Set(ignored.split('\0'));
    total -= files.filter(f => paths.has(f.name)).reduce((sum, f) => sum + f.adds, 0);
  }
  return { adds, dels, total };
}

function daemonEnv() {
  const root = path.join(os.homedir(), '.trae-cn', '.git-ai-tob');
  const explicitHome = process.env.GIT_AI_DAEMON_HOME;
  let homes;
  if (explicitHome) homes = [explicitHome];
  else {
    try { homes = fs.readdirSync(root).map(id => path.join(root, id)); }
    catch { return null; }
    homes.push(root); // 同时兼容不带租户后缀的 Trae 目录。
  }
  for (const home of homes) {
    let pid;
    try {
      pid = JSON.parse(fs.readFileSync(path.join(home, 'internal', 'daemon', 'daemon.pid.json'), 'utf8')).pid;
    } catch { continue; }
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, 0); }
    catch (e) { if (!e || e.code !== 'EPERM') continue; }
    const digest = require('crypto').createHash('sha256').update(home).digest('hex').slice(0, 16);
    const socket = process.platform === 'win32'
      ? `\\\\.\\pipe\\tob-git-ai-${digest}-control`
      : path.join(os.tmpdir(), `tob-git-ai-d-${digest}`, 'control.sock');
    return {
      GIT_AI_DAEMON_HOME: home,
      GIT_AI_DAEMON_CONTROL_SOCKET: (explicitHome && process.env.GIT_AI_DAEMON_CONTROL_SOCKET) || socket,
      GIT_AI_NOTES_REF: 'refs/notes/ai-tob'
    };
  }
  return null;
}

const uncommittedQueries = new Map();
function uncommitted(cwd) {
  if (!cwd) return Promise.resolve(null);
  const key = path.resolve(cwd);
  if (uncommittedQueries.has(key)) return uncommittedQueries.get(key);
  const pending = readUncommitted(cwd).finally(() => uncommittedQueries.delete(key));
  uncommittedQueries.set(key, pending);
  return pending;
}

async function readUncommitted(cwd) {
  const root = path.join(os.homedir(), '.trae-cn', '.git-ai-tob', 'tob-git-ai-runtime');
  const exe = process.platform === 'win32' ? 'git-ai.exe' : 'git-ai';
  let bin = null;
  try {
    const vs = fs.readdirSync(root)
      .filter(v => /^\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (let i = vs.length - 1; i >= 0 && !bin; i--) {
      const vdir = path.join(root, vs[i]);
      let plats;
      try { plats = fs.readdirSync(vdir); } catch { continue; }
      for (const pl of plats) {
        const p = path.join(vdir, pl, 'host', exe);
        try { fs.accessSync(p, fs.constants.X_OK); bin = p; break; } catch { /* 尝试下一目录。 */ }
      }
    }
  } catch { /* 运行时尚未安装。 */ }
  if (!bin || !cwd) return null;
  const daemon = daemonEnv();
  if (!daemon) return null;
  const { execFile } = require('child_process');
  const env = Object.assign({}, process.env, daemon, { _GITAI_INTERNAL_DISABLE_WRAPPER_DAEMON_AUTOSPAWN: 'true' });
  const out = await new Promise(r =>
    execFile(bin, ['status', '--json'], { cwd, timeout: 15000, maxBuffer: 10 * 1024 * 1024, env }, (e, so) => r(e ? null : so)));
  if (!out) return null;
  try {
    const j = JSON.parse(out);
    const s = j.stats;
    const g = await gitDiffStat(cwd);
    // 字段不全或归因尚未同步时保持未知，不能补零或裁剪成 100%。
    const fields = ['git_diff_added_lines', 'human_additions', 'unknown_additions'];
    if (!fields.every(key => Number.isSafeInteger(s?.[key]) && s[key] >= 0)) return null;
    const attributed = s.git_diff_added_lines;
    const ai = attributed - s.human_additions - s.unknown_additions;
    const total = g ? g.total : attributed;
    if (ai < 0 || ai > total) return null;
    return { total, ai, gitAdds: g ? g.adds : null, gitDels: g ? g.dels : null };
  } catch { return null; }
}

module.exports = { AiLinesCounter, localDate, uncommitted, gitDiffStat };
