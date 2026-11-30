'use strict';
// Turn an affiliate network's CSV export into ledger transaction rows using a declared column
// mapping (networks/*.json). Unmapped columns are dropped, so customer names, emails or
// addresses in an export never reach the ledger.
function parseCsv(text) {
  const rows = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(x => x !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (quoted) throw Error('Unterminated quoted field');
  row.push(field); if (row.some(x => x !== '')) rows.push(row);
  return rows;
}
// "$1,234.56" -> 123456. Rejects anything that is not a plain decimal amount.
function toCents(text) {
  const t = String(text).trim().replace(/^\$/, '').replace(/,/g, '');
  if (t === '') return null;
  if (!/^-?\d+(\.\d{1,2})?$/.test(t)) throw Error('Not a money amount: ' + text);
  const [whole, frac = ''] = t.replace('-', '').split('.');
  const value = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return t.startsWith('-') ? -value : value;
}
function toInstant(text, format, zone) {
  const t = String(text).trim();
  let m;
  if (format === 'iso') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t + 'T00:00:00' + zone;
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(t)) return t.replace(' ', 'T') + (t.length === 16 ? ':00' : '') + zone;
    if (/(Z|[+-]\d{2}:\d{2})$/.test(t)) return t.replace(' ', 'T');
  } else if ((m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) {
    const [month, dayOfMonth] = format === 'us' ? [m[1], m[2]] : [m[2], m[1]];
    const p = x => String(x ?? 0).padStart(2, '0');
    return `${m[3]}-${p(month)}-${p(dayOfMonth)}T${p(m[4])}:${p(m[5])}:${p(m[6])}${zone}`;
  }
  throw Error('Unrecognized date for format ' + format + ': ' + text);
}
function validateMapping(mapping) {
  const required = ['transactionId', 'at', 'commissionCents', 'status'];
  if (!mapping || typeof mapping.network !== 'string' || !mapping.columns || !mapping.status) throw Error('Mapping needs network, columns and status');
  for (const key of required) if (!mapping.columns[key]) throw Error('Mapping lacks column for ' + key);
  if (!mapping.columns.merchant && !mapping.merchant) throw Error('Mapping needs a merchant column or a fixed merchant');
  if (!['iso', 'us', 'eu'].includes(mapping.dateFormat || 'iso')) throw Error('dateFormat must be iso, us or eu');
  if (!/^(Z|[+-]\d{2}:\d{2})$/.test(mapping.timezone || 'Z')) throw Error('timezone must be Z or +HH:MM');
  return mapping;
}
// asOf: when the export was taken. It becomes the source revision, so a later export of the
// same transaction (say, pending -> approved) supersedes an earlier one and both are kept.
function transactionsFromCsv(text, mapping, {asOf, source}) {
  validateMapping(mapping);
  const revision = Math.floor(Date.parse(asOf) / 60000);
  if (!Number.isSafeInteger(revision) || revision < 1) throw Error('asOf must be an ISO time');
  const [header, ...rows] = parseCsv(text.replace(/^﻿/, ''));
  const index = new Map(header.map((h, i) => [h.trim(), i]));
  const col = key => { const c = mapping.columns[key]; if (!c) return null; if (!index.has(c)) throw Error('CSV has no column "' + c + '" for ' + key); return index.get(c); };
  const cols = Object.fromEntries(['transactionId','clickId','at','orderCents','commissionCents','status','merchant'].map(k => [k, col(k)]));
  const statusMap = Object.fromEntries(Object.entries(mapping.status).map(([k, v]) => [k.trim().toLowerCase(), v]));
  const slugify = x => String(x).trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
  return rows.map((r, n) => {
    const cell = k => cols[k] === null ? '' : (r[cols[k]] ?? '').trim();
    try {
      const status = statusMap[cell('status').toLowerCase()];
      if (!status) throw Error('Unmapped status "' + cell('status') + '"');
      const commission = toCents(cell('commissionCents'));
      if (commission === null) throw Error('Missing commission');
      return {transactionId: slugify(cell('transactionId')), network: mapping.network,
        merchant: mapping.merchant || slugify(cell('merchant')), clickId: cell('clickId') ? slugify(cell('clickId')) : null,
        at: toInstant(cell('at'), mapping.dateFormat || 'iso', mapping.timezone || 'Z'),
        orderCents: cols.orderCents === null ? null : toCents(cell('orderCents')),
        // Reversals arrive as negative or zero commission in some exports; the ledger keeps the original amount.
        commissionCents: Math.abs(commission), status, revision, currency: 'USD', source};
    } catch (e) { throw Error('CSV row ' + (n + 2) + ': ' + e.message); }
  });
}
module.exports = {parseCsv, toCents, toInstant, validateMapping, transactionsFromCsv};
