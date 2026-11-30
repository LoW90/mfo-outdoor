'use strict';
// Test-versus-control experiments (D-022). Each experiment is declared before it starts: one
// primary metric, arms with fixed weights, a minimum detectable effect and the clicks each arm
// needs. Visitors are split by a stable hash on their own device, and the arm travels in the
// outbound sub-ID, so the affiliate network's own click and sale reports carry the outcome. No
// shopper data comes back to this service.
const {createHash} = require('node:crypto');
const bayes = require('./bayes.cjs');

const fail = (status, message) => Object.assign(Error(message), {status});
const EXP_ID = /^[a-z0-9]{1,20}$/, ARM = /^[a-z]{1,12}$/;
const day = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && new Date(x + 'T00:00:00Z').toISOString().slice(0, 10) === x;
const METRICS = ['click-share', 'conversion-per-click'];
const KINDS = ['personalize-offer'];

/** FNV-1a 32-bit with a Murmur finalizer. browser.js carries the same function; a test keeps the two identical. */
function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  // Finalizer from MurmurHash3 so near-identical IDs still spread evenly.
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0; h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; h ^= h >>> 16;
  return h >>> 0;
}

/** The arm for a visitor: stable for the same visitor and experiment, independent across experiments. */
function assign(visitorId, experiment) {
  const u = fnv1a(experiment.id + ':' + visitorId) / 4294967296;
  let edge = 0;
  for (const arm of experiment.arms) { edge += arm.weight; if (u < edge) return arm.name; }
  return experiment.arms[experiment.arms.length - 1].name;
}

// Standard normal quantile (Acklam's rational approximation; |error| < 1.2e-9).
function normalQuantile(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - lo) return -normalQuantile(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
const normalCdf = z => 0.5 * (1 + erf(z / Math.SQRT2));
function erf(x) {
  const s = Math.sign(x); x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  return s * (1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x));
}

/**
 * Clicks each arm needs to detect a relative lift `mde` in click share, two-sided, for a 50/50 split.
 * Click share under the null is 0.5; a relative lift L moves it to (1+L)/(2+L).
 */
function clicksNeeded({mde, alpha = 0.05, power = 0.8}) {
  const p1 = (1 + mde) / (2 + mde), za = normalQuantile(1 - alpha / 2), zb = normalQuantile(power);
  const total = ((za * 0.5 + zb * Math.sqrt(p1 * (1 - p1))) / (p1 - 0.5)) ** 2;
  return Math.ceil(total / 2);
}

function validate(def) {
  if (!def || typeof def !== 'object') throw fail(400, 'Experiment object required');
  const allowed = ['id', 'kind', 'hypothesis', 'metric', 'arms', 'control', 'mde', 'alpha', 'power', 'start', 'end', 'minClicksPerArm'];
  const extra = Object.keys(def).filter(k => !allowed.includes(k));
  if (extra.length) throw fail(400, 'Unsupported experiment fields: ' + extra.join(', '));
  if (!EXP_ID.test(def.id || '')) throw fail(400, 'id: 1-20 lowercase letters or digits');
  if (!KINDS.includes(def.kind)) throw fail(400, 'kind must be one of ' + KINDS.join(', '));
  if (typeof def.hypothesis !== 'string' || def.hypothesis.length < 10 || def.hypothesis.length > 500) throw fail(400, 'A written hypothesis is required');
  if (!METRICS.includes(def.metric)) throw fail(400, 'metric must be one of ' + METRICS.join(', '));
  if (!Array.isArray(def.arms) || def.arms.length !== 2) throw fail(400, 'Exactly two arms: control and treatment');
  const names = new Set();
  for (const a of def.arms) {
    if (!a || !ARM.test(a.name || '') || names.has(a.name)) throw fail(400, 'Arm names: unique, 1-12 lowercase letters');
    if (!(a.weight > 0 && a.weight < 1)) throw fail(400, 'Arm weights must be between 0 and 1');
    names.add(a.name);
  }
  if (Math.abs(def.arms[0].weight + def.arms[1].weight - 1) > 1e-9) throw fail(400, 'Arm weights must sum to 1');
  if (!names.has(def.control)) throw fail(400, 'control must name one of the arms');
  if (!(def.mde > 0 && def.mde <= 2)) throw fail(400, 'mde (relative lift to detect) must be in (0, 2]');
  const alpha = def.alpha ?? 0.05, power = def.power ?? 0.8;
  if (!(alpha > 0 && alpha <= 0.2) || !(power >= 0.5 && power < 1)) throw fail(400, 'alpha in (0, 0.2], power in [0.5, 1)');
  if (!day(def.start) || !day(def.end) || def.end <= def.start) throw fail(400, 'start and end must be YYYY-MM-DD with end after start');
  const planned = clicksNeeded({mde: def.mde, alpha, power});
  return {...def, alpha, power, minClicksPerArm: Math.max(planned, def.minClicksPerArm ?? 0)};
}

/**
 * Sub-ID format: x.<experiment>.<arm>.<random>[.<placement>], or p.<placement>.<random> when no experiment runs (D-027).
 * The placement is a short code for where the click came from, such as one guide. Under 64 characters for every network.
 */
const subId = (expId, arm, random, placement) => 'x.' + expId + '.' + arm + '.' + random + (placement ? '.' + placement : '');
function parseSubId(clickId) {
  const m = typeof clickId === 'string' && clickId.match(/^x\.([a-z0-9]{1,20})\.([a-z]{1,12})\.[a-zA-Z0-9]{4,32}(?:\.([a-z0-9]{1,12}))?$/);
  return m ? (m[3] ? {experiment: m[1], arm: m[2], placement: m[3]} : {experiment: m[1], arm: m[2]}) : null;
}
/** The placement code inside any sub-ID, or null. */
function placementOf(clickId) {
  if (typeof clickId !== 'string') return null;
  const p = clickId.match(/^p\.([a-z0-9]{1,12})\.[a-zA-Z0-9]{4,32}$/);
  return p ? p[1] : parseSubId(clickId)?.placement ?? null;
}

/**
 * Clicks, sales and approved commission per placement (for example per guide), from ledger rows. Each sale counts once.
 * Rates use the Bayesian posterior (D-021), so a guide with three clicks is not read as a 33% converter.
 */
function placementReport({clicks = [], transactions = []}, {from = '0000-00-00', to = '9999-12-31'} = {}) {
  const rows = new Map(), byClick = new Map();
  const row = p => { if (!rows.has(p)) rows.set(p, {placement: p, clicks: 0, conversions: 0, approvedCommissionCents: 0}); return rows.get(p); };
  for (const c of clicks) {
    const p = placementOf(c.clickId);
    if (!p || c.date < from || c.date > to) continue;
    row(p).clicks++; byClick.set(c.clickId, p);
  }
  const seen = new Set();
  for (const t of transactions) {
    const p = byClick.get(t.clickId);
    if (!p || !COUNTED.has(t.status) || seen.has(t.clickId)) continue;
    seen.add(t.clickId); const r = row(p); r.conversions++;
    if (t.status === 'approved' && Number.isInteger(t.commissionCents)) r.approvedCommissionCents += t.commissionCents;
  }
  return [...rows.values()].map(r => ({...r, conversionPerClick: bayes.posterior(r.conversions, r.clicks),
    commissionPerThousandClicksCents: r.clicks ? Math.round(r.approvedCommissionCents * 1000 / r.clicks) : null}))
    .sort((a, b) => b.approvedCommissionCents - a.approvedCommissionCents || b.clicks - a.clicks || a.placement.localeCompare(b.placement));
}

const COUNTED = new Set(['pending', 'approved']);

/**
 * Report from ledger clicks and transactions. Interim reports never declare a winner; the
 * decision is read once, when both arms reach the planned clicks or the end date passes.
 */
function analyze(def, {clicks = [], transactions = []}, today) {
  const control = def.control, treatment = def.arms.find(a => a.name !== control).name;
  const weight = Object.fromEntries(def.arms.map(a => [a.name, a.weight]));
  const n = {[control]: 0, [treatment]: 0}, conv = {[control]: 0, [treatment]: 0}, byClick = new Map();
  for (const c of clicks) {
    const p = parseSubId(c.clickId);
    if (!p || p.experiment !== def.id || !(p.arm in n) || c.date < def.start || c.date > def.end) continue;
    n[p.arm]++; byClick.set(c.clickId, p.arm);
  }
  const converted = new Set();
  for (const t of transactions) {
    const arm = byClick.get(t.clickId);
    if (arm && COUNTED.has(t.status) && !converted.has(t.clickId)) { converted.add(t.clickId); conv[arm]++; }
  }
  const reached = n[control] >= def.minClicksPerArm && n[treatment] >= def.minClicksPerArm;
  const status = reached || today > def.end ? 'complete' : today < def.start ? 'scheduled' : 'collecting';
  const z = normalQuantile(1 - def.alpha / 2);
  const report = {id: def.id, kind: def.kind, metric: def.metric, status, start: def.start, end: def.end,
    plannedClicksPerArm: def.minClicksPerArm, arms: def.arms.map(a => ({name: a.name, weight: a.weight, clicks: n[a.name], conversions: conv[a.name]})),
    note: 'Each click is counted once; one visitor can click several times, so intervals are somewhat narrower than the truth.'};
  // Click share: with randomized weights, clicks per unit of weight estimate relative click-through.
  if (n[control] > 0 && n[treatment] > 0) {
    const ratio = (n[treatment] / weight[treatment]) / (n[control] / weight[control]);
    const se = Math.sqrt(1 / n[treatment] + 1 / n[control]);
    const total = n[control] + n[treatment], expected = weight[treatment];
    const zScore = (n[treatment] / total - expected) / Math.sqrt(expected * (1 - expected) / total);
    report.clickShare = {relativeLift: ratio - 1, low: Math.exp(Math.log(ratio) - z * se) - 1, high: Math.exp(Math.log(ratio) + z * se) - 1,
      pValue: 2 * (1 - normalCdf(Math.abs(zScore)))};
  } else report.clickShare = null;
  if (n[control] > 0 && n[treatment] > 0) {
    const pt = bayes.posterior(conv[treatment], n[treatment]), pc = bayes.posterior(conv[control], n[control]);
    const diff = conv[treatment] / n[treatment] - conv[control] / n[control];
    const se = Math.sqrt(pt.mean * (1 - pt.mean) / n[treatment] + pc.mean * (1 - pc.mean) / n[control]);
    report.conversionPerClick = {treatment: pt, control: pc, difference: diff, low: diff - z * se, high: diff + z * se,
      probabilityTreatmentBetter: bayes.probBetter(pt, pc)};
  } else report.conversionPerClick = null;
  const primary = def.metric === 'click-share' ? report.clickShare : report.conversionPerClick;
  report.decision = status !== 'complete' ? 'none until complete'
    : !primary ? 'no data'
    : primary.low > 0 ? 'treatment better' : primary.high < 0 ? 'control better' : 'no detectable difference';
  return report;
}

module.exports = {fnv1a, assign, clicksNeeded, normalQuantile, validate, subId, parseSubId, placementOf, placementReport, analyze, METRICS, KINDS,
  digest: x => createHash('sha256').update(JSON.stringify(x)).digest('hex')};
