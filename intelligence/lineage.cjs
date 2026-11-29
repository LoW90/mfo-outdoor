'use strict';
// Decision lineage: the single source for the 90/10 model-assisted share (a monitored target,
// never a cap). Workload (every model run, accepted or not) is recorded separately from use.
// A decision is recorded once per decision ID, so retries and identical repeats never count twice.
const VALIDATED = new Set(['G3', 'G4', 'G5']);
const RETENTION_DAYS = 397;
module.exports = function lineage(db, siteId, clock = () => Date.now()) {
  db.exec(`CREATE TABLE IF NOT EXISTS lineage_decisions (decision_id TEXT PRIMARY KEY, workflow TEXT NOT NULL, eligible INTEGER NOT NULL,
      model_assisted INTEGER NOT NULL, validated INTEGER NOT NULL, model_origin_policy INTEGER NOT NULL, refs TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS lineage_runs (run_id TEXT PRIMARY KEY, workflow TEXT NOT NULL, family TEXT, kind TEXT NOT NULL, gate TEXT,
      status TEXT NOT NULL, accepted INTEGER NOT NULL, at INTEGER NOT NULL);`);
  const flag = x => x ? 1 : 0;
  function run(runId, workflow, m) {
    db.prepare('INSERT OR IGNORE INTO lineage_runs VALUES (?,?,?,?,?,?,?,?)')
      .run(runId, workflow, m.family || null, m.kind, m.gate || null, m.status, flag(m.accepted), clock());
  }
  // models: the model outputs this decision actually used, each {kind, family, gate}.
  function decision(decisionId, workflow, {eligible = true, models = [], modelOriginPolicy = false} = {}) {
    const assisted = models.length > 0, validated = assisted && models.every(m => VALIDATED.has(m.gate));
    return db.prepare('INSERT OR IGNORE INTO lineage_decisions VALUES (?,?,?,?,?,?,?,?)')
      .run(decisionId, workflow, flag(eligible), flag(assisted), flag(validated), flag(modelOriginPolicy), JSON.stringify(models), clock()).changes === 1;
  }
  function prune() {
    const cutoff = clock() - RETENTION_DAYS * 86400000;
    db.prepare('DELETE FROM lineage_decisions WHERE at < ?').run(cutoff);
    db.prepare('DELETE FROM lineage_runs WHERE at < ?').run(cutoff);
  }
  function summary({since = 0} = {}) {
    const ratio = (a, b) => b ? a / b : null;
    const workflows = db.prepare(`SELECT workflow, sum(eligible) AS eligible, sum(eligible*model_assisted) AS assisted,
        sum(eligible*validated) AS validated, sum(eligible*model_origin_policy) AS origin
      FROM lineage_decisions WHERE at >= ? GROUP BY workflow ORDER BY workflow`).all(since)
      .map(r => ({workflow: r.workflow, eligibleDecisions: r.eligible, modelAssistedDecisions: r.assisted,
        validatedModelAssistedDecisions: r.validated, modelOriginPolicyDecisions: r.origin,
        observedModelShare: ratio(r.assisted, r.eligible), validatedModelShare: ratio(r.validated, r.eligible)}));
    const workload = db.prepare(`SELECT workflow, family, kind, gate, status, count(*) AS runs FROM lineage_runs WHERE at >= ?
      GROUP BY workflow, family, kind, gate, status ORDER BY workflow, kind, status`).all(since);
    return {siteId, workflows, workload, targetModelShare: 0.1, targetIsCap: false, crossWorkflowShare: null,
      rule: 'Shares are per workflow only. Workload counts every run; a decision counts once and only for model output it used.',
      browserDecisionsIncluded: false};
  }
  function clear() { db.exec('DELETE FROM lineage_decisions; DELETE FROM lineage_runs;'); }
  return {run, decision, summary, prune, clear};
};
