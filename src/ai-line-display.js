'use strict';

/**
 * 两个页面与临时效能公式共用确认小计；不回填 aiLines，完整性保持独立。
 * 明确的 0 是完整读数；全未知历史不能把默认 knownLines=0 显示为没有生成代码。
 */
function aiLineDisplay(data) {
  if (data && data.aiLines != null) return { state: 'complete', value: data.aiLines };
  const stats = data && data.aiLineStats;
  if (!stats) return { state: 'unavailable', value: null };
  if (stats.knownLines > 0 || stats.knownOperations > 0) return { state: 'partial', value: stats.knownLines };
  return { state: 'unconfirmed', value: null };
}

module.exports = { aiLineDisplay };
