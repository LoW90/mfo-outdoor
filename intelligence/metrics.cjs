'use strict';
const definitions = require('./metric-definitions.json');
const MONEY = ['paidCents','reversedCents','costCents'];

// Fields a formula needs. Money fields can be unknown (null) per cohort; counts are always known.
function needs(f) {
  if (f.sum) return [f.sum];
  if (f.ratio) return f.ratio;
  if (f.net) return f.net;
  if (f.netRatio) return [...f.netRatio[0], f.netRatio[1]];
  return [];
}
const sumOf = (rows, keys) => Object.fromEntries(keys.map(k => [k, rows.reduce((n, r) => n + r[k], 0)]));
const net = (s, keys) => keys.reduce((n, k, i) => i ? n - s[k] : s[k], 0);
const div = (a, b, scale) => b ? a / b * scale : null;
function evaluate(f, s) {
  if (f.sum) return s[f.sum];
  if (f.ratio) return div(s[f.ratio[0]], s[f.ratio[1]], f.scale);
  if (f.net) return net(s, f.net);
  if (f.netRatio) return div(net(s, f.netRatio[0]), s[f.netRatio[1]], f.scale);
  if (f.closedCount) return s.closedCohorts;
  if (f.openCount) return s.openCohorts;
  if (f.coverage) return div(s.coveredCohorts, s.closedCohorts, 1);
  return null;
}

function validatePeriod(period) {
  if (period === undefined || period === null) return null;
  if (typeof period !== 'object' || Array.isArray(period) || Object.keys(period).some(k=>!['from','to'].includes(k))) throw Error('Period requires only from and to dates');
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value+'T00:00:00Z')) && new Date(value+'T00:00:00Z').toISOString().slice(0,10) === value;
  if (!valid(period.from) || !valid(period.to) || period.from > period.to) throw Error('Valid inclusive period dates required');
  return {from:period.from,to:period.to};
}
function selectPeriod(rows,period) { return period ? rows.filter(r=>r.date>=period.from && r.date<=period.to) : rows; }

// Each computed item carries its components: the sums over the cohorts where every needed
// field is known, plus cohort counts. Values are recomputed from components, so a portfolio
// rollup sums components and never averages site rates.
function components(rows, f) {
  const closed = rows.filter(r => r.closed), keys = needs(f);
  const money = keys.filter(k => MONEY.includes(k)), coverKeys = f.coverage || [];
  const used = closed.filter(r => money.every(k => r[k] !== null));
  return {...sumOf(used, keys), usedCohorts: used.length, closedCohorts: closed.length, openCohorts: rows.length - closed.length,
    coveredCohorts: closed.filter(r => coverKeys.every(k => r[k] !== null)).length};
}
// Ledger-sourced items arrive already computed from the commercial ledger (ledger.cjs).
function ledgerItem(d, v) {
  if (!v) return {...d, value: null, status: 'unavailable', coverage: null, components: null, reason: (d.formula.ledger ? 'No ledger records for this period: ' : 'No evaluation recorded yet: ') + d.requires};
  const {value, status, coverage = null, components = null, reason = null, ...detail} = v;
  return {...d, value, status, coverage, components, reason: reason ?? (value === null ? 'Zero denominator' : null), detail};
}
function item(d, c) {
  const f = d.formula;
  if (!f) return {...d, value: null, status: 'unavailable', coverage: null, components: null,
    reason: 'Required source or evaluation is not connected: ' + d.requires};
  const countOnly = f.closedCount || f.openCount;
  if (!countOnly && !c.closedCohorts) return {...d, value: null, status: 'unavailable', coverage: null, components: c, reason: 'No closed cohorts in the selected period'};
  const coverage = f.coverage || countOnly ? null : c.usedCohorts / c.closedCohorts;
  const value = !countOnly && !f.coverage && !c.usedCohorts ? null : evaluate(f, c);
  // Partial: computed only over cohorts whose needed amounts are known, with that coverage shown.
  // It is never a period total.
  const status = value === null ? 'unavailable' : coverage !== null && coverage < 1 ? 'partial' : 'reported';
  return {...d, value, status, coverage, components: c,
    reason: status === 'reported' ? null : status === 'partial' ? 'Computed over the closed cohorts whose required amounts are known; not a period total'
      : !c.usedCohorts ? 'Required amounts are unknown for every closed cohort' : 'Zero denominator'};
}
function calculate(rows, {ledger = null} = {}) {
  return {definitionVersion:definitions.version, scope:'all defined metrics; no fixed metric count limit',
    financialEvidence:'operator-reported amounts; attribution and independent settlement unverified',
    outcomeMaturity:'Closed is an upstream flag; payment and reversal maturity are not independently established',
    reversalConvention:'paidCents must be gross reported paid before the separate reversedCents amount is subtracted',
    items:definitions.metrics.map(d => d.formula?.ledger || d.formula?.provided ? ledgerItem(d, ledger?.[d.id]) : item(d, d.formula ? components(rows, d.formula) : null))};
}
// Portfolio rollup across independent site reports: sum compatible components, then recompute.
function rollup(siteReports) {
  if (!Array.isArray(siteReports) || !siteReports.length) throw Error('At least one site report required');
  if (new Set(siteReports.map(r => r.definitionVersion)).size !== 1) throw Error('Site reports must share one metric definition version');
  return {definitionVersion: siteReports[0].definitionVersion, sites: siteReports.length,
    rule: 'Components summed across sites before computing each value; site rates are never averaged',
    items: definitions.metrics.map((d, i) => {
      if (!d.formula) return item(d, null);
      if (d.formula.ledger || d.formula.provided) {
        const parts = siteReports.map(r => r.items[i]);
        if (parts.some(p => p.value === null || !p.components)) return {...d, value: null, status: 'unavailable', coverage: null, components: null,
          reason: parts.some(p => p.value !== null) ? 'Not additive across sites, or a site lacks this measure' : 'No site reports this measure'};
        const sum = k => parts.reduce((n, p) => n + p.components[k], 0);
        const c = 'sum' in parts[0].components ? {sum: sum('sum')} : {num: sum('num'), den: sum('den'), scale: parts[0].components.scale};
        const value = 'sum' in c ? c.sum : c.den ? c.num / c.den * c.scale : null;
        return {...d, value, status: value === null ? 'unavailable' : parts.every(p => p.status === 'reported') ? 'reported' : 'partial', coverage: null, components: c, reason: null};
      }
      const parts = siteReports.map(r => r.items[i].components);
      if (parts.some(p => !p)) return {...d, value: null, status: 'unavailable', coverage: null, components: null, reason: 'A site report lacks components'};
      const c = Object.fromEntries(Object.keys(parts[0]).map(k => [k, parts.reduce((n, p) => n + p[k], 0)]));
      return item(d, c);
    })};
}
function compare(rows,period,comparisonPeriod,{ledgerFor=null}={}) {
  const current=validatePeriod(period), previous=validatePeriod(comparisonPeriod);
  if (!current || !previous || previous.to>=current.from) throw Error('Comparison requires an earlier nonoverlapping period and an explicit current period');
  const currentRows=selectPeriod(rows,current), previousRows=selectPeriod(rows,previous);
  const latest=calculate(currentRows,{ledger:ledgerFor?.(current)}), earlier=calculate(previousRows,{ledger:ledgerFor?.(previous)});
  const coverage=(selected,range)=>({cohorts:selected.length,closedCohorts:selected.filter(r=>r.closed).length,
    daysWithClosedData:new Set(selected.filter(r=>r.closed).map(r=>r.date)).size,
    requestedCalendarDays:Math.round((Date.parse(range.to)-Date.parse(range.from))/86400000)+1});
  return {period:current,comparisonPeriod:previous,currentCoverage:coverage(currentRows,current),previousCoverage:coverage(previousRows,previous),
    interpretation:'Descriptive comparison only; duration, source coverage, cohort maturity, composition and seasonality can differ. No causal claim.',
    relativeChangeDefinition:'(current minus previous) divided by the absolute previous value; unavailable when previous is zero',
    items:latest.items.map((item,i)=>{const old=earlier.items[i],known=item.value!==null && old.value!==null;
      // Partial values are compared only when both are complete; otherwise coverage differences masquerade as change.
      const complete=known && item.status==='reported' && old.status==='reported';
      return {id:item.id,current:item.value,previous:old.value,currentStatus:item.status,previousStatus:old.status,
        absoluteChange:complete?item.value-old.value:null,
        relativeChange:complete && old.value!==0?(item.value-old.value)/Math.abs(old.value):null,
        status:complete?'reported-comparison':'unavailable',reason:complete?null:'Both periods need complete evidence and a denominator'};
    })};
}
module.exports={definitions,calculate,rollup,validatePeriod,selectPeriod,compare};
