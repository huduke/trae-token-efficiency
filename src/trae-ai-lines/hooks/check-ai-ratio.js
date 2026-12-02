#!/usr/bin/env node
// 基于 bobchen Trae AI Lines 0.2.46（MIT）整合，授权及修改说明见本目录 NOTICE.md。
'use strict';
// guard-v38: 共用暂存逐行归因提供只读诊断，保留已确认 AI 比例达标即通过的规则。
// AI-ratio pre-commit hook (installed and managed by the ai-ratio-guard extension).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { TextDecoder } = require('util');
const DEFAULT_RATIO = parseFloat(process.env.AI_RATIO_MIN || '__AI_RATIO__');

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ROWS = 100000;
const MAX_RECORDS = 20000;
const IMPORT_TOTAL_MIN = 10000;
const IMPORT_TOTAL_MAX = 50000;
const IMPORT_AI_MIN = 5000;
const SHA = /^[a-f0-9]{64}$/;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

/** 对外只输出固定原因，不泄漏代码、作者或真实路径。 */
class AttributionError extends Error {}
function unknown(reason) { throw new AttributionError(reason); }
function text(data) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return unknown('文件编码无法可靠解析。'); }
}
function lines(data) {
  const value = text(data);
  if (value.includes('\0')) return unknown('新增文件不是可归因的文本。');
  const result = value.match(/[^\n]*\n|[^\n]+$/g) || [];
  if (result.length > MAX_ROWS) return unknown('文件超过逐行校验容量。');
  return result;
}
function read(file, optional = false) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return unknown('归因文件类型或大小不支持。');
    return fs.readFileSync(file);
  } catch (e) { if (optional && e.code === 'ENOENT') return null; throw e; }
}
function json(data) {
  try { return JSON.parse(text(data)); }
  catch { return unknown('checkpoint 数据不完整或格式无效。'); }
}

/** 保留 Git 传入的 GIT_INDEX_FILE，支持 commit -a/--only 的临时索引。 */
function runner(cwd, env = process.env) {
  const deadline = Date.now() + 30000;
  return async (args, allowed = [0]) => {
    if (Date.now() >= deadline) return unknown('逐行校验超时，请缩小本次提交范围后重试。');
    const result = await new Promise(resolve => execFile('git', args, {
      cwd, encoding: 'buffer', timeout: Math.min(15000, deadline - Date.now()), maxBuffer: MAX_BYTES,
      env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1',
        GIT_TRACE2_EVENT: '0', GIT_TRACE2: '0', GIT_TRACE2_PERF: '0',
        _GITAI_INTERNAL_DISABLE_WRAPPER_DAEMON_AUTOSPAWN: 'true' },
    }, (error, stdout) => resolve({ error, stdout })));
    if (result.error && !allowed.includes(result.error.code)) return unknown('Git 快照读取失败。');
    return result.stdout || Buffer.alloc(0);
  };
}
async function snapshot(git) {
  const [head, index] = await Promise.all([
    git(['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1]),
    git(['ls-files', '--stage', '-z']),
  ]);
  return { head: text(head).trim(), index };
}
function parseIndex(data) {
  const entries = new Map();
  for (const row of text(data).split('\0').filter(Boolean)) {
    const m = /^(\d{6}) ([a-f0-9]+) ([0-3])\t([\s\S]+)$/.exec(row);
    if (!m || !OID.test(m[2]) || m[3] !== '0' || entries.has(m[4])) return unknown('暂存区存在冲突或无法识别的条目。');
    entries.set(m[4], { mode: m[1], oid: m[2] });
  }
  return entries;
}
const DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color',
  '--diff-algorithm=myers', '--no-indent-heuristic'];

/** 只解析 hunk 坐标，文件名使用 NUL 格式单独读取，不解析带引号的 diff 路径。 */
function hunks(data) {
  const result = [];
  for (const row of text(data).split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (!m) continue;
    const oldCount = Number(m[2] ?? 1), count = Number(m[4] ?? 1);
    result.push({ oldStart: Number(m[1]) - (oldCount ? 1 : 0), oldCount,
      start: Number(m[3]) - (count ? 1 : 0), count });
  }
  return result;
}

/** 部分暂存只接受唯一的顺序嵌入；重复行的多种位置选择保持未知。 */
function uniqueEmbedding(selected, source) {
  const first = [], last = [];
  let j = 0;
  for (const value of selected) {
    while (j < source.length && source[j] !== value) j++;
    if (j === source.length) return selected.map(() => -1);
    first.push(j++);
  }
  j = source.length - 1;
  for (let i = selected.length - 1; i >= 0; i--) {
    while (j >= 0 && source[j] !== selected[i]) j--;
    last[i] = j--;
  }
  return first.map((value, i) => value === last[i] ? value : -1);
}

/** 只接受已核对的原生格式，不能凭 s_ 前缀或记录 kind 推断整文件为 AI。 */
function readEvidence(logDir) {
  const initialRaw = read(path.join(logDir, 'INITIAL'), true);
  const recordsRaw = read(path.join(logDir, 'checkpoints.jsonl'), true);
  const initial = initialRaw ? json(initialRaw) : {};
  const rows = recordsRaw ? text(recordsRaw).split('\n').filter(Boolean) : [];
  if (rows.length > MAX_RECORDS) return unknown('checkpoint 历史超过校验容量。');
  const records = rows.map(row => json(Buffer.from(row)));
  const authors = new Map(), files = new Map(), blobs = new Map();
  const putAuthor = (id, kind) => {
    if (typeof id !== 'string' || !id) return;
    authors.set(id, authors.has(id) && authors.get(id) !== kind ? 'unknown' : kind);
  };
  const agentHash = agent => {
    if (!agent || typeof agent.id !== 'string' || typeof agent.tool !== 'string' || !agent.id || !agent.tool) return null;
    return sha256(`${agent.tool}:${agent.id}`);
  };
  for (const [id, record] of Object.entries(initial.prompts || {})) {
    const hash = agentHash(record.agent_id);
    if (hash && id === hash.slice(0, 16)) putAuthor(id, 'ai');
  }
  for (const [id, record] of Object.entries(initial.sessions || {})) {
    const hash = agentHash(record.agent_id);
    if (hash && id === `s_${hash.slice(0, 14)}`) putAuthor(id, 'ai');
  }
  for (const [id, record] of Object.entries(initial.humans || {})) {
    if (typeof record.author === 'string' && id === `h_${sha256(record.author).slice(0, 14)}`) putAuthor(id, 'human');
  }
  const add = entry => {
    if (!entry || typeof entry.file !== 'string' || !entry.file || !SHA.test(entry.blob_sha) || !Array.isArray(entry.line_attributions)) {
      return unknown('checkpoint 文件快照字段不完整。');
    }
    const versions = files.get(entry.file) || [];
    versions.push(entry); files.set(entry.file, versions);
  };
  for (const [file, ranges] of Object.entries(initial.files || {})) {
    if (initial.file_blobs?.[file]) add({ file, blob_sha: initial.file_blobs[file], line_attributions: ranges });
  }
  for (const record of records) {
    if (record.api_version !== 'checkpoint/1.0.0' || record.git_ai_version !== '1.6.2'
      || !['AiAgent', 'AiTab', 'Human', 'KnownHuman'].includes(record.kind) || !Array.isArray(record.entries)
      || record.aggregate_only) return unknown('checkpoint 版本或模式尚不支持逐行校验。');
    if (record.kind === 'AiAgent' || record.kind === 'AiTab') {
      const hash = agentHash(record.agent_id);
      if (hash) {
        putAuthor(hash.slice(0, 16), 'ai');
        if (/^t_[a-f0-9]{14}$/.test(record.trace_id)) putAuthor(`s_${hash.slice(0, 14)}::${record.trace_id}`, 'ai');
      }
    }
    if (record.kind === 'KnownHuman' && typeof record.author === 'string') putAuthor(`h_${sha256(record.author).slice(0, 14)}`, 'human');
    for (const entry of record.entries) add(entry);
  }
  const version = entry => {
    let content = blobs.get(entry.blob_sha);
    if (!content) {
      const raw = read(path.join(logDir, 'blobs', entry.blob_sha));
      if (sha256(raw) !== entry.blob_sha) return unknown('checkpoint 快照校验不一致。');
      content = { raw, rows: lines(raw) }; blobs.set(entry.blob_sha, content);
    }
    const labels = Array(content.rows.length).fill('unknown');
    const reasons = Array(content.rows.length).fill('missing_line_source');
    const covered = new Set();
    for (const range of entry.line_attributions) {
      const { start_line: start, end_line: end, author_id: id } = range;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || start > end || end > labels.length || typeof id !== 'string') {
        return unknown('checkpoint 行范围无效。');
      }
      const session = /^s_[a-f0-9]{14}(?:::t_[a-f0-9]{14})?$/.test(id) ? id.split('::')[0] : '';
      const kind = authors.get(id) || authors.get(session) || 'unknown';
      for (let i = start - 1; i < end; i++) {
        reasons[i] = covered.has(i) && labels[i] !== kind ? 'source_conflict' : kind === 'unknown' ? 'unknown_identity' : null;
        labels[i] = covered.has(i) && labels[i] !== kind ? 'unknown' : kind;
        covered.add(i);
      }
    }
    return { ...content, labels, reasons };
  };
  const stable = () => {
    const same = (a, b) => a === null ? b === null : b !== null && a.equals(b);
    if (!same(initialRaw, read(path.join(logDir, 'INITIAL'), true)) || !same(recordsRaw, read(path.join(logDir, 'checkpoints.jsonl'), true))) return false;
    return [...blobs].every(([hash]) => sha256(read(path.join(logDir, 'blobs', hash))) === hash);
  };
  return { files, version, stable };
}

/** 整文件精确匹配历史版本；同内容出现不同来源时保留冲突，不能挑选更高的占比。 */
async function classify({ staged, base, added, versions, evidence, diff, reasons = [] }) {
  const stagedRows = lines(staged), hash = sha256(staged);
  const exact = versions.filter(entry => entry.blob_sha === hash);
  const labels = Array(stagedRows.length).fill('unknown');
  for (let i = 0; i < labels.length; i++) reasons[i] = versions.length ? 'baseline_mismatch' : 'missing_snapshot';
  if (exact.length) {
    // 流式合并同内容版本，避免长历史重复分配所有版本的逐行数组。
    for (let n = 0; n < exact.length; n++) {
      const version = evidence.version(exact[n]), candidate = version.labels;
      for (const hunk of added) for (let i = hunk.start; i < hunk.start + hunk.count; i++) {
        if (n === 0) reasons[i] = version.reasons[i];
        else if (labels[i] !== candidate[i]) reasons[i] = labels[i] !== 'unknown' && candidate[i] !== 'unknown'
          ? 'history_source_conflict' : reasons[i] === 'history_source_conflict' ? reasons[i] : 'history_incomplete';
        labels[i] = n === 0 || labels[i] === candidate[i] ? candidate[i] : 'unknown';
      }
    }
    return labels;
  }
  if (!versions.length) return labels;
  // 组合版本必须能映射到最新快照，不能从旧历史捡回已被人工覆盖的行。
  // 同时检查可对应的历史：若历史人工行后来被 AI 写成相同内容，也不能倒灌来源。
  if (versions.length > 256) return unknown('部分暂存的文件历史过长，无法在提交前可靠核对。');
  const changesByHash = new Map();
  for (let n = versions.length - 1; n >= 0; n--) {
    const current = evidence.version(versions[n]);
    let changes = changesByHash.get(versions[n].blob_sha);
    if (!changes) { changes = await diff(base, current.raw); changesByHash.set(versions[n].blob_sha, changes); }
    for (const hunk of added) {
      const candidates = changes.filter(change => change.oldStart === hunk.oldStart && change.oldCount === hunk.oldCount);
      if (candidates.length !== 1) continue;
      const change = candidates[0];
      if (n !== versions.length - 1) {
        const historical = new Map();
        for (let i = change.start; i < change.start + change.count; i++) {
          const kinds = historical.get(current.rows[i]) || new Set();
          kinds.add(current.labels[i]); historical.set(current.rows[i], kinds);
        }
        for (let i = hunk.start; i < hunk.start + hunk.count; i++) {
          const different = [...(historical.get(stagedRows[i]) || [])].filter(kind => kind !== labels[i]);
          if (different.length) {
            if (labels[i] !== 'unknown') reasons[i] = different.some(kind => kind !== 'unknown') ? 'history_source_conflict' : 'history_incomplete';
            labels[i] = 'unknown';
          }
        }
        continue;
      }
      const mapping = uniqueEmbedding(stagedRows.slice(hunk.start, hunk.start + hunk.count), current.rows.slice(change.start, change.start + change.count));
      mapping.forEach((source, i) => {
        if (source < 0) { reasons[hunk.start + i] = 'mapping_not_unique'; return; }
        const label = current.labels[change.start + source], target = hunk.start + i;
        labels[target] = label;
        reasons[target] = current.reasons[change.start + source];
      });
    }
  }
  return labels;
}

async function checkCommit({ cwd = process.env.GIT_AI_CWD || process.cwd(), env = process.env,
  log = value => console.log(value), onBeforeVerify, diagnostic = false, onReport, minimumPercent } = {}) {
  const git = runner(cwd, env);
  const common = path.resolve(cwd, text(await git(['rev-parse', '--git-common-dir'])).trim());
  const settingsRaw = read(path.join(common, 'ai-ratio-guard.json'), true);
  const settings = settingsRaw ? json(settingsRaw) : {};
  if (!diagnostic && (env.AI_RATIO_OFF || !settings.enabled)) { log('[ai-ratio] disabled, skip'); return 0; }
  const fallback = Number.isFinite(DEFAULT_RATIO) ? DEFAULT_RATIO : 0.8;
  const minimum = diagnostic && minimumPercent !== undefined ? minimumPercent / 100
    : env.AI_RATIO_MIN ? Number(env.AI_RATIO_MIN) : Number.isFinite(settings.threshold) ? settings.threshold / 100 : fallback;
  if (!Number.isFinite(minimum) || minimum < 0.5 || minimum > 1) return unknown('阈值配置无效。');
  const before = await snapshot(git), index = parseIndex(before.index);
  if (before.head && !OID.test(before.head)) return unknown('HEAD 无法识别。');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ratio-check-'));
  fs.chmodSync(temp, 0o700);
  try {
    const write = (name, bytes) => { const file = path.join(temp, name); fs.writeFileSync(file, bytes, { mode: 0o600 }); return file; };
    const diff = async (base, target) => hunks(await git(['diff', '--no-index', ...DIFF_FLAGS, '--unified=0', '--', write('base', base), write('target', target)], [0, 1]));
    // 忽略策略同样读取索引版本，未暂存的规则修改不能改变本次校验。
    const policy = index.get('.git-ai-ignore');
    let ignored = new Set();
    if (policy) {
      if (!/^100(644|755)$/.test(policy.mode)) return unknown('暂存忽略规则不是普通文件。');
      const file = write('ignore', await git(['cat-file', 'blob', policy.oid]));
      ignored = new Set(text(await git(['ls-files', '--cached', '--ignored', '--full-name', `--exclude-from=${file}`, '-z'])).split('\0').filter(Boolean));
    }
    const numstat = await git(['diff', '--cached', ...DIFF_FLAGS, '--numstat', '-z', '--']);
    let rawTotal = 0, ignoredAdds = 0;
    const files = [];
    for (const row of text(numstat).split('\0').filter(Boolean)) {
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
      if (!m) return unknown('暂存新增行数无法识别。');
      if (m[1] === '-') continue;
      const count = Number(m[1]);
      if (!Number.isSafeInteger(count) || count > MAX_ROWS) return unknown('暂存行数超过校验容量。');
      rawTotal += count;
      if (ignored.has(m[3])) ignoredAdds += count;
      else if (count) files.push({ file: m[3], count });
    }
    const total = rawTotal - ignoredAdds;
    let ai = 0, human = 0, unresolved = 0, evidence;
    const fileReports = [];
    let detailRows = 0, omittedLines = 0, omittedFiles = 0;
    if (total) {
      const gitDir = path.resolve(cwd, text(await git(['rev-parse', '--absolute-git-dir'])).trim());
      // 已用原生运行时核对：首次提交使用 initial，关联 worktree 按 Git 管理目录名隔离。
      const relative = path.relative(common, gitDir).split(path.sep);
      let storage = path.join(common, 'trae-ai-tob');
      if (gitDir !== common) {
        if (relative.length !== 2 || relative[0] !== 'worktrees' || !relative[1]) return unknown('Git worktree 归因目录尚不支持。');
        storage = path.join(storage, 'worktrees', relative[1]);
      }
      evidence = readEvidence(path.join(storage, 'working_logs', before.head || 'initial'));
      for (const { file, count } of files) {
        const entry = index.get(file);
        if (!entry || !/^100(644|755)$/.test(entry.mode)) return unknown('暂存新增包含不支持逐行归因的文件类型。');
        const staged = await git(['cat-file', 'blob', entry.oid]);
        const added = hunks(await git(['diff', '--cached', ...DIFF_FLAGS, '--unified=0', '--', file]));
        const rows = lines(staged);
        if (added.reduce((n, h) => n + h.count, 0) !== count || added.some(h => h.start < 0 || h.start + h.count > rows.length)) return unknown('暂存行范围与新增统计不一致。');
        // 从 HEAD 对象读取基线，不能用当前工作文件替代。
        const tree = before.head ? text(await git(['ls-tree', '-z', before.head, '--', file])) : '';
        const oid = /^\d{6} blob ([a-f0-9]+)\t/.exec(tree)?.[1];
        const base = oid ? await git(['cat-file', 'blob', oid]) : Buffer.alloc(0);
        const reasons = [];
        const labels = await classify({ staged, base, added, versions: evidence.files.get(file) || [], evidence, diff, reasons });
        const report = { file, total: count, ai: 0, human: 0, unresolved: 0, ranges: [] };
        for (const h of added) for (let i = h.start; i < h.start + h.count; i++) {
          if (labels[i] === 'ai') ai++; else if (labels[i] === 'human') human++; else unresolved++;
          if (diagnostic) {
            const kind = labels[i] === 'ai' ? 'ai' : labels[i] === 'human' ? 'human' : 'unresolved';
            report[kind]++;
            if (kind === 'unresolved') {
              const last = report.ranges.at(-1), reason = reasons[i];
              if (last && last.end === i && last.reason === reason) last.end = i + 1;
              else if (detailRows < 1000 && fileReports.length < 1000) { report.ranges.push({ start: i + 1, end: i + 1, reason }); detailRows++; }
              else omittedLines++;
            }
          }
        }
        if (diagnostic) { if (fileReports.length < 1000) fileReports.push(report); else omittedFiles++; }
      }
    }
    if (onBeforeVerify) await onBeforeVerify();
    const after = await snapshot(git);
    const settingsAfter = read(path.join(common, 'ai-ratio-guard.json'), true);
    if (before.head !== after.head || !before.index.equals(after.index)
      || (settingsRaw ? !settingsAfter || !settingsRaw.equals(settingsAfter) : settingsAfter !== null)
      || (evidence && !evidence.stable())) return unknown('校验期间暂存区、归因记录或设置发生变化，请重试。');
    // 完成稳定性复核后才交付明细，避免展示校验失败前的部分结果。
    if (diagnostic && onReport) onReport({ total, ai, human, unresolved, rawTotal, ignoredAdds, minimumPercent: minimum * 100,
      files: fileReports, omittedLines, omittedFiles, checkedAt: Date.now(),
      result: total && ai / total < minimum ? 'below_threshold'
        : settings.importOn && rawTotal > IMPORT_TOTAL_MIN && rawTotal < IMPORT_TOTAL_MAX && ai < IMPORT_AI_MIN ? 'import_blocked' : 'passed' });
    if (total) {
      log(`[ai-ratio] 本次暂存：已确认 AI 新增 ${ai} / ${total} 行，AI 占比 ${(ai / total * 100).toFixed(1)}%，最低阈值 ${(minimum * 100).toFixed(0)}%（人工 ${human} 行、未确认 ${unresolved} 行；原始 ${rawTotal} 行，忽略 ${ignoredAdds} 行）`);
      // 未确认行保留在分母，不补成人工或 AI；使用未舍入比例，恰好达到阈值通过。
      if (ai / total < minimum) {
        log(`[ai-ratio] BLOCKED: 本次提交已确认 AI 占比低于 ${minimum * 100}% 阈值。${unresolved ? '未确认行仅计入总新增，请补齐归因或调整提交内容后重试。' : ''}`);
        return 1;
      }
    } else log('[ai-ratio] 本次提交没有纳入统计的新增文本行，无需检查新增行占比。');
    if (settings.importOn && rawTotal > IMPORT_TOTAL_MIN && rawTotal < IMPORT_TOTAL_MAX && ai < IMPORT_AI_MIN) {
      log(`[ai-ratio] BLOCKED: bulk commit ${rawTotal} lines with only ${ai} AI lines (import guard)`); return 1;
    }
    return 0;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

if (require.main === module) {
  if (process.argv[2] !== '--reference-transaction') checkCommit().then(code => { process.exitCode = code; }).catch(error => {
    const reason = error instanceof AttributionError ? error.message : '本地 Git 或 checkpoint 数据读取失败。';
    console.error(`[ai-ratio] BLOCKED: 本次提交 AI 占比无法确认：${reason}`);
    process.exitCode = 1;
  });
}
/** 只读分析即使校验关闭也可运行；不安装钩子，不执行提交，不返回任意错误正文。 */
async function inspectCommit(options = {}) {
  let report;
  try {
    await checkCommit({ ...options, diagnostic: true, log: () => {}, onReport: value => { report = value; } });
    return { kind: 'ready', ...report };
  } catch (error) {
    return { kind: 'error', message: error instanceof AttributionError ? error.message : '本地 Git 或 checkpoint 数据读取失败。' };
  }
}
module.exports = { checkCommit, inspectCommit, readEvidence, classify, uniqueEmbedding, hunks, lines, sha256 };
