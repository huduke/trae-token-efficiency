'use strict';

const { safeModel } = require('./privacy');

const GROUPS = [['trae', 'TRAE 内置模型'], ['provider', '托管模型'],
  ['personal', '个人自定义模型'], ['unknown', '来源未确认']];
const FIELDS = ['input', 'output', 'reasoning', 'total', 'cacheRead', 'cacheWrite', 'deltaInput'];

/** 缺失和非法值保持未知，不接受布尔值、空串、负数或溢出整数。 */
function tokenNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string' || typeof value === 'string' && !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function json(raw) {
  try { const value = typeof raw === 'string' ? JSON.parse(raw) : raw; return value && typeof value === 'object' ? value : {}; }
  catch { return {}; }
}

/** 只去除客户端附加的提供商前缀，不靠模型名猜测托管或自定义来源。 */
function canonicalModel(value) {
  return typeof value === 'string' ? value.replace(/^[A-Za-z0-9_-]+\/\//, '').trim() : '';
}

function displayModel(value) {
  if (/https?:|@|[?=]|(?:sk|ak)[-_][A-Za-z0-9]{16,}/i.test(value)) return '未知模型';
  return safeModel(value);
}

function sourceGroup(source) {
  return ({ 1: 'trae', 2: 'provider', 3: 'personal' })[tokenNumber(source)] || 'unknown';
}

function newBucket(key, label) {
  return { key, label, calls: 0, fields: Object.fromEntries(FIELDS.map(name => [name, { known: 0, missing: 0, value: 0 }])), models: new Map() };
}

function add(bucket, values) {
  bucket.calls++;
  for (const name of FIELDS) {
    const field = bucket.fields[name];
    if (values[name] === null) field.missing++;
    else if (Number.isSafeInteger(field.known + values[name])) field.known += values[name];
    else field.missing++;
    field.value = field.missing ? null : field.known;
  }
}

/** 每条请求分别处理推理语义，避免某个模型“输出含推理”影响其他模型。 */
function usageValues(row) {
  const e = json(row.extra_info);
  const input = tokenNumber(e.exact_prompt_tokens_v1);
  const output = tokenNumber(e.exact_output_tokens_v1);
  const reasoning = tokenNumber(e.exact_reasoning_tokens_v1);
  const included = typeof e.exact_token_semantics_v1 === 'string' && e.exact_token_semantics_v1.includes('includes_reasoning');
  let total = tokenNumber(e.exact_total_tokens_v1);
  if (total === null && input !== null && output !== null && (included || reasoning !== null)) {
    const sum = input + output + (included ? 0 : reasoning);
    total = Number.isSafeInteger(sum) ? sum : null;
  }
  return { input, output, reasoning, total, cacheRead: tokenNumber(e.exact_cache_read_input_tokens_v1),
    cacheWrite: tokenNumber(e.exact_cache_creation_input_tokens_v1), deltaInput: tokenNumber(row.item_token_usage) };
}

/** 优先用请求对应的轮次模型身份；切换模型时按请求名称匹配初始或当前来源。 */
function classify(row, cache) {
  const requestModel = canonicalModel(json(row.extra_info).config_name);
  const candidates = [['initial', row.initial_source, row.initial_name], ['current', row.current_source, row.current_name]];
  const matches = candidates.filter(([, source, name]) => sourceGroup(source) !== 'unknown'
    && requestModel && canonicalModel(name) === requestModel);
  const sources = new Set(matches.map(([, source]) => sourceGroup(source)));
  if (sources.size === 1) return { group: [...sources][0], model: displayModel(requestModel) };
  if (sources.size > 1) return { group: 'unknown', model: displayModel(requestModel) };
  // 只有轮次未提供名称匹配时才查只读模型缓存；同名多来源保持未知。
  const cached = cache.get(requestModel);
  if (cached?.size === 1) return { group: [...cached][0], model: displayModel(requestModel) };
  return { group: 'unknown', model: displayModel(requestModel) };
}

/** 本地个人用量独立于效能口径：包含内置 Agent、排队执行及切换后的真实模型请求。 */
function collectPersonalUsage(db, range) {
  const cache = new Map();
  const displayNames = new Map();
  const warnings = [];
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  if (tables.has('model_config_cache')) {
    try {
      const entries = db.prepare(`SELECT json_extract(j.value, '$.config_name') AS name,
        CASE WHEN json_type(j.value, '$.config_source') IN ('integer', 'text') THEN json_extract(j.value, '$.config_source') END AS source,
        json_extract(CASE WHEN json_valid(json_extract(j.value, '$.display_config')) THEN json_extract(j.value, '$.display_config') ELSE '{}' END, '$.display_name') AS display_name
        FROM model_config_cache c,
        json_each(CASE WHEN json_valid(c.config_data) THEN c.config_data ELSE '{}' END, '$.data.config_info_list') j`).all();
      for (const entry of entries) {
        const name = canonicalModel(entry.name), group = sourceGroup(entry.source);
        if (!name || group === 'unknown') continue;
        if (!cache.has(name)) cache.set(name, new Set());
        cache.get(name).add(group);
        const displayName = typeof entry.display_name === 'string' ? displayModel(entry.display_name) : '';
        if (displayName && displayName !== '未知模型') {
          const key = `${group}\0${name}`;
          if (!displayNames.has(key)) displayNames.set(key, new Set());
          displayNames.get(key).add(displayName);
        }
      }
    } catch { warnings.push('模型缓存不可读，缺少轮次模型证据的请求将保留为来源未确认'); }
  }
  const columns = new Set(db.prepare("PRAGMA table_info('server_history_info')").all().map(column => column.name));
  const account = columns.has('user_id') ? 's.user_id' : 'NULL';
  const context = `(CASE WHEN json_valid(CASE WHEN t.id IS NOT NULL THEN t.context ELSE legacy.context END)
    THEN CASE WHEN t.id IS NOT NULL THEN t.context ELSE legacy.context END ELSE '{}' END)`;
  const rows = db.prepare(`SELECT s.history_id, s.extra_info, s.item_token_usage, ${account} AS account_id,
    CASE WHEN json_type(${context}, '$.turn_record.user_message_context.model_info.config_source') IN ('integer', 'text') THEN json_extract(${context}, '$.turn_record.user_message_context.model_info.config_source') END AS initial_source,
    json_extract(${context}, '$.turn_record.user_message_context.model_info.config_name') AS initial_name,
    CASE WHEN json_type(${context}, '$.persist_user_message_context.model_info.config_source') IN ('integer', 'text') THEN json_extract(${context}, '$.persist_user_message_context.model_info.config_source') END AS current_source,
    json_extract(${context}, '$.persist_user_message_context.model_info.config_name') AS current_name
    FROM server_history_info s
    LEFT JOIN task k ON k.server_task_id = s.task_id
    LEFT JOIN chat_turn t ON t.response_message_id = k.message_id AND t.session_id = k.session_id
    LEFT JOIN history_v2 h ON h.history_v2_id = s.client_history_id AND t.id IS NULL
    LEFT JOIN chat_turn legacy ON legacy.response_message_id = h.message_id AND legacy.session_id = h.session_id
    WHERE s.source = 'llm_default' AND s.created_at >= ? AND s.created_at < ?`).all(range.start, range.end);
  const unique = new Map();
  for (const [index, row] of rows.entries()) {
    const id = row.history_id ?? `missing:${index}`;
    const identity = classify(row, cache);
    if (!unique.has(id)) unique.set(id, { row, identity, conflict: false });
    else {
      const previous = unique.get(id);
      if (previous.identity.group !== identity.group || previous.identity.model !== identity.model) previous.conflict = true;
    }
  }
  const buckets = new Map(GROUPS.map(([key, label]) => [key, newBucket(key, label)]));
  let conflicts = 0;
  for (const { row, identity, conflict } of unique.values()) {
    if (conflict) conflicts++;
    const bucket = buckets.get(conflict ? 'unknown' : identity.group);
    const values = usageValues(row);
    add(bucket, values);
    if (!bucket.models.has(identity.model)) {
      const model = newBucket('', identity.model);
      const names = displayNames.get(`${bucket.key}\0${identity.model}`);
      if (names?.size === 1) model.displayName = [...names][0];
      bucket.models.set(identity.model, model);
    }
    add(bucket.models.get(identity.model), values);
  }
  const accounts = new Set();
  let missingAccounts = 0;
  for (const { row } of unique.values()) {
    if (typeof row.account_id === 'string' && row.account_id.trim()) accounts.add(row.account_id.trim());
    else missingAccounts++;
  }
  const identityNote = accounts.size > 1
    ? `所选范围含 ${accounts.size} 个本地账号，当前展示本机合计，不能等同当前登录账号用量。`
    : missingAccounts ? `本地记录缺少账号身份（${missingAccounts}/${unique.size} 次）；按本机留存记录汇总，历史切换账号无法严格隔离。`
      : unique.size ? '本地记录来自同一账号，尚未与当前登录账号核验。' : '';
  if (conflicts) warnings.push(`${conflicts} 条请求的轮次模型身份冲突，已归入来源未确认且未重复累计`);
  return { startDate: range.startDate, endDate: range.endDate, calls: unique.size,
    identityNote, identityScope: { recordedAccounts: accounts.size, missingCalls: missingAccounts, verifiedCurrentAccount: false },
    groups: [...buckets.values()].map(bucket => ({ ...bucket,
      models: [...bucket.models.values()].map(({ models, ...model }) => model).sort((a, b) => b.calls - a.calls) })), warnings,
    source: '本地 server_history_info.llm_default，按 history_id 去重；模型来源 config_source：1 内置 / 2 托管 / 3 自定义',
    limitation: '仅本机留存的模型请求，包含全部 Agent；不等同官网账单或服务端余额，不含其他设备。输入为完整 prompt，缓存已包含在输入中，不重复相加。' };
}

module.exports = { collectPersonalUsage, usageValues, tokenNumber, canonicalModel, classify, sourceGroup };
