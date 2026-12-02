'use strict';

// 可在扩展设置中选择要排除的自定义Agent，名称按精确值匹配。
const DEFAULT_EXCLUDED_AGENT_NAMES = Object.freeze([]);

function normalizeExcludedAgentNames(value = DEFAULT_EXCLUDED_AGENT_NAMES) {
  const names = value instanceof Set ? [...value] : value;
  if (!Array.isArray(names)) return new Set(DEFAULT_EXCLUDED_AGENT_NAMES);
  return new Set(names.filter(name => typeof name === 'string').map(name => name.trim()).filter(Boolean));
}

function formatExcludedAgentNames(names) {
  const values = [...normalizeExcludedAgentNames(names)];
  return values.length ? values.join('、') : '无';
}

module.exports = { DEFAULT_EXCLUDED_AGENT_NAMES, normalizeExcludedAgentNames, formatExcludedAgentNames };
