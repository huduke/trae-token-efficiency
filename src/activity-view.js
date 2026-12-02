'use strict';

const { TONE_RED, TONE_YELLOW, TONE_GREEN, TONE_GRAY, capacityTone, ratioTone, toneClass } = require('./tone');

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const number = value => typeof value === 'number' && Number.isFinite(value) ? escape(value.toLocaleString('zh-CN')) : '—';

/** 带语义色的数值片段：颜色只做辅助，数值本身与相邻文案仍需能独立读出状态。 */
function tonedNumber(value, tone) {
  return `<span class="${toneClass(tone)}">${number(value)}</span>`;
}

/** 由 AI 新增与总新增推占比；任一缺失或分母为零时返回 null，不补零。 */
function sharePercent(ai, total) {
  if (!Number.isFinite(ai) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, (ai / total) * 100));
}


function linePair(data) {
  return `<dl class="line-pair"><div><dt>AI 生成</dt><dd>${number(data?.ai)}<small> 行</small></dd></div>`
    + `<div><dt>非 AI / 未归因</dt><dd>${number(data?.nonAi)}<small> 行</small></dd></div></dl>`;
}

/** 卡片小图标：内联 SVG，不依赖 codicon 样式表或外部资源。 */
function cardIcon(kind) {
  const shapes = {
    git: '<circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="8" r="1.5"/><path d="M4 5v5M5.5 4.2c2.8.4 4.6 1.8 5.3 3.1"/>',
    usage: '<path d="M2.5 13h11M4 13V8.5M7 13V5M10 13V7"/>',
    bolt: '<path d="M9 1.8 4.2 8.6h3.1L6.3 14 11.8 7H8.6L9 1.8z" fill="currentColor" stroke="none"/>',
  };
  return `<svg class="te-icon te-icon-${kind}" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${shapes[kind] || ''}</g></svg>`;
}

function gitPeriod(range) {
  if (!range) return '';
  return range.startDate === range.endDate ? range.startDate : `${range.startDate} 至 ${range.endDate}`;
}

function gitCommitStatus(state) {
  if (state?.kind === 'error') return state.message || '本地提交读取失败';
  if (state?.kind !== 'ready') return '正在读取所选范围的本地提交…';
  if (state.incomplete) return '记录不完整，仅显示已读取小计';
  if (state.commits === 0) return '所选范围未发现个人提交';
  if (state.totalCommitLines === 0) return '所选范围没有新增文本行';
  return '';
}

/** 摘要和明细共用本地贡献率的范围查询结果。 */
function gitSummaryCardHtml(state) {
  const ready = state?.kind === 'ready';
  const busy = !ready && state?.kind !== 'error';
  const tone = state?.kind === 'error' ? TONE_RED : state?.incomplete ? TONE_YELLOW : ratioTone(state?.ratePercent);
  const status = gitCommitStatus(state);
  const period = gitPeriod(state?.range);
  return `<div class="card summary-card" data-summary="git" aria-busy="${busy}"><div class="label">${cardIcon('git')}Git 行数 · 范围合计 <span class="badge state-gray">本地</span></div>
    <div class="value ${toneClass(tone)}">${number(ready ? state.aiCommitLines : null)}<span class="unit"> 行 AI 提交新增</span></div>
    ${ready ? `<div class="base">总新增 ${number(state.totalCommitLines)} 行 · ${number(state.commits)} 次个人提交</div>` : ''}
    ${status ? `<div class="base" role="status">${escape(status)}</div>` : ''}
    ${period ? `<div class="card-foot">${escape(period)}</div>` : ''}</div>`;
}

/** 查询范围用量摘要卡：缺字段时只展示已确认下限，不把缺项补零。 */
function rangeSummaryCardHtml(data) {
  const label = `${cardIcon('usage')}查询范围 Token 用量 <span class="badge state-gray">本地</span>`;
  const foot = '<div class="card-foot">仅统计当前席位周期交集；额度百分比按完整周期计算</div>';
  if (!data || data.error) return `<div class="card summary-card" data-summary="range-usage"><div class="label">${label}</div><div class="value ${toneClass(data?.error ? TONE_RED : TONE_GRAY)}">—</div><div class="base">${escape(data?.error || '正在读取查询范围用量…')}</div>${foot}</div>`;
  if (data.outsideCycle) return `<div class="card summary-card" data-summary="range-usage"><div class="label">${label}</div><div class="value ${toneClass(TONE_GRAY)}">0<span class="unit"> Token</span></div><div class="base">所选日期与当前席位周期无交集</div>${foot}</div>`;
  let exact = 0;
  let known = 0;
  let missing = 0;
  for (const group of Array.isArray(data.groups) ? data.groups : []) {
    const field = group?.fields?.total;
    if (!field) continue;
    if (Number.isFinite(field.value)) exact += field.value;
    else {
      if (Number.isFinite(field.known)) known += field.known;
      if (Number.isFinite(field.missing)) missing += field.missing;
    }
  }
  const calls = Number.isFinite(data.calls) ? `${number(data.calls)} 次请求` : '请求次数未确认';
  const dates = data.startDate && data.endDate ? ` · ${escape(data.startDate)} 至 ${escape(data.endDate)}` : '';
  // 精确值与缺项组的已确认小计共同构成下限；有缺项时一律标注“+”，不伪装为完整值。
  const confirmed = exact + known;
  const valueText = missing
    ? (confirmed ? `${number(confirmed)}+<span class="unit"> Token</span>` : '—')
    : `${number(confirmed)}<span class="unit"> Token</span>`;
  const baseText = missing
    ? `已确认小计 · 缺 ${number(missing)} 次 · ${calls}${dates}`
    : `${calls}${dates}`;
  // 缺项属于口径不完整，用预警色；完整读数为安全色，不按用量本身判好坏（额度由个人用量块负责）。
  const tone = missing && confirmed > 0 ? TONE_YELLOW : missing ? TONE_GRAY : TONE_GREEN;
  return `<div class="card summary-card" data-summary="range-usage"><div class="label">${label}</div>`
    + `<div class="value ${toneClass(tone)}">${valueText}</div><div class="base">${baseText}</div>${foot}</div>`;
}

/** 已提交记录跟随顶部范围，未提交改动独立展示当前工作区快照。 */
function gitLinesHtml(snapshot, state) {
  const data = snapshot || {};
  const ready = state?.kind === 'ready';
  const aiPercent = ready && !state.incomplete && Number.isFinite(state.ratePercent) ? state.ratePercent : null;
  const aiTone = ratioTone(aiPercent);
  const status = gitCommitStatus(state);
  const committedRow = `<div class="git-row committed-row">
    <div class="git-row-main"><span class="git-row-name">范围内已提交 <span class="base dim">${escape(gitPeriod(state?.range))}</span></span>
      <span class="git-row-primary">${tonedNumber(ready ? state.totalCommitLines : null, aiTone)}<span class="unit"> 行总新增</span></span></div>
    ${aiPercent != null ? `<div class="git-row-detail"><div class="progress" role="img" aria-label="AI 占比 ${aiPercent.toFixed(1)}%"><span class="fill tone-${aiTone}" style="width:${aiPercent.toFixed(2)}%"></span></div>
      <span class="base dim">AI 占比 ${aiPercent.toFixed(1)}%</span></div>` : ''}
    ${status ? `<div class="git-row-detail" role="status">${escape(status)}</div>` : ''}
    ${ready ? `<div class="git-row-meta">AI 新增 ${number(state.aiCommitLines)} 行 · 人工 ${number(state.humanLines)} 行 · 未归因 ${number(state.unknownLines)} 行 · ${number(state.commits)} 次个人提交</div>` : ''}
  </div>`;
  const repos = (data.repositories || []).map(repo => {
    const pending = repo.pending?.configured ? repo.pending : null;
    const estimate = pending || repo.current;
    const repoShare = sharePercent(estimate?.ai, estimate?.total);
    const repoTone = ratioTone(repoShare);
    return `<div class="git-row repo-row">
      <div class="git-row-main"><span class="git-row-name">${escape(repo.name)}</span>
        <span class="git-row-primary">${tonedNumber(estimate?.total, repoTone)}<span class="unit"> 行净新增</span></span></div>
      <div class="git-row-meta">${pending ? '待提交估算 · .git-ai-ignore 过滤后' : '未提交改动 · 未过滤估算'}
        · AI 生成 ${tonedNumber(estimate?.ai, repoTone)} 行 · 非 AI / 未归因 ${number(estimate?.nonAi)} 行
        · ${pending ? `过滤后净新增 ${number(pending.total)} 行 · 含已暂存与未暂存` : `净新增 ${number(repo.current?.total)} 行 · 尚未按 .git-ai-ignore 过滤`}</div>
      ${estimate?.reason ? `<p class="data-warning">${escape(estimate.reason)}</p>` : ''}
      ${!pending ? '<p class="base">未配置 .git-ai-ignore，以上为工作区改动估算。</p>' : ''}
      <details class="repo-change-details"><summary>工作区改动明细</summary><p class="base">净新增 ${number(repo.current?.total)} 行 · 删除 ${number(repo.current?.deletes)} 行 · 已暂存新增 ${number(repo.staged)} 行${repo.current?.binaryFiles ? ` · ${number(repo.current.binaryFiles)} 个二进制文件不计行数` : ''}</p>
        ${repo.current?.reason && repo.current.reason !== estimate?.reason ? `<p class="data-warning">${escape(repo.current.reason)}</p>` : ''}</details></div>`;
  }).join('');
  return `<section class="activity-section" aria-labelledby="git-lines-heading"><h3 id="git-lines-heading">Git 行数明细</h3>
    <div class="git-list">${committedRow}</div>
    <h4>当前工作区快照 ${escape(data.date)}</h4>
    ${data.error ? `<p class="data-warning">${escape(data.error)}${data.stale ? '；以下为上次结果，当前值未确认' : ''}</p>` : ''}
    ${repos ? `<div class="git-list">${repos}</div>` : !data.error ? `<p class="base">${snapshot ? '当前未发现可读取的 Git 项目。' : '正在读取当前工作区改动…'}</p>` : ''}
    <details class="source-details"><summary>统计说明与数据来源</summary>
      <p class="base">${escape(state?.coverage || '范围合计按本机留存的个人提交统计。')}</p>
      <p class="base">当前工作区快照包含相对 HEAD 的已暂存、未暂存和未跟踪改动，删除行单列。工作区的非 AI 行数包含未归因行。待提交估算按仓库的 .git-ai-ignore 过滤。</p>
      ${[...(state?.warnings || []), ...(data.warnings || [])].map(warning => `<p class="data-warning">${escape(warning)}</p>`).join('')}</details></section>`;

}

function usageField(field) {
  if (!field) return '—';
  if (field.value !== null && field.value !== undefined) return number(field.value);
  return field.known > 0 ? `${number(field.known)} <small>已确认 · 缺 ${number(field.missing)} 次</small>`
    : `—${field.missing ? ` <small>缺 ${number(field.missing)} 次</small>` : ''}`;
}

function percentText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value > 0 && value < 0.01 ? '<0.01%' : `${value.toFixed(2)}%`;
}

/** 图形只限制绘制宽度，文字保留真实百分比；缺字段时显示确认下限。 */
function quotaProgressHtml(usage, label) {
  const exact = usage?.percent != null;
  const value = exact ? usage.percent : usage?.knownPercent;
  const known = !exact && usage?.missing > 0 && usage?.known > 0;
  const text = exact ? percentText(value) : known ? `至少 ${percentText(value)}（已确认）` : '—（未确认）';
  const width = typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
  // 容量型指标：占用越高越危险，80% 转黄、100% 转红。缺项时数字只是下限，优先按口径不完整标黄，
  // 避免把“至少 X（已确认）”的偏低读数误读为完全安全。
  const tone = !exact && usage?.missing > 0 ? TONE_YELLOW : capacityTone(value);
  return `<div class="quota-percentage ${toneClass(tone)}${value > 100 ? ' quota-exceeded' : ''}">${escape(text)}</div>`
    + `<div class="quota-progress" role="progressbar" aria-label="${escape(label)}本地用量百分比" aria-valuemin="0" aria-valuemax="100"${width !== null && (exact || known) ? ` aria-valuenow="${width}"` : ''} aria-valuetext="${escape(text)}">`
    + `<span class="tone-${tone}" style="width:${width !== null && (exact || known) ? width : 0}%"></span></div>`;
}

function quotaSummaryHtml(usage, shared) {
  if (!usage) return '';
  const percent = usage.percent != null ? usage.percent : usage.knownPercent;
  const tone = capacityTone(percent);
  const usedText = usage.used != null ? `<span class="${toneClass(tone)}">${number(usage.used)}</span>`
    : usage.known > 0 ? `${number(usage.known)}（已确认小计）` : '—';
  const balance = usage.remaining == null ? '' : usage.remaining >= 0 ? ` · 本地估算剩余 ${number(usage.remaining)}` : ` · <span class="${toneClass(TONE_RED)}">本地估算超出 ${number(-usage.remaining)}</span>`;
  return `<div class="quota-summary"><div class="label">${shared ? '共享额度已用 · 本地估算' : '独立额度合计占用 · 本地估算'}</div>`
    + quotaProgressHtml(usage, shared ? '内置模型额度' : '托管模型额度合计')
    + `<p class="base">本周期 ${usedText} / ${number(usage.quota)} Token${balance}</p>`
    + `<p class="base">${shared ? '全部内置模型共用此额度' : '仅合计已配置模型，各模型额度独立、不可互借'}</p></div>`;
}

function providerQuotaTableHtml(quota) {
  if (!quota) return '';
  const rows = quota.providerModels.map(model => `<tr><th scope="row">${escape(model.name)}</th>`
    + `<td>${usageField(model.total)}</td><td>${number(model.quota)}</td>`
    + `<td>${quotaProgressHtml(model.usage, model.name)}</td></tr>`).join('');
  const unmapped = quota.unmapped.length ? `<p class="data-warning">以下托管模型未匹配额度，不计入上方合计百分比：</p><ul class="unmapped-models">`
    + quota.unmapped.map(model => `<li>${escape(model.name)} · ${usageField(model.total)} Token · 百分比未确认</li>`).join('') + '</ul>' : '';
  return `<h4 class="provider-quota-heading">托管模型 · 各模型周期用量</h4><div class="usage-table-wrap" role="region" aria-label="托管模型独立额度百分比" tabindex="0">`
    + `<table class="usage-table quota-model-table"><thead><tr><th scope="col">模型</th><th scope="col">本周期已用 Token</th><th scope="col">独立额度 Token</th><th scope="col">已用百分比（本地估算）</th></tr></thead><tbody>${rows}</tbody></table></div>${unmapped}`;
}

/** 查询用量只展示所选日期与当前席位周期的交集，额度仍按整周期计算。 */
function rangeUsageHtml(data) {
  const heading = '<h3 id="range-usage-heading">查询范围 Token 用量 · 本地</h3>';
  const dates = data?.startDate && data?.endDate
    ? `<p class="base">实际统计：${escape(data.startDate)} 至 ${escape(data.endDate)} · 本地时间 · 含首尾日期</p>` : '';
  const scope = data?.cycle ? `<p class="base">顶部查询：${escape(data.requestedRange?.startDate)} 至 ${escape(data.requestedRange?.endDate)} · 仅统计当前席位周期（${escape(data.cycle.startDate)} 至 ${escape(data.cycle.endDate)}）内的用量</p>` : '';
  if (!data || data.error) return `<section class="activity-section" aria-labelledby="range-usage-heading">${heading}${scope}${dates}<p class="data-warning">${escape(data?.error || '正在读取查询范围用量…')}</p></section>`;
  if (data.outsideCycle) return `<section class="activity-section" aria-labelledby="range-usage-heading">${heading}${scope}<p class="base">所选日期与当前席位周期无交集，本周期内的查询用量为 0 Token。</p></section>`;
  const groups = data.groups.filter(group => ['trae', 'provider'].includes(group.key) || group.calls > 0);
  const cells = item => `<td>${number(item.calls)}</td><td>${usageField(item.fields.input)}</td><td>${usageField(item.fields.output)}</td><td>${usageField(item.fields.total)}</td>`;
  const models = groups.flatMap(group => group.models.map(model => `<tr><th scope="row">${escape(model.displayName || model.label)}</th><td>${escape(group.label)}</td>${cells(model)}</tr>`)).join('');
  return `<section class="activity-section" aria-labelledby="range-usage-heading">${heading}${scope}${dates}
    <p class="base">跟随顶部日期查询 · ${number(data.calls)} 次模型请求 · 席位额度百分比仍按下方完整周期计算</p>
    ${data.identityNote ? `<p class="data-warning">${escape(data.identityNote)}</p>` : ''}
    ${!data.calls ? '<p class="base">所选日期范围没有本地请求记录。</p>' : ''}
    <div class="usage-table-wrap" role="region" aria-label="查询范围各类模型 Token 用量" tabindex="0"><table class="usage-table"><thead><tr><th scope="col">模型来源</th><th scope="col">请求</th><th scope="col">输入 Token</th><th scope="col">输出 Token</th><th scope="col">总 Token</th></tr></thead><tbody>
      ${groups.map(group => `<tr><th scope="row">${escape(group.label)}</th>${cells(group)}</tr>`).join('')}
    </tbody></table></div>
    <details class="source-details"><summary>查询范围模型明细与统计口径</summary>
      ${models ? `<div class="usage-table-wrap" role="region" aria-label="查询范围各模型 Token 用量" tabindex="0"><table class="usage-table"><thead><tr><th scope="col">模型</th><th scope="col">来源</th><th scope="col">请求</th><th scope="col">输入 Token</th><th scope="col">输出 Token</th><th scope="col">总 Token</th></tr></thead><tbody>${models}</tbody></table></div>` : ''}
      <p class="base">${escape(data.source)}</p>${(data.warnings || []).map(warning => `<p class="data-warning">${escape(warning)}</p>`).join('')}</details>
    <p class="base">${escape(data.limitation)}</p></section>`;
}

function personalUsageHtml(data) {
  const heading = `<div class="usage-heading"><h3 id="personal-usage-heading">个人用量 · 本地${data?.cycle ? '（席位周期）' : ''}</h3><button id="usage-configure" class="action-button" type="button">周期与额度配置</button></div>`;
  if (!data || data.error) return `<section class="activity-section" aria-labelledby="personal-usage-heading">${heading}<p class="data-warning">${escape(data?.error || '正在读取本地个人用量…')}</p></section>`;
  const cards = data.groups.filter(group => ['trae', 'provider'].includes(group.key) || group.calls > 0).map(group => `<article class="card usage-card" data-model-source="${escape(group.key)}">
    <h4>${escape(group.label)}</h4>
    ${group.key === 'trae' ? quotaSummaryHtml(data.quota?.trae, true) : group.key === 'provider' ? quotaSummaryHtml(data.quota?.provider, false) : ''}
    <div class="value">${number(group.calls)} <span class="unit">次模型请求</span></div>
    <dl class="usage-fields"><div><dt>输入 Token</dt><dd>${usageField(group.fields.input)}</dd></div>
      <div><dt>输出 Token</dt><dd>${usageField(group.fields.output)}</dd></div>
      <div><dt>总 Token</dt><dd>${usageField(group.fields.total)}</dd></div></dl>
    <details class="source-details"><summary>模型明细与其他字段</summary>
      <p class="base">推理 Token：${usageField(group.fields.reasoning)}<br>缓存读取：${usageField(group.fields.cacheRead)}<br>缓存写入：${usageField(group.fields.cacheWrite)}<br>本地 item_token_usage 增量：${usageField(group.fields.deltaInput)}（非服务端账单）</p>
      ${group.models.length ? `<div class="usage-table-wrap" role="region" aria-label="${escape(group.label)}模型用量明细" tabindex="0"><table class="usage-table"><thead><tr><th scope="col">模型</th><th scope="col">请求</th><th scope="col">输入</th><th scope="col">输出</th><th scope="col">总 Token</th></tr></thead><tbody>
      ${group.models.map(model => `<tr><th scope="row">${escape(model.displayName || model.label)}</th><td>${number(model.calls)}</td><td>${usageField(model.fields.input)}</td><td>${usageField(model.fields.output)}</td><td>${usageField(model.fields.total)}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="base">本周期没有本地请求记录。</p>'}</details></article>`).join('');
  return `<section class="activity-section" aria-labelledby="personal-usage-heading">${heading}
    <p class="base">${escape(data.startDate)} 至 ${escape(data.endDate)} · ${number(data.calls)} 次模型请求 · 无需登录服务账号</p>
    ${data.cycle ? `<p class="cycle-reset">席位额度将于 <strong>${escape(data.cycle.resetDate)}</strong> 重置 · 每月 ${number(data.cycle.cycleStartDay)} 日开始新周期</p><p class="base">个人用量固定按席位周期统计，独立于上方效能日期筛选。</p>` : ''}
    ${data.identityNote ? `<p class="data-warning">${escape(data.identityNote)}</p>` : ''}
    <div class="grid">${cards}</div>${providerQuotaTableHtml(data.quota)}<p class="base">${escape(data.limitation)}</p>
    <p class="base">${data.quota ? escape(data.quota.source) : '服务端账单 / 余额：本地无对应账单记录，暂不展示。'}</p>
    <details class="source-details"><summary>统计口径与覆盖</summary><p class="base">${escape(data.source)}</p>
      ${(data.warnings || []).map(warning => `<p class="data-warning">${escape(warning)}</p>`).join('')}</details></section>`;
}

const ACTIVITY_CSS = `
/* 与效能页共用的间距 / 圆角标尺，保证两个页面视觉一致 */
:root{--te-1:4px;--te-2:8px;--te-3:12px;--te-4:16px;--te-5:20px;--te-6:24px;--te-radius:6px}
.activity-section{margin:var(--te-6) 0 0;padding:var(--te-4) 0 0;border-top:1px solid var(--vscode-panel-border)}
.activity-section h3{font-size:1.1em;margin:0 0 var(--te-3);font-weight:600}
.activity-section h4{font-size:1em;margin:0 0 var(--te-2);font-weight:600;overflow-wrap:anywhere}
.activity-section .base{overflow-wrap:anywhere;line-height:1.6;margin:var(--te-1) 0}
.line-pair{display:flex;flex-wrap:wrap;gap:var(--te-3) var(--te-6);margin:var(--te-3) 0}.line-pair>div{flex:1 1 120px;min-width:110px}
.line-pair dt{font-size:.9em;opacity:.75}.line-pair dd{margin:var(--te-1) 0;font-size:1.5em;font-weight:600;font-variant-numeric:tabular-nums}.line-pair small{font-size:.62em;font-weight:400;opacity:.75}
.commit-summary{display:flex;flex-wrap:wrap;gap:var(--te-2) var(--te-5);margin:var(--te-3) 0}.commit-summary>div{flex:1 1 84px;min-width:80px}.commit-summary dt{font-size:.85em;opacity:.75}.commit-summary dd{margin:var(--te-1) 0;font-size:1.2em;font-weight:600;font-variant-numeric:tabular-nums}.commit-summary small{font-size:.72em;font-weight:400;opacity:.75}
/* Git 列表：紧凑行替代大卡片，主读数与占比同行，明细压缩为键值行 */
.git-list{border:1px solid var(--vscode-panel-border);border-radius:var(--te-radius);overflow:hidden;margin:var(--te-2) 0}
.git-row{padding:var(--te-2) var(--te-3);border-bottom:1px solid var(--vscode-panel-border)}
.git-row:last-child{border-bottom:0}
.git-row-main{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--te-1) var(--te-3)}
.git-row-name{font-weight:600;overflow-wrap:anywhere;min-width:0}
.git-row-primary{font-size:1.25em;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.git-row-primary .unit{font-size:.62em;font-weight:400;opacity:.75}
.git-row-detail{display:flex;flex-wrap:wrap;align-items:center;gap:var(--te-2);margin-top:var(--te-1)}
.git-row-detail .progress{flex:0 0 240px;margin:0}
.git-row-detail .base{margin:0;font-size:.88em}
.git-row-meta{margin-top:var(--te-1);font-size:.88em;opacity:.78;overflow-wrap:anywhere}
.git-row .data-warning{margin:var(--te-1) 0 0}
.git-row .repo-change-details{margin-top:var(--te-1);padding-top:0;border-top:0}
.source-details{margin-top:var(--te-3)}
.repo-change-details summary,.source-details summary{cursor:pointer;min-height:28px;padding:var(--te-1) 0;color:var(--vscode-textLink-foreground,inherit)}
.data-warning{font-size:.9em;line-height:1.55;color:var(--vscode-descriptionForeground,var(--vscode-foreground));border-left:2px solid var(--vscode-charts-orange);padding:var(--te-1) var(--te-3);margin:var(--te-2) 0;overflow-wrap:anywhere}
.usage-fields{margin:var(--te-2) 0}.usage-fields>div{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:var(--te-1) var(--te-3);padding:var(--te-1) 0;border-bottom:1px solid var(--vscode-panel-border)}
.usage-fields>div:last-child{border-bottom:0}.usage-fields dt{font-size:.9em;opacity:.8}.usage-fields dd{margin:0;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;text-align:right}
.usage-table-wrap{overflow-x:auto;max-width:100%;border:1px solid var(--vscode-panel-border);border-radius:var(--te-radius)}
.usage-table{border-collapse:collapse;width:100%;font-size:.88em;font-variant-numeric:tabular-nums}
.usage-table th,.usage-table td{padding:var(--te-2) var(--te-3);text-align:right;border-bottom:1px solid var(--vscode-panel-border);white-space:nowrap}
.usage-table thead th{position:sticky;top:0;background:var(--vscode-editor-background);font-weight:600;opacity:.85;z-index:1}
.usage-table tbody tr:last-child th,.usage-table tbody tr:last-child td{border-bottom:0}
.usage-table tbody tr:hover{background:var(--vscode-list-hoverBackground,transparent)}
.usage-table th:first-child{text-align:left;overflow-wrap:anywhere;min-width:100px;white-space:normal}
.usage-table small{display:block;opacity:.7}
button:focus-visible,summary:focus-visible,.usage-table-wrap:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:2px}
.activity-section .grid{grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:var(--te-3)}
.usage-heading{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--te-2)}.usage-heading h3{margin:0}
.cycle-reset{font-size:.95em;margin:var(--te-2) 0;padding:var(--te-2) var(--te-3);border-left:2px solid var(--vscode-charts-yellow);background:var(--vscode-textBlockQuote-background,transparent)}
.quota-summary{margin:var(--te-2) 0 var(--te-4);padding-bottom:var(--te-3);border-bottom:1px solid var(--vscode-panel-border)}
.quota-percentage{font-size:1.5em;font-weight:600;font-variant-numeric:tabular-nums;line-height:1.2;overflow-wrap:anywhere}.quota-exceeded{color:var(--vscode-charts-red,var(--vscode-foreground))}
.quota-progress{height:7px;border-radius:4px;background:var(--vscode-input-background);border:1px solid var(--vscode-panel-border);overflow:hidden;margin:var(--te-1) 0 var(--te-2)}
.quota-progress span{height:100%;display:block;background:var(--vscode-progressBar-background,var(--vscode-button-background));transition:width .2s ease}
.provider-quota-heading{margin-top:var(--te-5)!important}.quota-model-table th:first-child{min-width:220px;max-width:360px}.quota-model-table td:last-child{min-width:140px}
.quota-model-table .quota-percentage{font-size:1em}.quota-model-table .quota-progress{margin-bottom:0}.unmapped-models{font-size:.9em;overflow-wrap:anywhere;padding-left:var(--te-4)}
@media(max-width:560px){.line-pair>div,.commit-summary>div{flex-basis:100%}.git-row-detail .progress{flex-basis:100%;max-width:none}.git-row-primary{font-size:1.15em}.usage-table th:first-child{min-width:84px}.quota-model-table th:first-child{min-width:140px;max-width:none}}
/* 摘要卡小图标与底部说明：与效能指标卡共用同一套间距标尺 */
.te-icon{width:14px;height:14px;flex:0 0 auto;vertical-align:-2px;opacity:.82}
.card-foot{margin-top:auto;padding-top:var(--te-2);border-top:1px solid var(--vscode-panel-border);font-size:.78em;opacity:.68;line-height:1.45;overflow-wrap:anywhere}
/* 数值语义色：红=提醒、黄=预警、绿=安全、灰=未知。仅辅助，文案与符号同时表达状态 */
.value.state-red,.git-row-primary .state-red{color:var(--vscode-charts-red,#f14c4c)}
.value.state-yellow,.git-row-primary .state-yellow{color:var(--vscode-charts-yellow,#cca700)}
.value.state-green,.git-row-primary .state-green{color:var(--vscode-charts-green,#89d185)}
.value.state-gray,.git-row-primary .state-gray{color:var(--vscode-disabledForeground,#888)}
/* 额度进度条需覆盖 .quota-progress span 的默认底色，故提高选择器特异性 */
.quota-progress span.tone-red{background:var(--vscode-charts-red,#f14c4c)}
.quota-progress span.tone-yellow{background:var(--vscode-charts-yellow,#cca700)}
.quota-progress span.tone-green{background:var(--vscode-charts-green,#89d185)}
.quota-progress span.tone-gray{background:var(--vscode-disabledForeground,#888)}
`;

module.exports = { gitLinesHtml, personalUsageHtml, rangeUsageHtml, gitSummaryCardHtml, rangeSummaryCardHtml, cardIcon, usageField, quotaProgressHtml, percentText, ACTIVITY_CSS };
