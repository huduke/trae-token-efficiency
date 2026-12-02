'use strict';

const { ratioTone, toneClass, TONE_YELLOW, TONE_GRAY } = require('./tone');

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function contributionCardHtml(state = {}, diagnostics = {}) {
  const ready = state.kind === 'ready';
  // 直接展示已记录 AI 新增占总新增的比例；未归因行保留在分母和明细中。
  const rate = ready && state.ratePercent != null ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(state.ratePercent) : '—';
  // 比例按 AI 占比三档着色；记录不完整先按口径预警，未知不标红。
  const rateTone = !ready || state.ratePercent == null ? TONE_GRAY : state.incomplete ? TONE_YELLOW : ratioTone(state.ratePercent);
  const number = value => new Intl.NumberFormat('zh-CN').format(value);
  const status = ready ? (state.incomplete ? '记录不完整 · 比例未确认' : state.totalCommitLines === 0 ? '所选范围未发现新增文本行'
    : '已读取记录内的 AI 占比')
    : state.kind === 'loading' ? '正在查询所选日期…' : state.message || '正在读取本地个人提交…';
  const period = state.range ? `${state.range.startDate} 至 ${state.range.endDate} · 本地时间` : '跟随顶部查询日期';
  return `<div class="card contribution-card" aria-labelledby="ai-contribution-heading" aria-busy="${state.kind === 'loading'}">
    <div class="label" id="ai-contribution-heading">AI 贡献率</div>
    <div class="contribution-overview"><div class="contribution-rate"><div class="value ${toneClass(rateTone)}">${rate}${rate === '—' ? '' : '<span class="unit"> %</span>'}</div>
    <div class="base" role="status">${escape(status)}</div></div>
    ${ready ? `<div class="base contribution-counts">已确认 AI 提交新增 ${number(state.aiCommitLines)} 行<br>已读取提交新增 ${number(state.totalCommitLines)} 行<br>人工 ${number(state.humanLines ?? 0)} 行 · 未归因 ${number(state.unknownLines ?? 0)} 行</div>` : ''}</div>
    <div class="base">${escape(period)}</div>
    <details class="base"><summary>统计覆盖与未确认项</summary>${escape(state.coverage || '仅覆盖本机留存归因（含历史日志）和当前工作区个人提交，不能代表完整提交历史。')}${state.missingCommits ? `<br>${number(state.missingCommits)} 次提交缺少完整归因` : ''}${(state.warnings || []).map(w => `<br>${escape(w)}`).join('')}</details>
    <div class="contribution-actions">
      <button id="attribution-diagnose" class="action-button" type="button" aria-controls="attribution-panel" aria-busy="${diagnostics.kind === 'loading'}"${diagnostics.kind === 'loading' ? ' disabled' : ''}>${diagnostics.kind === 'loading' ? '正在排查…' : '排查暂存未确认行'}</button></div>
  </div>`;
}

module.exports = { contributionCardHtml };
