'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { runCommand, runtimeHomes, findRuntime, emailKey, settledStats, parseNumstat } = require('./git-lines');

const integer = value => Number.isSafeInteger(value) && value >= 0;
const commitHash = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value);
const LIMIT = 50000;
const LOG_FILE_LIMIT = 16 * 1024 * 1024;
const LOG_TOTAL_LIMIT = 64 * 1024 * 1024;
const originPriority = record => record.origin === 'event' ? 2 : record.origin === 'git' ? 0 : 1;

/** 账本只保留提交身份摘要、提交时间和行数；旧版缺失的人工桶按未归因处理。 */
function normalizeRecord(value) {
  if (!value || !commitHash(value.hash) || !/^[a-f0-9]{64}$/.test(value.identity)
    || !integer(value.time) || !integer(value.order) || !integer(value.ai) || !integer(value.total) || value.ai > value.total
    || (value.amendedFrom && (!commitHash(value.amendedFrom) || value.amendedFrom === value.hash))) return null;
  const remainder = value.total - value.ai;
  let human = 0, unknown = remainder;
  if (integer(value.human) && integer(value.unknown) && value.human + value.unknown === remainder) {
    human = value.human; unknown = value.unknown;
  }
  return { hash: value.hash, identity: value.identity, time: value.time, order: value.order,
    ai: value.ai, total: value.total, human, unknown, amendedFrom: value.amendedFrom || '',
    ...(['event', 'git'].includes(value.origin) ? { origin: value.origin } : {}),
    ...(value.conflicted === true ? { conflicted: true } : {}) };
}

function parseEvent(row) {
  const event = JSON.parse(row.event_json);
  const p = typeof event.params === 'string' ? JSON.parse(event.params) : event.params;
  return normalizeRecord({ hash: p?.commit_hash, identity: emailKey(p?.commit_author_email),
    time: p?.commit_timestamp ?? p?.commit_time, order: event.local_time_ms || row.created_at * 1000,
    ai: p?.total_ai_committed_added_lines, total: p?.total_lines_added,
    human: p?.total_human_committed_added_lines, unknown: p?.total_unknown_committed_added_lines,
    amendedFrom: p?.amended_from_commit_hash, origin: 'event' });
}

/** 旧版 Trae 把提交归因写入日志，事件队列清理后仍可恢复；绝不保存日志正文。 */
function readLogEvents(root, warnings, deadline = Infinity) {
  const records = [];
  let sources = 0, incomplete = false, bytes = 0, files = 0;
  try {
    for (const home of runtimeHomes(root)) {
      const directory = path.join(home, 'internal/daemon/logs');
      if (!fs.existsSync(directory)) continue;
      const names = fs.readdirSync(directory).filter(name => /^git-ai-daemon-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort().reverse();
      for (const name of names) {
        if (++files > 256 || records.length >= LIMIT || Date.now() > deadline) throw new Error();
        let fd;
        try {
          fd = fs.openSync(path.join(directory, name), 'r');
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.size > LOG_FILE_LIMIT || bytes + stat.size > LOG_TOTAL_LIMIT) throw new Error();
          bytes += stat.size;
          // 仅读取打开时的长度，活跃日志尚未写完的末行留到下一次刷新。
          const buffer = Buffer.alloc(stat.size);
          let offset = 0;
          while (offset < buffer.length) {
            const count = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
            if (!count) throw new Error();
            offset += count;
          }
          sources++;
          const lines = buffer.toString('utf8').split('\n');
          lines.pop();
          for (const line of lines) {
            if (!line.includes('event [git_ai_commit_attribution]')) continue;
            if (records.length >= LIMIT || Date.now() > deadline) throw new Error();
            try {
              const match = /^([0-9T:.+-]+)\s+.*?event \[git_ai_commit_attribution\] core_payload=(\{.*\})\s*$/.exec(line);
              if (!match) throw new Error();
              // 日志时间是宿主本地时间，仅用于同一提交证据的新旧顺序，归日仍用提交时间。
              const order = Date.parse(match[1]);
              if (!integer(order)) throw new Error();
              const record = parseEvent({ event_json: JSON.stringify({ params: JSON.parse(match[2]), local_time_ms: order }) });
              if (!record) throw new Error();
              records.push(record);
            } catch { incomplete = true; warnings.push('部分历史提交归因日志字段缺失，统计覆盖不完整'); }
          }
        } catch { incomplete = true; warnings.push('部分历史提交归因日志不可读或超过读取上限'); }
        finally { if (fd !== undefined) fs.closeSync(fd); }
      }
    }
  } catch { incomplete = true; warnings.push('历史提交归因日志读取未完成或超过读取上限'); }
  return { records, sources, incomplete };
}

/** 事件入库日与提交日可能不同，因此读取留存归因后按提交时间筛选，并跨范围保留 amend 替代链。 */
function readEvents(root, warnings) {
  const records = [];
  let sources = 0, incomplete = false;
  try {
    const { DatabaseSync } = require('node:sqlite');
    for (const home of runtimeHomes(root)) {
      const filename = path.join(home, 'internal/datafinder-db');
      if (!fs.existsSync(filename)) continue;
      let db;
      try {
        db = new DatabaseSync(filename, { readOnly: true });
        db.exec('PRAGMA busy_timeout = 1000');
        const rows = db.prepare(`SELECT event_json, created_at FROM datafinder_events
          WHERE CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.event') END = 'git_ai_commit_attribution'
          ORDER BY id DESC LIMIT ?`).all(LIMIT + 1);
        sources++;
        if (rows.length > LIMIT) { incomplete = true; warnings.push('本地归因事件超过读取上限，当前只含已读取记录'); }
        for (const row of rows.slice(0, LIMIT)) {
          try {
            const record = parseEvent(row);
            if (!record) throw new Error();
            records.push(record);
          } catch { incomplete = true; warnings.push('部分本地归因事件字段缺失，贡献统计覆盖不完整'); }
        }
      } catch { incomplete = true; warnings.push('部分本地归因事件库读取失败'); }
      finally { db?.close(); }
    }
  } catch { incomplete = true; warnings.push('本地归因事件读取不可用'); }
  return { records, sources, incomplete };
}

function mergeRecords(records) {
  const result = new Map();
  const conflicts = new Set();
  for (const value of records) {
    const next = normalizeRecord(value);
    if (!next) continue;
    if (next.conflicted) conflicts.add(next.hash);
    const previous = result.get(next.hash);
    if (!previous) { result.set(next.hash, next); continue; }
    const priority = originPriority(next) - originPriority(previous);
    if (previous.identity !== next.identity || previous.time !== next.time
      || (priority === 0 && previous.order === next.order && (previous.ai !== next.ai || previous.total !== next.total))) conflicts.add(next.hash);
    // Trae 实际归因事件优先于 Git 重算及旧版无来源账本，避免历史回填被旧估算覆盖。
    if (priority > 0 || (priority === 0 && (next.order > previous.order || (next.order === previous.order && next.unknown < previous.unknown)))) {
      result.set(next.hash, { ...next, amendedFrom: next.amendedFrom || previous.amendedFrom });
    } else if (!previous.amendedFrom && next.amendedFrom) previous.amendedFrom = next.amendedFrom;
  }
  return { records: [...result.values()].map(r => conflicts.has(r.hash) ? { ...r, conflicted: true } : r), conflicts };
}

function summarize(records, identities, range, { incomplete = false, missingCommits = 0, warnings = [], repositoryCount = 0 } = {}) {
  const merged = mergeRecords(records);
  const superseded = new Set(merged.records.filter(r => identities.has(r.identity)).map(r => r.amendedFrom).filter(Boolean));
  const selected = merged.records.filter(r => identities.has(r.identity) && r.time >= range.start && r.time < range.end && !superseded.has(r.hash));
  const conflicting = selected.some(r => merged.conflicts.has(r.hash));
  if (conflicting) { incomplete = true; warnings.push('同一提交的本地归因证据冲突，比例未确认'); }
  const sums = selected.reduce((s, r) => ({ ai: s.ai + r.ai, total: s.total + r.total, human: s.human + r.human, unknown: s.unknown + r.unknown }),
    { ai: 0, total: 0, human: 0, unknown: 0 });
  if (!Object.values(sums).every(integer)) throw new Error('贡献行数超过安全整数范围');
  return { source: 'local', ratePercent: incomplete || sums.total === 0 ? null : sums.ai / sums.total * 100,
    aiCommitLines: sums.ai, totalCommitLines: sums.total, humanLines: sums.human, unknownLines: sums.unknown,
    incomplete, missingCommits, commits: selected.length, repositoryCount,
    warnings: [...new Set(warnings)], coverage: '本机留存 Trae 归因（含历史日志）+ 当前工作区提交补查；按 Git 邮箱和提交时间统计。未归因行计入总新增，未计入 AI 新增。比例仅针对已读取记录，不代表全部提交记录；其他设备及已清理历史可能缺失。' };
}

function createLocalContributionCollector({ storageDirectory, legacyDirectory,
  root = path.join(os.homedir(), '.trae-cn/.git-ai-tob'), run = runCommand } = {}) {
  const writer = `${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`;
  // 只串行化本模块的账本写入；页面用查询代次丢弃旧结果。
  let queue = Promise.resolve(), requested = 0;
  async function collect(range, folders) {
    const deadline = Date.now() + 30000;
    const warnings = [], identities = new Set(), repositories = new Map();
    let incomplete = false, missingCommits = 0, records = [];
    for (const directory of [legacyDirectory, storageDirectory].filter(Boolean)) {
      try {
        if (!fs.existsSync(directory)) continue;
        for (const filename of fs.readdirSync(directory).filter(x => x.endsWith('.json'))) {
          try {
            const fullPath = path.join(directory, filename);
            if (fs.statSync(fullPath).size > 16 * 1024 * 1024) throw new Error();
            const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
            if (![1, 2].includes(data.version) || !Array.isArray(data.records)) throw new Error();
            for (const value of data.records) {
              const record = normalizeRecord(value);
              if (!record) throw new Error();
              records.push(record);
            }
          } catch { incomplete = true; warnings.push('部分本地提交账本不可读'); }
        }
      } catch { incomplete = true; warnings.push('本地提交账本目录不可读'); }
    }
    try {
      const identity = emailKey((await run('git', ['config', '--global', '--get', 'user.email'])).trim());
      if (identity) identities.add(identity);
    } catch { /* 优先使用具体仓库身份，不把其他作者算入个人贡献。 */ }
    for (const folder of [...new Set(folders)]) {
      try {
        const cwd = path.resolve((await run('git', ['rev-parse', '--show-toplevel'], { cwd: folder })).trim());
        if (repositories.has(cwd)) continue;
        const identity = emailKey((await run('git', ['config', '--get', 'user.email'], { cwd })).trim());
        if (!identity) throw new Error();
        identities.add(identity);
        repositories.set(cwd, { cwd, identity });
      } catch {
        // 普通文件夹没有 Git 历史，不要求为其配置身份；已是 Git 仓库而身份缺失则提示。
        try { await run('git', ['rev-parse', '--git-dir'], { cwd: folder }); incomplete = true; warnings.push('部分工作区仓库的个人 Git 邮箱未配置或不可读'); }
        catch { /* 非 Git 工作区仍可使用本机留存归因。 */ }
      }
    }
    if (!identities.size) throw new Error('未取得个人 Git 邮箱，请配置 Git user.email 后刷新');
    const events = readEvents(root, warnings);
    records.push(...events.records); incomplete ||= events.incomplete;
    const logs = readLogEvents(root, warnings, deadline);
    records.push(...logs.records); incomplete ||= logs.incomplete;
    const merged = mergeRecords(records);
    const known = new Map(merged.records.map(r => [r.hash, r]));
    if (merged.conflicts.size) incomplete = true;
    const superseded = new Set(merged.records.filter(r => identities.has(r.identity)).map(r => r.amendedFrom).filter(Boolean));
    const observed = [], seen = new Set();
    const bin = findRuntime(root);
    for (const repo of repositories.values()) {
      try {
        const refs = (await run('git', ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], { cwd: repo.cwd })).trim();
        let head = false;
        try { await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: repo.cwd }); head = true; } catch { /* 新仓库还没有提交。 */ }
        if (!head && !refs) continue;
        const text = await run('git', ['log', '--branches', '--remotes', ...(head ? ['HEAD'] : []),
          `--since-as-filter=@${range.start}`, '--format=%H%x00%ct%x00%ae%x00%P'], { cwd: repo.cwd });
        const lines = text.trim().split('\n').filter(Boolean);
        if (lines.length > LIMIT) throw new Error();
        for (const line of lines) {
          if (Date.now() > deadline) throw new Error();
          const [hash, stamp, email, parents = ''] = line.split('\0'), time = Number(stamp);
          if (!commitHash(hash) || !integer(time)) throw new Error();
          if (time < range.start || time >= range.end || emailKey(email) !== repo.identity || seen.has(hash) || superseded.has(hash)) continue;
          seen.add(hash);
          // 可信事件已提供同一提交的分子分母，不与当前工作区汇总混算。
          const existing = known.get(hash);
          if (existing && existing.identity === repo.identity && existing.time === time) { observed.push(existing); continue; }
          if (existing) { incomplete = true; warnings.push('提交身份或时间与归因记录不一致'); }
          try {
            // 合并提交以第一父提交为基线；不把分支新增在合并时再按多父重复累计。
            const parent = parents.split(' ').filter(Boolean)[0];
            const args = parent ? ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', parent, hash, '--']
              : ['diff-tree', '--root', '--no-commit-id', '-r', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', hash, '--'];
            const files = parseNumstat(await run('git', args, { cwd: repo.cwd }));
            const total = files.reduce((n, f) => n + (f.adds ?? 0), 0);
            let stats = null;
            if (bin && total > 0) {
              try {
                await run('git', ['notes', '--ref=refs/notes/ai-tob', 'list', hash], { cwd: repo.cwd });
                stats = settledStats(JSON.parse(await run(bin, ['stats', hash, '--json'], { cwd: repo.cwd, env: { GIT_AI_NOTES_REF: 'refs/notes/ai-tob' } })));
              } catch { /* 缺失归因时只使用 Git 总新增，所有新增先保留为未归因。 */ }
            }
            if (stats && stats.total !== total) { stats = null; warnings.push('部分提交的 Git 与归因总行数不一致，新增行按未归因展示'); }
            if (total > 0 && !stats) missingCommits++;
            const record = { hash, time, identity: repo.identity, order: time * 1000,
              total, ai: stats?.ai ?? 0, human: stats?.human ?? 0, unknown: stats?.unknown ?? total, amendedFrom: '', origin: 'git' };
            observed.push(record);
            // 未归因的临时回退不写账本，后续刷新仍可补齐原生 note。
            if (stats || total === 0) known.set(hash, record);
          } catch { incomplete = true; missingCommits++; warnings.push('部分个人提交的总新增行数无法读取'); }
        }
      } catch { incomplete = true; warnings.push('部分工作区个人提交历史读取失败或超过读取上限'); }
    }
    const durable = mergeRecords([...known.values()]).records;
    try {
      if (storageDirectory) {
        const data = JSON.stringify({ version: 2, records: durable });
        if (Buffer.byteLength(data) > 16 * 1024 * 1024) throw new Error();
        fs.mkdirSync(storageDirectory, { recursive: true, mode: 0o700 });
        const filename = path.join(storageDirectory, writer), temporary = filename + '.tmp';
        fs.writeFileSync(temporary, data, { mode: 0o600 }); fs.renameSync(temporary, filename);
      }
    } catch { warnings.push('本地贡献账本保存失败，当前结果仍可用，重启保留未保证'); }
    const result = summarize([...durable, ...observed], identities, range,
      { incomplete, missingCommits, warnings, repositoryCount: repositories.size });
    if (!repositories.size && !events.sources && !logs.sources && !durable.some(r => identities.has(r.identity))) {
      throw new Error('没有可读取的个人提交记录，请打开 Git 项目后刷新');
    }
    return result;
  }
  return { query(range, folders = []) {
    const current = ++requested;
    const next = queue.then(() => {
      if (current !== requested) throw new Error('查询已被新的日期范围替代');
      return collect(range, folders);
    });
    queue = next.catch(() => {}); return next;
  } };
}

module.exports = { normalizeRecord, parseEvent, readLogEvents, mergeRecords, summarize, createLocalContributionCollector };
