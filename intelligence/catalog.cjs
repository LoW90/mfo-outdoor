'use strict';

// Private catalog nearest-neighbor retrieval (method family M07). The authenticated caller
// supplies verified attributes and an already eligible candidate set. No browser data feed.
// The approved feature schema comes from the site configuration, so a vendored copy only
// carries its own site's schema.
const slug = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/.test(x);
const FORBIDDEN = /(^|_)(commission|payout|margin|age|gender|ethnicity|race|income|health|zip|postcode)(_|$)/i;
function validateSchema(schema) {
  if (!schema || !Array.isArray(schema.numeric) || !Array.isArray(schema.categorical)) throw Error('A configured site catalog schema is required');
  const all = [...schema.numeric, ...schema.categorical];
  if (!all.length || new Set(all).size !== all.length || !all.every(slug)) throw Error('Catalog schema features must be unique IDs');
  if (all.some(x => FORBIDDEN.test(x))) throw Error('Financial incentive and demographic features are not admitted');
  return {numeric: new Set(schema.numeric), categorical: new Set(schema.categorical)};
}
// Category IDs compare case-insensitively: "Yarbo" and "yarbo" are the same brand.
const norm = x => x.toLowerCase();
function nearestNeighbors(input, schema) {
  const allowed = validateSchema(schema);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Catalog request required');
  const {features, query, candidates, k = 5, excludeIds = []} = input;
  if (!Array.isArray(features) || !features.length || features.length > 12) throw Error('One to 12 feature definitions required');
  if (!Number.isInteger(k) || k < 1 || k > 20) throw Error('k must be an integer from 1 to 20');
  if (!Array.isArray(excludeIds) || excludeIds.length > 50 || !excludeIds.every(slug)) throw Error('excludeIds must be at most 50 IDs');
  const excludedIds = new Set(excludeIds);
  const names = new Set();
  for (const f of features) {
    if (!f || typeof f !== 'object' || Object.keys(f).some(key=>!['id','type','weight','min','max'].includes(key)) || !slug(f.id) || names.has(f.id) || !['number','category'].includes(f.type)) throw Error('Unique typed feature IDs and only supported fields required');
    names.add(f.id);
    const expected = allowed.numeric.has(f.id) ? 'number' : allowed.categorical.has(f.id) ? 'category' : null;
    if (f.type !== expected) throw Error('Feature is outside the approved site catalog schema');
    if (!Number.isFinite(f.weight) || f.weight <= 0 || f.weight > 100) throw Error('Positive bounded feature weights required');
    if (f.type === 'number' && (!Number.isFinite(f.min) || !Number.isFinite(f.max) || f.min >= f.max || Math.abs(f.min) > 1e9 || Math.abs(f.max) > 1e9)) throw Error('Verified finite numeric ranges required');
  }
  const validValues = values => values && typeof values === 'object' && !Array.isArray(values) &&
    Object.keys(values).every(key => names.has(key)) && features.every(f => f.type === 'number'
      ? Number.isFinite(values[f.id]) && values[f.id] >= f.min && values[f.id] <= f.max
      : slug(values[f.id]));
  if (!validValues(query)) throw Error('Query must supply every defined feature within its domain');
  if (!Array.isArray(candidates) || candidates.length > 500) throw Error('At most 500 candidates required');
  const ids = new Set(); let excluded = 0, incomplete = 0;
  const neighbors = [];
  for (const p of candidates) {
    if (!p || typeof p !== 'object' || Object.keys(p).some(key=>!['id','eligible','tier','values'].includes(key)) || !slug(p.id) || ids.has(p.id) || typeof p.eligible !== 'boolean' || !Number.isInteger(p.tier) || p.tier < 0 || p.tier > 100) throw Error('Unique IDs, explicit eligibility, a valid fit tier and only supported fields required');
    ids.add(p.id);
    if (!p.eligible || excludedIds.has(p.id)) { excluded++; continue; }
    if (!validValues(p.values)) { incomplete++; continue; }
    const contributions = features.map(f => {
      const difference = f.type === 'number' ? (query[f.id] - p.values[f.id]) / (f.max - f.min) : Number(norm(query[f.id]) !== norm(p.values[f.id]));
      return {feature: f.id, weightedSquaredDifference: f.weight * difference * difference};
    });
    const distance = Math.sqrt(contributions.reduce((n,x) => n+x.weightedSquaredDifference, 0) / features.reduce((n,f) => n+f.weight, 0));
    neighbors.push({id:p.id, tier:p.tier, distance, contributions});
  }
  neighbors.sort((a,b) => a.tier-b.tier || a.distance-b.distance || a.id.localeCompare(b.id));
  return {method:'nearest-neighbors', family:'M07', gate:'G0', modelUsed:neighbors.length>0, task:'catalog-similarity', neighbors:neighbors.slice(0,k),
    counts:{submitted:candidates.length, excluded, incomplete, scored:neighbors.length},
    fitTierPrecedesSimilarity:true, purchaseProbability:null, externalModelCalls:0,
    limitations:'Distances describe supplied catalog attributes. They do not establish compatibility, purchase probability, product authenticity or suitability. Eligibility and verified domains belong to the calling application.'};
}
module.exports = {nearestNeighbors, validateSchema};
