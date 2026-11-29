'use strict';
// Beta-binomial rates for small samples (D-021). A product with 2 clicks from 3 views is not a
// winner: every rate carries a 95% credible interval, and the prior is learned from the site's
// own rows (empirical Bayes) so thin rows shrink toward the site average instead of the extremes.

function lnGamma(x) {
  const g = [676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let a = 0.99999999999980993;
  const t = x + 7.5;
  for (let i = 0; i < 8; i++) a += g[i] / (x + i + 1);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

// Continued fraction for the regularized incomplete beta function (Numerical Recipes, betacf).
function betacf(x, a, b) {
  const TINY = 1e-300;
  let c = 1, d = 1 - (a + b) * x / (a + 1);
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d; h *= d * c;
    aa = -(a + m) * (a + b + m) * x / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-14) break;
  }
  return h;
}

/** P(X <= x) for X ~ Beta(a, b). */
function betaCdf(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? front * betacf(x, a, b) / a : 1 - front * betacf(1 - x, b, a) / b;
}

function betaPdf(x, a, b) {
  if (x <= 0 || x >= 1) return 0;
  return Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + (a - 1) * Math.log(x) + (b - 1) * Math.log(1 - x));
}

function betaQuantile(p, a, b) {
  let lo = 0, hi = 1;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (betaCdf(mid, a, b) < p) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

const count = x => Number.isSafeInteger(x) && x >= 0;

/** Beta posterior for k successes in n trials under a Beta(a, b) prior. */
function posterior(k, n, prior = {a: 1, b: 1}) {
  if (!count(k) || !count(n) || k > n) throw Error('k and n must be counts with k <= n');
  if (!(prior.a > 0 && prior.b > 0)) throw Error('Prior a and b must be positive');
  const a = prior.a + k, b = prior.b + n - k;
  return {k, n, a, b, mean: a / (a + b), low: betaQuantile(0.025, a, b), high: betaQuantile(0.975, a, b)};
}

/**
 * Prior from the site's own rows by the method of moments, with its strength (a + b) held
 * between 2 and 200 pseudo-trials so no prior can drown real data. Too few usable rows: Beta(1, 1).
 */
function empiricalPrior(rows, {minRows = 3, minTrials = 10} = {}) {
  const usable = rows.filter(r => count(r.k) && count(r.n) && r.k <= r.n && r.n >= minTrials);
  if (usable.length < minRows) return {a: 1, b: 1, source: 'uniform', rows: usable.length};
  const rates = usable.map(r => r.k / r.n);
  const mean = rates.reduce((s, x) => s + x, 0) / rates.length;
  const variance = rates.reduce((s, x) => s + (x - mean) ** 2, 0) / (rates.length - 1);
  const m = Math.min(Math.max(mean, 1e-4), 1 - 1e-4);
  let strength = variance > 0 ? m * (1 - m) / variance - 1 : 200;
  strength = Math.min(200, Math.max(2, strength));
  return {a: m * strength, b: (1 - m) * strength, source: 'empirical', rows: usable.length};
}

/** P(rate T > rate C) for T ~ Beta(aT, bT) and C ~ Beta(aC, bC), by Simpson integration. */
function probBetter(t, c, steps = 2000) {
  const f = x => betaPdf(x, t.a, t.b) * betaCdf(x, c.a, c.b);
  const h = 1 / steps;
  let s = 0;
  for (let i = 1; i < steps; i++) s += (i % 2 ? 4 : 2) * f(i * h);
  return Math.min(1, Math.max(0, s * h / 3));
}

/**
 * Rank items by posterior mean under an empirical prior. Items below minTrials stay listed
 * but are flagged, so a page can avoid promoting them.
 */
function rankRates(items, {minTrials = 30} = {}) {
  const prior = empiricalPrior(items.map(x => ({k: x.k, n: x.n})));
  const ranked = items.map(x => ({id: x.id, ...posterior(x.k, x.n, prior), enoughData: x.n >= minTrials}))
    .sort((p, q) => q.mean - p.mean || q.n - p.n || (p.id < q.id ? -1 : 1));
  return {prior, items: ranked};
}

module.exports = {lnGamma, betaCdf, betaPdf, betaQuantile, posterior, empiricalPrior, probBetter, rankRates};
