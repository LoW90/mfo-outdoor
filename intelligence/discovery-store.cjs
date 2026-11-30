'use strict';
// Persistence and API behavior for catalog discovery. Searches run in shadow mode only: results
// are computed and logged for evaluation, never served to shoppers, until a method passes gate G3
// and William approves the shopper-facing design (docs/DECISIONS.md D-014).
const {createHash} = require('node:crypto');
const discovery = require('./discovery.cjs');
const createLineage = require('./lineage.cjs');
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail = (status, message) => Object.assign(Error(message), {status});
const id = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(x);
const EXPOSURE_DAYS = 30;
// Shopper text can contain contact details; strip them before anything is stored.
const redact = text => text.replace(/[^\s@]+@[^\s@]+/g, '[email]').replace(/\+?\d[\d\s().-]{7,}\d/g, '[number]');

module.exports = function discoveryStore(db, siteId, clock = () => Date.now(), {lineage = createLineage(db, siteId, clock), provider = null} = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS discovery_catalogs (version TEXT PRIMARY KEY, value TEXT NOT NULL, loaded_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS discovery_exposures (request TEXT PRIMARY KEY, catalog_version TEXT NOT NULL, method TEXT NOT NULL, query TEXT NOT NULL, results TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS discovery_evaluations (request TEXT PRIMARY KEY, catalog_version TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL);`);
  let cached = null;
  function current() {
    const row = db.prepare('SELECT version,value FROM discovery_catalogs ORDER BY loaded_at DESC, rowid DESC LIMIT 1').get();
    if (!row) throw fail(409, 'Load a catalog first');
    if (cached?.version !== row.version) cached = {version: row.version, searcher: discovery.createSearcher(JSON.parse(row.value), {provider})};
    return cached;
  }
  const guard = input => { if (!input || input.siteId !== siteId || !id(input.requestId)) throw fail(400, 'Matching siteId and stable requestId required'); };
  function prune() { db.prepare('DELETE FROM discovery_exposures WHERE at < ?').run(clock() - EXPOSURE_DAYS * 86400000); }

  function loadCatalog(input) {
    guard(input);
    let catalog; try { catalog = discovery.normalizeCatalog(input.catalog); } catch (e) { throw fail(400, e.message); }
    const version = hash(catalog).slice(0, 16);
    db.prepare('INSERT INTO discovery_catalogs VALUES (?,?,?) ON CONFLICT(version) DO UPDATE SET loaded_at=excluded.loaded_at').run(version, JSON.stringify(catalog), clock());
    return {siteId, catalogVersion: version, products: catalog.products.length, verified: catalog.verified};
  }
  async function search(input) {
    guard(input); prune();
    if (input.mode !== 'shadow') throw fail(400, 'Only mode "shadow" is available: no discovery method has passed gate G3 or design approval');
    const old = db.prepare('SELECT catalog_version,method,results FROM discovery_exposures WHERE request=?').get(input.requestId);
    if (old) return {siteId, catalogVersion: old.catalog_version, method: old.method, ...JSON.parse(old.results), served: false, replayed: true};
    const {version, searcher} = current();
    let out; try { out = await searcher.search(input.query || {}, input.method ? {method: input.method} : undefined); } catch (e) { throw fail(400, e.message); }
    const query = {text: redact(input.query?.text || ''), constraints: input.query?.constraints || []};
    db.prepare('INSERT INTO discovery_exposures VALUES (?,?,?,?,?,?)').run(input.requestId, version, out.method, JSON.stringify(query), JSON.stringify(out), clock());
    for (const m of out.models) lineage.run('discovery:' + input.requestId + ':' + m.kind, 'catalog-discovery', {...m, status: 'shadow', accepted: true});
    lineage.decision('discovery:' + input.requestId, 'catalog-discovery', {models: out.models});
    return {siteId, catalogVersion: version, ...out, served: false, replayed: false};
  }
  async function evaluate(input) {
    guard(input);
    const old = db.prepare('SELECT value FROM discovery_evaluations WHERE request=?').get(input.requestId);
    if (old) return {...JSON.parse(old.value), replayed: true};
    const {version, searcher} = current();
    const methods = input.methods || ['catalog-order', 'bm25', ...(provider ? ['hybrid'] : [])];
    let result; try { result = await discovery.evaluate(searcher, input.tasks, {methods, k: input.k || 5}); } catch (e) { throw fail(400, e.message); }
    const artifact = {siteId, catalogVersion: version, evaluatedAt: new Date(clock()).toISOString(), provider: provider ? {id: provider.id, version: provider.version || null} : null,
      judgedTasksDigest: hash(input.tasks), ...result};
    db.prepare('INSERT INTO discovery_evaluations VALUES (?,?,?,?)').run(input.requestId, version, JSON.stringify(artifact), clock());
    for (const m of methods.filter(m => m === 'semantic' || m === 'hybrid')) lineage.run('discovery-eval:' + input.requestId + ':' + m, 'catalog-discovery', {kind: provider.id, family: 'M15', gate: provider.gate || 'G0', status: 'evaluated', accepted: false});
    return {...artifact, replayed: false};
  }
  function latestEvaluation() {
    const row = db.prepare('SELECT value FROM discovery_evaluations ORDER BY at DESC, rowid DESC LIMIT 1').get();
    return row ? JSON.parse(row.value) : null;
  }
  // retrieval_relevance for the metric catalog: nDCG@k of the best non-baseline method on the latest judged set.
  function relevanceMetric() {
    const e = latestEvaluation(); if (!e) return null;
    const methods = Object.entries(e.methods);
    return {value: methods.at(-1)[1].ndcgAtK, status: 'reported', components: null, method: methods.at(-1)[0], k: e.k,
      interval95: methods.at(-1)[1].ndcgInterval95, judgedTasks: e.judgedTasks, catalogVersion: e.catalogVersion,
      zeroResultRate: methods.at(-1)[1].zeroResultRate};
  }
  return {loadCatalog, search, evaluate, latestEvaluation, relevanceMetric};
};
