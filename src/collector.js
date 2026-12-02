'use strict';

/**
 * 只读采集层：从已解密的 Trae 数据库副本提取指定本地日期范围的指标。
 *
 * 设计要点：
 * - 不修改原始数据库；解密在临时副本上进行
 * - 用 node:sqlite（Node 22+）或外部 sqlite3；通过 db 参数注入便于测试
 * - 未知字段保持 unknown，不补零
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDatabaseSnapshot } = require('./database-snapshot');
const { collectAiLines } = require('./ai-lines');
const { DEFAULT_EXCLUDED_AGENT_NAMES, normalizeExcludedAgentNames, formatExcludedAgentNames } = require('./agent-filter');

const PAGE_SIZE = 4096;
const IV_OFFSET = 4016;

/** 内置 Agent 名称，不计入数字Agent交互。 */
const BUILTIN_AGENTS = new Set(['Builder', 'SOLO Agent', 'Trae Inline Chat', 'Agent']);
/** 不纳入Agent交互和 Token 统计的专用离线Agent。 */
const EXCLUDED_AGENT_NAMES = normalizeExcludedAgentNames();

/** 本地日期格式化，避免用 ISO 字符串导致时区跨日。 */
function formatLocalDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 从两个本地自然日构造左闭右开范围；endDate 是包含在范围内的最后一天。 */
function localDateRange(startDate, endDate, label) {
  const start = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  const end = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() + 1);
  const rangeDays = Math.round((Date.UTC(endDate.getFullYear(), endDate.getMonth(), endDate.getDate())
    - Date.UTC(startDate.getFullYear(), startDate.getMonth(), startDate.getDate())) / (24 * 60 * 60 * 1000)) + 1;
  return {
    start: Math.floor(start.getTime() / 1000),
    end: Math.floor(end.getTime() / 1000),
    startDate: formatLocalDate(start),
    endDate: formatLocalDate(new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1)),
    rangeDays,
    label: label || formatLocalDate(start),
  };
}

/** 计算本地当天的起止 Unix 秒。 */
function dayRange(date = new Date()) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return localDateRange(start, start, formatLocalDate(start));
}

/** 解析 YYYY-MM-DD，非法日期返回 null。 */
function parseLocalDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

/** 返回明细页支持的范围；自定义日期按起止日期闭区间统计。 */
function rangeForSelection(selection = 'today', now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (selection && typeof selection === 'object' && selection.kind === 'custom') {
    const start = parseLocalDate(selection.start);
    const end = parseLocalDate(selection.end);
    if (!start || !end || start > end) throw new Error('自定义日期范围无效，请检查起止日期');
    return localDateRange(start, end, `${formatLocalDate(start)} 至 ${formatLocalDate(end)}`);
  }

  switch (selection) {
    case '7': {
      const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
      return localDateRange(start, today, `${formatLocalDate(start)} 至 ${formatLocalDate(today)}（近7日）`);
    }
    case '30': {
      const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29);
      return localDateRange(start, today, `${formatLocalDate(start)} 至 ${formatLocalDate(today)}（近30日）`);
    }
    case 'month': {
      const start = new Date(today.getFullYear(), today.getMonth(), 1);
      return localDateRange(start, today, `${formatLocalDate(start)} 至 ${formatLocalDate(today)}（当月）`);
    }
    case 'today':
    default:
      return dayRange(today);
  }
}

/**
 * 逐页解密 Trae 的 SQLCipher 变体数据库到目标路径。
 * 页 1 前 16 字节为 salt，解密后替换为 SQLite 文件头。
 */
function decryptDatabase(srcPath, dstPath, keyHex) {
  if (!/^[a-f0-9]{64}$/i.test(keyHex || '')) throw new Error('当前数据源已加密，请配置自己的数据库密钥或选择可读的 SQLite 快照。');
  const key = Buffer.from(keyHex, 'hex');
  const src = fs.openSync(srcPath, 'r');
  let dst;
  try {
    dst = fs.openSync(dstPath, 'w', 0o600);
    const total = fs.fstatSync(src).size;
    const pages = Math.floor(total / PAGE_SIZE);
    const page = Buffer.allocUnsafe(PAGE_SIZE);

    for (let n = 0; n < pages; n++) {
      const read = fs.readSync(src, page, 0, PAGE_SIZE, n * PAGE_SIZE);
      if (read < PAGE_SIZE) throw new Error('数据库快照页读取不完整，未进行统计');
      const iv = page.subarray(IV_OFFSET, IV_OFFSET + 16);
      // Trae 的页是原始 CBC 块，无 PKCS#7 padding，必须禁用自动 padding。
      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
      decipher.setAutoPadding(false);
      const cipherText = n === 0 ? page.subarray(16, IV_OFFSET) : page.subarray(0, IV_OFFSET);
      const plain = decipher.update(cipherText);
      decipher.final();

      const out = Buffer.alloc(PAGE_SIZE);
      if (n === 0) {
        Buffer.from('SQLite format 3\0', 'binary').copy(out, 0);
        plain.copy(out, 16);
      } else {
        plain.copy(out, 0);
      }
      // reserve=80（iv 16 + hmac 64）在明文侧补零，与项目脚本一致
      fs.writeSync(dst, out);
    }
  } finally {
    fs.closeSync(src);
    if (dst !== undefined) fs.closeSync(dst);
  }
  return dstPath;
}

/** 在私有临时目录取得包含已提交 WAL 的快照，解密后查询，结束时清理所有副本。 */
function withDecryptedDb(srcPath, fn, keyHex) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-tea-'));
  const dst = path.join(dir, 'decrypted.db');
  try {
    const encrypted = path.join(dir, 'snapshot.encrypted.db');
    const snapshot = createDatabaseSnapshot(srcPath, encrypted, PAGE_SIZE);
    const header = Buffer.alloc(16);
    const fd = fs.openSync(encrypted, 'r');
    try { fs.readSync(fd, header, 0, header.length, 0); } finally { fs.closeSync(fd); }
    if (header.toString('binary') === 'SQLite format 3\0') return fn(encrypted, snapshot);
    decryptDatabase(encrypted, dst, keyHex);
    return fn(dst, snapshot);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 解析 extra_info JSON，兼容字符串与对象。 */
function parseExtra(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

/** 安全取非负整数；缺失或非法返回 null。 */
function nonNegativeInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && Number.isInteger(n) ? n : null;
}

/**
 * 只投影模型身份和毫秒开始时间，不把 context 中的正文、API Key 或地址读入统计结果。
 * 用量优先取 task 关联的轮次；仅没有该轮次时才使用历史回退，避免混用两个轮次的字段。
 */
function modelSwitchProjection(context) {
  const json = `(CASE WHEN json_valid(${context}) THEN ${context} ELSE '{}' END)`;
  // json_extract 会将布尔值转成 0/1；先检查类型，不能把 true 当成有效时间或模型来源。
  const field = (location, types) => `CASE WHEN json_type(${json}, '$.${location}') IN (${types.map(type => `'${type}'`).join(',')}) THEN json_extract(${json}, '$.${location}') END`;
  const fields = [
    ['initial', 'turn_record.user_message_context.model_info'],
    ['current', 'persist_user_message_context.model_info'],
  ];
  return fields.flatMap(([prefix, location]) => ['config_source', 'provider', 'config_name', 'custom_model_uniq_id']
    .map(name => `${field(`${location}.${name}`, ['provider', 'config_name'].includes(name) ? ['text'] : ['text', 'integer'])} AS ${prefix}_${name}`))
    .concat([
      `${field('turn_record.chat_start_time', ['text', 'integer'])} AS initial_start`,
      `${field('chat_start_time', ['text', 'integer'])} AS current_start`,
    ]).join(',\n      ');
}

/**
 * 统一口径：同一轮模型身份明确变化，且执行开始时间晚于初始开始时间，排除整轮。
 * 不依赖日期、Agent名称、个人模型或取消状态。缺字段、非法时间和冲突一律保留为未知。
 */
function modelSwitchState(row) {
  const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
  // JSON 可能把配置 ID 写成数字；只接受安全整数，避免精度损失制造不同身份。
  const id = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : text(value);
  const integer = value => (typeof value === 'number' || typeof value === 'string' && value.trim())
    && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
  const identity = prefix => ({
    source: integer(row[`${prefix}_config_source`]),
    provider: text(row[`${prefix}_provider`]),
    id: id(row[`${prefix}_custom_model_uniq_id`]),
    name: text(row[`${prefix}_config_name`]),
  });
  const initial = identity('initial');
  const current = identity('current');
  if (![1, 2, 3].includes(initial.source) || ![1, 2, 3].includes(current.source)
    || !initial.provider || !current.provider) return 'unknown';
  let changed = initial.source !== current.source || initial.provider !== current.provider;
  if (!changed) {
    // 稳定配置 ID 优先于名称，避免显示名或前缀变化误判模型切换。
    if (initial.id && current.id) changed = initial.id !== current.id;
    else if (initial.name && current.name) changed = initial.name !== current.name;
    else return 'unknown';
  }
  if (!changed) return 'keep';
  const initialStart = integer(row.initial_start);
  const currentStart = integer(row.current_start);
  if (!initialStart || !currentStart || currentStart < initialStart) return 'unknown';
  return currentStart > initialStart ? 'exclude' : 'keep';
}

/** 交互与用量按同一轮身份共享判定；缺少轮次身份时交给调用方保留。 */
function modelSwitchTurnKey(row) {
  const present = value => value !== null && value !== undefined && String(value).trim();
  if (!present(row.session_id) || !present(row.agent_name)) return null;
  const turn = present(row.turn_id) ? `turn:${row.turn_id}`
    : present(row.reply_to_message_id) ? `reply:${row.reply_to_message_id}` : null;
  return turn ? JSON.stringify([row.session_id, row.agent_name, turn]) : null;
}

/** 同轮重复记录只要投影证据或消息身份冲突，就统一保留交互与其全部用量。 */
function modelSwitchLookup(rows) {
  const groups = new Map();
  const fields = ['reply_to_message_id', 'initial_start', 'current_start',
    ...['initial', 'current'].flatMap(prefix => ['config_source', 'provider', 'config_name', 'custom_model_uniq_id']
      .map(field => `${prefix}_${field}`))];
  for (const row of rows) {
    const key = modelSwitchTurnKey(row);
    if (!key) continue;
    const signature = JSON.stringify(fields.map(field => row[field] ?? null));
    const group = groups.get(key);
    if (!group) groups.set(key, { signature, state: modelSwitchState(row) });
    else if (group.signature !== signature) group.state = 'unknown';
  }
  return row => groups.get(modelSwitchTurnKey(row))?.state || 'unknown';
}

/**
 * 从数据库提取指定范围的全部指标。
 * @param db 具有 prepare(sql).all(...args) 接口的 SQLite 连接（node:sqlite DatabaseSync 兼容）
 * @param range {start,end} Unix 秒
 */
function collect(db, range, queueSource, options = {}) {
  const excludedAgents = normalizeExcludedAgentNames(options.excludedAgentNames);
  const result = {
    date: range.label || formatLocalDate(new Date(range.start * 1000)),
    startDate: range.startDate || formatLocalDate(new Date(range.start * 1000)),
    endDate: range.endDate || formatLocalDate(new Date((range.end - 1) * 1000)),
    rangeDays: range.rangeDays || 1,
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    aiLines: null,
    agentInteractions: null,
    llmCalls: 0,
    missing: [],
    sources: {},
    queueFilter: { excludedTurns: 0, unknownTurns: 0, excludedUsageRows: 0, unknownUsageRows: 0 },
    modelSwitchFilter: { excludedTurns: 0, unknownTurns: 0, excludedUsageRows: 0, unknownUsageRows: 0 },
  };
  // 次数和用量必须查询同一份来源快照，避免刷新过程中只过滤其中一项。
  const sourceOf = row => queueSource?.lookup(row.session_id, row.reply_to_message_id) || 'unknown';

  // ---- Token：server_history_info.extra_info 的 exact_* 字段 ----
  // 同时采集两种输入口径：
  //   exact_prompt_tokens_v1 = 每次请求的完整 prompt（含上下文，重复计入）
  //   item_token_usage      = 本次实际计费增量（去重后更接近成本）
  const joinedUsageRows = db.prepare(`
    SELECT s.history_id, s.extra_info, s.item_token_usage,
      COALESCE(t.session_id, legacy.session_id, s.session_id) AS session_id,
      COALESCE(t.reply_to_message_id, legacy.reply_to_message_id) AS reply_to_message_id,
      COALESCE(t.agent_name, legacy.agent_name) AS agent_name,
      COALESCE(t.turn_id, legacy.turn_id) AS turn_id,
      ${modelSwitchProjection('CASE WHEN t.id IS NOT NULL THEN t.context ELSE legacy.context END')}
    FROM server_history_info s
    LEFT JOIN task k ON k.server_task_id = s.task_id
    LEFT JOIN chat_turn t ON t.response_message_id = k.message_id AND t.session_id = k.session_id
    LEFT JOIN history_v2 h ON h.history_v2_id = s.client_history_id AND t.id IS NULL
    LEFT JOIN chat_turn legacy ON legacy.response_message_id = h.message_id AND legacy.session_id = h.session_id
    WHERE s.source = 'llm_default'
      AND s.agent_type LIKE 'custom%'
      AND s.created_at >= ? AND s.created_at < ?
  `).all(range.start, range.end);

  // 先读取范围内轮次，再统一解析两条路径的证据；跨日用量仍可使用 JOIN 到的原轮次。
  const turnRows = db.prepare(`
    SELECT session_id, agent_name, agent_type, turn_id, reply_to_message_id,
      ${modelSwitchProjection('context')} FROM chat_turn
    WHERE created_at >= ? AND created_at < ?
  `).all(range.start, range.end);
  const switchStateOf = modelSwitchLookup([...turnRows, ...joinedUsageRows]);

  // 远端会话不一定写入 history_v2，优先通过服务端任务身份关联。
  // server_history_info 与 task 的 session_id 在远端会话中可能不同，
  // 不能要求二者相等；轮次使用 task 的本地会话身份，冲突候选在下方统一保留。
  // 一条用量可能因旧数据重复映射得到多行，按 history_id 只累计一次；
  // 候选身份冲突时保持未确认，不能随意选一行后误排除整个模型请求。
  const usageById = new Map();
  for (const [index, row] of joinedUsageRows.entries()) {
    const id = row.history_id ?? `unidentified:${index}`;
    const group = usageById.get(id) || { row, identities: new Set(), switchStates: new Set() };
    group.identities.add(JSON.stringify([row.session_id, row.reply_to_message_id, row.agent_name, row.turn_id]));
    group.switchStates.add(switchStateOf(row));
    usageById.set(id, group);
  }
  const usageRows = [];
  let filteredUsageRows = 0;
  for (const { row, identities, switchStates } of usageById.values()) {
    const unambiguous = identities.size === 1;
    if (unambiguous && excludedAgents.has(row.agent_name)) { filteredUsageRows++; continue; }
    const source = unambiguous ? sourceOf(row) : 'unknown';
    if (source === 'queued') {
      result.queueFilter.excludedUsageRows++;
      filteredUsageRows++;
      continue;
    }
    const switchState = unambiguous && switchStates.size === 1 ? [...switchStates][0] : 'unknown';
    if (switchState === 'exclude') {
      result.modelSwitchFilter.excludedUsageRows++;
      filteredUsageRows++;
      continue;
    }
    if (switchState === 'unknown') result.modelSwitchFilter.unknownUsageRows++;
    if (source !== 'direct') result.queueFilter.unknownUsageRows++;
    usageRows.push(row);
  }

  let input = 0, deltaInput = 0, output = 0, reasoning = 0;
  let inputKnown = false, deltaKnown = false, outputKnown = false, reasoningKnown = false;
  const semantics = new Set();
  for (const row of usageRows) {
    const e = parseExtra(row.extra_info);
    if (e.exact_token_semantics_v1) semantics.add(e.exact_token_semantics_v1);
    const p = nonNegativeInt(e.exact_prompt_tokens_v1);
    const d = nonNegativeInt(row.item_token_usage);
    const o = nonNegativeInt(e.exact_output_tokens_v1);
    const r = nonNegativeInt(e.exact_reasoning_tokens_v1);
    if (p !== null) { input += p; inputKnown = true; }
    if (d !== null) { deltaInput += d; deltaKnown = true; }
    if (o !== null) { output += o; outputKnown = true; }
    if (r !== null) { reasoning += r; reasoningKnown = true; }
  }
  result.llmCalls = usageRows.length;
  // 已明确排除全部记录时是空集合零值；未取得任何用量仍保持未知。
  const allFiltered = filteredUsageRows > 0 && usageRows.length === 0;
  result.inputTokens = inputKnown || allFiltered ? input : null;
  result.deltaInputTokens = deltaKnown || allFiltered ? deltaInput : null;
  result.outputTokens = outputKnown || allFiltered ? output : null;
  result.reasoningTokens = reasoningKnown || allFiltered ? reasoning : null;
  result.sources.token = `server_history_info.extra_info.exact_*_v1（Agent custom*，已排除 ${formatExcludedAgentNames(excludedAgents)}、已确认排队消息及同轮切换模型后继续执行的用量，${usageRows.length} 条）`;
  result.sources.deltaInput = 'server_history_info.item_token_usage（实际计费增量，与 exact 输入共用排队及模型切换过滤）';
  if (semantics.size) result.sources.tokenSemantics = [...semantics];
  // output 已含 reasoning 时不重复累加
  result.outputIncludesReasoning = [...semantics].some(s => /includes_reasoning/.test(s));
  if (!inputKnown && !allFiltered) result.missing.push('exact_prompt_tokens_v1');
  if (!outputKnown && !allFiltered) result.missing.push('exact_output_tokens_v1');

  // ---- AI 生成行数：按文件操作后的整文件行数复算 ----
  // 复用本模块的Agent范围；Token、排队和模型切换规则继续按各自证据计算。
  Object.assign(result, collectAiLines(db, range, { builtinAgents: BUILTIN_AGENTS, excludedAgents }));
  const lineStats = result.aiLineStats;
  result.sources.aiLines = `本地历史复算：每次 Write / SearchReplace 后整文件按换行计数（含末尾空行）；${lineStats.knownOperations} 次已确认，${lineStats.unknownOperations} 次操作 / ${lineStats.unknownTasks} 个任务未确认；已确认 ${lineStats.knownLines} 行${result.aiLines === null ? '（小计）' : ''}`;
  result.sources.aiDiffInsertLines = `原 diff 新增行 ${result.aiDiffInsertLines === null ? '未知' : result.aiDiffInsertLines}，仅作核对，不参与效能分母；不叠加轮末 products 汇总`;
  if (result.aiLines === null) {
    result.missing.push(`AI 生成行数不完整：${Object.entries(lineStats.reasons).map(([reason, n]) => `${reason} ${n} 项`).join('、')}；已确认行数仅为小计`);
  }

  // ---- Agent交互次数：按本地轮次去重 ----
  // turn_id 是数据库原生轮次 ID，reply_to_message_id 是当前适配器使用的轮次 ID。
  // 同一轮次可能对应多条模型记录，因此不能直接按查询行数计数。
  const byAgent = {};
  const turnsByIdentity = new Map();
  let interactions = 0;
  for (const [index, row] of turnRows.entries()) {
    const name = row.agent_name;
    if (!name || BUILTIN_AGENTS.has(name) || excludedAgents.has(name)) continue;

    // 缺少两个轮次标识时不能臆测记录属于同一交互，按行保留，避免误去重。
    const nativeTurnId = row.turn_id;
    const replyTurnId = row.reply_to_message_id;
    const keyValue = nativeTurnId !== null && nativeTurnId !== undefined && String(nativeTurnId).trim()
      ? `turn:${String(nativeTurnId)}`
      : replyTurnId !== null && replyTurnId !== undefined && String(replyTurnId).trim()
        ? `reply:${String(replyTurnId)}`
        : `row:${index}`;
    const key = JSON.stringify([row.session_id, name, keyValue]);
    const group = turnsByIdentity.get(key) || { row, identities: new Set(), switchStates: new Set() };
    group.identities.add(JSON.stringify([row.session_id, row.reply_to_message_id]));
    group.switchStates.add(switchStateOf(row));
    turnsByIdentity.set(key, group);
  }
  for (const { row, identities, switchStates } of turnsByIdentity.values()) {
    // 同一轮重复记录的消息身份有冲突时保留，不能依赖数据库返回顺序误排除。
    const name = row.agent_name;
    const source = identities.size === 1 ? sourceOf(row) : 'unknown';
    if (source === 'queued') { result.queueFilter.excludedTurns++; continue; }
    const switchState = identities.size === 1 && switchStates.size === 1 ? [...switchStates][0] : 'unknown';
    if (switchState === 'exclude') { result.modelSwitchFilter.excludedTurns++; continue; }
    if (switchState === 'unknown') result.modelSwitchFilter.unknownTurns++;
    if (source !== 'direct') result.queueFilter.unknownTurns++;
    interactions += 1;
    byAgent[name] = (byAgent[name] || 0) + 1;
  }
  result.agentInteractions = interactions;
  result.agentBreakdown = byAgent;
  result.sources.agents = `chat_turn.agent_name + turn_id/reply_to_message_id（${turnRows.length} 条记录，按Agent轮次去重；已排除内置 Agent、${formatExcludedAgentNames(excludedAgents)}、已确认排队消息及同轮切换模型后继续执行的轮次）`;
  const filter = result.queueFilter;
  result.sources.queueFilter = `本地发送来源：排除 ${filter.excludedTurns} 轮排队消息及 ${filter.excludedUsageRows} 条模型用量；${filter.unknownTurns} 轮 / ${filter.unknownUsageRows} 条用量来源未确认`;
  if (filter.unknownTurns || filter.unknownUsageRows) {
    result.missing.push('部分发送来源缺少日志或身份关联，保留未确认记录，结果可能仍含排队消息');
  }
  const modelFilter = result.modelSwitchFilter;
  result.sources.modelSwitchFilter = `本地统一排除规则：模型身份变化且开始时间后移，排除 ${modelFilter.excludedTurns} 轮及 ${modelFilter.excludedUsageRows} 条模型用量；${modelFilter.unknownTurns} 轮 / ${modelFilter.unknownUsageRows} 条用量证据不足，保留；该规则仅基于本地记录判断`;
  if (modelFilter.unknownTurns || modelFilter.unknownUsageRows) {
    result.missing.push('部分模型切换信息缺失、无效或关联冲突，保留未确认记录');
  }
  if (queueSource?.diagnostics?.readErrors) result.missing.push('部分发送来源日志或缓存读取失败，将自动重试');
  if (queueSource?.diagnostics?.parseGaps) result.missing.push('部分发送来源日志不完整，未确认记录保留');
  if (queueSource?.diagnostics?.cacheError) result.missing.push('发送来源缓存保存失败，当前值有效，历史保留将在下次刷新重试');

  return result;
}

module.exports = {
  PAGE_SIZE, IV_OFFSET, BUILTIN_AGENTS, EXCLUDED_AGENT_NAMES,
  DEFAULT_EXCLUDED_AGENT_NAMES, normalizeExcludedAgentNames,
  dayRange, rangeForSelection, parseLocalDate, formatLocalDate,
  decryptDatabase, withDecryptedDb, collect, parseExtra, nonNegativeInt,
  modelSwitchState,
};
