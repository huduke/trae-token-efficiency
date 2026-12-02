'use strict';

/**
 * 凭据过滤与路径脱敏。
 * 状态栏只展示数字，tooltip 可展示模型名与来源，但不得出现凭据或完整路径。
 */

const SECRET_PATTERN = /(Bearer\s+)\S+|((?:[?&]|\b)(?:api[_-]?key|access[_-]?token|password|secret|token|ak|sk)=)[^&\s]+/gi;

/** 过滤文本中的凭据串。 */
function redact(text) {
  if (typeof text !== 'string') return '';
  return text.replace(SECRET_PATTERN, (match, p1, p2) => (p1 ? `${p1}[REDACTED]` : `${p2}[REDACTED]`));
}

/** 把绝对路径压成末级文件名，避免泄露目录结构。 */
function basename(path) {
  if (typeof path !== 'string' || !path) return '未知文件';
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || '未知文件';
}

/** 白名单模型名：只保留常见字符，拒绝 URL 与凭据样式。 */
function safeModel(name) {
  if (typeof name !== 'string' || name.length > 120) return '未知模型';
  if (!/^[A-Za-z0-9._:/+\-\[\]]+$/.test(name)) return '未知模型';
  return redact(name);
}

module.exports = { redact, basename, safeModel };
