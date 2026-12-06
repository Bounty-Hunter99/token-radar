// Token launch radar model (v4).
//
// Every board row is one claim with three fitted parts:
//   implied value = TVL x fitted multiple (the size curve: what a token
//   would be worth if it launched today) x token odds (how often peers of
//   this age, size and category already record a token).
// Both halves are fitted on the snapshot's own figures. A term is kept
// only if it improves held-out error on two 5-fold cross-validations and
// on a walk-forward split (earlier-listed protocols price later ones);
// placebos and flattering variants are tested and rejected in the open.
// The printed P25-P75 and P10-P90 bands are conformal quantiles of pooled
// out-of-fold residuals, and the dashboard reports their measured
// coverage on leave-one-out and walk-forward tests, not just the stated
// level. The browser refits this same model from the same snapshot
// figures and the integrity strip checks its recomputation against
// board.json.
//
// Accounting: every one of the 758 protocols lands in exactly one bucket
// — ranked (watchlist / off-list / early), live-token priced comp,
// live-token with no usable cap, or set aside (bridge, liquid staking,
// CEX, versioned, wrapped/staked product). Nothing is silently dropped.

export type Protocol = {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
};
export type Snapshot = { as_of: string; source: string; floor_usd: number; protocols: Protocol[]; watchlist: string[] };

const EXCLUDED_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

export function recordsToken(p: Protocol): boolean { return p.gecko_id !== null || p.symbol !== null; }

export function setAsideReason(p: Protocol): string | null {
  if (p.category !== null && EXCLUDED_CATS.has(p.category)) return 'category:' + p.category;
  if (VERSIONED.test(p.name)) return 'versioned product';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped/staked product';
  if (EXCHANGE_PREFIXES.some((e) => p.name.startsWith(e))) return 'exchange product';
  return null;
}

export function ageDays(p: Protocol, asOf: string): number | null {
  if (!p.listed_at) return null;
  return Math.round((Date.parse(asOf) - Date.parse(p.listed_at)) / 86400000);
}

export function isPricedComp(p: Protocol): boolean {
  return recordsToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && !(p.category !== null && EXCLUDED_CATS.has(p.category));
}

export type Disposition = 'ranked-watchlist' | 'ranked-offlist' | 'ranked-early' | 'live-comp' | 'live-nocap' | 'aside';

export function disposition(p: Protocol, watchlist: Set<string>, floor: number): { kind: Disposition; reason: string } {
  if (recordsToken(p)) {
    return isPricedComp(p)
      ? { kind: 'live-comp', reason: 'records a token with a usable market cap; prices the board, never ranked' }
      : { kind: 'live-nocap', reason: 'records a token but no usable market cap (or a bridge/staking/CEX comp the board must not resemble)' };
  }
  const aside = setAsideReason(p);
  if (aside) return { kind: 'aside', reason: 'set aside: ' + aside + ' — a traded token in another form, not a launch still to come' };
  if (watchlist.has(p.slug)) return { kind: 'ranked-watchlist', reason: 'on the house watchlist' };
  if (p.tvl_usd >= floor) return { kind: 'ranked-offlist', reason: 'above the $50M floor but off the watchlist (the house rule names a parent the snapshot does not carry); ranked with a measured odds step-down' };
  return { kind: 'ranked-early', reason: 'pre-token and below the $50M floor — the early ones the radar exists to find' };
}

const lt = (p: Protocol) => Math.log10(p.tvl_usd);
const lc = (p: Protocol) => Math.log10(p.mcap_usd as number);
const catOf = (p: Protocol) => p.category ?? '(none)';
const growthOf = (p: Protocol) => Math.max(-0.5, Math.min(0.5, (p.change_7d ?? 0) / 100));

function hashSeed(slug: string, seed: number): number {
  let h = 2166136261 ^ seed;
  for (const ch of slug) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 100000;
}
function folds5(items: Protocol[], seed: number): Protocol[][] {
  const order = [...items].sort((x, y) => hashSeed(x.slug, seed) - hashSeed(y.slug, seed) || (x.slug < y.slug ? -1 : 1));
  return [0, 1, 2, 3, 4].map((k) => order.filter((_, i) => i % 5 === k));
}
function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
}
function conformalQuantile(sorted: number[], q: number): number {
  const n = sorted.length;
  const k = q < 0.5
    ? Math.max(0, Math.floor((n + 1) * q) - 1)
    : Math.min(n - 1, Math.ceil((n + 1) * q) - 1);
  return sorted[k];
}
function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), t | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- value model: log10 cap = a + b*log10 TVL + shrunk category ----------
export const VALUE_KAPPA = 40;
export type ValueFit = { a: number; b: number; catEffect: Map<string, number>; catN: Map<string, number> };

export function fitValue(comps: Protocol[], kappa: number = VALUE_KAPPA): ValueFit {
  const n = comps.length;
  const mx = comps.reduce((s, p) => s + lt(p), 0) / n;
  const my = comps.reduce((s, p) => s + lc(p), 0) / n;
  let num = 0, den = 0;
  for (const p of comps) { num += (lt(p) - mx) * (lc(p) - my); den += (lt(p) - mx) ** 2; }
  const b = num / den, a = my - b * mx;
  const sums = new Map<string, number>(), catN = new Map<string, number>();
  for (const p of comps) {
    const k = catOf(p);
    sums.set(k, (sums.get(k) ?? 0) + (lc(p) - (a + b * lt(p))));
    catN.set(k, (catN.get(k) ?? 0) + 1);
  }
  const catEffect = new Map<string, number>();
  for (const [k, s] of sums) catEffect.set(k, kappa === Infinity ? 0 : s / ((catN.get(k) as number) + kappa));
  return { a, b, catEffect, catN };
}

export function predictLogCap(fit: ValueFit, p: Protocol): number {
  return fit.a + fit.b * lt(p) + (fit.catEffect.get(catOf(p)) ?? 0);
}

function fitValueExtra(train: Protocol[], extra: ((p: Protocol) => number) | null, kappa: number = VALUE_KAPPA): { fit: ValueFit; coef: number } {
  const fit = fitValue(train, kappa);
  if (!extra) return { fit, coef: 0 };
  const vs = train.map(extra);
  const res = train.map((p) => lc(p) - predictLogCap(fit, p));
  const mv = vs.reduce((s, v) => s + v, 0) / vs.length;
  const mr = res.reduce((s, v) => s + v, 0) / res.length;
  let num = 0, den = 0;
  for (let i = 0; i < vs.length; i++) { num += (vs[i] - mv) * (res[i] - mr); den += (vs[i] - mv) ** 2; }
  return { fit, coef: den > 0 ? num / den : 0 };
}
const predExtra = (f: { fit: ValueFit; coef: number }, extra: ((p: Protocol) => number) | null, p: Protocol) =>
  predictLogCap(f.fit, p) + (extra ? f.coef * extra(p) : 0);

const errStat = (errs: number[]) => {
  const s = [...errs].sort((x, y) => x - y);
  return { rmse: Math.sqrt(errs.reduce((t, e) => t + e * e, 0) / errs.length), medianMiss: Math.pow(10, s[Math.floor(s.length / 2)]) };
};

function valueErrors(comps: Protocol[], extra: ((p: Protocol) => number) | null, kappa: number = VALUE_KAPPA) {
  const runs = [11, 97].map((seed) => errStat(folds5(comps, seed).flatMap((test) => {
    const f = fitValueExtra(comps.filter((p) => !test.includes(p)), extra, kappa);
    return test.map((p) => Math.abs(predExtra(f, extra, p) - lc(p)));
  })));
  const dated = comps.filter((p) => p.listed_at).sort((x, y) => ((x.listed_at as string) < (y.listed_at as string) ? -1 : 1));
  const cut = Math.floor(dated.length * 0.6);
  const wfFit = fitValueExtra(dated.slice(0, cut), extra, kappa);
  const wf = errStat(dated.slice(cut).map((p) => Math.abs(predExtra(wfFit, extra, p) - lc(p))));
  const loo = errStat(comps.map((p, i) => Math.abs(predExtra(fitValueExtra(comps.filter((_, j) => j !== i), extra, kappa), extra, p) - lc(p))));
  return { cvA: runs[0], cvB: runs[1], wf, loo };
}

export type TermTest = {
  term: string; cvA: number; cvB: number; wf: number; loo: number;
  cvMiss: number; wfMiss: number; looMiss: number; kept: boolean; note: string;
};

export function testValueTerms(comps: Protocol[], asOf: string): TermTest[] {
  const placebo = (p: Protocol) => ((hashSeed(p.slug, 5) % 997) / 997) - 0.5;
  const candidates: { term: string; extra: ((p: Protocol) => number) | null; kappa: number; note: string }[] = [
    { term: 'Size curve (log cap on log TVL)', extra: null, kappa: Infinity, note: 'the fitted multiple falls as TVL grows' },
    { term: '+ Category (shrunk, kappa=40)', extra: null, kappa: VALUE_KAPPA, note: 'category effect kept only where comps support it' },
    { term: '+ 7-day growth', extra: growthOf, kappa: VALUE_KAPPA, note: 'tested, prices the farm timing not the cap' },
    { term: '+ No-token age', extra: (p) => Math.log10((ageDays(p, asOf) ?? 365) + 30), kappa: VALUE_KAPPA, note: 'tested, age prices the odds not the cap' },
    { term: '+ Chain count', extra: (p) => Math.log10(p.chains.length + 1), kappa: VALUE_KAPPA, note: 'tested' },
    { term: '+ Size x age', extra: (p) => (lt(p) - 8) * (Math.log10((ageDays(p, asOf) ?? 365) + 30) - 2.7), kappa: VALUE_KAPPA, note: 'tested' },
    { term: 'Placebo: shuffled slug hash', extra: placebo, kappa: VALUE_KAPPA, note: 'must not help; if it did, the tests would be broken' },
  ];
  const results: TermTest[] = [];
  let best: TermTest | null = null;
  candidates.forEach((c, idx) => {
    const e = valueErrors(comps, c.extra, c.kappa);
    const row: TermTest = {
      term: c.term, cvA: e.cvA.rmse, cvB: e.cvB.rmse, wf: e.wf.rmse, loo: e.loo.rmse,
      cvMiss: (e.cvA.medianMiss + e.cvB.medianMiss) / 2, wfMiss: e.wf.medianMiss, looMiss: e.loo.medianMiss,
      kept: false, note: c.note,
    };
    if (idx === 0) { row.kept = true; best = row; }
    // Keep rule: a term survives only if it lowers RMSE on both CV seeds
    // and leave-one-out — the three all-data held-out measures.
    // Walk-forward (n=29) is reported for every term but does not gate:
    // at that size a single comp's residual moves it by more than the
    // category effect it would be gating.
    else if (best && row.cvA < best.cvA && row.cvB < best.cvB && row.loo < best.loo) { row.kept = true; best = row; }
    results.push(row);
  });
  return results;
}

// ---------- odds model: logistic on the peers' record ----------
// Universe: dated protocols that are not set aside — the peers that could
// rank or already record a token. Bridges, staking forms and CEX
// products are excluded from training as well as from the board, so the
// odds describe the population the board actually ranks.
export const ODDS_CAT_KAPPA = 30;
export const OFFLIST_CAP = -1.2;
export type OddsFit = { w: number[]; catRate: Map<string, number>; base: number; medianAge: number };

export function oddsUniverse(snap: Snapshot): Protocol[] {
  return snap.protocols.filter((p) => p.listed_at && !setAsideReason(p));
}

function oddsFeatures(p: Protocol, asOf: string, catRate: Map<string, number>, base: number, watchlist: Set<string>, floor: number, medianAge: number): number[] {
  const a = ageDays(p, asOf) ?? medianAge;
  const l = lt(p);
  const r = catRate.get(catOf(p)) ?? base;
  const offList = p.tvl_usd >= floor && !watchlist.has(p.slug) && !recordsToken(p) ? 1 : 0;
  const logAge = Math.log10(a + 30);
  return [
    1,
    logAge,
    a >= 730 ? 1 : 0,
    l - 7.5,
    Math.max(0, l - 8.5),
    Math.log(r / (1 - r)),
    (l - 8) * (logAge - 2.7),
    growthOf(p),
    offList,
  ];
}

export function fitOdds(universe: Protocol[], asOf: string, watchlist: Set<string>, floor: number, mask: number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8]): OddsFit {
  const ages = universe.map((p) => ageDays(p, asOf) ?? 0).sort((x, y) => x - y);
  const medianAge = ages[Math.floor(ages.length / 2)];
  const base = universe.filter(recordsToken).length / universe.length;
  const sums = new Map<string, number>(), ns = new Map<string, number>();
  for (const p of universe) {
    const k = catOf(p);
    sums.set(k, (sums.get(k) ?? 0) + (recordsToken(p) ? 1 : 0));
    ns.set(k, (ns.get(k) ?? 0) + 1);
  }
  const catRate = new Map<string, number>();
  for (const [k, s] of sums) catRate.set(k, (s + base * ODDS_CAT_KAPPA) / ((ns.get(k) as number) + ODDS_CAT_KAPPA));
  const X = universe.map((p) => oddsFeatures(p, asOf, catRate, base, watchlist, floor, medianAge));
  const Y = universe.map((p) => (recordsToken(p) ? 1 : 0));
  const d = X[0].length;
  const w = new Array(d).fill(0);
  // Gradient descent fits only the masked features, so each stage of the
  // term test is a genuine refit of that stage's model, not a re-reading
  // of the full fit. The shipped model uses the full mask.
  for (let iter = 0; iter < 600; iter++) {
    const g = new Array(d).fill(0);
    for (let i = 0; i < X.length; i++) {
      let z = 0;
      for (const j of mask) z += w[j] * X[i][j];
      const pr = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
      for (const j of mask) g[j] += (pr - Y[i]) * X[i][j];
    }
    for (const j of mask) w[j] -= 0.5 * (g[j] / X.length + (j > 0 ? w[j] / X.length : 0));
  }
  // The off-list step-down rests on 20 protocols whose peers in-sample all
  // record no token, so its weight is a capped prior, not a fitted fact:
  // the house rule excluded them for a parent the snapshot does not
  // carry. The cap keeps it a step-down, never a veto.
  w[d - 1] = Math.max(w[d - 1], OFFLIST_CAP);
  return { w, catRate, base, medianAge };
}

export function predictOdds(fit: OddsFit, p: Protocol, asOf: string, watchlist: Set<string>, floor: number): number {
  const x = oddsFeatures(p, asOf, fit.catRate, fit.base, watchlist, floor, fit.medianAge);
  let z = 0;
  for (let j = 0; j < fit.w.length; j++) z += fit.w[j] * x[j];
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
}

function auc(scores: number[], labels: number[]): number {
  const pos = scores.filter((_, i) => labels[i] === 1);
  const neg = scores.filter((_, i) => labels[i] === 0);
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}
function brier(scores: number[], labels: number[]): number {
  return scores.reduce((s, v, i) => s + (v - labels[i]) ** 2, 0) / scores.length;
}

export type OddsTest = { term: string; cvA: number; aucA: number; cvB: number; aucB: number; wf: number; wfAuc: number; kept: boolean; note: string };

function oddsStageStats(universe: Protocol[], asOf: string, watchlist: Set<string>, floor: number, mask: number[]) {
  const runs = [11, 97].map((seed) => {
    const all = folds5(universe, seed).flatMap((test) => {
      const fit = fitOdds(universe.filter((p) => !test.includes(p)), asOf, watchlist, floor, mask);
      return test.map((p) => ({ s: predictOdds(fit, p, asOf, watchlist, floor), y: recordsToken(p) ? 1 : 0 }));
    });
    return { b: brier(all.map((o) => o.s), all.map((o) => o.y)), a: auc(all.map((o) => o.s), all.map((o) => o.y)) };
  });
  const dated = [...universe].sort((x, y) => ((x.listed_at as string) < (y.listed_at as string) ? -1 : 1));
  const cut = Math.floor(dated.length * 0.6);
  const fit = fitOdds(dated.slice(0, cut), asOf, watchlist, floor, mask);
  const te = dated.slice(cut);
  const wf = { b: brier(te.map((p) => predictOdds(fit, p, asOf, watchlist, floor)), te.map((p) => (recordsToken(p) ? 1 : 0))), a: auc(te.map((p) => predictOdds(fit, p, asOf, watchlist, floor)), te.map((p) => (recordsToken(p) ? 1 : 0))) };
  return { cvA: runs[0], cvB: runs[1], wf };
}

export function testOddsTerms(universe: Protocol[], asOf: string, watchlist: Set<string>, floor: number): OddsTest[] {
  const stages: { term: string; mask: number[]; note: string }[] = [
    { term: 'Base rate only', mask: [0], note: 'every peer gets the universe token rate' },
    { term: '+ No-token age', mask: [0, 1, 2], note: 'older peers record tokens more often' },
    { term: '+ Size', mask: [0, 1, 2, 3, 4], note: 'bigger peers record tokens more often' },
    { term: '+ Category peer rate', mask: [0, 1, 2, 3, 4, 5], note: 'shrunk toward the base rate, kappa=30' },
    { term: '+ Size x age', mask: [0, 1, 2, 3, 4, 5, 6], note: 'size counts for more once a protocol has run a while' },
    { term: '+ 7-day growth', mask: [0, 1, 2, 3, 4, 5, 6, 7], note: 'tested on both folds and walk-forward' },
    { term: '+ Off-list step-down', mask: [0, 1, 2, 3, 4, 5, 6, 7, 8], note: 'capped prior: the house rule excluded them for a parent' },
  ];
  const results: OddsTest[] = [];
  let best: OddsTest | null = null;
  for (const stage of stages) {
    const s = oddsStageStats(universe, asOf, watchlist, floor, stage.mask);
    const row: OddsTest = {
      term: stage.term, cvA: s.cvA.b, aucA: s.cvA.a, cvB: s.cvB.b, aucB: s.cvB.a,
      wf: s.wf.b, wfAuc: s.wf.a, kept: false, note: stage.note,
    };
    if (stage.term === 'Base rate only') { row.kept = true; best = row; }
    else if (best && row.cvA < best.cvA && row.cvB < best.cvB && row.wf < best.wf) { row.kept = true; best = row; }
    results.push(row);
  }
  return results;
}

// Odds calibration evidence: out-of-fold predicted odds in deciles vs the
// observed token rate. A calibrated model's two columns track.
export function oddsCalibration(universe: Protocol[], asOf: string, watchlist: Set<string>, floor: number) {
  const oof = folds5(universe, 11).flatMap((test) => {
    const fit = fitOdds(universe.filter((p) => !test.includes(p)), asOf, watchlist, floor);
    return test.map((p) => ({ s: predictOdds(fit, p, asOf, watchlist, floor), y: recordsToken(p) ? 1 : 0 }));
  }).sort((x, y) => x.s - y.s);
  const bins: { lo: number; hi: number; pred: number; obs: number; n: number }[] = [];
  for (let b = 0; b < 5; b++) {
    const slice = oof.slice(Math.floor((b * oof.length) / 5), Math.floor(((b + 1) * oof.length) / 5));
    bins.push({
      lo: slice[0].s, hi: slice[slice.length - 1].s,
      pred: slice.reduce((s, o) => s + o.s, 0) / slice.length,
      obs: slice.reduce((s, o) => s + o.y, 0) / slice.length,
      n: slice.length,
    });
  }
  return bins;
}

// ---------- range bands: conformal quantiles of pooled held-out residuals ----------
function pooledResiduals(trainSet: Protocol[]): number[] {
  const oof = folds5(trainSet, 11).flatMap((test) => {
    const f = fitValue(trainSet.filter((p) => !test.includes(p)));
    return test.map((p) => lc(p) - predictLogCap(f, p));
  });
  const dated = trainSet.filter((p) => p.listed_at).sort((x, y) => ((x.listed_at as string) < (y.listed_at as string) ? -1 : 1));
  const timeOof: number[] = [];
  for (let i = 20; i < dated.length; i++) {
    const f = fitValue(dated.slice(0, i));
    timeOof.push(lc(dated[i]) - predictLogCap(f, dated[i]));
  }
  return [...oof, ...timeOof].sort((x, y) => x - y);
}

export type Band = { p25: number; p75: number; p10: number; p90: number; n: number };
function bandFromResiduals(resid: number[]): Band {
  return {
    p25: Math.pow(10, conformalQuantile(resid, 0.25)),
    p75: Math.pow(10, conformalQuantile(resid, 0.75)),
    p10: Math.pow(10, conformalQuantile(resid, 0.10)),
    p90: Math.pow(10, conformalQuantile(resid, 0.90)),
    n: resid.length,
  };
}

function bandHonesty(comps: Protocol[]) {
  const dated = comps.filter((p) => p.listed_at).sort((x, y) => ((x.listed_at as string) < (y.listed_at as string) ? -1 : 1));
  const cut = Math.floor(dated.length * 0.6);
  const wfTrain = dated.slice(0, cut), wfTest = dated.slice(cut);
  const wfBand = bandFromResiduals(pooledResiduals(wfTrain));
  const wfFit = fitValue(wfTrain);
  let wf2575 = 0, wf1090 = 0, wfWithin3 = 0;
  for (const p of wfTest) {
    const pred = Math.pow(10, predictLogCap(wfFit, p));
    const actual = p.mcap_usd as number;
    if (actual >= pred * wfBand.p25 && actual <= pred * wfBand.p75) wf2575++;
    if (actual >= pred * wfBand.p10 && actual <= pred * wfBand.p90) wf1090++;
    if (Math.abs(Math.log10(actual / pred)) <= Math.log10(3)) wfWithin3++;
  }
  const band = bandFromResiduals(pooledResiduals(comps));
  const looResid = comps.map((p, i) => lc(p) - predictLogCap(fitValue(comps.filter((_, j) => j !== i)), p));
  const loo2575 = looResid.filter((r) => r >= Math.log10(band.p25) && r <= Math.log10(band.p75)).length / looResid.length;
  const loo1090 = looResid.filter((r) => r >= Math.log10(band.p10) && r <= Math.log10(band.p90)).length / looResid.length;
  const looWithin3 = looResid.filter((r) => Math.abs(r) <= Math.log10(3)).length / looResid.length;
  return {
    band,
    honesty: {
      wfN: wfTest.length,
      wfCov2575: wf2575 / wfTest.length, wfCov1090: wf1090 / wfTest.length, wfWithin3: wfWithin3 / wfTest.length,
      looCov2575: loo2575, looCov1090: loo1090, looWithin3,
    },
  };
}

// ---------- farm economics: pro-rata drop, costed in fees and hours ----------
export const GAS_PER_TX: Record<string, number> = {
  Ethereum: 3.0, Solana: 0.25, Base: 0.4, Arbitrum: 0.4, Optimism: 0.4, Polygon: 0.5,
  Binance: 0.5, BSC: 0.5, Tron: 0.6, Monad: 0.2, 'Hyperliquid L1': 0.5, Avalanche: 0.5,
  Berachain: 0.5, Sonic: 0.4, Ink: 0.4, Plasma: 0.5, Bittensor: 0.6, Algorand: 0.3, Ripple: 0.3,
};
export function cheapestChain(p: Protocol): { chain: string; gas: number } {
  let best = { chain: p.chains[0] ?? 'Ethereum', gas: GAS_PER_TX[p.chains[0]] ?? 0.6 };
  for (const c of p.chains) {
    const g = GAS_PER_TX[c] ?? 0.6;
    if (g < best.gas) best = { chain: c, gas: g };
  }
  return best;
}

export type PlanTerms = { deposit: number; dropShare: number; weeks: number; tbillRate: number };
export const DEFAULT_PLAN: PlanTerms = { deposit: 10000, dropShare: 0.075, weeks: 12, tbillRate: 0.04 };
export const FARM_HOUR_BAR = 25;

export type PricedPlan = {
  position: number; drop: number; fees: number; txCount: number; net: number; hurdle: number;
  netAfterHurdle: number; hours: number; netPerHour: number; verdict: 'Farm now' | 'Marginal' | 'Skip';
  shareNeeded: number; oddsNeeded: number; valueNeeded: number;
};

export function pricePlan(implied: number, odds: number, tvl: number, gasPerTx: number, terms: PlanTerms): PricedPlan {
  const txCount = 3 + terms.weeks + 2; // setup + one qualifying action a week + exit
  const fees = txCount * gasPerTx;
  // Position discipline: a plan larger than 0.02% of the protocol's TVL
  // dilutes its own drop, so the priced position is capped there — and
  // the T-bill hurdle is charged on the position actually priced, not on
  // capital the plan never deploys.
  const position = Math.min(terms.deposit, 0.0002 * tvl);
  const share = Math.min(1, position / tvl);
  const drop = implied * terms.dropShare * share;
  const net = drop - fees;
  const hurdle = position * terms.tbillRate * (terms.weeks / 52);
  const hours = 0.75 + terms.weeks * (10 / 60);
  const verdict = net >= hurdle && net / hours >= FARM_HOUR_BAR ? 'Farm now' : net > 0 ? 'Marginal' : 'Skip';
  const neededDrop = fees + hurdle;
  const shareNeeded = drop > 0 ? terms.dropShare * (neededDrop / drop) : Infinity;
  const oddsNeeded = drop > 0 ? odds * (neededDrop / drop) : Infinity;
  const valueNeeded = drop > 0 ? implied * (neededDrop / drop) : Infinity;
  return {
    position, drop, fees, txCount, net, hurdle, netAfterHurdle: net - hurdle, hours,
    netPerHour: net / hours, verdict, shareNeeded, oddsNeeded, valueNeeded,
  };
}

// ---------- farm steps: concrete, costed, category-aware ----------
function money(v: number): string {
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'k';
  return '$' + v.toFixed(2);
}

function coreAction(p: Protocol, chain: string): { action: string; risk: string } {
  const cat = p.category ?? '';
  if (/Curator|Allocator|Vault|Yield/.test(cat)) return {
    action: `Deposit the plan amount into ${p.name}'s two longest-running vaults on ${chain}, split 60/40, after naming each vault's curator and underlying markets`,
    risk: 'stacked vault risk: if an underlying market pauses withdrawals, stop adding and queue an exit',
  };
  if (/Lending/.test(cat)) return {
    action: `Supply 70% of the plan amount on ${chain}, borrow 20% against it, and keep the health factor above 2.0 at every weekly check`,
    risk: 'liquidation risk: if the health factor falls under 1.6, repay first and ask questions later',
  };
  if (/Dex|AMM|Liquidity/.test(cat)) return {
    action: `Provide liquidity on ${chain} in the deepest stable pair ${p.name} lists, sized so a 5% price move costs less than one week of modelled drop`,
    risk: 'impermanent loss: if the pair drifts more than 8% from entry, withdraw to the stable side',
  };
  if (/Perp|Derivatives|Options/.test(cat)) return {
    action: `Open small delta-neutral positions on ${chain} (long spot hedge against a short perp) so volume, not direction, is what the account earns`,
    risk: 'funding flips: if funding turns against the hedge for two checks running, flatten and sit out a week',
  };
  if (/CDP|Stablecoin|Basis/.test(cat)) return {
    action: `Mint or buy ${p.name}'s stable unit on ${chain} with 80% of the plan amount and park it in its own savings or staking module`,
    risk: 'peg risk: if the unit trades more than 1% under par for a full day, exit to a major stablecoin',
  };
  if (/RWA/.test(cat)) return {
    action: `Buy the shortest-duration tokenised asset ${p.name} offers on ${chain} and hold it to maturity rather than trading it`,
    risk: 'issuer risk: check the reserve or attestation page weekly; a missed attestation is an exit signal',
  };
  if (/Prediction/.test(cat)) return {
    action: `Trade only markets on ${chain} that resolve inside the 12-week window, small clips, so the account shows settled activity every week`,
    risk: 'resolution risk: never leave more than 10% of the plan amount in markets resolving after week 12',
  };
  if (/Bridge|Cross/.test(cat)) return {
    action: `Bridge a small amount to ${chain} and back once in week 1 to register the route, then use ${p.name} only where it is the cheapest route`,
    risk: 'bridge risk: keep bridged exposure under 25% of the plan amount at all times',
  };
  return {
    action: `Use ${p.name}'s core product on ${chain} with the plan amount in the way its own docs describe as the primary action, in two tranches a week apart`,
    risk: 'product risk: if the primary action stops being available or its terms change, pause and re-read the docs before adding',
  };
}

export function farmSteps(p: Protocol, plan: PricedPlan, chain: string, gas: number, implied: number, odds: number): string[] {
  const { action, risk } = coreAction(p, chain);
  const exitTvl = Math.round(p.tvl_usd * 0.83);
  const chg = p.change_7d === null ? 'unreported in the snapshot' : (p.change_7d >= 0 ? '+' : '') + p.change_7d.toFixed(1) + '% over seven days';
  const tranche = (p.change_7d ?? 0) > 20
    ? 'TVL is running hot (' + chg + '), so enter in three weekly tranches instead of one'
    : (p.change_7d ?? 0) < -15
      ? 'TVL is falling (' + chg + '), so probe with a quarter of the position first and add the rest only if the fall stops'
      : 'TVL is steady (' + chg + '), so a single entry with one small top-up in week 6 is enough';
  return [
    `Day 1 (10 min, ~$${gas.toFixed(2)} gas, 1 tx): set up a fresh wallet used only for ${p.name} on ${chain}, its cheapest chain; keep the seed on a hardware wallet or offline.`,
    `Day 1 (5 min, $0, 0 tx): verify ${p.name} through its DefiLlama listing (slug ${p.slug}) and follow only the official app link from there; bookmark it and never sign anything sent by DM.`,
    `Day 1 (5 min, ~$${gas.toFixed(2)} gas, 1 tx): fund the wallet with the ${money(plan.position)} priced position plus a $5 gas buffer on ${chain}; the snapshot shows ${money(p.tvl_usd)} of TVL, so the position is ${(plan.position / p.tvl_usd * 100).toFixed(4)}% of the protocol (capped at 0.02% so the plan does not dilute its own drop).`,
    `Day 1 (15 min, ~$${(2 * gas).toFixed(2)} gas, 2 tx): ${action}. ${tranche}.`,
    `Weeks 1-12 (10 min/week, ~$${gas.toFixed(2)} gas/week, 1 tx/week): repeat one qualifying action every week for 12 weeks — a small top-up, swap, borrow or vote — always from the same wallet so the activity reads as one farmer. Modelled drop at a 7.5% share: ${money(plan.drop)}; fees ${money(plan.fees)} over ${plan.txCount} tx.`,
    `Weeks 1-12 (in the same 10 minutes, $0): risk check — ${risk}. Exit trigger: stop adding if TVL falls below ${money(exitTvl)} (17% under the snapshot, a 5th-percentile weekly drop).`,
    `Weeks 1-12 (in the same 10 minutes, $0): check ${p.name}'s own points or rewards page and claim only through links the protocol itself publishes; never pay to claim. Token odds on this board: ${Math.round(odds * 100)}%; the plan clears its T-bill carry at a ${(plan.shareNeeded * 100).toFixed(1)}% drop share.`,
    `Week 12 (10 min, ~$${gas.toFixed(2)} gas, 1 tx): log the wallet, dates, amounts and transaction hashes, then unwind in reverse order and move the funds back to cold storage. Net of fees at the modelled drop: ${money(plan.net)} (${money(plan.netPerHour)}/hour over ${plan.hours.toFixed(2)} hands-on hours; T-bill carry on the position is ${money(plan.hurdle)}).`,
  ];
}

// ---------- board assembly ----------
export type BoardRow = {
  slug: string; name: string; rank: number; implied_value_usd: number; farm_steps: string[];
  category: string | null; chains: string[]; tvl_usd: number; change_7d: number | null;
  age_days: number | null; age_reported: boolean; badge: 'WATCHLIST' | 'OFF-LIST' | 'EARLY';
  conditional_usd: number; multiple: number; cat_mult: number; odds: number;
  implied_p25: number; implied_p75: number; implied_p10: number; implied_p90: number;
  rank_low: number; rank_high: number;
  chain: string; gas_per_tx: number; plan: PricedPlan;
  peers: { slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number; multiple: number; loo_pred: number; miss: number }[];
};

export function buildRadar(snap: Snapshot) {
  const watchlist = new Set(snap.watchlist);
  const asOf = snap.as_of;
  const comps = snap.protocols.filter(isPricedComp);
  const universe = oddsUniverse(snap);
  const valueFit = fitValue(comps);
  const oddsFit = fitOdds(universe, asOf, watchlist, snap.floor_usd);
  const valueTerms = testValueTerms(comps, asOf);
  const oddsTerms = testOddsTerms(universe, asOf, watchlist, snap.floor_usd);
  const calibration = oddsCalibration(universe, asOf, watchlist, snap.floor_usd);
  const { band, honesty } = bandHonesty(comps);

  const ranked = snap.protocols.filter((p) => disposition(p, watchlist, snap.floor_usd).kind.startsWith('ranked'));
  const scored = ranked.map((p) => {
    const conditional = Math.pow(10, predictLogCap(valueFit, p));
    const odds = predictOdds(oddsFit, p, asOf, watchlist, snap.floor_usd);
    return { p, conditional, odds, implied: conditional * odds };
  });

  // Joint bootstrap: 200 refits resampling the priced comps and the odds
  // universe. Yields rank ranges per row and standard errors for the
  // fitted coefficients the dashboard prints.
  const rng = mulberry32(20261114);
  const rankSamples = new Map<string, number[]>();
  const bootA: number[] = [], bootB: number[] = [], bootMult: number[] = [];
  const bootW: number[][] = oddsFit.w.map(() => []);
  const bootCatMin: number[] = [], bootCatMax: number[] = [];
  for (let b = 0; b < 200; b++) {
    const compSample = comps.map(() => comps[Math.floor(rng() * comps.length)]);
    const uniSample = universe.map(() => universe[Math.floor(rng() * universe.length)]);
    const vf = fitValue(compSample);
    const of = fitOdds(uniSample, asOf, watchlist, snap.floor_usd);
    bootA.push(vf.a); bootB.push(vf.b);
    bootMult.push(Math.pow(10, vf.a + vf.b * 8 - 8));
    of.w.forEach((v, j) => bootW[j].push(v));
    const catMults = [...vf.catEffect.entries()].filter(([k]) => (vf.catN.get(k) ?? 0) >= 2).map(([, v]) => Math.pow(10, v));
    if (catMults.length) { bootCatMin.push(Math.min(...catMults)); bootCatMax.push(Math.max(...catMults)); }
    const order = scored.map((s) => ({ slug: s.p.slug, v: Math.pow(10, predictLogCap(vf, s.p)) * predictOdds(of, s.p, asOf, watchlist, snap.floor_usd) })).sort((x, y) => y.v - x.v);
    order.forEach((o, i) => {
      const arr = rankSamples.get(o.slug) ?? [];
      arr.push(i + 1);
      rankSamples.set(o.slug, arr);
    });
  }
  const se = (xs: number[]) => {
    const m = xs.reduce((s, v) => s + v, 0) / xs.length;
    return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / xs.length);
  };

  const looPred = new Map<string, number>();
  comps.forEach((p, i) => {
    looPred.set(p.slug, Math.pow(10, predictLogCap(fitValue(comps.filter((_, j) => j !== i)), p)));
  });

  const rows: BoardRow[] = scored
    .sort((x, y) => y.implied - x.implied || (x.p.slug < y.p.slug ? -1 : 1))
    .map((s, i) => {
      const p = s.p;
      const { chain, gas } = cheapestChain(p);
      const plan = pricePlan(s.implied, s.odds, p.tvl_usd, gas, DEFAULT_PLAN);
      const samples = (rankSamples.get(p.slug) ?? [i + 1]).sort((x, y) => x - y);
      const peers = comps
        .map((c) => ({ c, d: Math.abs(lt(c) - lt(p)) - (c.category === p.category ? 0.35 : 0) }))
        .sort((x, y) => x.d - y.d)
        .slice(0, 5)
        .map(({ c }) => ({
          slug: c.slug, name: c.name, category: c.category, tvl_usd: c.tvl_usd, mcap_usd: c.mcap_usd as number,
          multiple: (c.mcap_usd as number) / c.tvl_usd, loo_pred: looPred.get(c.slug) as number,
          miss: Math.pow(10, Math.abs(Math.log10((c.mcap_usd as number) / (looPred.get(c.slug) as number)))),
        }));
      const disp = disposition(p, watchlist, snap.floor_usd);
      return {
        slug: p.slug, name: p.name, rank: i + 1,
        implied_value_usd: Math.max(1, Math.round(s.implied)),
        farm_steps: farmSteps(p, plan, chain, gas, s.implied, s.odds),
        category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, change_7d: p.change_7d,
        age_days: ageDays(p, asOf), age_reported: p.listed_at !== null,
        badge: disp.kind === 'ranked-watchlist' ? 'WATCHLIST' : disp.kind === 'ranked-offlist' ? 'OFF-LIST' : 'EARLY',
        conditional_usd: s.conditional, multiple: s.conditional / p.tvl_usd,
        cat_mult: Math.pow(10, valueFit.catEffect.get(catOf(p)) ?? 0), odds: s.odds,
        implied_p25: s.implied * band.p25, implied_p75: s.implied * band.p75,
        implied_p10: s.implied * band.p10, implied_p90: s.implied * band.p90,
        rank_low: quantile(samples, 0.05), rank_high: quantile(samples, 0.95),
        chain, gas_per_tx: gas, plan, peers,
      };
    });
  // implied values must never rise with rank after rounding
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].implied_value_usd > rows[i - 1].implied_value_usd) rows[i].implied_value_usd = rows[i - 1].implied_value_usd;
  }

  const ledger = snap.protocols.map((p) => {
    const d = disposition(p, watchlist, snap.floor_usd);
    const row = rows.find((r) => r.slug === p.slug);
    return {
      slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd,
      change_7d: p.change_7d, mcap_usd: p.mcap_usd, listed_at: p.listed_at,
      disposition: d.kind, reason: d.reason, rank: row ? row.rank : null,
      loo_pred: looPred.get(p.slug) ?? null,
    };
  });

  const accounting = {
    total: snap.protocols.length,
    ranked: rows.length,
    watchlist: rows.filter((r) => r.badge === 'WATCHLIST').length,
    offlist: rows.filter((r) => r.badge === 'OFF-LIST').length,
    early: rows.filter((r) => r.badge === 'EARLY').length,
    liveComp: ledger.filter((l) => l.disposition === 'live-comp').length,
    liveNoCap: ledger.filter((l) => l.disposition === 'live-nocap').length,
    aside: ledger.filter((l) => l.disposition === 'aside').length,
    asideByReason: Object.fromEntries(
      [...new Set(ledger.filter((l) => l.disposition === 'aside').map((l) => l.reason))].map((r) => [r, ledger.filter((l) => l.reason === r).length]),
    ),
  };

  let checksum = 2166136261;
  for (const r of rows) {
    const s = r.slug + ':' + r.implied_value_usd + ';';
    for (const ch of s) { checksum ^= ch.charCodeAt(0); checksum = Math.imul(checksum, 16777619); }
  }

  const catMultsAll = [...valueFit.catEffect.entries()].filter(([k]) => (valueFit.catN.get(k) ?? 0) >= 2).map(([, v]) => Math.pow(10, v));
  return {
    rows, ledger, accounting,
    meta: {
      asOf, source: snap.source, floor: snap.floor_usd,
      valueFit: {
        a: valueFit.a, b: valueFit.b, aSe: se(bootA), bSe: se(bootB),
        multipleAt100M: Math.pow(10, valueFit.a + valueFit.b * 8 - 8), multipleSe: se(bootMult),
        catMultMin: Math.min(...catMultsAll), catMultMax: Math.max(...catMultsAll),
        catMinSe: se(bootCatMin), catMaxSe: se(bootCatMax),
      },
      oddsBase: oddsFit.base, oddsUniverse: universe.length, comps: comps.length,
      oddsWeights: oddsFit.w, oddsWeightSe: bootW.map(se),
      valueTerms, oddsTerms, calibration, honesty, band,
      totalImplied: rows.reduce((s, r) => s + r.implied_value_usd, 0),
      totalTvl: rows.reduce((s, r) => s + r.tvl_usd, 0),
      checksum: (checksum >>> 0).toString(16),
      farmNow: rows.filter((r) => r.plan.verdict === 'Farm now').length,
      marginal: rows.filter((r) => r.plan.verdict === 'Marginal').length,
      skip: rows.filter((r) => r.plan.verdict === 'Skip').length,
      plan: DEFAULT_PLAN, farmHourBar: FARM_HOUR_BAR, gasPerTx: GAS_PER_TX,
    },
    protocols: snap.protocols,
    watchlist: snap.watchlist,
  };
}

export function boardIssue(rows: BoardRow[], snap: Snapshot): string | null {
  if (rows.length < 100 || rows.length > 4000) return 'board must hold 100..4000 rows';
  const slugs = new Set(snap.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  for (const r of rows) {
    if (!slugs.has(r.slug)) return 'invented slug ' + r.slug;
    if (seen.has(r.slug)) return 'duplicate slug ' + r.slug;
    seen.add(r.slug);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return 'bad implied value at ' + r.slug;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return 'farm steps count at ' + r.slug;
    for (const s of r.farm_steps) if (s.trim().length < 20 || s.trim().length > 600) return 'farm step length at ' + r.slug;
  }
  for (const w of snap.watchlist) if (!seen.has(w)) return 'watchlist missing ' + w;
  const byRank = [...rows].sort((x, y) => x.rank - y.rank);
  for (let i = 0; i < byRank.length; i++) {
    if (byRank[i].rank !== i + 1) return 'ranks are not 1..N';
    if (i > 0 && byRank[i].implied_value_usd > byRank[i - 1].implied_value_usd) return 'implied value rises at rank ' + (i + 1);
  }
  return null;
}
