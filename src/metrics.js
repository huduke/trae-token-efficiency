'use strict';
const { aiLineDisplay } = require('./ai-line-display');
const { gitLinesHtml, personalUsageHtml, rangeUsageHtml, gitSummaryCardHtml, rangeSummaryCardHtml, cardIcon, ACTIVITY_CSS } = require('./activity-view');
const { contributionCardHtml } = require('./ai-contribution-view');
const { attributionDiagnosticsHtml, ATTRIBUTION_CSS } = require('./attribution-diagnostics-view');
const { TONE_YELLOW, statusTone, integrityTone, toneClass } = require('./tone');

/** 加权效能计算、状态栏与明细页格式化。 */

/** 默认输入 token 权重；用户可在设置中覆盖。 */
const DEFAULT_INPUT_WEIGHT = 0.05;

/** 默认基准值：人均交互次数（次/人/天）与基准加权效能（Token/行）。 */
const DEFAULT_BASELINE_INTERACTIONS = null;
const DEFAULT_BASELINE_EFFICIENCY = null;

// 与主扩展保持同一临时提示；完整总数仍未知，不能把确认小计描述成完整历史。
const PARTIAL_LINES_NOTE = '历史不完整，按已确认 AI 行数计算效能（临时口径）';

/**
 * 计算加权 Token 效能 = (输入×权重 + 输出) ÷ AI 生成行数。
 * inputMode: 'exact' 用完整 prompt 累加（默认），'delta' 用实际计费增量。
 * 临时允许确认行数小计作分母；必要 Token 缺失或没有正的确认行数时仍返回 null。
 */
function calculate(data, inputWeight = DEFAULT_INPUT_WEIGHT, inputMode = 'exact') {
  const reasons = [];
  const inputTokens = data ? inputMode === 'delta' ? data.deltaInputTokens : data.inputTokens : null;
  const lines = aiLineDisplay(data);
  const partialLines = lines.state === 'partial';
  // 输出明确包含推理时不重复计入；未明确包含且推理未知时，不能补成零。
  const reasoning = data?.outputIncludesReasoning ? 0 : data?.reasoningTokens ?? null;
  if (inputTokens == null) reasons.push(`输入 Token(${inputMode}) 未知`);
  if (data?.outputTokens == null) reasons.push('输出 Token 未知');
  if (reasoning == null) reasons.push('推理 Token 未知');
  if (lines.value == null) reasons.push('AI 生成行数未知');
  if (lines.value === 0) reasons.push('范围内无 AI 生成行');

  // 分子可独立展示；仅借用确认小计计算，不修改采集对象的 aiLines 或缺失原因。
  const inputWeighted = inputTokens == null ? null : inputTokens * inputWeight;
  const numerator = inputWeighted == null || data?.outputTokens == null || reasoning == null
    ? null : inputWeighted + data.outputTokens + reasoning;
  const value = numerator == null || lines.value == null || lines.value <= 0 ? null : numerator / lines.value;
  if (partialLines && value != null) reasons.push(PARTIAL_LINES_NOTE);
  return {
    value,
    numerator,
    reasons,
    inputMode,
    partialLines,
    components: numerator == null ? null : {
      input: inputTokens,
      inputWeight,
      inputWeighted,
      output: data.outputTokens,
      reasoningIncluded: reasoning,
      aiLines: lines.value,
    },
  };
}

/** 指标状态：优于 / 接近 / 低于基准，以及数据未知。 */
const STATUS_BETTER = 'better';
const STATUS_NEAR = 'near';
const STATUS_WORSE = 'worse';
const STATUS_UNKNOWN = 'unknown';

/** 人均基准是参考值而非合格线：默认 ±10% 视作接近基准，避免二态化制造焦虑。 */
const DEFAULT_TOLERANCE = 0.1;

/**
 * 判定单项相对基准的状态。
 * direction: 'lower' 表示越低越好（效能 = 每行 Token 成本）；'higher' 表示越高越好（Agent交互）。
 * 值为空或非有限数时返回 unknown，不补零。
 */
function evaluateStatus(value, baseline, direction, tolerance = DEFAULT_TOLERANCE) {
  const v = value == null ? NaN : Number(value);
  const b = baseline == null ? NaN : Number(baseline);
  if (!Number.isFinite(v) || !Number.isFinite(b) || b <= 0) {
    return { state: STATUS_UNKNOWN, direction };
  }
  const tol = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : DEFAULT_TOLERANCE;
  const lower = b * (1 - tol);
  const upper = b * (1 + tol);
  if (direction === 'lower') {
    if (v <= lower) return { state: STATUS_BETTER, direction };
    if (v >= upper) return { state: STATUS_WORSE, direction };
    return { state: STATUS_NEAR, direction };
  }
  if (v >= upper) return { state: STATUS_BETTER, direction };
  if (v <= lower) return { state: STATUS_WORSE, direction };
  return { state: STATUS_NEAR, direction };
}

/**
 * 达成度：归一到 0..1 并封顶 100%，让两根进度条语义一致（越高越好）。
 * 越低越好的指标用 baseline / value；越高越好的指标用 value / baseline。
 */
function achievementRatio(value, baseline, direction) {
  if (value == null || baseline == null) return null;
  const v = Number(value);
  const b = Number(baseline);
  if (!Number.isFinite(v) || !Number.isFinite(b) || b <= 0 || v < 0) return null;
  const raw = direction === 'lower' ? b / v : v / b;
  return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : null;
}

/**
 * 改进方向符号：效能高于基准 → ▼ 需降低；Agent低于基准 → ▲ 需提高。
 * 用实心三角而非线箭头，视觉更醒目，表达"建议改进方向"，不是数据趋势、也不是当前值偏离方向。
 * plain=true 返回普通字符（用于 markdown / HTML），否则返回 VSCode codicon。
 */
function improvementArrow(state, direction, plain = false) {
  let key = '';
  if (state === STATUS_WORSE) key = direction === 'lower' ? 'down' : 'up';
  else if (state === STATUS_BETTER) key = 'check';
  else if (state === STATUS_NEAR) key = 'dash';
  if (!key) return ''; // 未知态无符号，避免把未知误读成"需要改进"
  const codicons = { down: '$(triangle-down)', up: '$(triangle-up)', check: '$(check)', dash: '$(dash)' };
  const glyphs = { down: '▼', up: '▲', check: '✓', dash: '–' };
  return (plain ? glyphs : codicons)[key];
}

/** Unicode 进度条：markdown tooltip 不支持 CSS，用方块字符表达达成度。 */
function unicodeBar(ratio, width = 10) {
  if (ratio == null || !Number.isFinite(ratio)) return '░'.repeat(width);
  const filled = Math.max(0, Math.min(width, Math.round(ratio * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

/**
 * 单项对比的结构化结果，状态栏 / tooltip / 明细页共用同一套判定与文案。
 * labels 可覆盖优劣描述词；unit 需自带前导空格（如 ' 次'）。
 */
function metricAssessment(value, baseline, direction, unit, labels = {}) {
  const ev = evaluateStatus(value, baseline, direction);
  const ratio = achievementRatio(value, baseline, direction);
  const base = {
    state: ev.state,
    direction,
    value: value == null ? null : Number(value),
    baseline: baseline == null ? null : Number(baseline),
    ratio,
    arrow: improvementArrow(ev.state, direction),
    glyph: improvementArrow(ev.state, direction, true),
  };
  if (ev.state === STATUS_UNKNOWN) {
    return { ...base, badge: '基准未知', gapText: '', adviceText: '' };
  }
  const v = Number(value);
  const b = Number(baseline);
  const diff = v - b;
  const pct = b === 0 ? 0 : (diff / b) * 100;
  const pctText = `${diff >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(0)}%`;
  const gapAbs = Math.abs(diff).toFixed(2);
  const highWord = labels.high || (direction === 'lower' ? '成本偏高' : '使用更多');
  const lowWord = labels.low || (direction === 'lower' ? '成本更低' : '使用偏少');
  const cmpWord = diff > 0 ? '高于' : '低于';
  let badge;
  let gapText;
  let adviceText;
  if (ev.state === STATUS_WORSE) {
    const worseWord = direction === 'lower' ? highWord : lowWord;
    badge = `${cmpWord}人均基准 · ${worseWord}`;
    gapText = `比基准${direction === 'lower' ? '高' : '少'} ${gapAbs}${unit}（${pctText}）`;
    adviceText = direction === 'lower' ? '需降低至基准以下' : '需提高至基准以上';
  } else if (ev.state === STATUS_BETTER) {
    badge = `优于人均基准 · ${direction === 'lower' ? lowWord : highWord}`;
    gapText = `比基准${direction === 'lower' ? '低' : '多'} ${gapAbs}${unit}（${pctText}）`;
    adviceText = '';
  } else {
    badge = '接近人均基准';
    gapText = `在人均基准 ±${(DEFAULT_TOLERANCE * 100).toFixed(0)}% 内`;
    adviceText = '';
  }
  return { ...base, diff, pct, pctText, badge, gapText, adviceText };
}

/** 状态对应的主题色 ID；未知返回 null，状态栏保持默认灰、不标红。 */
function statusThemeId(state, worseId = 'charts.red') {
  if (state === STATUS_WORSE) return worseId;
  if (state === STATUS_NEAR) return 'charts.yellow';
  if (state === STATUS_BETTER) return 'charts.green';
  return null;
}

/** 状态栏主文本：效能 + Agent 交互次数，附建议改进方向实心三角。 */
function statusText(eff, interactions, baseline) {
  const effText = eff && eff.value != null ? eff.value.toFixed(2) : '—';
  const partialNote = eff?.value != null && eff.partialLines ? '（临时）' : '';
  const agentText = interactions == null ? '—' : String(interactions);
  let effArrow = '';
  let agentArrow = '';
  if (baseline) {
    effArrow = improvementArrow(evaluateStatus(eff && eff.value, baseline.efficiency, 'lower').state, 'lower');
    agentArrow = improvementArrow(evaluateStatus(interactions, baseline.interactions, 'higher').state, 'higher');
  }
  return `$(pulse) 效能 ${effText}${partialNote}${effArrow ? ' ' + effArrow : ''} · Agent ${agentText}${agentArrow ? ' ' + agentArrow : ''}`;
}

/** 单项与基准的对比：差值与相对倍率；任一侧缺失时返回 null。 */
function compareToBaseline(value, baseline) {
  if (value == null || baseline == null || !Number.isFinite(Number(baseline))) return null;
  const b = Number(baseline);
  return { value, baseline: b, diff: value - b, ratio: b === 0 ? null : value / b };
}

/**
 * 判断是否需要重建明细面板：
 * 多个残留标签，或面板引用丢失但仍有标签 → 重建；否则复用。
 * 抽成纯函数便于测试，避免宿主重启后出现多个空面板。
 */
function shouldRebuildPanel(panelExists, tabCount) {
  return tabCount > 1 || (!panelExists && tabCount > 0);
}

const DETAIL_VIEW_TYPE = 'tokenEfficiency.details';
/** 明细页 viewType 匹配：兼容宿主给 webview tab 加的 mainThreadWebview- 前缀。 */
function isDetailViewType(viewType) {
  if (typeof viewType !== 'string') return false;
  return viewType === DETAIL_VIEW_TYPE || viewType.endsWith('-' + DETAIL_VIEW_TYPE);
}

/** 生成基准对比结果。 */
function baselineCompare(data, eff, baseline = {}) {
  return {
    efficiency: compareToBaseline(eff && eff.value, baseline.efficiency),
    interactions: compareToBaseline(data && data.agentInteractions, baseline.interactions),
  };
}

/** 范围统计时，把按天配置的Agent基准换算为所选自然日总基准。 */
function baselineForRange(data, baseline = {}) {
  const days = data && Number.isInteger(data.rangeDays) && data.rangeDays > 0 ? data.rangeDays : 1;
  return {
    ...baseline,
    interactions: baseline.interactions == null ? baseline.interactions : baseline.interactions * days,
  };
}

/** Agent交互主读数统一按范围合计展示，不再随单日/多日切换人均口径。 */
function interactionBaselineUnit() {
  return ' 次（范围合计）';
}

/**
 * 查询范围内日均Agent 交互次数：范围合计 ÷ 自然日数。
 * 次数未知或天数无效时返回 null（不补零）；单日范围等于合计。
 */
function interactionAverage(data) {
  const total = data && data.agentInteractions;
  const days = data && data.rangeDays;
  if (total == null || !Number.isFinite(total) || !Number.isInteger(days) || days < 1) return null;
  return total / days;
}

/**
 * 把对比结果格式化为一句话；不再输出裸倍率（方向歧义源）。
 * 保留 `基准 X` 前缀以兼容既有调用方与测试，差值表述改为人话并带改进方向。
 */
function formatCompare(cmp, unit, lowerIsBetter = false) {
  if (!cmp) return '基准未知';
  const asm = metricAssessment(cmp.value, cmp.baseline, lowerIsBetter ? 'lower' : 'higher', unit);
  if (asm.state === STATUS_UNKNOWN) return `基准 ${cmp.baseline.toFixed(2)}${unit}`;
  const sign = cmp.diff > 0 ? '+' : '';
  return `基准 ${cmp.baseline.toFixed(2)}${unit} · ${asm.badge} · 差值 ${sign}${cmp.diff.toFixed(2)}${unit}`;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * tooltip 明细：状态徽标 + 人话差距 + 达成度进度条 + 改进建议，再列分项来源与缺失原因。
 * baseline 可选；缺失时显示「基准未知」，不补零。tooltip 传纯文本，故用 Unicode 实心三角而非 codicon。
 */
function tooltip(data, eff, updatedAt, baseline) {
  const lineDisplay = aiLineDisplay(data);
  const incompleteLines = lineDisplay.state === 'partial' || lineDisplay.state === 'unconfirmed';
  const comparisonBaseline = baselineForRange(data, baseline);
  const effAsm = metricAssessment(eff && eff.value, comparisonBaseline.efficiency, 'lower', ' Token/行', { high: '成本偏高', low: '成本更低' });
  const intAsm = metricAssessment(data && data.agentInteractions, comparisonBaseline.interactions, 'higher', ' 次', { high: '使用更多', low: '使用偏少' });
  const effHead = `${effAsm.glyph ? effAsm.glyph + ' ' : ''}${effAsm.badge} · 加权效能 ${eff.value == null ? '不可计算' : eff.value.toFixed(2)} Token/行`;
  const intHead = `${intAsm.glyph ? intAsm.glyph + ' ' : ''}${intAsm.badge} · Agent交互 ${data.agentInteractions == null ? '未知' : data.agentInteractions} 次`;
  const lines = [
    `**Token 效能**（${data.date}）`,
    '',
    effHead,
    eff.value != null && eff.partialLines ? PARTIAL_LINES_NOTE : null,
    effAsm.gapText ? `差距：${effAsm.gapText}${effAsm.adviceText ? ' · ' + effAsm.adviceText : ''}` : null,
    effAsm.ratio != null ? `进度：${unicodeBar(effAsm.ratio)} 达成度 ${Math.round(effAsm.ratio * 100)}%` : null,
    eff.numerator != null ? `分子：${eff.numerator.toFixed(1)}` : null,
    eff.components?.aiLines != null ? `分母：${eff.components.aiLines} 行（${eff.partialLines ? '已确认小计' : '完整行数'}）` : null,
    '',
    '**分项数值**',
    eff.components ? `输入(${eff.inputMode}) ${eff.components.input} × ${eff.components.inputWeight} = ${eff.components.inputWeighted.toFixed(1)}` : '输入：未知',
    `另一口径输入：exact ${data.inputTokens == null ? '未知' : data.inputTokens} / 增量 ${data.deltaInputTokens == null ? '未知' : data.deltaInputTokens}`,
    `输出 ${data.outputTokens == null ? '未知' : data.outputTokens}`,
    data.reasoningTokens != null ? `推理 ${data.reasoningTokens}${data.outputIncludesReasoning ? '（已含在输出中）' : '（单独计入）'}` : null,
    `AI 生成行数 ${lineDisplay.state === 'partial' ? `${lineDisplay.value} 行（已确认小计 · 历史不完整）` : lineDisplay.state === 'unconfirmed' ? '未确认 · 历史不完整' : lineDisplay.value == null ? '未知' : lineDisplay.value}`,
    incompleteLines ? `未确认操作 ${data.aiLineStats.unknownOperations} 次 · 未确认任务 ${data.aiLineStats.unknownTasks} 个；完整行数未知${eff.value == null ? '，暂不计算效能' : ''}` : null,
    incompleteLines && data.aiDiffInsertLines != null ? `原 diff 新增 ${data.aiDiffInsertLines} 行（核对用）` : null,
    '',
    '**Agent交互**',
    intHead,
    intAsm.gapText ? `差距：${intAsm.gapText}${intAsm.adviceText ? ' · ' + intAsm.adviceText : ''}` : null,
    intAsm.ratio != null ? `进度：${unicodeBar(intAsm.ratio)} 达成度 ${Math.round(intAsm.ratio * 100)}%` : null,
  ].filter(Boolean);

  if (data.agentBreakdown && Object.keys(data.agentBreakdown).length) {
    const top = Object.entries(data.agentBreakdown).sort((a, b) => b[1] - a[1]).slice(0, 5);
    lines.push('', 'Agent明细：');
    for (const [name, n] of top) lines.push(`- ${name} ×${n}`);
  }
  if (eff.reasons.length) {
    lines.push('', (eff.value == null ? '不可计算原因：' : '计算说明：') + eff.reasons.join('、'));
  }
  if (data.missing.length) {
    lines.push('', '缺失字段：' + data.missing.join('、'));
  }
  lines.push('', '数据来源：');
  for (const [k, v] of Object.entries(data.sources)) lines.push(`- ${k}: ${v}`);
  lines.push('', '三角＝建议改进方向（效能▼需降低 / Agent▲需提高），非数据趋势。');
  lines.push(`更新：${updatedAt || '未更新'} · 只读本地副本`);

  return lines.join('\n');
}

/** 状态 → 明细页配色类：红提醒 / 黄预警 / 绿安全 / 灰未知，未知不标红。 */
function assessmentTone(asm) {
  return statusTone(asm.state, asm.direction);
}

/** 生成单张指标卡的 HTML：状态徽标 + 数值 + 差距建议 + 达成度进度条。 */
function assessmentCardHtml(label, asm, valueText, unitText, footerHtml = '') {
  const tone = assessmentTone(asm);
  const pct = asm.ratio == null ? null : Math.round(asm.ratio * 100);
  const arrow = asm.glyph ? ' ' + asm.glyph : '';
  const gap = asm.gapText ? ` · ${asm.gapText}` : '';
  const advice = asm.adviceText ? ` · ${asm.adviceText}` : '';
  const progress = pct == null
    ? `<div class="base dim">基准 ${asm.baseline == null ? '未知' : asm.baseline.toFixed(2)} · 达成度未知</div>`
    : `<div class="progress" role="img" aria-label="达成度 ${pct}%"><span class="fill tone-${tone}" style="width:${pct}%"></span></div>`
      + `<div class="base dim">基准 ${asm.baseline.toFixed(2)} · 达成度 ${pct}%</div>`;
  return `<div class="card"><div class="label">${escapeHtml(label)} <span class="badge state-${tone}">${escapeHtml(asm.badge + arrow)}</span></div>`
    + `<div class="value state-${tone}">${escapeHtml(valueText)}<span class="unit"> ${escapeHtml(unitText)}</span></div>`
    + `<div class="base">${escapeHtml((gap + advice).replace(/^ · /, ''))}</div>${progress}${footerHtml}</div>`;
}

/** 生成范围级摘要：只陈述当前范围的对比结论，不编造历史趋势。 */
function summaryLine(effAsm, intAsm) {
  const effText = effAsm.state === STATUS_UNKNOWN
    ? '效能基准未知'
    : `效能${effAsm.badge}${effAsm.adviceText ? '，' + effAsm.adviceText : ''}`;
  const intText = intAsm.state === STATUS_UNKNOWN
    ? 'Agent基准未知'
    : `Agent${intAsm.badge}${intAsm.adviceText ? '，' + intAsm.adviceText : ''}`;
  return `当前范围：${effText}；${intText}。`;
}

/** 完整明细页 HTML：范围选择 + 核心指标卡 + 基准对比 + 计算明细。 */
function detailHtml(data, eff, baseline, updatedAt, lastError, rangeSelection = 'today', activity = {}) {
  const nonce = require('node:crypto').randomBytes(18).toString('base64');
  const queryRange = activity.queryRange || data;
  const rangeBaseline = baselineForRange(data, baseline);
  const cmp = baselineCompare(data, eff, rangeBaseline);
  const effText = eff && eff.value != null ? eff.value.toFixed(2) : '—';
  const intText = data && data.agentInteractions != null ? String(data.agentInteractions) : '—';
  const lineDisplay = aiLineDisplay(data);
  const linesText = lineDisplay.state === 'unconfirmed' ? '未确认' : lineDisplay.value == null ? '—' : String(lineDisplay.value);
  const incompleteLines = lineDisplay.state === 'partial' || lineDisplay.state === 'unconfirmed';
  const temporaryEfficiency = eff?.value != null && eff.partialLines;
  // 行数卡按数据完整性着色：完整绿、临时口径黄、未确认灰；数值本身不带好坏判断。
  const lineTone = integrityTone(lineDisplay.state);
  // 主读数和临时公式使用同一确认小计；完整总数仍未知，原 diff 不与小计相加。
  const linesNote = incompleteLines ? `<div class="base ai-line-status ${toneClass(TONE_YELLOW)}">${lineDisplay.state === 'partial' ? '已确认小计 · 历史不完整' : '历史不完整'}</div>
    <div class="base">未确认操作 ${data.aiLineStats.unknownOperations} 次 · 未确认任务 ${data.aiLineStats.unknownTasks} 个</div>
    ${data.aiDiffInsertLines != null ? `<div class="base">原 diff 新增 ${data.aiDiffInsertLines} 行（核对用）</div>` : ''}
    <div class="base">${temporaryEfficiency ? PARTIAL_LINES_NOTE : '完整行数未知，暂不计算效能'}</div>` : '';
  // 方向：效能越低越好，Agent越高越好；卡片与摘要共用同一套判定。
  const effAsm = metricAssessment(eff && eff.value, rangeBaseline.efficiency, 'lower', ' Token/行', { high: '成本偏高', low: '成本更低' });
  const intAsm = metricAssessment(data && data.agentInteractions, rangeBaseline.interactions, 'higher', interactionBaselineUnit(data), { high: '使用更多', low: '使用偏少' });
  const effCardHtml = assessmentCardHtml(temporaryEfficiency ? '加权 Token 效能（临时口径）' : '加权 Token 效能', effAsm, effText, 'Token/行');
  // Agent卡底部补充范围日均：合计已知时给出日均与天数口径，未知时说明原因、不补零。
  const intAvg = interactionAverage(data);
  const intDays = Number.isInteger(data?.rangeDays) && data.rangeDays > 0 ? data.rangeDays : null;
  const intAverageFoot = intAvg == null
    ? `<div class="card-foot">范围日均未知 · ${intDays ? `${intDays} 天交互次数缺失` : '范围天数缺失'}</div>`
    : intDays > 1
      ? `<div class="card-foot">范围日均 ${intAvg.toFixed(1)} 次/天 · ${intDays} 天合计 ${data.agentInteractions} 次（本地自然日 · 含首尾）</div>`
      : `<div class="card-foot">当日合计 ${data.agentInteractions} 次 · 单日范围日均同合计</div>`;
  const intCardHtml = assessmentCardHtml('Agent 交互次数', intAsm, intText, interactionBaselineUnit(data).trim() || '次', intAverageFoot);
  const gitCardHtml = gitSummaryCardHtml(activity.gitCommits);
  const rangeCardHtml = rangeSummaryCardHtml(activity.rangeUsage);
  const summaryText = summaryLine(effAsm, intAsm) + (temporaryEfficiency ? ` ${PARTIAL_LINES_NOTE}。` : '');
  const detailText = lastError
    ? escapeHtml(lastError)
    : data && eff
      ? tooltip(data, eff, updatedAt, baseline).replace(/\*\*/g, '')
      : '暂无数据';
  const selection = rangeSelection && typeof rangeSelection === 'object'
    ? rangeSelection
    : { kind: rangeSelection || 'today' };
  const selectedKind = selection.kind || 'today';
  const customStart = selection.kind === 'custom' ? selection.start : queryRange?.startDate || '';
  const customEnd = selection.kind === 'custom' ? selection.end : queryRange?.endDate || '';
  return `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
${ACTIVITY_CSS}
/* 页面容器：限宽居中，窄屏保留安全边距，避免长行文字贴边 */
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:var(--te-6) var(--te-5) 48px;line-height:1.6;max-width:1120px;margin:0 auto}
h2{margin:0 0 var(--te-1);font-size:1.35em;font-weight:600;letter-spacing:.2px}
h3{margin:var(--te-6) 0 var(--te-3);font-size:1.1em;font-weight:600}
/* 顶部标题与操作区：标题可收缩，按钮右对齐并整体换行 */
.header-row{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--te-5);margin-bottom:var(--te-5)}
.heading{min-width:0}
.sub{opacity:.68;font-size:.88em;margin-bottom:0}
.header-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--te-2)}
/* 表单控件：统一字号、圆角与间距 */
select,input,button{font:inherit;font-size:.92em;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--vscode-panel-border));border-radius:var(--te-radius);padding:5px 10px}
button{cursor:pointer;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:transparent;transition:background .15s ease}
button:hover{background:var(--vscode-button-hoverBackground)}
button:disabled{cursor:wait;opacity:.6}
/* 范围筛选：纵向分组，组别之间留白一致 */
.filters{display:flex;flex-direction:column;gap:var(--te-3);margin:0 0 var(--te-5);padding:var(--te-4);border:1px solid var(--vscode-panel-border);border-radius:var(--te-radius)}
.field{display:flex;flex-direction:column;gap:var(--te-1);font-size:.85em}
.field label{opacity:.75}
.range-group{display:flex;flex-wrap:wrap;gap:var(--te-2)}
.range-button,.query-button,.action-button{min-height:30px;padding:5px 12px;background:var(--vscode-button-secondaryBackground,var(--vscode-input-background));color:var(--vscode-button-secondaryForeground,var(--vscode-foreground));border-color:var(--vscode-button-border,var(--vscode-panel-border));font-size:.9em;border-radius:var(--te-radius)}
.range-button:hover,.query-button:hover,.action-button:hover{background:var(--vscode-button-secondaryHoverBackground,var(--vscode-button-background))}
.range-button.active{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:var(--vscode-focusBorder);font-weight:600}
.range-caption{opacity:.65;font-size:.85em}
.custom{display:flex;flex-wrap:wrap;align-items:end;gap:var(--te-3)}
.custom[hidden]{display:none}
.action-button{flex-shrink:0}
/* 摘要条：圆角收口，与卡片风格一致；信息色不参与三色状态语义 */
.summary{padding:var(--te-3) var(--te-4);margin:0 0 var(--te-5);border-left:3px solid var(--vscode-charts-blue,#3794ff);background:var(--vscode-textBlockQuote-background,transparent);border-radius:0 var(--te-radius) var(--te-radius) 0;font-size:.92em;line-height:1.6}
/* 卡片内操作区：按钮贴底并占满卡宽，提示文字紧随其后 */
.card-action{margin-top:auto;padding-top:var(--te-3);border-top:1px solid var(--vscode-panel-border);display:flex;flex-direction:column;gap:var(--te-2)}
.card-action .action-button{display:inline-flex;align-items:center;justify-content:center;gap:var(--te-2);width:100%;min-height:32px}
.task-hint{font-size:.78em;opacity:.68;overflow-wrap:anywhere;line-height:1.45}
/* 范围用量移入首排，贡献率与 Git 摘要各占半行，为归因明细留出宽度。 */
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--te-3);align-items:stretch}
.grid > .card:nth-child(n+5){grid-column:span 2}
.card{min-width:0;overflow-wrap:anywhere;border:1px solid var(--vscode-panel-border);border-radius:var(--te-radius);padding:var(--te-4);display:flex;flex-direction:column;gap:var(--te-2);background:var(--vscode-editor-background,transparent)}
.contribution-overview{display:flex;flex-wrap:wrap;align-items:center;gap:var(--te-3) var(--te-5)}
.contribution-rate{flex:1 1 130px}.contribution-counts{flex:1 1 210px}
.contribution-actions{display:flex;flex-wrap:wrap;gap:var(--te-2);margin-top:auto;padding-top:var(--te-2);border-top:1px solid var(--vscode-panel-border)}
${ATTRIBUTION_CSS}
.card-action .action-button{white-space:normal}
.label{opacity:.78;font-size:.88em;display:flex;flex-wrap:wrap;align-items:center;gap:var(--te-2)}
.value{font-size:1.8em;font-weight:600;line-height:1.2;margin:0;font-variant-numeric:tabular-nums}
.unit{font-size:.56em;font-weight:400;opacity:.72}
.base{font-size:.85em;opacity:.82;line-height:1.55}
.dim{opacity:.62;font-size:.8em}
.ai-line-status{font-weight:600;opacity:1}
.badge{display:inline-flex;align-items:center;font-size:.72em;font-weight:500;padding:2px 7px;border-radius:var(--te-radius);vertical-align:middle;opacity:1;line-height:1.5}
.state-red{color:var(--vscode-charts-red,#f14c4c)}
.state-yellow{color:var(--vscode-charts-yellow,#cca700)}.state-green{color:var(--vscode-charts-green,#89d185)}
.state-gray{color:var(--vscode-disabledForeground,#888)}
.badge.state-red{background:rgba(241,76,76,.12)}
.badge.state-yellow{background:rgba(204,167,0,.12)}.badge.state-green{background:rgba(137,209,133,.12)}
.badge.state-gray{background:rgba(136,136,136,.12)}
.progress{height:6px;border-radius:3px;background:var(--vscode-input-background);overflow:hidden;margin:var(--te-1) 0}
.progress .fill{display:block;height:100%;border-radius:3px;transition:width .2s ease}
.tone-red{background:var(--vscode-charts-red,#f14c4c)}
.tone-yellow{background:var(--vscode-charts-yellow,#cca700)}.tone-green{background:var(--vscode-charts-green,#89d185)}
.tone-gray{background:var(--vscode-disabledForeground,#888)}
.legend{font-size:.8em;opacity:.68;margin:var(--te-4) 0 0;line-height:1.6}
pre{white-space:pre-wrap;word-break:break-word;background:var(--vscode-textCodeBlock-background);padding:var(--te-4);border-radius:var(--te-radius);margin:0;font-size:.85em;line-height:1.65}
/* 中等宽度用两列；窄屏按阅读顺序排列。 */
@media(max-width:1000px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.grid > .card:nth-child(n+5){grid-column:auto}}
@media(max-width:720px){body{padding:var(--te-4) var(--te-4) 36px}.header-row{flex-direction:column;gap:var(--te-3)}.header-actions{width:100%;justify-content:flex-start}}
@media(max-width:520px){body{padding:var(--te-3) var(--te-3) 28px}.grid{grid-template-columns:1fr}.value{font-size:1.55em}.card{padding:var(--te-3)}}
</style></head><body>
<div class="header-row"><div class="heading">
<h2>${selectedKind === 'today' ? '当日 Token 效能' : 'Token 效能'} · ${escapeHtml(queryRange?.label || data?.date || '未知范围')}</h2>
<div class="sub" role="status" aria-atomic="true">${escapeHtml(updatedAt ? '本地更新于 ' + updatedAt : '本地尚未更新')} · 本地统计与个人提交贡献率</div>
</div><div class="header-actions"><button id="ai-lines-details" class="action-button" type="button" title="行数统计与 Git 提交占比校验">Git AI Lines</button><button id="refresh-data" class="action-button" type="button">刷新</button><button id="baseline-configure" class="action-button" type="button" title="打开本扩展全部设置">配置</button></div></div>
<div class="filters">
  <div class="range-group" role="group" aria-label="统计范围">
    <button class="range-button${selectedKind === 'today' ? ' active' : ''}" data-range="today" aria-pressed="${selectedKind === 'today'}" type="button">当天</button>
    <button class="range-button${selectedKind === '7' ? ' active' : ''}" data-range="7" aria-pressed="${selectedKind === '7'}" type="button">近 7 天</button>
    <button class="range-button${selectedKind === '30' ? ' active' : ''}" data-range="30" aria-pressed="${selectedKind === '30'}" type="button">近 30 天</button>
    <button class="range-button${selectedKind === 'month' ? ' active' : ''}" data-range="month" aria-pressed="${selectedKind === 'month'}" type="button">当月</button>
    <button class="range-button${selectedKind === 'custom' ? ' active' : ''}" data-range="custom" aria-pressed="${selectedKind === 'custom'}" type="button">自定义</button>
  </div>
  <div class="range-caption">${escapeHtml(queryRange?.startDate && queryRange?.endDate ? `${queryRange.startDate} 至 ${queryRange.endDate} · 本地时间 · 含首尾日期` : '选择统计范围')}</div>
  <div class="custom" id="custom-fields"${selectedKind === 'custom' ? '' : ' hidden'}>
    <div class="field"><label for="range-start">开始日期</label><input id="range-start" type="date" value="${escapeHtml(customStart)}"></div>
    <div class="field"><label for="range-end">结束日期</label><input id="range-end" type="date" value="${escapeHtml(customEnd)}"></div>
    <button id="apply-custom" class="query-button" type="button">查询</button>
  </div>
</div>
<div class="summary">${escapeHtml(summaryText)}</div>
<div class="grid">
  ${effCardHtml}
  ${intCardHtml}
  <div class="card ai-line-card" data-ai-line-state="${lineDisplay.state}"><div class="label">AI 生成行数</div>
    <div class="value ${toneClass(lineTone)}">${linesText}${lineDisplay.value != null ? '<span class="unit"> 行</span>' : ''}</div>
    ${linesNote}
    <div class="base">每次操作后整文件行数</div></div>
  ${rangeCardHtml}
  ${gitCardHtml}
  ${contributionCardHtml(activity.contribution, activity.attributionDiagnostics)}
</div>
${attributionDiagnosticsHtml(activity.attributionDiagnostics)}
<p class="legend">数字配色：<span class="state-red">红＝提醒需处理</span>、<span class="state-yellow">黄＝预警临界</span>、<span class="state-green">绿＝安全达标</span>、<span class="state-gray">灰＝未知</span>；颜色仅作辅助，徽标文字与符号同时表达状态。实心三角＝建议改进方向（效能 ▼ 需降低 / Agent ▲ 需提高），非数据趋势；✓ 达标 / – 接近 / 无符号 未知。接近基准 ±10% 视为正常波动。趋势图待历史快照能力就绪后补充，当前不展示以免误导。</p>
${gitLinesHtml(activity.gitLines, activity.gitCommits)}
${rangeUsageHtml(activity.rangeUsage)}
${personalUsageHtml(activity.personalUsage)}
<h3>计算明细与数据来源</h3>
<pre>${escapeHtml(detailText)}</pre>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  // 统一配置入口复用宿主设置页，展示本扩展全部设置。
  document.getElementById('baseline-configure').addEventListener('click', () => {
    vscode.postMessage({ type: 'baseline-configure' });
  });
  document.getElementById('ai-lines-details').addEventListener('click', () => vscode.postMessage({ type: 'ai-lines-details' }));
  document.getElementById('refresh-data').addEventListener('click', () => vscode.postMessage({ type: 'refresh-data' }));
  const attributionButtons = ['attribution-diagnose', 'attribution-diagnose-again'].map(id => document.getElementById(id)).filter(Boolean);
  attributionButtons.forEach(button => button.addEventListener('click', () => {
    if (button.disabled) return;
    attributionButtons.forEach(item => { item.disabled = true; item.setAttribute('aria-busy', 'true'); item.textContent = '正在排查…'; });
    vscode.postMessage({ type: 'attribution-diagnose' });
  }));
  const usageConfigure = document.getElementById('usage-configure');
  if (usageConfigure) usageConfigure.addEventListener('click', () => vscode.postMessage({ type: 'usage-configure' }));
  const customFields = document.getElementById('custom-fields');
  const start = document.getElementById('range-start');
  const end = document.getElementById('range-end');
  const apply = document.getElementById('apply-custom');
  const rangeButtons = document.querySelectorAll('[data-range]');
  rangeButtons.forEach(button => button.addEventListener('click', () => {
    const range = button.dataset.range;
    // 先同步当前编辑范围的视觉与无障碍状态；自定义日期仍由“查询”提交。
    rangeButtons.forEach(item => {
      const selected = item === button;
      item.classList.toggle('active', selected);
      item.setAttribute('aria-pressed', String(selected));
    });
    customFields.hidden = range !== 'custom';
    if (range !== 'custom') vscode.postMessage({ type: 'range-change', selection: range });
  }));
  apply.addEventListener('click', () => {
    vscode.postMessage({ type: 'range-change', selection: { kind: 'custom', start: start.value, end: end.value } });
  });
</script></body></html>`;
}

module.exports = {
  DEFAULT_INPUT_WEIGHT,
  DEFAULT_BASELINE_INTERACTIONS,
  DEFAULT_BASELINE_EFFICIENCY,
  calculate,
  statusText,
  shouldRebuildPanel,
  isDetailViewType,
  baselineCompare,
  baselineForRange,
  interactionBaselineUnit,
  interactionAverage,
  formatCompare,
  tooltip,
  detailHtml,
  escapeHtml,
  evaluateStatus,
  achievementRatio,
  improvementArrow,
  unicodeBar,
  metricAssessment,
  statusThemeId,
  assessmentCardHtml,
  summaryLine,
  STATUS_BETTER,
  STATUS_NEAR,
  STATUS_WORSE,
  STATUS_UNKNOWN,
};
