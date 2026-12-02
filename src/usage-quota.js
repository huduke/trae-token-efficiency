'use strict';

const { formatLocalDate, rangeForSelection } = require('./collector');
const { canonicalModel } = require('./personal-usage');
const { safeModel } = require('./privacy');

const DEFAULT_CYCLE_START_DAY = 1;
const DEFAULT_TRAE_QUOTA = 0;
const DEFAULT_PROVIDER_QUOTAS = Object.freeze({});
const DEFAULT_PROVIDER_ALIASES = Object.freeze({});
const USAGE_SETTING_KEYS = ['usageCycleStartDay', 'usageTraeQuota', 'usageProviderQuotas', 'usageProviderAliases'];
const positive = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const modelName = value => typeof value === 'string' && !/https?:|@|[?=]|(?:sk|ak)[-_][A-Za-z0-9]{16,}/i.test(value)
  && safeModel(value) !== '未知模型';

/** 读取本地额度配置；额度单位统一为原始 Token 数，不隐式按“万”换算。 */
function readUsageSettings(config) {
  const warnings = [];
  const day = config.get('usageCycleStartDay', DEFAULT_CYCLE_START_DAY);
  const cycleStartDay = positive(day) && day <= 31 ? day : DEFAULT_CYCLE_START_DAY;
  if (cycleStartDay !== day) warnings.push('周期起始日无效，已使用每月 1 日');
  const rawTrae = config.get('usageTraeQuota', DEFAULT_TRAE_QUOTA);
  const traeQuota = (rawTrae === 0 || positive(rawTrae)) ? rawTrae : DEFAULT_TRAE_QUOTA;
  if (traeQuota !== rawTrae) warnings.push('内置模型额度无效，请配置正整数额度');
  const rawQuotas = config.get('usageProviderQuotas', DEFAULT_PROVIDER_QUOTAS);
  const providerQuotas = new Map();
  if (rawQuotas && typeof rawQuotas === 'object' && !Array.isArray(rawQuotas)) {
    for (const [name, quota] of Object.entries(rawQuotas)) {
      if (modelName(name) && positive(quota)) providerQuotas.set(name, quota);
      else warnings.push('部分托管模型额度无效，未纳入百分比');
    }
  } else warnings.push('托管模型额度配置无效，未计算托管模型额度百分比');
  const rawAliases = config.get('usageProviderAliases', DEFAULT_PROVIDER_ALIASES);
  const providerAliases = new Map();
  if (rawAliases && typeof rawAliases === 'object' && !Array.isArray(rawAliases)) {
    for (const [from, to] of Object.entries(rawAliases)) {
      if (modelName(from) && modelName(to)) providerAliases.set(canonicalModel(from), to);
      else warnings.push('部分托管模型别名无效，未应用');
    }
  } else warnings.push('托管模型别名配置无效，仅使用可直接匹配的名称');
  return { cycleStartDay, traeQuota, providerQuotas, providerAliases, warnings: [...new Set(warnings)] };
}

/** 每月同一天重置；短月的 29/30/31 日按该月最后一天处理，不漂移到下月。 */
function billingCycleRange(now = new Date(), startDay = DEFAULT_CYCLE_START_DAY) {
  if (!now || typeof now.getTime !== 'function' || !Number.isFinite(now.getTime())) throw new Error('当前日期无效');
  const day = positive(startDay) && startDay <= 31 ? startDay : DEFAULT_CYCLE_START_DAY;
  const anchor = (year, month) => new Date(year, month, Math.min(day, new Date(year, month + 1, 0).getDate()));
  const current = anchor(now.getFullYear(), now.getMonth());
  const start = now < current ? anchor(now.getFullYear(), now.getMonth() - 1) : current;
  const reset = anchor(start.getFullYear(), start.getMonth() + 1);
  const last = new Date(reset.getFullYear(), reset.getMonth(), reset.getDate() - 1);
  return { start: Math.floor(start.getTime() / 1000), end: Math.floor(reset.getTime() / 1000),
    startDate: formatLocalDate(start), endDate: formatLocalDate(last), resetDate: formatLocalDate(reset), cycleStartDay: day,
    rangeDays: Math.round((Date.UTC(last.getFullYear(), last.getMonth(), last.getDate()) - Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) / 86400000) + 1,
    label: `${formatLocalDate(start)} 至 ${formatLocalDate(last)}（席位周期）` };
}

/** 查询用量仅取所选日期与当前席位周期的交集；无交集时不查询旧周期。 */
function rangeWithinCycle(range, cycle) {
  const start = Math.max(range.start, cycle.start);
  const end = Math.min(range.end, cycle.end);
  if (start >= end) return null;
  return rangeForSelection({ kind: 'custom',
    start: formatLocalDate(new Date(start * 1000)), end: formatLocalDate(new Date((end - 1) * 1000)) });
}

function emptyTotal() { return { value: 0, known: 0, missing: 0 }; }

function mergeTotal(target, source) {
  if (!source || !Number.isSafeInteger(source.known) || source.known < 0 || !Number.isSafeInteger(source.missing) || source.missing < 0) {
    target.missing++;
  } else if (Number.isSafeInteger(target.known + source.known)) {
    target.known += source.known;
    target.missing += source.missing;
  } else target.missing++;
  target.value = target.missing ? null : target.known;
}

/** 不裁剪真实百分比；进度条可以限制宽度，超过额度仍须显示 >100%。 */
function quotaUsage(field, quota) {
  const known = field && Number.isSafeInteger(field.known) && field.known >= 0 ? field.known : null;
  const used = field && Number.isSafeInteger(field.value) && field.value >= 0 ? field.value : null;
  const limit = positive(quota) ? quota : null;
  return { used, known, missing: field?.missing ?? null, quota: limit,
    percent: used !== null && limit ? used / limit * 100 : null,
    knownPercent: known !== null && limit ? known / limit * 100 : null,
    remaining: used !== null && limit ? limit - used : null, estimated: true };
}

/** 内置模型使用共享额度；托管模型仅汇总已匹配的独立额度，未配置模型不塞入任意额度。 */
function withCycleQuotas(data, settings, cycle) {
  const groups = data.groups || [];
  const trae = groups.find(group => group.key === 'trae');
  const provider = groups.find(group => group.key === 'provider');
  const rows = new Map([...settings.providerQuotas].map(([name, quota]) => [name, { name, quota, calls: 0, total: emptyTotal(), modelNames: [] }]));
  const unmapped = [];
  for (const model of provider?.models || []) {
    const candidates = [model.displayName, model.label, settings.providerAliases.get(canonicalModel(model.label))];
    const name = candidates.find(candidate => rows.has(candidate));
    if (!name) { unmapped.push({ name: model.displayName || model.label, calls: model.calls, total: model.fields.total }); continue; }
    const row = rows.get(name);
    row.calls += model.calls;
    row.modelNames.push(model.label);
    mergeTotal(row.total, model.fields.total);
  }
  let providerQuota = 0;
  const providerTotal = emptyTotal();
  for (const row of rows.values()) {
    providerQuota += row.quota;
    mergeTotal(providerTotal, row.total);
  }
  const quotaOverflow = !Number.isSafeInteger(providerQuota);
  if (quotaOverflow) providerQuota = null;
  const warnings = [...(data.warnings || []), ...settings.warnings];
  if (quotaOverflow) warnings.push('托管模型额度合计超出安全整数范围，合计百分比保持未知');
  if (unmapped.length) warnings.push(`${unmapped.length} 个托管模型未匹配额度，单独列出且不计入已配置模型的合计百分比`);
  return { ...data, cycle, warnings,
    quota: { trae: quotaUsage(trae?.fields.total || emptyTotal(), settings.traeQuota),
      provider: quotaUsage(providerTotal, providerQuota),
      providerModels: [...rows.values()].map(row => ({ ...row, usage: quotaUsage(row.total, row.quota) })), unmapped,
      source: '额度采用用户配置的周期配额；百分比 = 本周期本地已记录总 Token ÷ 对应额度，属于本地估算，不是服务端账单或服务端剩余额度。' } };
}

module.exports = { DEFAULT_CYCLE_START_DAY, DEFAULT_TRAE_QUOTA, DEFAULT_PROVIDER_QUOTAS, DEFAULT_PROVIDER_ALIASES,
  USAGE_SETTING_KEYS, readUsageSettings, billingCycleRange, rangeWithinCycle, quotaUsage, withCycleQuotas };
