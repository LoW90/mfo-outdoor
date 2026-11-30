'use strict';
// Commercial data contracts (plan section 6; review finding H1). Traffic cohorts stay in the
// analytics store; referrals, merchant transactions, payments and costs live here as separate
// records joined by stable IDs. Ledger rows are accounting evidence: they are never pruned by
// analytics retention and never erased by analytics erasure.
const {createHash} = require('node:crypto');
const CHANNELS = ['organic-search','paid-search','social','email','referral','direct','other'];
const STATUSES = ['pending','approved','rejected','reversed'];
const KINDS = ['clicks','transactions','payments','costs'];
const slug = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(x);
const cents = (x, signed = false) => Number.isSafeInteger(x) && Math.abs(x) <= 1e11 && (signed || x >= 0);
const instant = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(x) && Number.isFinite(Date.parse(x));
const day = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && new Date(x + 'T00:00:00Z').toISOString().slice(0, 10) === x;
const utcDay = x => new Date(Date.parse(x)).toISOString().slice(0, 10);
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail = (status, message) => Object.assign(Error(message), {status});
const only = (o, keys, what) => {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw fail(400, what + ' object required');
  const extra = Object.keys(o).filter(k => !keys.includes(k));
  if (extra.length) throw fail(400, what + ' has unsupported fields (no personal data is accepted): ' + extra.join(', '));
};
const need = (ok, message) => { if (!ok) throw fail(400, message); };

// One validator per record kind. Each returns the normalized record and its storage key.
const validators = {
  clicks(r, now) {
    only(r, ['clickId','at','merchant','offer','channel','campaign','topic','qualificationVersion','source'], 'Click');
    need(slug(r.clickId), 'clickId must be an opaque ID (the outbound sub-ID)');
    need(instant(r.at) && Date.parse(r.at) <= now, 'Click at must be a past ISO time with zone');
    need(slug(r.merchant) && slug(r.campaign) && slug(r.topic) && slug(r.source), 'merchant, campaign, topic and source must be IDs');
    need(r.offer === undefined || r.offer === null || slug(r.offer), 'offer must be an ID or null');
    need(CHANNELS.includes(r.channel), 'Known channel required');
    need(Number.isSafeInteger(r.qualificationVersion) && r.qualificationVersion >= 1, 'qualificationVersion required');
    return {key: r.clickId, record: {...r, offer: r.offer ?? null, date: utcDay(r.at)}};
  },
  transactions(r, now) {
    only(r, ['transactionId','network','merchant','clickId','at','orderCents','commissionCents','status','revision','currency','source'], 'Transaction');
    need(slug(r.transactionId) && slug(r.network) && slug(r.merchant) && slug(r.source), 'transactionId, network, merchant and source must be IDs');
    need(r.clickId === null || slug(r.clickId), 'clickId must be the sub-ID or null when the network reports none');
    need(instant(r.at) && Date.parse(r.at) <= now, 'Transaction at must be a past ISO time with zone');
    need(r.orderCents === null || cents(r.orderCents), 'orderCents must be integer cents or null');
    need(cents(r.commissionCents), 'commissionCents must be integer cents');
    need(STATUSES.includes(r.status), 'status must be one of ' + STATUSES.join(', '));
    need(Number.isSafeInteger(r.revision) && r.revision >= 1, 'Positive source revision required');
    need(r.currency === 'USD', 'USD only; other currencies stay separate until conversion is defined');
    return {key: r.network + '|' + r.transactionId, record: {...r, date: utcDay(r.at)}};
  },
  payments(r, now) {
    only(r, ['paymentId','network','paidAt','settlementId','allocations','currency','source'], 'Payment');
    need(slug(r.paymentId) && slug(r.network) && slug(r.source), 'paymentId, network and source must be IDs');
    need(instant(r.paidAt) && Date.parse(r.paidAt) <= now, 'paidAt must be a past ISO time with zone');
    // settlementId is set only when the payment was independently matched to a bank settlement.
    need(r.settlementId === null || slug(r.settlementId), 'settlementId must be an ID or null');
    need(r.currency === 'USD', 'USD only');
    need(Array.isArray(r.allocations) && r.allocations.length >= 1 && r.allocations.length <= 1000, 'One to 1000 allocations required');
    const seen = new Set();
    for (const a of r.allocations) {
      only(a, ['transactionId','cents'], 'Allocation');
      need(slug(a.transactionId) && !seen.has(a.transactionId), 'Allocations need unique transaction IDs');
      need(cents(a.cents, true) && a.cents !== 0, 'Allocation cents must be nonzero integers; clawbacks are negative');
      seen.add(a.transactionId);
    }
    return {key: r.network + '|' + r.paymentId, record: {...r, date: utcDay(r.paidAt)}};
  },
  costs(r) {
    only(r, ['costId','date','category','cents','allocation','share','complete','revision','source'], 'Cost');
    need(slug(r.costId) && slug(r.category) && slug(r.source), 'costId, category and source must be IDs');
    need(day(r.date), 'Cost date must be YYYY-MM-DD');
    need(cents(r.cents), 'Cost cents must be nonnegative integers');
    need(['site','shared'].includes(r.allocation), 'allocation must be site or shared');
    need(r.allocation === 'site' ? r.share === 1 : typeof r.share === 'number' && r.share > 0 && r.share < 1, 'share is 1 for site costs and between 0 and 1 for shared costs');
    need(typeof r.complete === 'boolean', 'complete must state whether the charge is final');
    need(Number.isSafeInteger(r.revision) && r.revision >= 1, 'Positive source revision required');
    return {key: r.costId, record: r};
  }
};

module.exports = function ledger(db, siteId, clock = () => Date.now()) {
  db.exec(`CREATE TABLE IF NOT EXISTS ledger_records (kind TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, date TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,key));
    CREATE TABLE IF NOT EXISTS ledger_history (kind TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL, imported_at INTEGER NOT NULL, PRIMARY KEY(kind,key,revision));
    CREATE TABLE IF NOT EXISTS ledger_imports (request TEXT PRIMARY KEY, digest TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL);`);

  // Clicks and payments are immutable facts; transactions and costs change only by a higher source revision.
  // Every accepted revision is kept in ledger_history, so corrections never overwrite evidence.
  function importRows(input) {
    if (!input || input.siteId !== siteId || !slug(input.requestId)) throw fail(400, 'Matching siteId and stable requestId required');
    if (!KINDS.includes(input.kind)) throw fail(400, 'kind must be one of ' + KINDS.join(', '));
    if (!Array.isArray(input.rows) || !input.rows.length || input.rows.length > 1000) throw fail(400, 'One to 1000 rows required');
    const digest = hash([input.kind, input.rows]);
    const old = db.prepare('SELECT digest,response FROM ledger_imports WHERE request=?').get(input.requestId);
    if (old) { if (old.digest !== digest) throw fail(409, 'requestId already used for different ledger input'); return {...JSON.parse(old.response), replayed: true}; }
    const now = clock(), validate = validators[input.kind];
    const parsed = input.rows.map((r, i) => { try { return validate(r, now); } catch (e) { throw fail(e.status || 400, 'Row ' + (i + 1) + ': ' + e.message); } });
    if (new Set(parsed.map(p => p.key)).size !== parsed.length) throw fail(400, 'A batch cannot contain the same record twice');
    const revised = input.kind === 'transactions' || input.kind === 'costs';
    let inserted = 0, updated = 0, unchanged = 0, older = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const {key, record} of parsed) {
        const value = JSON.stringify(record), revision = revised ? record.revision : 1;
        const current = db.prepare('SELECT revision,value FROM ledger_records WHERE kind=? AND key=?').get(input.kind, key);
        if (current) {
          if (!revised) { if (current.value !== value) throw fail(409, input.kind + ' ' + key + ' is immutable; it was already recorded differently'); unchanged++; continue; }
          if (revision < current.revision) { older++; continue; }
          if (revision === current.revision) { if (current.value !== value) throw fail(409, key + ': a correction needs a new source revision'); unchanged++; continue; }
          updated++;
        } else inserted++;
        db.prepare('INSERT INTO ledger_records VALUES (?,?,?,?,?) ON CONFLICT(kind,key) DO UPDATE SET revision=excluded.revision,date=excluded.date,value=excluded.value')
          .run(input.kind, key, revision, record.date, value);
        db.prepare('INSERT OR IGNORE INTO ledger_history VALUES (?,?,?,?,?)').run(input.kind, key, revision, value, now);
      }
      const response = {siteId, kind: input.kind, inserted, updated, unchanged, older, replayed: false};
      db.prepare('INSERT INTO ledger_imports VALUES (?,?,?,?)').run(input.requestId, digest, JSON.stringify(response), now);
      db.exec('COMMIT');
      return response;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  const load = kind => db.prepare('SELECT value FROM ledger_records WHERE kind=? ORDER BY date,key').all(kind).map(r => JSON.parse(r.value));
  const inPeriod = (date, p) => !p || (date >= p.from && date <= p.to);
  const ratio = (num, den, scale = 1) => ({value: den ? num / den * scale : null, components: {num, den, scale}});
  const quantile = (xs, q) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

  // Ledger metrics for an optional inclusive period. Transaction metrics select by transaction
  // date; click-attributed yield selects clicks by click date and follows their transactions.
  function metrics(period = null) {
    const clicks = load('clicks'), txns = load('transactions'), payments = load('payments'), costs = load('costs');
    const txKey = t => t.network + '|' + t.transactionId;
    const allocated = new Map(), firstPaid = new Map();
    let verified = 0;
    for (const p of payments) {
      for (const a of p.allocations) {
        const k = p.network + '|' + a.transactionId;
        allocated.set(k, (allocated.get(k) || 0) + a.cents);
        if (a.cents > 0 && (!firstPaid.has(k) || p.paidAt < firstPaid.get(k))) firstPaid.set(k, p.paidAt);
      }
      if (p.settlementId && inPeriod(p.date, period)) verified += p.allocations.reduce((n, a) => n + a.cents, 0);
    }
    const clickIds = new Set(clicks.map(c => c.clickId));
    const T = txns.filter(t => inPeriod(t.date, period)), by = s => T.filter(t => t.status === s);
    const approved = by('approved'), reversed = by('reversed'), rejected = by('rejected'), pending = by('pending');
    const items = {};
    const set = (id, v, extra = {}) => { items[id] = {status: v.value === null ? 'unavailable' : 'reported', ...v, ...extra}; };
    if (T.length) {
      const matched = T.filter(t => t.clickId && clickIds.has(t.clickId)).length;
      set('attribution_match', ratio(matched, T.length));
      set('outcome_pending', ratio(pending.length, T.length));
      set('approved_sale_rate', ratio(approved.length, approved.length + rejected.length + reversed.length));
      set('reversal_rate', ratio(reversed.length, approved.length + reversed.length));
      set('paid_sale_rate', ratio(approved.filter(t => (allocated.get(txKey(t)) || 0) > 0).length, approved.length));
      const approvedCents = approved.reduce((n, t) => n + t.commissionCents, 0);
      set('approved_commission_cents', {value: approvedCents, components: {sum: approvedCents}});
      const outstanding = approved.reduce((n, t) => n + Math.max(0, t.commissionCents - (allocated.get(txKey(t)) || 0)), 0);
      set('outstanding_commission_cents', {value: outstanding, components: {sum: outstanding}});
      const known = T.filter(t => t.orderCents !== null);
      const aov = ratio(known.reduce((n, t) => n + t.orderCents, 0), known.length);
      set('average_order_value', {...aov, median: quantile(known.map(t => t.orderCents), 0.5)}, {coverage: known.length / T.length});
      const lags = approved.filter(t => firstPaid.has(txKey(t))).map(t => (Date.parse(firstPaid.get(txKey(t))) - Date.parse(t.at)) / 86400000);
      set('payout_lag', {value: quantile(lags, 0.5), p90: quantile(lags, 0.9), unpaid: approved.length - lags.length, components: null});
      const byMerchant = new Map(); for (const t of approved) byMerchant.set(t.merchant, (byMerchant.get(t.merchant) || 0) + t.commissionCents);
      const top = [...byMerchant].sort((a, b) => b[1] - a[1])[0];
      set('merchant_concentration', {value: approvedCents ? top[1] / approvedCents : null, merchant: top ? top[0] : null, components: null});
    }
    if (payments.length) set('cash_verified_cents', {value: verified, components: {sum: verified}});
    // Attributed yield: net allocations to transactions whose click falls in the period, per 1,000 of those clicks.
    const C = clicks.filter(c => inPeriod(c.date, period));
    if (C.length) {
      const inC = new Set(C.map(c => c.clickId)), linked = txns.filter(t => t.clickId && inC.has(t.clickId));
      const net = linked.reduce((n, t) => n + (allocated.get(txKey(t)) || 0), 0);
      const open = linked.filter(t => t.status === 'pending').length;
      set('attributed_net_paid_per_1000_clicks', ratio(net, C.length, 1000), {pendingTransactions: open,
        status: open ? 'partial' : 'reported', coverage: linked.length ? (linked.length - open) / linked.length : null,
        reason: open ? 'Some linked transactions are still pending; value will rise or fall as they settle' : null});
      set('ledger_qualified_clicks', {value: C.length, components: {sum: C.length}});
    }
    const K = costs.filter(c => inPeriod(c.date, period));
    if (K.length) {
      const allocatedCost = Math.round(K.reduce((n, c) => n + c.cents * c.share, 0));
      const complete = K.filter(c => c.complete).length;
      set('allocated_cost_cents', {value: allocatedCost, components: {sum: allocatedCost}}, {coverage: complete / K.length, status: complete === K.length ? 'reported' : 'partial'});
    }
    return {siteId, period, counts: {clicks: C.length, transactions: T.length, payments: payments.length, costs: K.length},
      attribution: 'Transactions join clicks only through the network-reported sub-ID; unmatched sales are counted, not guessed', items};
  }
  function history(kind, key) {
    return db.prepare('SELECT revision,value,imported_at FROM ledger_history WHERE kind=? AND key=? ORDER BY revision').all(kind, key)
      .map(r => ({revision: r.revision, importedAt: r.imported_at, record: JSON.parse(r.value)}));
  }
  return {importRows, metrics, history};
};
module.exports.validators = validators;
module.exports.KINDS = KINDS;
