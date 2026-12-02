'use strict';

const { ratioTone, toneClass } = require('./tone');
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const number = value => new Intl.NumberFormat('zh-CN').format(value);
const REASONS = {
  missing_snapshot: ['缺少文件快照', '核对本机是否留存该文件的 Trae 编辑记录，是否来自其他设备或编辑器。'],
  missing_line_source: ['缺少逐行来源', '快照中这些行没有归属范围；核对对应编辑是否被本机记录。'],
  unknown_identity: ['来源身份无法核实', '行来源标识无法关联到可验证的会话或人工记录。'],
  source_conflict: ['快照内来源冲突', '同一快照对这些行记录了不同来源，需要核对原生归因记录。'],
  history_source_conflict: ['历史来源冲突', '相同内容存在 AI 与人工来源记录，无法唯一确定本次来源。'],
  history_incomplete: ['历史来源不完整', '对应历史版本中有来源缺失，不能只选 AI 比例更高的记录。'],
  baseline_mismatch: ['暂存改动与快照基线不匹配', '检查部分暂存、格式化或继续编辑是否改变了改动位置及删除范围。'],
  mapping_not_unique: ['暂存新增无法唯一对应快照', '检查重复行或暂存与快照内容差异；确认要提交的版本后再暂存并重新排查。'],
};

function repositoryHtml(report) {
  if (report.kind === 'error') return `<div class="attribution-repo"><strong>${escape(report.name)}</strong><p class="base state-red">${escape(report.message)}</p></div>`;
  const rate = report.total ? report.ai / report.total * 100 : null;
  const status = report.result === 'import_blocked' ? '批量导入规则未通过'
    : report.total === 0 ? '没有纳入统计的新增文本行' : report.result === 'passed' ? '达到当前占比要求' : '已确认 AI 占比低于阈值';
  const files = (report.files || []).filter(file => file.unresolved);
  return `<details class="attribution-repo" open><summary>${escape(report.name)} · 未确认 ${number(report.unresolved)} 行</summary>
    <p class="base">AI ${number(report.ai)} / 新增 ${number(report.total)} 行 · 人工 ${number(report.human)} 行${rate === null ? '' : ` · <span class="${toneClass(ratioTone(rate))}">${rate.toFixed(1)}%</span>（阈值 ${number(report.minimumPercent)}%）`}<br>${status}</p>
    ${files.length ? `<div class="attribution-table-wrap" role="region" aria-label="${escape(report.name)} 未确认行明细" tabindex="0"><table class="attribution-table"><thead><tr><th scope="col">文件 / 暂存行号</th><th scope="col">原因与排查建议</th></tr></thead><tbody>${files.flatMap(file => file.ranges.map(range => {
      const [reason, hint] = REASONS[range.reason] || ['归因未确认', '本地记录不足，请核对对应编辑记录。'];
      return `<tr><td><span class="attribution-file">${escape(file.file)}</span><span class="attribution-lines">第 ${range.start === range.end ? range.start : `${range.start}–${range.end}`} 行 · ${number(range.end - range.start + 1)} 行</span></td><td><strong>${reason}</strong><span class="attribution-hint">${hint}</span></td></tr>`;
    })).join('')}</tbody></table></div>` : report.unresolved ? '' : '<p class="base">本次暂存新增没有未确认行。</p>'}
    ${report.omittedLines || report.omittedFiles ? `<p class="base state-yellow">明细达到展示上限，另有 ${number(report.omittedLines)} 行未展开、${number(report.omittedFiles)} 个文件未列出；上方汇总包含全部行。</p>` : ''}
  </details>`;
}

function attributionDiagnosticsHtml(state = {}) {
  const busy = state.kind === 'loading';
  if (!state.kind || state.kind === 'idle') return '<section id="attribution-panel" hidden></section>';
  return `<section id="attribution-panel" class="attribution-diagnostics" aria-labelledby="attribution-heading">
    <div class="attribution-heading"><h3 id="attribution-heading">当前暂存区 · 只读归因明细</h3><button id="attribution-diagnose-again" class="action-button" type="button" aria-busy="${busy}"${busy ? ' disabled' : ''}>${busy ? '正在排查…' : '重新排查'}</button></div>
    <p class="base attribution-scope">仅检查当前工作区待提交内容，不受顶部日期筛选影响。</p>
    <div role="status">${busy ? '<p class="base">正在核对暂存版本和本地归因记录…</p>' : state.kind === 'error' ? `<p class="base state-red">${escape(state.message)}</p>`
      : state.kind === 'ready' ? `<p class="base">诊断快照 ${escape(new Date(state.checkedAt).toLocaleString('zh-CN', { hour12: false }))} · 暂存内容变化后请重新排查</p>` : ''}</div>
    ${state.kind === 'ready' ? state.repositories?.length ? state.repositories.map(repositoryHtml).join('') : '<p class="base">当前工作区没有可排查的 Git 仓库。</p>' : ''}
  </section>`;
}

const ATTRIBUTION_CSS = `
.attribution-diagnostics{border:1px solid var(--vscode-panel-border);border-radius:var(--te-radius);margin-top:var(--te-3);padding:var(--te-4);min-width:0}
.attribution-heading{display:flex;flex-wrap:wrap;gap:var(--te-2);align-items:center;justify-content:space-between}
.attribution-heading h3{margin:0;font-size:1em}
.attribution-scope{margin:var(--te-2) 0}
.attribution-repo{border-top:1px solid var(--vscode-panel-border);padding:var(--te-3) 0;min-width:0}
.attribution-repo summary{cursor:pointer;font-size:.9em;font-weight:600;overflow-wrap:anywhere}
.attribution-table-wrap{max-height:420px;overflow:auto}
.attribution-table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:.85em;line-height:1.55}
.attribution-table th,.attribution-table td{text-align:left;vertical-align:top;padding:var(--te-2);border-bottom:1px solid var(--vscode-panel-border);overflow-wrap:anywhere}
.attribution-table th:first-child{width:38%}
.attribution-file{display:block;font-family:var(--vscode-editor-font-family,monospace)}
.attribution-lines,.attribution-hint{display:block;margin-top:var(--te-1);font-size:.95em}
.attribution-diagnostics button:focus-visible,.attribution-repo summary:focus-visible,.attribution-table-wrap:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:2px}
`;

module.exports = { attributionDiagnosticsHtml, ATTRIBUTION_CSS, REASONS };
