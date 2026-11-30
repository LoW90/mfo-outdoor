'use strict';
// Catalog discovery (P2): eligibility and fit tiers from declared constraints, lexical BM25
// retrieval as the honest baseline, and an optional semantic embedding provider (method family
// M15). Constraints decide what may be shown; retrieval only orders what is allowed.
const STOP = new Set('a an and are as at be by for from has have i in is it its me my of on or our that the this to under up with without we you your'.split(' '));
const tokens = text => String(text).toLowerCase().replace(/[^a-z0-9.]+/g, ' ').split(' ')
  .map(t => t.replace(/^\.+|\.+$/g, '')).filter(t => t && !STOP.has(t)).map(t => t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);

// "1.24 acres" -> 1.24; "80 %" -> 80; "3200 sq ft" -> 3200. The unit lives in the attribute name.
function parseValue(v) {
  if (typeof v === 'boolean' || typeof v === 'number') return v;
  if (Array.isArray(v)) return v.map(x => String(x).toLowerCase());
  const m = String(v).trim().match(/^(-?\d+(?:\.\d+)?)\s*[a-zA-Z%. ]*$/);
  return m ? Number(m[1]) : String(v).toLowerCase();
}
function normalizeCatalog(raw) {
  if (!raw || !Array.isArray(raw.products) || !raw.products.length || raw.products.length > 5000) throw Error('A catalog with 1 to 5000 products is required');
  if (typeof raw.verified !== 'boolean') throw Error('The catalog must declare whether its facts are verified');
  const seen = new Set();
  const products = raw.products.map(p => {
    if (!p || typeof p.slug !== 'string' || !/^[a-z0-9][a-z0-9_.:-]{0,119}$/.test(p.slug) || seen.has(p.slug)) throw Error('Unique product slugs required');
    seen.add(p.slug);
    const attrs = {};
    for (const [k, v] of Object.entries(p.specs || {})) attrs[k] = parseValue(v);
    if (Number.isFinite(p.priceEstimateUsd ?? p.priceUsd)) attrs.price_usd = p.priceEstimateUsd ?? p.priceUsd;
    attrs.category = String(p.category || '').toLowerCase(); attrs.brand = String(p.brand || '').toLowerCase(); attrs.kind = String(p.kind || '').toLowerCase();
    const specText = Object.entries(p.specs || {}).map(([k, v]) => k.replace(/_/g, ' ') + ' ' + (Array.isArray(v) ? v.join(' ') : typeof v === 'boolean' ? (v ? '' : 'no') : v)).join(' ');
    const text = [p.name, p.brand, p.model, String(p.category || '').replace(/-/g, ' '), p.summary, specText].filter(Boolean).join(' ');
    return {id: p.slug, name: p.name || p.slug, attrs, text, verified: p.verified ?? raw.verified};
  });
  return {source: String(raw.source || 'unknown'), exportedAt: raw.exportedAt || null, verified: raw.verified, products};
}

const OPS = ['>=', '<=', '=', 'is', 'includes', 'not'];
function validateConstraints(constraints) {
  if (!Array.isArray(constraints) || constraints.length > 20) throw Error('At most 20 constraints');
  for (const c of constraints) {
    if (!c || typeof c.attr !== 'string' || !/^[a-z0-9_]{1,60}$/.test(c.attr) || !OPS.includes(c.op)) throw Error('Constraints need attr and op (' + OPS.join(' ') + ')');
    if (['>=', '<='].includes(c.op) && !Number.isFinite(c.value)) throw Error('Numeric constraint needs a number');
    if (['=', 'is', 'includes', 'not'].includes(c.op) && !['string', 'boolean', 'number'].includes(typeof c.value)) throw Error('Constraint value required');
  }
  return constraints;
}
// pass | fail | unknown. Unknown facts never pass silently; they lower the fit tier.
function check(c, attrs) {
  const v = attrs[c.attr];
  if (v === undefined || v === '') return 'unknown';
  const want = typeof c.value === 'string' ? c.value.toLowerCase() : c.value;
  switch (c.op) {
    case '>=': return typeof v === 'number' ? (v >= want ? 'pass' : 'fail') : 'unknown';
    case '<=': return typeof v === 'number' ? (v <= want ? 'pass' : 'fail') : 'unknown';
    case 'includes': return Array.isArray(v) ? (v.includes(want) ? 'pass' : 'fail') : 'unknown';
    case 'not': return (Array.isArray(v) ? !v.includes(want) : v !== want) ? 'pass' : 'fail';
    default: return v === want ? 'pass' : 'fail';
  }
}
// Tier 0: every constraint passes on verified facts. Tier 1: passes on unverified facts.
// Tier 2+: one more per constraint whose fact is missing. Any failure excludes the product.
function fit(product, constraints) {
  const results = constraints.map(c => ({...c, result: check(c, product.attrs)}));
  if (results.some(r => r.result === 'fail')) return {eligible: false, tier: null, results};
  const unknown = results.filter(r => r.result === 'unknown').length;
  return {eligible: true, tier: (product.verified ? 0 : 1) + (unknown ? 1 + unknown : 0), results};
}

function bm25Index(products, {k1 = 1.2, b = 0.75} = {}) {
  const docs = products.map(p => tokens(p.text)), N = docs.length, avg = docs.reduce((n, d) => n + d.length, 0) / N;
  const df = new Map(); for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const tf = docs.map(d => { const m = new Map(); for (const t of d) m.set(t, (m.get(t) || 0) + 1); return m; });
  return query => {
    const q = [...new Set(tokens(query))];
    return docs.map((d, i) => q.reduce((s, t) => {
      const f = tf[i].get(t) || 0; if (!f) return s;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      return s + idf * f * (k1 + 1) / (f + k1 * (1 - b + b * d.length / avg));
    }, 0));
  };
}
const cosine = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return x && y ? d / Math.sqrt(x * y) : 0; };

// provider: optional {id, family:'M15', gate, embed(texts) -> Promise<number[][]>}.
function createSearcher(catalog, {provider = null} = {}) {
  const bm25 = bm25Index(catalog.products);
  let productVectors = null;
  async function search({text = '', constraints = [], k = 10} = {}, {method = provider ? 'hybrid' : 'bm25'} = {}) {
    if (typeof text !== 'string' || text.length > 500) throw Error('Query text up to 500 characters');
    if (!Number.isInteger(k) || k < 1 || k > 50) throw Error('k must be 1 to 50');
    if (!['catalog-order', 'bm25', 'semantic', 'hybrid'].includes(method)) throw Error('Unknown method');
    if ((method === 'semantic' || method === 'hybrid') && !provider) throw Error('No embedding provider is configured');
    validateConstraints(constraints);
    const fits = catalog.products.map(p => fit(p, constraints));
    let lexical = method === 'catalog-order' ? catalog.products.map(() => 0) : bm25(text);
    const maxLex = Math.max(...lexical, 0); if (maxLex) lexical = lexical.map(s => s / maxLex);
    let semantic = catalog.products.map(() => 0);
    if (method === 'semantic' || method === 'hybrid') {
      productVectors ??= await provider.embed(catalog.products.map(p => p.text));
      const [q] = await provider.embed([text]);
      semantic = productVectors.map(v => Math.max(0, cosine(q, v)));
    }
    const score = i => method === 'bm25' ? lexical[i] : method === 'semantic' ? semantic[i] : method === 'hybrid' ? 0.5 * lexical[i] + 0.5 * semantic[i] : 0;
    // Free text with no lexical or semantic match is a zero result, not the whole catalog.
    const textual = method !== 'catalog-order' && tokens(text).length > 0;
    const rows = catalog.products.map((p, i) => ({id: p.id, name: p.name, tier: fits[i].tier, eligible: fits[i].eligible, score: score(i), index: i, constraints: fits[i].results}))
      .filter(r => r.eligible && (!textual || r.score > 0));
    rows.sort((a, b) => a.tier - b.tier || b.score - a.score || a.index - b.index);
    return {method, results: rows.slice(0, k).map(({index, eligible, ...r}) => r), eligibleCount: rows.length,
      excludedCount: fits.filter(f => !f.eligible).length, catalogVerified: catalog.verified,
      models: method === 'semantic' || method === 'hybrid' ? [{kind: provider.id, family: provider.family || 'M15', gate: provider.gate || 'G0'}] : []};
  }
  return {search};
}

// Graded relevance evaluation (retrieval_relevance). Judgments: productId -> 0..3.
const dcg = gains => gains.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
function seeded(seed) { return () => (seed = seed * 48271 % 2147483647) / 2147483647; }
function interval(values, rng, n = 1000) {
  if (values.length < 2) return null;
  const means = Array.from({length: n}, () => { let s = 0; for (let i = 0; i < values.length; i++) s += values[Math.floor(rng() * values.length)]; return s / values.length; }).sort((a, b) => a - b);
  return [means[Math.floor(0.025 * n)], means[Math.floor(0.975 * n)]];
}
async function evaluate(searcher, tasks, {methods = ['catalog-order', 'bm25'], k = 5, seed = 17} = {}) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 1000) throw Error('1 to 1000 judged tasks required');
  const perMethod = {};
  for (const method of methods) {
    const rows = [];
    for (const t of tasks) {
      if (!t || typeof t.taskId !== 'string' || !t.query || !t.judgments || typeof t.judgments !== 'object') throw Error('Each task needs taskId, query and judgments');
      const {results} = await searcher.search({...t.query, k}, {method});
      const grades = results.map(r => t.judgments[r.id] ?? 0);
      const ideal = Object.values(t.judgments).filter(g => g > 0).sort((a, b) => b - a).slice(0, k);
      const relevant = Object.entries(t.judgments).filter(([, g]) => g >= 2).map(([id]) => id);
      rows.push({taskId: t.taskId, ndcg: ideal.length ? dcg(grades) / dcg(ideal) : null,
        recall: relevant.length ? results.filter(r => relevant.includes(r.id)).length / Math.min(relevant.length, k) : null,
        zeroResult: results.length === 0,
        violations: results.filter(r => r.constraints.some(c => c.result === 'fail')).length});
    }
    const scored = rows.filter(r => r.ndcg !== null).map(r => r.ndcg);
    const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
    perMethod[method] = {tasks: rows.length, ndcgAtK: mean(scored), ndcgInterval95: interval(scored, seeded(seed)),
      recallAtK: mean(rows.filter(r => r.recall !== null).map(r => r.recall)), zeroResultRate: rows.filter(r => r.zeroResult).length / rows.length,
      constraintViolations: rows.reduce((n, r) => n + r.violations, 0), rows};
  }
  // Paired difference against the first method, which is the baseline.
  const [base, ...others] = methods, comparisons = {};
  for (const m of others) {
    const diffs = perMethod[m].rows.map((r, i) => r.ndcg !== null && perMethod[base].rows[i].ndcg !== null ? r.ndcg - perMethod[base].rows[i].ndcg : null).filter(x => x !== null);
    comparisons[m] = {baseline: base, meanNdcgDifference: diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : null, interval95: interval(diffs, seeded(seed + 1))};
  }
  return {k, methods: perMethod, comparisons, judgedTasks: tasks.length,
    note: 'Paired bootstrap intervals over judged tasks. A result on one judged set is evidence for this catalog and task mix only.'};
}
module.exports = {tokens, parseValue, normalizeCatalog, validateConstraints, fit, bm25Index, createSearcher, evaluate};
