'use strict';
// Optional, read-only connector for Control Center (plan P4, D-019). It exposes aggregate status,
// metrics and readiness under its own token. It never computes a report, records a decision,
// changes policy or returns shopper-level data, so the storefront behaves the same with or
// without Control Center attached.
const CONTRACT = 'mfo-intelligence-connector/1';
const READ_ONLY = 'Aggregates only. No profiles, cohort rows, ledger records, sub-IDs, transaction IDs or shopper queries.';
// Evidence each later gate needs before a person can consider it (handoff gate table).
const DISCOVERY_MIN_TASKS = 100, COHORT_MIN_ROWS = 40, COHORT_MIN_DATES = 10;

module.exports = function connector({siteId, db, ledger, discovery, models, lineage, metricDefinitions, clock = () => Date.now()}) {
  const envelope = body => ({contract: CONTRACT, siteId, generatedAt: new Date(clock()).toISOString(), readOnly: true, ...body});
  const one = (sql, ...args) => { try { return db.prepare(sql).get(...args); } catch { return undefined; } };

  function manifest() {
    return envelope({
      endpoints: ['/v1/connector/manifest', '/v1/connector/status', '/v1/connector/metrics', '/v1/connector/readiness'],
      metricDefinitionsVersion: metricDefinitions.version, metricCount: metricDefinitions.metrics.length,
      excluded: READ_ONLY, writes: 'none', requiredForStorefront: false});
  }

  function freshness() {
    const cohort = one('SELECT max(date) AS d, count(*) AS n FROM analytics_cohorts');
    const report = one('SELECT max(at) AS at FROM analytics_reports');
    const ledgerImport = one('SELECT max(at) AS at FROM ledger_imports');
    const catalog = one('SELECT max(loaded_at) AS at FROM discovery_catalogs');
    const iso = at => at ? new Date(at).toISOString() : null;
    return {latestCohortDate: cohort?.d ?? null, cohorts: cohort?.n ?? 0, latestReportAt: iso(report?.at),
      latestLedgerImportAt: iso(ledgerImport?.at), latestCatalogLoadAt: iso(catalog?.at)};
  }

  async function status() {
    const m = await models.status();
    return envelope({service: 'up', freshness: freshness(), lineage: lineage.summary(),
      modelWorker: {available: m.worker.available, runtime: m.worker.runtime || null}, externalModelCalls: 0});
  }

  // The latest stored report's metric items plus live ledger metrics. Reports are only produced by
  // the site's own operator call; reading them here never triggers one.
  function metrics(period) {
    const row = one('SELECT value FROM analytics_reports ORDER BY at DESC, rowid DESC LIMIT 1');
    const report = row ? JSON.parse(row.value) : null; // the stored analysis of the latest report run
    const items = report?.metrics?.items || null;
    const ledgerMetrics = ledger.metrics(period);
    return envelope({
      report: report ? {period: report.period ?? null, items: items && items.map(({id, value, status, coverage, components, unit, byWorkflow, reason}) =>
        ({id, value: value ?? null, status: status ?? null, coverage: coverage ?? null, components: components ?? null, unit: unit ?? null, ...(byWorkflow ? {byWorkflow} : {}), ...(reason ? {reason} : {})}))} : null,
      ledger: {period: ledgerMetrics.period, counts: ledgerMetrics.counts, items: ledgerMetrics.items},
      rollup: 'Sum components across sites and recompute; never average site rates (D-005).'});
  }

  async function readiness() {
    const blockers = [];
    let closed = [];
    try { closed = db.prepare('SELECT value FROM analytics_cohorts').all().map(r => JSON.parse(r.value)).filter(r => r.closed && r.sessions >= 20); } catch {}
    const cohort = {closedCohorts: closed.length, dates: new Set(closed.map(r => r.date)).size};
    cohort.readyForSupervisedEvaluation = cohort.closedCohorts >= COHORT_MIN_ROWS && cohort.dates >= COHORT_MIN_DATES;
    if (!cohort.readyForSupervisedEvaluation) blockers.push(`Supervised models need ${COHORT_MIN_ROWS} closed cohorts across ${COHORT_MIN_DATES} dates`);

    const l = ledger.metrics(null);
    const ledgerState = {clicks: l.counts.clicks, transactions: l.counts.transactions, payments: l.counts.payments,
      attributionMatch: l.items.attribution_match?.value ?? null, settledCashCents: l.items.cash_verified_cents?.value ?? null};
    if (!l.counts.transactions) blockers.push('No affiliate transactions imported; commercial metrics and models wait for an approved program report');

    const e = discovery.latestEvaluation();
    const catalog = one('SELECT value FROM discovery_catalogs ORDER BY loaded_at DESC, rowid DESC LIMIT 1');
    const verified = catalog ? JSON.parse(catalog.value).verified : null;
    const discoveryState = {catalogLoaded: !!catalog, catalogVerified: verified, judgedTasks: e?.judgedTasks ?? 0,
      methods: e ? Object.fromEntries(Object.entries(e.methods).map(([k, v]) => [k, {ndcgAtK: v.ndcgAtK, interval95: v.ndcgInterval95, zeroResultRate: v.zeroResultRate}])) : {},
      k: e?.k ?? null, served: false};
    if (!catalog) blockers.push('No discovery catalog loaded');
    else if (!verified) blockers.push('Discovery catalog is unverified; no result can reach fit tier 0');
    if ((e?.judgedTasks ?? 0) < DISCOVERY_MIN_TASKS) blockers.push(`Discovery needs at least ${DISCOVERY_MIN_TASKS} judged tasks for a method comparison`);

    const m = await models.status();
    const families = m.families.map(f => {
      const latest = models.evaluations({family: f.family, limit: 1}).evaluations[0];
      return {family: f.family, gate: f.gate, evaluations: f.evaluations,
        latest: latest ? {evaluatedAt: latest.evaluatedAt, task: latest.task, status: latest.status, passesThreshold: latest.passesThreshold ?? null, source: latest.source} : null};
    });
    if (!m.worker.available) blockers.push('Model worker runtime is not installed on this host');
    return envelope({cohorts: cohort, ledger: ledgerState, discovery: discoveryState, models: families, blockers,
      note: 'Readiness lists evidence. Promotion past G1 is a recorded decision, never automatic.'});
  }
  return {manifest, status, metrics, readiness, CONTRACT};
};
