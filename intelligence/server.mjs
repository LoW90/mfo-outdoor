/** Private per-site service. Node 24; never embed its token in a storefront. */
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {createHash, timingSafeEqual} from 'node:crypto';
import {mkdirSync, chmodSync, readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import learning from './core.cjs';
import analyticsStore from './analytics-store.cjs';
import createLineage from './lineage.cjs';
import createLedger from './ledger.cjs';
import metrics from './metrics.cjs';
import discoveryStore from './discovery-store.cjs';
import modelLab from './model-lab.cjs';
import {createWorker} from './model-worker.cjs';
import createConnector from './connector.cjs';
import experimentStore from './experiment-store.cjs';
import createRefresh from './refresh.cjs';

const validId = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(x);
const fail = (status, message) => Object.assign(Error(message), {status});
const digest = value => createHash('sha256').update(value).digest('hex');
const RETENTION = 90 * 86400000;

export async function startLearningServer({siteId, dbPath, token, port = 0, clock = () => Date.now(), catalogSchema = null, embeddingProvider = null, modelWorker = createWorker(), connectorToken = null, experiments: experimentDefs = [], refreshSchedule = false}) {
  if (!validId(siteId) || !dbPath || typeof token !== 'string' || token.length < 32) throw Error('Site identity, database path and a private token of at least 32 characters are required');
  if (connectorToken !== null && (typeof connectorToken !== 'string' || connectorToken.length < 32 || connectorToken === token)) throw Error('The Control Center connector token must be its own secret of at least 32 characters');
  mkdirSync(dirname(resolve(dbPath)), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(dbPath);
  chmodSync(dbPath, 0o600);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), site TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, state TEXT NOT NULL, touched INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts (profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE, request TEXT NOT NULL, digest TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(profile,request));`);
  db.prepare('INSERT OR IGNORE INTO identity VALUES (1,?)').run(siteId);
  if (db.prepare('SELECT site FROM identity WHERE id=1').get().site !== siteId) { db.close(); throw Error('This database belongs to another site'); }
  const lineage = createLineage(db, siteId, clock);
  const ledger = createLedger(db, siteId, clock);
  const discovery = discoveryStore(db, siteId, clock, {lineage, provider: embeddingProvider});
  const analytics = analyticsStore(db, siteId, clock, {catalogSchema, lineage, ledger, discovery});
  const models = modelLab(db, siteId, clock, {lineage, worker: modelWorker});
  const experiments = experimentStore(db, siteId, clock, {lineage});
  // Experiments declared in the site config are registered at start; a changed definition under an old id fails loudly.
  for (const def of experimentDefs) experiments.register(def);
  const refresh = createRefresh(db, siteId, clock, {lineage, ledger, models, experiments});
  const connector = createConnector({siteId, db, ledger, discovery, models, lineage, metricDefinitions: metrics.definitions, clock});
  function prune() {
    db.prepare('DELETE FROM profiles WHERE touched < ?').run(clock() - RETENTION);
    db.prepare('DELETE FROM receipts WHERE at < ?').run(clock() - RETENTION);
  }
  prune();
  const expected = Buffer.from(digest('Bearer ' + token));
  const expectedConnector = connectorToken ? Buffer.from(digest('Bearer ' + connectorToken)) : null;
  // 'operator' holds the site token; 'connector' holds Control Center's read-only token.
  function caller(req) {
    const received = Buffer.from(digest(req.headers.authorization || ''));
    if (timingSafeEqual(received, expected)) return 'operator';
    if (expectedConnector && timingSafeEqual(received, expectedConnector)) return 'connector';
    return null;
  }
  // Bulk imports (ledger batches, catalogs, judged task sets, model datasets) get 2 MiB; everything else stays at 64 KiB.
  const BULK = new Set(['/v1/ledger/import', '/v1/discovery/catalog', '/v1/discovery/evaluate', '/v1/models/evaluate']);
  async function body(req) {
    const limit = BULK.has(new URL(req.url, 'http://localhost').pathname) ? 2 * 1048576 : 65536;
    if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw fail(415, 'application/json required');
    let bytes = 0; const chunks = [];
    for await (const chunk of req) { bytes += chunk.length; if (bytes > limit) throw fail(413, 'Request too large'); chunks.push(chunk); }
    try { const value = JSON.parse(Buffer.concat(chunks).toString()); if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(); return value; }
    catch { throw fail(400, 'A JSON object is required'); }
  }
  const send = (res, code, value) => {
    res.writeHead(code, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'});
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };
  const server = http.createServer(async (req, res) => {
    try {
      // No browser/CORS access. A separately approved first-party ingress must authenticate shoppers.
      if (req.headers.origin) throw fail(403, 'Browser access is disabled');
      const who = caller(req);
      if (!who) throw fail(401, 'Authentication required');
      const url = new URL(req.url, 'http://localhost'), route = url.pathname;
      if (who === 'connector' && !route.startsWith('/v1/connector/')) throw fail(403, 'The Control Center token is read-only and limited to /v1/connector');
      // Connector reads write nothing, not even retention housekeeping.
      if (route.startsWith('/v1/connector/')) {
        if (!connectorToken) throw fail(404, 'The Control Center connector is not enabled for this site');
        if (req.method !== 'GET') throw fail(405, 'The connector is read-only');
        if (route === '/v1/connector/manifest') return send(res, 200, connector.manifest());
        if (route === '/v1/connector/status') return send(res, 200, await connector.status());
        if (route === '/v1/connector/readiness') return send(res, 200, await connector.readiness());
        if (route === '/v1/connector/metrics') {
          let period = null;
          try { period = url.searchParams.has('from') ? metrics.validatePeriod({from: url.searchParams.get('from'), to: url.searchParams.get('to')}) : null; }
          catch (e) { throw fail(400, e.message); }
          return send(res, 200, connector.metrics(period));
        }
        throw fail(404, 'Unknown connector endpoint');
      }
      prune();
      if (route.startsWith('/v1/models')) {
        if (req.method === 'POST' && route === '/v1/models/evaluate') return send(res, 200, await models.evaluate(await body(req)));
        if (req.method === 'GET' && route === '/v1/models/evaluations') return send(res, 200, models.evaluations({family: url.searchParams.get('family')}));
        if (req.method === 'GET' && route === '/v1/models/status') return send(res, 200, await models.status());
        throw fail(404, 'Unknown models endpoint');
      }
      if (route.startsWith('/v1/experiments')) {
        if (route === '/v1/experiments' && req.method === 'GET') return send(res, 200, experiments.list());
        if (route === '/v1/experiments' && req.method === 'POST') return send(res, 200, experiments.register(await body(req)));
        const m = route.match(/^\/v1\/experiments\/([a-z0-9]{1,20})(\/stop)?$/);
        if (m && !m[2] && req.method === 'GET') return send(res, 200, experiments.report(m[1]));
        if (m && m[2] && req.method === 'POST') return send(res, 200, experiments.stop(m[1], await body(req)));
        throw fail(404, 'Unknown experiments endpoint');
      }
      if (route.startsWith('/v1/refresh') || route === '/v1/rates') {
        if (route === '/v1/rates' && req.method === 'GET') return send(res, 200, refresh.latestRates());
        if (route === '/v1/refresh' && req.method === 'GET') return send(res, 200, refresh.status());
        if (route === '/v1/refresh/runs' && req.method === 'GET') return send(res, 200, refresh.runs({cadence: url.searchParams.get('cadence')}));
        if (route === '/v1/refresh/run' && req.method === 'POST') { const input = await body(req); return send(res, 200, await refresh.run(input.cadence)); }
        throw fail(404, 'Unknown refresh endpoint');
      }
      if (route.startsWith('/v1/discovery')) {
        if (req.method === 'POST' && route === '/v1/discovery/catalog') return send(res, 200, discovery.loadCatalog(await body(req)));
        if (req.method === 'POST' && route === '/v1/discovery/search') return send(res, 200, await discovery.search(await body(req)));
        if (req.method === 'POST' && route === '/v1/discovery/evaluate') return send(res, 200, await discovery.evaluate(await body(req)));
        if (req.method === 'GET' && route === '/v1/discovery/evaluation') return send(res, 200, {siteId, evaluation: discovery.latestEvaluation()});
        throw fail(404, 'Unknown discovery endpoint');
      }
      if (route.startsWith('/v1/ledger')) {
        if (req.method === 'POST' && route === '/v1/ledger/import') return send(res, 200, ledger.importRows(await body(req)));
        if (req.method === 'GET' && route === '/v1/ledger/metrics') {
          let period = null;
          try { period = url.searchParams.has('from') ? metrics.validatePeriod({from: url.searchParams.get('from'), to: url.searchParams.get('to')}) : null; }
          catch (e) { throw fail(400, e.message); }
          return send(res, 200, ledger.metrics(period));
        }
        if (req.method === 'GET' && route === '/v1/ledger/history') {
          const kind = url.searchParams.get('kind'), key = url.searchParams.get('key');
          if (!createLedger.KINDS.includes(kind) || !key || key.length > 250) throw fail(400, 'kind and key required');
          return send(res, 200, {siteId, kind, key, revisions: ledger.history(kind, key)});
        }
        throw fail(404, 'Unknown ledger endpoint');
      }
      if (route.startsWith('/v1/analytics')) {
        if (req.method === 'GET') return send(res, 200, analytics.read(route));
        if (req.method === 'POST') return send(res, 200, analytics.mutate(route, await body(req)));
        if (req.method === 'DELETE' && route === '/v1/analytics') return send(res, 200, analytics.clear(await body(req)));
        throw fail(405, 'Method not allowed');
      }
      if (route === '/v1/status' && req.method === 'GET') {
        const profiles = db.prepare('SELECT state FROM profiles').all();
        const decisions = profiles.reduce((n, r) => n + learning.create(siteId, JSON.parse(r.state), clock).summary().internalDecisions, 0);
        return send(res, 200, {siteId, profiles: profiles.length, internalDecisions: decisions, modelDecisions: 0,
          lineage: lineage.summary(), targetIsMeasuredAchievement: false,
          scope: 'retained-service-preference-rankings', browserCountsIncluded: false, businessPerformance: 'unavailable',
          provider: 'disabled', controlCenter: connectorToken ? 'read-only connector enabled' : 'disconnected'});
      }
      const match = route.match(/^\/v1\/profiles\/([a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119})(?:\/(enable|feedback|decide|undo|assistance))?$/);
      if (!match) throw fail(404, 'Unknown endpoint');
      const [, profile, action] = match;
      if (!action && req.method === 'DELETE') { db.prepare('DELETE FROM profiles WHERE id=?').run(profile); return send(res, 204); }
      if (!action && req.method === 'GET') {
        const row = db.prepare('SELECT state FROM profiles WHERE id=?').get(profile);
        if (!row) throw fail(404, 'Profile not found');
        const engine = learning.create(siteId, JSON.parse(row.state), clock);
        return send(res, 200, {state: engine.snapshot(), summary: engine.summary(), receipts: db.prepare('SELECT response,at FROM receipts WHERE profile=? ORDER BY at DESC LIMIT 100').all(profile).map(r => ({at: r.at, ...JSON.parse(r.response)}))});
      }
      if (!action || req.method !== 'POST') throw fail(405, 'Method not allowed');
      const input = await body(req);
      // Load after the asynchronous body read: each update uses the latest committed state.
      const row = db.prepare('SELECT state FROM profiles WHERE id=?').get(profile);
      const engine = learning.create(siteId, row ? JSON.parse(row.state) : null, clock);
      if (input.siteId !== siteId) throw fail(400, 'Site identity mismatch');
      if (!validId(input.requestId)) throw fail(400, 'A stable requestId is required');
      const fingerprint = digest(JSON.stringify([action, input]));
      const old = db.prepare('SELECT digest,response FROM receipts WHERE profile=? AND request=?').get(profile, input.requestId);
      if (old) {
        if (old.digest !== fingerprint) throw fail(409, 'requestId already used for different input');
        return send(res, 200, {...JSON.parse(old.response), replayed: true});
      }
      if (!row && action !== 'enable') throw fail(409, 'Enable this profile explicitly first');
      if (!row && db.prepare('SELECT count(*) AS n FROM profiles').get().n >= 1000) throw fail(409, 'Profile capacity reached');
      let result;
      try {
        if (action === 'enable') {
          if (input.enabled !== true) throw Error('To remove consent and all records, DELETE this profile');
          engine.enable(true); result = {enabled: true};
        } else if (action === 'feedback') {
          engine.feedback(input.productId, input.value, input.facets); result = {policyVersion: engine.summary().policyVersion};
        } else if (action === 'decide') {
          result = engine.rank(input.candidates, {personalize: input.personalize !== false});
          // Identical repeats (same profile, candidates, policy and mode) are one decision, not many.
          lineage.decision('preference:' + digest(JSON.stringify([profile, result.receipt.baseline, result.policyVersion, result.mode])), 'preference-ranking');
        }
        else if (action === 'undo') result = {undone: engine.undo(), policyVersion: engine.summary().policyVersion};
        else result = engine.assistance();
      } catch (e) { throw fail(400, e.message); }
      const response = {siteId, requestId: input.requestId, result, summary: engine.summary(), replayed: false};
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO profiles(id,state,touched) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,touched=excluded.touched').run(profile, JSON.stringify(engine.snapshot()), clock());
        db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?)').run(profile, input.requestId, fingerprint, JSON.stringify(response), clock());
        // Bounded retry/audit window, independent for every profile.
        db.prepare('DELETE FROM receipts WHERE profile=? AND rowid NOT IN (SELECT rowid FROM receipts WHERE profile=? ORDER BY rowid DESC LIMIT 500)').run(profile, profile);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      send(res, 200, response);
    } catch (e) { send(res, e.status || 500, {error: e.status ? e.message : 'Internal service error'}); }
  });
  server.requestTimeout = 10000; server.headersTimeout = 10000;
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(port, '127.0.0.1', ok); }).catch(e => { db.close(); throw e; });
  // Scheduled refresh (D-023): checks hourly and runs every cadence whose period has no finished run.
  let timer = null, ticking = null;
  const tick = () => { if (!ticking) ticking = refresh.tick().catch(e => console.error('Scheduled refresh failed: ' + e.message)).finally(() => { ticking = null; }); return ticking; };
  if (refreshSchedule) { tick(); timer = setInterval(tick, typeof refreshSchedule === 'number' ? refreshSchedule : 3600000); timer.unref(); }
  return {url: 'http://127.0.0.1:' + server.address().port, refreshTick: tick,
    close: () => new Promise((ok, bad) => { clearInterval(timer); Promise.resolve(ticking).finally(() => server.close(e => { db.close(); e ? bad(e) : ok(); })); })};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
  const localRoot = dirname(fileURLToPath(import.meta.url));
  const service = await startLearningServer({siteId: config.siteId, catalogSchema: config.catalogSchema,
    dbPath: process.env.MFO_LEARNING_DB || resolve(localRoot, '.local', config.siteId + '.sqlite'),
    token: process.env.MFO_LEARNING_TOKEN, connectorToken: process.env.MFO_CONNECTOR_TOKEN || null, port: Number(process.env.MFO_LEARNING_PORT || 4340),
    experiments: config.browser?.experiments ?? [], refreshSchedule: process.env.MFO_REFRESH !== 'off'});
  console.log('Private learning service listening at ' + service.url + ' for ' + config.siteId);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await service.close(); process.exit(0); });
}
