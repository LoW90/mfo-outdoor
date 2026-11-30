'use strict';
// Offline evaluation of the conventional method families through the shared worker (P3, D-018).
// Every run is workload in decision lineage. No result changes policy or reaches shoppers: a
// passing evaluation is evidence toward gate G3, and promotion stays a separate, recorded step.
const {createHash} = require('node:crypto');
const createLineage = require('./lineage.cjs');
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail = (status, message) => Object.assign(Error(message), {status});
const id = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(x);
// Same rule as catalog schemas (D-009): no incentive or demographic features.
const FORBIDDEN = /(^|_)(commission|payout|margin|age|gender|ethnicity|race|income|health|zip|postcode)(_|$)/i;
const FAMILIES = {
  M03: ['classify', 'regress'], M04: ['classify', 'regress'], M05: ['classify', 'regress'], M06: ['classify', 'regress'],
  M08: ['classify', 'text-classify'], M10: ['cluster'], M11: ['reduce'], M17: ['outliers']};
// Cohort datasets use the same features and targets as the local M01 and M02 routines, so the
// worker's families are judged on the task those baselines already answer.
const COHORT_FEATURES = ['engaged_rate', 'returning_rate', 'log_sessions'];
const COHORT_TARGETS = {'qualified-click-rate': r => r.qualifiedClicks / r.sessions, 'high-intent': r => r.qualifiedClicks / r.sessions >= 0.15 ? 'high' : 'low'};

module.exports = function modelLab(db, siteId, clock = () => Date.now(), {lineage = createLineage(db, siteId, clock), worker = null} = {}) {
  db.exec('CREATE TABLE IF NOT EXISTS model_evaluations (request TEXT PRIMARY KEY, family TEXT NOT NULL, task TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL)');
  let running = false;

  function cohortDataset(target, task) {
    const supervised = ['classify', 'regress'].includes(task);
    if (task === 'text-classify') throw fail(400, 'Cohorts carry no text');
    if (supervised && (target === 'high-intent' ? 'classify' : target === 'qualified-click-rate' ? 'regress' : null) !== task)
      throw fail(400, 'Cohort targets: high-intent for classify, qualified-click-rate for regress');
    let rows = [];
    try { rows = db.prepare('SELECT value FROM analytics_cohorts ORDER BY date,id').all().map(r => JSON.parse(r.value)); } catch { rows = []; }
    rows = rows.filter(r => r.closed && r.sessions >= 20);
    const x = r => [r.engagedSessions / r.sessions, r.returningSessions / r.sessions, Math.log1p(r.sessions)];
    return {featureNames: COHORT_FEATURES, rows: rows.map(r => supervised
      ? {at: r.date + 'T00:00:00Z', x: x(r), y: COHORT_TARGETS[target](r)} : {id: r.id, x: x(r)})};
  }

  async function evaluate(input) {
    if (!input || input.siteId !== siteId || !id(input.requestId)) throw fail(400, 'Matching siteId and stable requestId required');
    const {family, task} = input;
    if (!FAMILIES[family]) throw fail(400, 'Unknown family; the worker runs ' + Object.keys(FAMILIES).join(', '));
    if (!FAMILIES[family].includes(task)) throw fail(400, family + ' supports tasks: ' + FAMILIES[family].join(', '));
    const digest = hash([family, task, input.dataset ?? null, input.source ?? null, input.target ?? null, input.protocol ?? null]);
    const old = db.prepare('SELECT digest,value FROM model_evaluations WHERE request=?').get(input.requestId);
    if (old) {
      if (old.digest !== digest) throw fail(409, 'requestId already used for different input');
      return {...JSON.parse(old.value), replayed: true};
    }
    let dataset = input.dataset;
    if (input.source === 'cohorts') dataset = cohortDataset(input.target, task);
    else if (input.source !== undefined) throw fail(400, 'source must be "cohorts" or omitted');
    if (!dataset || typeof dataset !== 'object') throw fail(400, 'dataset or source required');
    if (task !== 'text-classify') {
      const names = dataset.featureNames;
      if (!Array.isArray(names) || names.some(n => typeof n !== 'string' || !/^[a-z0-9_]{1,60}$/.test(n))) throw fail(400, 'featureNames must be snake_case names');
      if (names.some(n => FORBIDDEN.test(n))) throw fail(400, 'Financial incentive and demographic features are not admitted');
    }
    if (input.protocol !== undefined && (typeof input.protocol !== 'object' || Array.isArray(input.protocol))) throw fail(400, 'protocol must be an object');
    if (!worker) throw fail(503, 'No model worker is configured');
    if (running) throw fail(429, 'A model evaluation is already running; try again when it finishes');
    running = true;
    const started = clock();
    let result;
    try { result = await worker.run({op: 'evaluate', family, task, dataset, protocol: input.protocol || {}}); }
    finally { running = false; }
    const artifact = {siteId, requestId: input.requestId, evaluatedAt: new Date(clock()).toISOString(), source: input.source || 'dataset',
      target: input.target || null, datasetDigest: hash(dataset), rows: dataset.rows?.length ?? null, wallMs: clock() - started, ...result};
    delete artifact.ok;
    db.prepare('INSERT INTO model_evaluations VALUES (?,?,?,?,?,?)').run(input.requestId, family, task, digest, JSON.stringify(artifact), clock());
    lineage.run('model-eval:' + input.requestId, 'offline-evaluation', {kind: result.kind, family, gate: result.gate, status: result.status, accepted: false});
    return {...artifact, replayed: false};
  }

  function evaluations({family = null, limit = 20} = {}) {
    if (family !== null && !FAMILIES[family]) throw fail(400, 'Unknown family');
    const rows = family ? db.prepare('SELECT value FROM model_evaluations WHERE family=? ORDER BY at DESC, rowid DESC LIMIT ?').all(family, limit)
      : db.prepare('SELECT value FROM model_evaluations ORDER BY at DESC, rowid DESC LIMIT ?').all(limit);
    return {siteId, evaluations: rows.map(r => JSON.parse(r.value))};
  }

  // G0: adapter, validation, real fit path, tests and pinned dependencies exist in this package.
  // G1: the pinned runtime answers here. G2 and above need data contracts and evidence, never code alone.
  async function status() {
    const v = worker ? await worker.version() : {available: false, reason: 'No model worker is configured'};
    return {siteId, worker: v, families: Object.entries(FAMILIES).map(([family, tasks]) => ({family, tasks, gate: v.available ? 'G1' : 'G0',
      evaluations: db.prepare('SELECT count(*) AS n FROM model_evaluations WHERE family=?').get(family).n}))};
  }
  return {evaluate, evaluations, status, FAMILIES};
};
