'use strict';
// Scheduled model refresh at seven cadences (D-023). Each cadence owns a fixed set of jobs, and
// each runs once per calendar period (day, ISO week, two ISO weeks, month, quarter, half, year).
// A job with too little data says so instead of fitting noise. Everything here is offline
// workload: results are reports for people, never automatic changes to what shoppers see.
const bayes = require('./bayes.cjs');

const CADENCES = {
  daily: {jobs: ['rates', 'experiments'], purpose: 'Update Bayesian conversion rates and experiment progress'},
  weekly: {jobs: ['rates', 'experiments', 'ledger'], purpose: 'Interim experiment reports and a 7-day commercial snapshot'},
  biweekly: {jobs: ['models-quick'], purpose: 'Retrain the fast challenger against the baselines'},
  monthly: {jobs: ['models-full', 'ledger'], purpose: 'Retrain every supervised family; 30-day snapshot'},
  quarterly: {jobs: ['models-full', 'experiments', 'plan'], purpose: 'Quarter-start planning report: champions, finished experiments, next tests'},
  semiannual: {jobs: ['drift'], purpose: 'Check whether traffic has shifted enough to make older models stale'},
  annual: {jobs: ['audit'], purpose: 'Year in review: data volume, runs, experiments and model use'}};
const ORDER = Object.keys(CADENCES);
const MIN_COHORTS = 40;

const iso = t => new Date(t).toISOString();
function isoWeek(t) {
  const d = new Date(t), date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  date.setUTCDate(date.getUTCDate() + 3 - (date.getUTCDay() + 6) % 7);  // Thursday of this ISO week
  const year = date.getUTCFullYear(), jan4 = new Date(Date.UTC(year, 0, 4));
  return {year, week: 1 + Math.round(((date - jan4) / 86400000 - 3 + (jan4.getUTCDay() + 6) % 7) / 7)};
}
/** The calendar period a cadence is in at time t (UTC). */
function periodKey(cadence, t) {
  const d = new Date(t), y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, pad = n => String(n).padStart(2, '0');
  const {year, week} = isoWeek(t);
  switch (cadence) {
    case 'daily': return iso(t).slice(0, 10);
    case 'weekly': return year + '-W' + pad(week);
    case 'biweekly': return year + '-B' + pad(Math.ceil(week / 2));
    case 'monthly': return y + '-' + pad(m);
    case 'quarterly': return y + '-Q' + Math.ceil(m / 3);
    case 'semiannual': return y + '-H' + (m <= 6 ? 1 : 2);
    case 'annual': return String(y);
    default: throw Error('Unknown cadence');
  }
}

module.exports = function refresh(db, siteId, clock = () => Date.now(), {lineage = null, ledger = null, models = null, experiments = null} = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS refresh_runs (cadence TEXT NOT NULL, period TEXT NOT NULL, started_at INTEGER NOT NULL,
      finished_at INTEGER, value TEXT, PRIMARY KEY(cadence, period));
    CREATE TABLE IF NOT EXISTS refresh_rates (scope TEXT NOT NULL, period TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(scope, period))`);
  const rows = kind => { try { return db.prepare('SELECT value FROM ledger_records WHERE kind=? ORDER BY date,key').all(kind).map(r => JSON.parse(r.value)); } catch { return []; } };
  const cohorts = () => { try { return db.prepare('SELECT value FROM analytics_cohorts ORDER BY date,id').all().map(r => JSON.parse(r.value)).filter(r => r.closed && r.sessions >= 20); } catch { return []; } };
  const daysBack = n => ({from: iso(clock() - (n - 1) * 86400000).slice(0, 10), to: iso(clock()).slice(0, 10)});

  function rates() {
    const clicks = rows('clicks'), counted = new Set(rows('transactions').filter(t => t.status === 'pending' || t.status === 'approved').map(t => t.clickId));
    if (!clicks.length) return {status: 'insufficient-data', reason: 'No outbound clicks in the ledger yet'};
    const out = {};
    for (const scope of ['offer', 'merchant']) {
      const groups = new Map();
      for (const c of clicks) {
        const key = c[scope] || 'unknown', g = groups.get(key) || {id: key, k: 0, n: 0};
        g.n++; if (counted.has(c.clickId)) g.k++; groups.set(key, g);
      }
      out[scope] = bayes.rankRates([...groups.values()]);
      db.prepare('INSERT OR REPLACE INTO refresh_rates VALUES (?,?,?,?)').run(scope, periodKey('daily', clock()), JSON.stringify(out[scope]), clock());
    }
    return {status: 'ok', metric: 'conversion per click (pending or approved sale)', ...out};
  }

  function experimentReports() {
    if (!experiments) return {status: 'unavailable'};
    const list = experiments.list().experiments;
    return {status: list.length ? 'ok' : 'insufficient-data', reason: list.length ? undefined : 'No experiments registered', experiments: list};
  }

  function ledgerSnapshot(cadence) {
    if (!ledger) return {status: 'unavailable'};
    const period = daysBack(cadence === 'weekly' ? 7 : 30);
    return {status: 'ok', period, metrics: ledger.metrics(period)};
  }

  async function train(cadence, period, plan) {
    if (!models) return {status: 'unavailable'};
    const n = cohorts().length;
    if (n < MIN_COHORTS) return {status: 'insufficient-data', reason: `Needs ${MIN_COHORTS} closed cohorts with 20+ sessions; has ${n}`};
    const results = [];
    for (const [family, task, target] of plan) {
      try {
        const r = await models.evaluate({siteId, requestId: ['refresh', cadence, period, family, task].join('.'), family, task, source: 'cohorts', target,
          protocol: {minRelativeImprovement: 0.05}});
        results.push({family, task, status: r.status, passesThreshold: r.passesThreshold ?? null, testLoss: r.model?.testLoss ?? null,
          baselineLoss: r.baseline?.testLoss ?? null, relativeInterval95: r.relativeInterval95 ?? null});
      } catch (e) { results.push({family, task, status: 'error', error: e.message}); if (e.status === 503) break; }
    }
    return {status: results.some(r => r.status === 'error') && !results.some(r => r.status !== 'error') ? 'unavailable' : 'ok', results};
  }
  const QUICK = [['M05', 'regress', 'qualified-click-rate']];
  const FULL = [...['M03', 'M04', 'M05', 'M06'].map(f => [f, 'regress', 'qualified-click-rate']),
    ...['M03', 'M04', 'M05', 'M06', 'M08'].map(f => [f, 'classify', 'high-intent'])];

  function plan() {
    const since = clock() - 92 * 86400000;
    const evaluations = db.prepare("SELECT value FROM model_evaluations WHERE at >= ? AND request LIKE 'refresh.%'").all(since).map(r => JSON.parse(r.value));
    const champions = {};
    for (const e of evaluations) if (e.passesThreshold) {
      const task = e.task || e.kind, best = champions[task], loss = e.model?.testLoss;
      if (typeof loss === 'number' && (!best || loss < best.testLoss)) champions[task] = {family: e.family, testLoss: loss, requestId: e.requestId};
    }
    const exps = experiments ? experiments.list().experiments : [];
    return {status: 'ok', champions, finishedExperiments: exps.filter(x => x.status === 'complete').map(x => ({id: x.id, decision: x.decision})),
      runningExperiments: exps.filter(x => x.status === 'collecting').map(x => x.id),
      nextSteps: [Object.keys(champions).length ? 'Review champions for promotion (gate G3 is a separate, recorded step).' : 'No model beat its baseline this quarter; keep the rules.',
        exps.some(x => x.status === 'collecting') ? 'Let running experiments reach their planned clicks before reading them.' : 'Register the next experiment for this quarter.']};
  }

  function drift() {
    const all = cohorts(), cutoff = iso(clock() - 182 * 86400000).slice(0, 10), mid = iso(clock() - 91 * 86400000).slice(0, 10);
    const early = all.filter(r => r.date >= cutoff && r.date < mid), late = all.filter(r => r.date >= mid);
    if (early.length < 20 || late.length < 20) return {status: 'insufficient-data', reason: `Needs 20 cohorts in each half; has ${early.length} and ${late.length}`};
    const features = {engaged_rate: r => r.engagedSessions / r.sessions, returning_rate: r => r.returningSessions / r.sessions,
      log_sessions: r => Math.log1p(r.sessions), qualified_click_rate: r => r.qualifiedClicks / r.sessions};
    const stats = xs => { const m = xs.reduce((s, x) => s + x, 0) / xs.length; return {m, v: xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1)}; };
    const shifts = Object.entries(features).map(([name, f]) => {
      const a = stats(early.map(f)), b = stats(late.map(f)), pooled = Math.sqrt((a.v + b.v) / 2) || 1;
      const d = (b.m - a.m) / pooled;
      return {feature: name, standardizedShift: d, flagged: Math.abs(d) >= 0.2};
    });
    return {status: 'ok', rule: 'A standardized shift of 0.2 or more means older models may be stale; retrain before relying on them.', shifts};
  }

  function audit() {
    const since = clock() - 366 * 86400000;
    const runs = db.prepare('SELECT cadence, count(*) AS n FROM refresh_runs WHERE started_at >= ? GROUP BY cadence').all(since);
    const exps = experiments ? experiments.list().experiments : [];
    return {status: 'ok', clicks: rows('clicks').length, transactions: rows('transactions').length, cohorts: cohorts().length,
      refreshRuns: Object.fromEntries(runs.map(r => [r.cadence, r.n])), experiments: exps.map(x => ({id: x.id, status: x.status, decision: x.decision})),
      lineage: lineage ? lineage.summary({since}) : null};
  }

  async function job(name, cadence, period) {
    switch (name) {
      case 'rates': return rates();
      case 'experiments': return experimentReports();
      case 'ledger': return ledgerSnapshot(cadence);
      case 'models-quick': return train(cadence, period, QUICK);
      case 'models-full': return train(cadence, period, FULL);
      case 'plan': return plan();
      case 'drift': return drift();
      case 'audit': return audit();
    }
  }

  /** Run one cadence for its current period. Idempotent: a finished period is returned, not rerun. */
  async function run(cadence) {
    if (!CADENCES[cadence]) throw Object.assign(Error('cadence must be one of ' + ORDER.join(', ')), {status: 400});
    const period = periodKey(cadence, clock());
    const done = db.prepare('SELECT value FROM refresh_runs WHERE cadence=? AND period=? AND finished_at IS NOT NULL').get(cadence, period);
    if (done) return {...JSON.parse(done.value), replayed: true};
    db.prepare('INSERT OR REPLACE INTO refresh_runs VALUES (?,?,?,NULL,NULL)').run(cadence, period, clock());
    const jobs = {};
    for (const name of CADENCES[cadence].jobs) {
      try { jobs[name] = await job(name, cadence, period); }
      catch (e) { jobs[name] = {status: 'error', error: e.message}; }
    }
    const result = {siteId, cadence, period, ranAt: iso(clock()), purpose: CADENCES[cadence].purpose, jobs, replayed: false};
    db.prepare('UPDATE refresh_runs SET finished_at=?, value=? WHERE cadence=? AND period=?').run(clock(), JSON.stringify(result), cadence, period);
    lineage?.run('refresh:' + cadence + ':' + period, 'scheduled-refresh', {kind: cadence, status: 'finished', accepted: false});
    return result;
  }

  /** Run every cadence whose current period has no finished run yet, shortest first. */
  async function tick() {
    const ran = [];
    for (const cadence of ORDER) {
      const period = periodKey(cadence, clock());
      if (!db.prepare('SELECT 1 FROM refresh_runs WHERE cadence=? AND period=? AND finished_at IS NOT NULL').get(cadence, period)) { await run(cadence); ran.push(cadence + ':' + period); }
    }
    return ran;
  }

  function status() {
    return {siteId, cadences: ORDER.map(cadence => {
      const last = db.prepare('SELECT period, finished_at FROM refresh_runs WHERE cadence=? AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1').get(cadence);
      const period = periodKey(cadence, clock());
      return {cadence, jobs: CADENCES[cadence].jobs, purpose: CADENCES[cadence].purpose, currentPeriod: period,
        lastPeriod: last?.period ?? null, lastRunAt: last ? iso(last.finished_at) : null, due: last?.period !== period};
    })};
  }

  function runs({cadence = null, limit = 20} = {}) {
    if (cadence !== null && !CADENCES[cadence]) throw Object.assign(Error('Unknown cadence'), {status: 400});
    const q = cadence ? db.prepare('SELECT value FROM refresh_runs WHERE cadence=? AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT ?').all(cadence, limit)
      : db.prepare('SELECT value FROM refresh_runs WHERE finished_at IS NOT NULL ORDER BY started_at DESC LIMIT ?').all(limit);
    return {siteId, runs: q.map(r => JSON.parse(r.value))};
  }

  function latestRates() {
    const out = {};
    for (const scope of ['offer', 'merchant']) {
      const r = db.prepare('SELECT period, value FROM refresh_rates WHERE scope=? ORDER BY period DESC LIMIT 1').get(scope);
      out[scope] = r ? {period: r.period, ...JSON.parse(r.value)} : null;
    }
    return {siteId, metric: 'conversion per click', ...out};
  }

  return {run, tick, status, runs, latestRates, CADENCES};
};
module.exports.periodKey = periodKey;
module.exports.CADENCES = CADENCES;
