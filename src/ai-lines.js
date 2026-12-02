'use strict';

/**
 * 本地文件统计：累计每次文件操作后的整文件行数，保留末尾换行的空行。
 * 历史正文只在本次采集的内存里使用；返回值仅含计数、Agent和缺失原因。
 * 不读当前工作文件，不把 diff 插入行或轮末 products 汇总当作整文件行数。
 */
function object(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function integer(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

const REASONS = {
  task: '任务内容或身份缺失、冲突',
  arguments: '模型工具参数缺失或调用身份冲突',
  result: '文件操作结果不完整',
  base: '缺少同任务历史完整文件内容',
  replace: '替换文本不能唯一匹配或与实际 diff 不符',
  tool: '文件操作格式暂不支持',
};
const FILE_TOOLS = new Set(['Write', 'SearchReplace', 'Edit', 'MultiEdit', 'ApplyPatch']);

/** 纯内存复算，按本地任务消息顺序执行，避免同秒模型请求排序改变替换顺序。 */
function reconstructAiLines(taskRows, historyRows, { builtinAgents, excludedAgents, readRows = [] }) {
  const stats = { knownLines: 0, knownOperations: 0, unknownOperations: 0, unknownTasks: 0, reasons: {} };
  const agents = new Map();
  let diffLines = 0, diffUnknown = false;
  const issue = (reason, agent, task = false) => {
    stats[task ? 'unknownTasks' : 'unknownOperations']++;
    stats.reasons[REASONS[reason]] = (stats.reasons[REASONS[reason]] || 0) + 1;
    if (agent) agents.get(agent).unknown = true;
  };
  const history = new Map();
  for (const row of historyRows) {
    if (!row.call_id) continue;
    const key = JSON.stringify([row.session_id, row.message_id, row.call_id]);
    const group = history.get(key) || new Map();
    // 重复 JOIN 不扩大计数；同 ID 的不同来源或参数不能随意选择一份。
    group.set(JSON.stringify([row.history_id, row.tool_name, row.arguments]), row);
    history.set(key, group);
  }
  // 本地历史中的 Read 工具结果有时包含完整文件正文；只在内存中建立读取证据索引，
  // 不把正文写入返回值、缓存或页面。旧版本未投影这些结果，因此这里允许为空。
  const reads = new Map();
  for (const row of readRows) {
    if (!row.call_id || typeof row.content !== 'string') continue;
    const key = JSON.stringify([row.session_id, row.message_id, row.call_id]);
    const group = reads.get(key) || [];
    // 同一份结果可能同时保存在 server_history_info 和 history_v2，去重后再判断证据冲突。
    if (!group.includes(row.content)) group.push(row.content);
    reads.set(key, group);
  }

  const tasks = new Map();
  for (const row of taskRows) {
    const key = JSON.stringify([row.session_id, row.message_id, row.task_id]);
    const group = tasks.get(key) || new Map();
    group.set(JSON.stringify([row.agent_name, row.agent_type, row.turn_id, row.content]), row);
    tasks.set(key, group);
  }
  for (const group of tasks.values()) {
    const row = group.values().next().value;
    if (group.size === 1 && (builtinAgents.has(row.agent_name) || excludedAgents.has(row.agent_name)
      || (row.agent_type && !row.agent_type.startsWith('custom')))) continue;
    const agent = row.agent_name;
    if (agent && !agents.has(agent)) agents.set(agent, { lines: 0, unknown: false });
    const task = object(row.content);
    if (group.size !== 1 || !row.session_id || !row.message_id || !row.task_id || !row.turn_id
      || !agent || !row.agent_type?.startsWith('custom') || !Array.isArray(task?.messages)) {
      issue('task', agent, true);
      // 冲突涉及的各个Agent都可能缺行，不能只给第一条候选标记未知。
      for (const candidate of group.values()) if (candidate.agent_name) {
        const value = agents.get(candidate.agent_name) || { lines: 0 };
        agents.set(candidate.agent_name, { ...value, unknown: true });
      }
      diffUnknown = true;
      continue;
    }
    const hasFileOperation = task.messages.some(message => {
      const tool = message?.plan_item?.tool_call_info;
      return FILE_TOOLS.has(tool?.name) || (Array.isArray(tool?.result?.data?.changes) && tool.result.data.changes.length > 0);
    });
    if (!hasFileOperation && task.messages.some(message => {
      const codes = message?.plan_item?.tool_call_info?.result?.data?.products?.changed_codes;
      return integer(codes?.total_diff_info?.insert_line_count) > 0
        || (Array.isArray(codes?.file_diff_infos) && codes.file_diff_infos.some(file => integer(file?.insert_line_count) > 0));
    })) {
      // 轮末仅有新增行汇总，无法恢复每次操作后的完整文件，不能补零或回退旧分母。
      issue('result', agent); diffUnknown = true;
    }
    // 同名文件不能跨任务复用：期间用户、命令或其他会话可能已经修改它。
    const files = new Map();
    const seen = new Map();
    const conflicted = new Set();
    for (const message of task.messages) {
      const tool = message?.plan_item?.tool_call_info;
      if (!tool) continue;
      const id = tool.meta?.llm_toolcall_id || tool.id;
      if (!id) continue;
      const signature = JSON.stringify(tool);
      if (seen.has(id) && seen.get(id) !== signature) conflicted.add(id);
      seen.set(id, signature);
    }
    seen.clear();
    for (const message of task.messages) {
      const tool = message?.plan_item?.tool_call_info;
      if (!tool) continue;
      if (tool.name === 'Read') {
        const params = object(tool.params);
        const callId = tool.meta?.llm_toolcall_id || tool.id;
        const candidates = reads.get(JSON.stringify([row.session_id, row.message_id, callId])) || [];
        const content = candidates.length === 1 ? parseCompleteReadContent(candidates[0], params) : null;
        if (content !== null && typeof params?.file_path === 'string' && params.file_path) {
          files.set(params.file_path, content);
        }
        continue;
      }
      const params = object(tool.params);
      const changes = tool.result?.data?.changes;
      const supported = tool.name === 'Write' || tool.name === 'SearchReplace';
      if (tool.name === 'DeleteFile') {
        if (params?.file_path) files.delete(params.file_path);
        else files.clear();
        continue;
      }
      if (!FILE_TOOLS.has(tool.name) && !(Array.isArray(changes) && changes.length)) continue;
      // 已明确失败且没有文件变更的调用没有生成结果；进行中及未知状态仍提示不完整。
      if (['failed', 'error', 'rejected', 'cancelled', 'canceled'].includes(tool.result?.status)
        && !(Array.isArray(changes) && changes.length)) continue;
      const callId = tool.meta?.llm_toolcall_id;
      const localId = callId || tool.id;
      if (localId && seen.has(localId)) continue;
      if (localId) seen.set(localId, true);
      const changedPaths = Array.isArray(changes) ? changes.map(change => change?.file_path).filter(Boolean) : [];
      const invalidate = () => {
        for (const file of [...changedPaths, params?.file_path].filter(Boolean)) files.delete(file);
        // 无法定位被改文件时，不让后续替换沿用可能过期的内容。
        if (!changedPaths.length && !params?.file_path) files.clear();
      };
      if (conflicted.has(localId)) {
        issue('task', agent); diffUnknown = true; files.clear(); continue;
      }
      if (!Array.isArray(changes) || !changes.length || tool.result?.status !== 'success') {
        issue('result', agent); diffUnknown = true; invalidate(); continue;
      }
      for (const change of changes) {
        const n = integer(change?.diff_info?.insert_line_count);
        if (n === null) diffUnknown = true;
        else diffLines += n;
      }
      if (!supported || changes.length !== 1) {
        issue('tool', agent); invalidate(); continue;
      }
      const candidates = history.get(JSON.stringify([row.session_id, row.message_id, callId]));
      const source = candidates?.size === 1 ? candidates.values().next().value : null;
      const args = object(source?.arguments);
      const file = args?.file_path;
      if (!callId || !source || source.tool_name !== tool.name || typeof file !== 'string' || !file
        || file !== changes[0].file_path || (params?.file_path && params.file_path !== file)) {
        issue('arguments', agent); invalidate(); continue;
      }
      let content;
      if (tool.name === 'Write') {
        if (typeof args.content !== 'string') {
          issue('arguments', agent); invalidate(); continue;
        }
        content = args.content;
      } else {
        if (typeof args.old_str !== 'string' || !args.old_str || typeof args.new_str !== 'string'
          || (args.replace_all !== undefined && typeof args.replace_all !== 'boolean')) {
          issue('arguments', agent); invalidate(); continue;
        }
        const before = files.get(file);
        if (before === undefined) {
          issue('base', agent); invalidate(); continue;
        }
        const first = before.indexOf(args.old_str);
        const repeated = first >= 0 && before.indexOf(args.old_str, first + 1) >= 0;
        if (first < 0 || (repeated && !args.replace_all)) {
          issue('replace', agent); invalidate(); continue;
        }
        content = args.replace_all ? before.split(args.old_str).join(args.new_str)
          : before.slice(0, first) + args.new_str + before.slice(first + args.old_str.length);
        const inserted = integer(changes[0].diff_info?.insert_line_count);
        const deleted = integer(changes[0].diff_info?.delete_line_count);
        // 用实际结果检查重建前后的行差，防止不完整历史或不同替换行为产生虚假总量。
        if (inserted === null || deleted === null
          || content.split('\n').length - before.split('\n').length !== inserted - deleted) {
          issue('replace', agent); invalidate(); continue;
        }
      }
      files.set(file, content);
      const lines = content.split('\n').length;
      stats.knownLines += lines;
      stats.knownOperations++;
      agents.get(agent).lines += lines;
    }
  }
  const complete = stats.unknownOperations === 0 && stats.unknownTasks === 0;
  return { aiLines: complete ? stats.knownLines : null, aiDiffInsertLines: diffUnknown ? null : diffLines,
    aiLineBreakdown: Object.fromEntries([...agents].map(([name, value]) => [name, value.unknown ? null : value.lines])),
    aiLineStats: stats };
}

function parseCompleteReadContent(text, params) {
  // Read 返回通常带有“Content from line X to line Y”边界；只有从第 1 行开始且
  // 未截断的完整正文才可作为替换基底，片段不能冒充整文件。
  if (typeof text !== 'string' || text.includes('[Omitted')) return null;
  // 保留正文末尾换行：split('\n') 的结果需要与 Read 声明的行数一致，不能先无条件裁掉换行。
  const match = text.match(/Content from line (\d+) to line (\d+):\n([\s\S]*)$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start !== 1 || end < start) return null;
  const content = match[3];
  const lines = content.split('\n');
  if (lines.length !== end - start + 1) return null;
  if (params && params.offset !== undefined) {
    const offset = Number(params.offset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 0) return null;
  }
  // limit 可以大于文件实际长度；只有声明的上限覆盖不了返回范围时才视为片段。
  if (params && params.limit !== undefined) {
    const limit = Number(params.limit);
    if (!Number.isSafeInteger(limit) || limit < end - start + 1) return null;
  }
  return content;
}

function readAiLineRows(db, range) {
  const taskRows = db.prepare(`
    SELECT t.task_id, t.content, m.message_id, m.session_id, m.created_at, c.turn_id, c.agent_name, c.agent_type
    FROM chat_message_task t JOIN chat_message m ON t.message_id = m.message_id
    LEFT JOIN chat_turn c ON c.session_id = m.session_id AND c.response_message_id = m.message_id
    WHERE m.created_at >= ? AND m.created_at < ? AND t.deleted_at = 0 AND m.deleted_at = 0
  `).all(range.start, range.end);
  // 只投影工具调用身份和参数。完整模型消息、提示词、推理正文不会进入采集对象。
  // 按本地消息日界选任务，读取该任务全部模型调用，保证跨午夜轮次仍可按序重建。
  const historyRows = taskRows.length ? db.prepare(`
    SELECT k.session_id, k.message_id, s.history_id,
      json_extract(tc.value, '$.id') AS call_id,
      json_extract(tc.value, '$.function_call.name') AS tool_name,
      json_extract(tc.value, '$.function_call.arguments') AS arguments
    FROM task k JOIN server_history_info s ON s.task_id = k.server_task_id
    JOIN json_each(CASE WHEN json_valid(s.messages) THEN s.messages ELSE '{}' END, '$.raw_messages') rm
    JOIN json_each(CASE WHEN rm.type = 'object' THEN rm.value ELSE '{}' END, '$.tool_calls') tc
    WHERE s.source = 'llm_default' AND COALESCE(s.is_deleted, 0) = 0 AND tc.type = 'object'
      AND EXISTS (SELECT 1 FROM chat_message m JOIN chat_message_task t ON t.message_id = m.message_id
        WHERE m.session_id = k.session_id AND m.message_id = k.message_id
          AND m.created_at >= ? AND m.created_at < ? AND m.deleted_at = 0 AND t.deleted_at = 0)
      AND json_extract(tc.value, '$.function_call.name') IN ('Write', 'SearchReplace')
  `).all(range.start, range.end) : [];
  const readHistoryRows = taskRows.length ? db.prepare(`
    SELECT k.session_id, k.message_id, s.messages
    FROM task k JOIN server_history_info s ON s.task_id = k.server_task_id
    WHERE s.source = 'llm_default' AND COALESCE(s.is_deleted, 0) = 0
      AND EXISTS (SELECT 1 FROM chat_message m JOIN chat_message_task t ON t.message_id = m.message_id
        WHERE m.session_id = k.session_id AND m.message_id = k.message_id
          AND m.created_at >= ? AND m.created_at < ? AND m.deleted_at = 0 AND t.deleted_at = 0)
  `).all(range.start, range.end) : [];
  // 旧任务的 Read 结果可能只保存在 history_v2：通过同一轮的
  // reply_to_message_id → response_message_id 关联回 chat_message_task。
  const hasHistoryV2Messages = db.prepare('PRAGMA table_info(history_v2)').all()
    .some(column => column.name === 'messages');
  const readLegacyRows = taskRows.length && hasHistoryV2Messages ? db.prepare(`
    SELECT c.session_id, c.response_message_id AS message_id, h.messages
    FROM history_v2 h JOIN chat_turn c
      ON c.session_id = h.session_id AND c.reply_to_message_id = h.message_id
    JOIN chat_message m
      ON m.session_id = c.session_id AND m.message_id = c.response_message_id
    JOIN chat_message_task t ON t.message_id = m.message_id
    WHERE m.created_at >= ? AND m.created_at < ? AND t.deleted_at = 0 AND m.deleted_at = 0
  `).all(range.start, range.end) : [];
  const readRows = [...readHistoryRows, ...readLegacyRows].flatMap(row => {
    let messages;
    try { messages = JSON.parse(row.messages); } catch { return []; }
    const result = [];
    for (const message of Array.isArray(messages?.raw_messages) ? messages.raw_messages : []) {
      if (message?.role !== 'tool' || typeof message.tool_call_id !== 'string') continue;
      const text = Array.isArray(message.content)
        ? message.content.filter(item => item && typeof item.text === 'string').map(item => item.text).join('\n')
        : typeof message.content === 'string' ? message.content : '';
      if (text) result.push({ session_id: row.session_id, message_id: row.message_id, call_id: message.tool_call_id, content: text });
    }
    return result;
  });
  return { taskRows, historyRows, readRows };
}

function collectAiLines(db, range, scope) {
  const { taskRows, historyRows, readRows } = readAiLineRows(db, range);
  return reconstructAiLines(taskRows, historyRows, { ...scope, readRows });
}

/** 主页面只保留逐任务统计，按日/会话复用；正文不会进入 Worker 回传或缓存。 */
function collectAiLineTasks(db, scope, range = { start: 0, end: Number.MAX_SAFE_INTEGER }) {
  const { taskRows, historyRows, readRows } = readAiLineRows(db, range);
  const tasks = new Map(), histories = new Map();
  for (const row of taskRows) {
    const key = JSON.stringify([row.session_id, row.message_id, row.task_id]);
    const group = tasks.get(key) || [];
    group.push(row); tasks.set(key, group);
  }
  // 先按消息建索引，避免每个任务扫描全部模型历史。
  for (const row of historyRows) {
    const key = JSON.stringify([row.session_id, row.message_id]);
    const group = histories.get(key) || [];
    group.push(row); histories.set(key, group);
  }
  return [...tasks.values()].map(group => {
    const { session_id, message_id, created_at } = group[0];
    return { session_id, created_at, ...reconstructAiLines(group,
      histories.get(JSON.stringify([session_id, message_id])) || [], { ...scope,
        readRows: readRows.filter(row => row.session_id === session_id && row.message_id === message_id) }) };
  });
}

module.exports = { collectAiLines, collectAiLineTasks, reconstructAiLines };
