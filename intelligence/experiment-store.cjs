'use strict';
// Registered experiments (D-022). A definition is fixed once registered: changing the metric,
// arms, effect size or dates after the start would let the result be chosen after the fact.
const experiments = require('./experiments.cjs');
const fail = (status, message) => Object.assign(Error(message), {status});
const today = clock => new Date(clock()).toISOString().slice(0, 10);

module.exports = function experimentStore(db, siteId, clock = () => Date.now(), {lineage = null} = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS experiments (id TEXT PRIMARY KEY, digest TEXT NOT NULL, value TEXT NOT NULL,
    registered_at INTEGER NOT NULL, stopped_at INTEGER, stop_reason TEXT)`);
  const ledgerRows = kind => {
    try { return db.prepare('SELECT value FROM ledger_records WHERE kind=? ORDER BY date,key').all(kind).map(r => JSON.parse(r.value)); }
    catch { return []; }
  };

  function register(input) {
    const def = experiments.validate(input), digest = experiments.digest(def);
    const old = db.prepare('SELECT digest,value FROM experiments WHERE id=?').get(def.id);
    if (old) {
      if (old.digest !== digest) throw fail(409, 'Experiment ' + def.id + ' is already registered with a different definition; register a new id instead');
      return {siteId, experiment: JSON.parse(old.value), registered: false};
    }
    db.prepare('INSERT INTO experiments VALUES (?,?,?,?,NULL,NULL)').run(def.id, digest, JSON.stringify(def), clock());
    lineage?.run('experiment:' + def.id, 'experiment', {kind: 'register', status: 'registered', accepted: false});
    return {siteId, experiment: def, registered: true};
  }

  function row(id) {
    const r = db.prepare('SELECT value,stopped_at,stop_reason FROM experiments WHERE id=?').get(id);
    if (!r) throw fail(404, 'Unknown experiment');
    return {def: JSON.parse(r.value), stoppedAt: r.stopped_at, stopReason: r.stop_reason};
  }

  function report(id, data = {clicks: ledgerRows('clicks'), transactions: ledgerRows('transactions')}) {
    const {def, stoppedAt, stopReason} = row(id);
    const r = experiments.analyze(def, data, today(clock));
    if (stoppedAt) Object.assign(r, {status: 'stopped', stoppedAt: new Date(stoppedAt).toISOString(), stopReason,
      decision: 'stopped early; no conclusion is drawn'});
    return {siteId, hypothesis: def.hypothesis, ...r};
  }

  function list() {
    const data = {clicks: ledgerRows('clicks'), transactions: ledgerRows('transactions')};
    return {siteId, experiments: db.prepare('SELECT id FROM experiments ORDER BY registered_at, id').all().map(r => report(r.id, data))};
  }

  function stop(id, input) {
    row(id);
    if (!input || typeof input.reason !== 'string' || input.reason.length < 5 || input.reason.length > 300) throw fail(400, 'A written reason is required to stop an experiment');
    db.prepare('UPDATE experiments SET stopped_at=coalesce(stopped_at,?), stop_reason=coalesce(stop_reason,?) WHERE id=?').run(clock(), input.reason, id);
    lineage?.run('experiment-stop:' + id, 'experiment', {kind: 'stop', status: 'stopped', accepted: false});
    return report(id);
  }

  return {register, report, list, stop, ledgerRows};
};
