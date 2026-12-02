'use strict';

/**
 * 只读恢复 Trae 的消息发送来源。
 * 排队必须有相同临时消息的入队、自动出队及启动证据；不使用发送间隔阈值。
 * 缓存只保存会话/消息身份的哈希及分类，不保存日志正文、查询文本或凭据。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

const MAX_LOG_BYTES = 256 * 1024 * 1024;
const MAX_LINE_CHARS = 256 * 1024;
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const STATES = new Set(['direct', 'queued', 'conflict']);

function messageKey(sessionId, messageId) {
  if (typeof sessionId !== 'string' || typeof messageId !== 'string' || !ID.test(sessionId) || !ID.test(messageId)) return null;
  return crypto.createHash('sha256').update(JSON.stringify([sessionId, messageId])).digest('hex');
}

/** 明确的排队证据优先于“完整创建区间未见入队”；身份冲突始终保持未知。 */
function mergeFact(facts, key, state) {
  if (!key || !STATES.has(state)) return;
  const previous = facts.get(key);
  facts.set(key, previous === 'conflict' || state === 'conflict' ? 'conflict'
    : previous === 'queued' || state === 'queued' ? 'queued' : 'direct');
}

function createLogParser() {
  const created = new Map();
  const queued = new Map();
  const processed = new Map();
  const active = new Map();
  const mappedTemps = new Map();
  const tempOwners = new Map();
  const conflictingTemps = new Set();
  const facts = new Map();
  let number = 0;
  let gaps = 0;

  // 入队日志没有会话字段；临时身份跨会话复用时禁止借用另一会话的证据。
  function observeTemp(session, temp) {
    if (!messageKey(session, temp)) return;
    const owner = tempOwners.get(temp);
    if (owner && owner !== session) {
      conflictingTemps.add(temp);
      mergeFact(facts, mappedTemps.get(messageKey(owner, temp)), 'conflict');
    } else tempOwners.set(temp, session);
  }

  function gap() {
    // 遇到无法处理的记录后，不利用跨缺口的状态推断直接发送。
    created.clear(); queued.clear(); processed.clear(); active.clear();
    gaps++;
  }

  function line(text) {
    number++;
    if (text.length > MAX_LINE_CHARS) { gap(); return; }
    // 固定日志前缀，正文中相同的单词不当作来源事件。
    const prefix = /^\d{4}-\d\d-\d\dT[^ ]+ \[info\] \[ai-chat\/v2\] (.*)$/.exec(text);
    if (!prefix) return;
    const body = prefix[1];
    let match;
    if ((match = /^\[ChatSessionService\] queuePendingMessage: message queued locally, messageId: (temp-user-[A-Za-z0-9_-]+)\s*$/.exec(body))) {
      queued.set(match[1], number); return;
    }
    if ((match = /^\[DoneHandler\] Processing next pending message, messageId: (temp-user-[A-Za-z0-9_-]+) remaining: \d+\s*$/.exec(body))) {
      processed.set(match[1], number); return;
    }
    const markers = [
      '[AiChatV2SelectionFlow][core][request] created user message selection snapshot ',
      '[stream-diagnostics][context] startStream entry ',
      '[stream-diagnostics][subscription] subscribeStream entry ',
    ];
    const kind = markers.findIndex(marker => body.startsWith(marker));
    if (kind < 0) return;
    let data;
    try { data = JSON.parse(body.slice(markers[kind].length)); }
    catch { gap(); return; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { gap(); return; }
    if (kind === 0) {
      if (messageKey(data.sessionId, data.userMessageId)) {
        observeTemp(data.sessionId, data.userMessageId);
        created.set(data.userMessageId, { session: data.sessionId, line: number });
      }
      return;
    }
    const session = data.sessionId;
    if (typeof session !== 'string' || !ID.test(session)) return;
    if (kind === 1) {
      observeTemp(session, data.userMessageId);
      // 两次开始之间没有订阅时无法唯一关联，直到下一次订阅结束都保持歧义。
      active.set(session, { temp: data.userMessageId, start: number, ambiguous: active.has(session) });
      return;
    }
    const start = active.get(session);
    active.delete(session);
    const message = data.replyToMessageId;
    const key = messageKey(session, message);
    if (!start || !key) return;
    if (start.ambiguous || data.contextUserMessageId !== message) { mergeFact(facts, key, 'conflict'); return; }
    const temp = start.temp;
    if (typeof temp !== 'string' || !ID.test(temp)) return;
    if (conflictingTemps.has(temp)) { mergeFact(facts, key, 'conflict'); return; }
    const tempKey = messageKey(session, temp);
    const previousKey = mappedTemps.get(tempKey);
    if (previousKey && previousKey !== key) {
      mergeFact(facts, previousKey, 'conflict'); mergeFact(facts, key, 'conflict'); return;
    }
    mappedTemps.set(tempKey, key);
    const enqueued = queued.get(temp);
    const dequeued = processed.get(temp);
    const creation = created.get(temp);
    if (enqueued || dequeued) {
      if (creation?.session === session && creation.line < enqueued && enqueued < dequeued && dequeued < start.start) mergeFact(facts, key, 'queued');
      return;
    }
    // 新会话初始消息启动时已有服务端身份；其他消息必须覆盖创建至订阅区间。
    if (temp === message || (creation?.session === session && creation.line < start.start)) mergeFact(facts, key, 'direct');
  }
  return { line, facts, gap, get gaps() { return gaps; } };
}

/** 仅枚举 Trae 固定的 logs/<启动目录>/windowN/renderer.log，不遍历业务工作区。 */
async function findRendererLogs(root) {
  const files = [];
  let readErrors = 0;
  for (const run of await fs.promises.readdir(root, { withFileTypes: true })) {
    if (!run.isDirectory() || !/^\d{8}T\d{6}$/.test(run.name)) continue;
    const directory = path.join(root, run.name);
    try {
      for (const window of await fs.promises.readdir(directory, { withFileTypes: true })) {
        if (window.isDirectory() && /^window\d+$/.test(window.name)) files.push(path.join(directory, window.name, 'renderer.log'));
      }
    } catch { readErrors++; }
  }
  return { files: files.sort(), readErrors };
}

/**
 * 每个扩展宿主写独立缓存，避免多窗口互相覆盖；重启时合并所有元数据缓存。
 * 只重读发生变化的日志；读取异步执行，不占用扩展宿主的同步数据库查询时间。
 */
function createQueueSource({ logsRoot, cacheDirectory } = {}) {
  const facts = new Map();
  const signatures = new Map();
  const cacheSignatures = new Map();
  const cacheName = `source-${crypto.randomUUID()}.json`;
  let written = '';

  async function refresh() {
    let readErrors = 0;
    let parseGaps = 0;
    if (cacheDirectory) {
      try {
        await fs.promises.mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
        for (const name of await fs.promises.readdir(cacheDirectory)) {
          if (!/^source-[a-f0-9-]+\.json$/.test(name)) continue;
          const file = path.join(cacheDirectory, name);
          // 一个旧缓存损坏不能阻止其他宿主的有效证据恢复。
          try {
            const stat = await fs.promises.stat(file);
            const signature = `${stat.size}:${stat.mtimeMs}`;
            if (cacheSignatures.get(file) === signature) continue;
            if (stat.size > 32 * 1024 * 1024) { readErrors++; continue; }
            const saved = JSON.parse(await fs.promises.readFile(file, 'utf8'));
            if (saved.version !== 1 || !Array.isArray(saved.facts)) { readErrors++; continue; }
            for (const row of saved.facts) {
              if (Array.isArray(row) && /^[a-f0-9]{64}$/.test(row[0]) && STATES.has(row[1])) mergeFact(facts, row[0], row[1]);
            }
            cacheSignatures.set(file, signature);
          } catch { readErrors++; }
        }
      } catch { readErrors++; }
    }
    let files = [];
    try {
      const found = await findRendererLogs(logsRoot);
      files = found.files;
      readErrors += found.readErrors;
    } catch { readErrors++; }
    for (const file of files) {
      try {
        const stat = await fs.promises.stat(file);
        const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
        const previous = signatures.get(file);
        if (previous?.signature === signature) { parseGaps += previous.gaps; continue; }
        if (stat.size > MAX_LOG_BYTES) { readErrors++; continue; }
        if (!stat.size) { signatures.set(file, { signature, gaps: 0 }); continue; }
        // 固定快照尾部，未换行的活动尾记录留到下一次刷新，不处理半截 JSON。
        const parser = createLogParser();
        const stream = fs.createReadStream(file, { end: stat.size - 1 });
        let endedWithNewline = false;
        stream.on('data', chunk => { endedWithNewline = chunk[chunk.length - 1] === 10; });
        const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
        let pending;
        try {
          for await (const line of reader) {
            if (pending !== undefined) parser.line(pending);
            pending = line;
          }
          if (pending !== undefined && endedWithNewline) parser.line(pending);
        } finally { reader.close(); stream.destroy(); }
        for (const [key, state] of parser.facts) mergeFact(facts, key, state);
        parseGaps += parser.gaps;
        signatures.set(file, { signature, gaps: parser.gaps });
      } catch { readErrors++; }
    }
    let cacheError = false;
    if (cacheDirectory) {
      const content = JSON.stringify({ version: 1, facts: [...facts].sort(([a], [b]) => a.localeCompare(b)) });
      if (content !== written) {
        const target = path.join(cacheDirectory, cacheName);
        const temp = `${target}.tmp`;
        try {
          await fs.promises.writeFile(temp, content, { mode: 0o600 });
          await fs.promises.rename(temp, target);
          written = content;
        } catch { cacheError = true; }
      }
    }
    const snapshot = new Map(facts);
    return {
      lookup(sessionId, messageId) { return snapshot.get(messageKey(sessionId, messageId)) || 'unknown'; },
      diagnostics: { readErrors, parseGaps, cacheError },
    };
  }
  return { refresh };
}

module.exports = { messageKey, mergeFact, createLogParser, createQueueSource };
