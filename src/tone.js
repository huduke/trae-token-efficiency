'use strict';

/**
 * 数字语义色的唯一色阶来源（0.4.17 口径）。
 * 红＝提醒（需立即处理）、黄＝预警（接近临界或口径不完整）、绿＝安全（达标/健康）、灰＝未知。
 * 所有阈值集中在此处，业务模块不得另写数字常量。
 */

const TONE_RED = 'red';
const TONE_YELLOW = 'yellow';
const TONE_GREEN = 'green';
const TONE_GRAY = 'gray';

/** 额度占用预警线：达到 80% 转黄，达到 100% 转红。 */
const QUOTA_WARN_PERCENT = 80;
const QUOTA_ALARM_PERCENT = 100;

/** AI 占比：与 aiLines.minimumAiRatio 默认 80 同属一档，60 为预警下限。 */
const AI_RATIO_SAFE_PERCENT = 80;
const AI_RATIO_WARN_PERCENT = 60;

/** 指标状态 → 色调。状态字符串与 metrics 的 STATUS_* 保持一致，但不反向依赖该模块。 */
function statusTone(state, direction) {
  if (state === 'worse') return TONE_RED; // 无论方向，偏离基准都需要处理
  if (state === 'near') return TONE_YELLOW;
  if (state === 'better') return TONE_GREEN;
  return TONE_GRAY; // unknown / undefined：未知不标红
}

/**
 * 越大越危险的比例型指标（额度占用、已用百分比）。
 * 缺项时调用方只传入已确认比例，并在文案里标注「已确认」，不在此处补零。
 */
function capacityTone(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return TONE_GRAY;
  if (percent >= QUOTA_ALARM_PERCENT) return TONE_RED;
  if (percent >= QUOTA_WARN_PERCENT) return TONE_YELLOW;
  return TONE_GREEN;
}

/** 越大越健康的 AI 占比（贡献率、Git 已提交占比）。 */
function ratioTone(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return TONE_GRAY;
  if (percent >= AI_RATIO_SAFE_PERCENT) return TONE_GREEN;
  if (percent >= AI_RATIO_WARN_PERCENT) return TONE_YELLOW;
  return TONE_RED;
}

/** 数据完整性：complete 绿、partial 黄、unconfirmed/missing 灰。 */
function integrityTone(kind) {
  if (kind === 'complete') return TONE_GREEN;
  if (kind === 'partial') return TONE_YELLOW;
  return TONE_GRAY;
}

/** 色调 → 前景色类名，与 metrics/activity-view 的 CSS 共用。 */
function toneClass(tone) {
  return `state-${tone || TONE_GRAY}`;
}

/** 生成 class 属性片段；无色调时不输出多余空格。 */
function toneAttr(tone, base = '') {
  const cls = toneClass(tone);
  return `class="${base ? base + ' ' : ''}${cls}"`;
}

module.exports = {
  TONE_RED, TONE_YELLOW, TONE_GREEN, TONE_GRAY,
  QUOTA_WARN_PERCENT, QUOTA_ALARM_PERCENT,
  AI_RATIO_SAFE_PERCENT, AI_RATIO_WARN_PERCENT,
  statusTone, capacityTone, ratioTone, integrityTone, toneClass, toneAttr,
};
