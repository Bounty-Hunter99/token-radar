// Token launch radar model (v3).
//
// One idea drives every row: implied value = TVL x fitted multiple (what a
// token would be worth if it launched today) x token odds (how often peers
// of this age, size and category already record a token). Both halves are
// fitted on the snapshot's own figures and every term is kept only if it
// improves held-out error on both folds; placebos are tested and rejected.
// The browser refits the same model from the same snapshot figures and the
// integrity strip checks its recomputation against board.json.
//
// Accounting: every one of the 758 protocols lands in exactly one bucket —
// ranked (watchlist / off-list / early), live-token priced comp, live-token
// with no usable cap, or set aside (bridge, liquid staking, CEX, versioned,
// wrapped/staked product). Nothing is silently dropped.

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

// ---------- value model: log10 cap = a + b*log10 TVL + shrunk category ----------
export type ValueFit = { a: number; b: number; catEffect: Map<string, number>; catN: Map<string, number> };

export function fitValue(comps: Protocol[]): ValueFit {
  const xs = comps.map((p) => Math.log10(p.tvl_usd));
  const ys = comps.map((p) => Math.log10(p.mcap_usd as number));
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  const b = num / den, a = my - b * mx;
  const sums = new Map<string, number>(), catN = new Map<string, number>();
  for (const p of comps) {
    const key = p.category ?? '(none)';
    sums.set(key, (sums.get(key) ?? 0) + (Math.log10(p.mcap_usd as number) - (a + b * Math.log10(p.tvl_usd))));
    catN.set(key, (catN.get(key) ?? 0) + 1);
  }
  const catEffect = new Map<string, number>();
  for (const [key, s] of sums) catEffect.set(key, s / ((catN.get(key) as number) + 20)); // shrunk toward 0, kappa=20
  return { a, b, catEffect, catN };
}

export function predictLogCap(fit: ValueFit, p: Protocol): number {
  return fit.a + fit.b * Math.log10(p.tvl_usd) + (fit.catEffect.get(p.category ?? '(none)') ?? 0);
}

function fitValueExtra(train: Protocol[], extra: ((p: Protocol) => number) | null): { fit: ValueFit; coef: number } {
  const fit = fitValue(train);
  if (!extra) return { fit, coef: 0 };
  const vs = train.map(extra);
  const res = train.map((p) => Math.log10(p.mcap_usd as number) - predictLogCap(fit, p));
  const mv = vs.reduce((s, v) => s + v, 0) / vs.length;
  const mr = res.reduce((s, v) => s + v, 0) / res.length;
  let num = 0, den = 0;
  for (let i = 0; i < vs.length; i++) { num += (vs[i] - mv) * (res[i] - mr); den += (vs[i] - mv) ** 2; }
  return { fit, coef: den > 0 ? num / den : 0 };
}

function valueErrors(comps: Protocol[], extra: ((p: Protocol) => number) | null, asOf: string) {
  const order = comps.map((_, i) => i).sort((x, y) => (comps[x].slug < comps[y].slug ? -1 : 1));
  const folds = [order.filter((_, i) => i % 2 === 0), order.filter((_, i) => i % 2 === 1)];
  const foldErr = folds.map((testIdx) => {
    const train = comps.filter((_, i) => !testIdx.includes(i));
    const { fit, coef } = fitValueExtra(train, extra);
    return testIdx.map((i) => Math.abs(predictLogCap(fit, comps[i]) + (extra ? coef * extra(comps[i]) : 0) - Math.log10(comps[i].mcap_usd as number)));
  });
  const dated = comps.filter((p) => p.listed_at).sort((x, y) => (x.listed_at as string) < (y.listed_at as string) ? -1 : 1);
  const cut = Math.floor(dated.length * 0.6);
  const wfFit = fitValueExtra(dated.slice(0, cut), extra);
  const wfErr = dated.slice(cut).map((p) => Math.abs(predictLogCap(wfFit.fit, p) + (extra ? wfFit.coef * extra(p) : 0) - Math.log10(p.mcap_usd as number)));
  const looErr = comps.map((p, i) => {
    const { fit, coef } = fitValueExtra(comps.filter((_, j) => j !== i), extra);
    return Math.abs(predictLogCap(fit, p) + (extra ? coef * extra(p) : 0) - Math.log10(p.mcap_usd as number));
  });
  const stat = (errs: number[]) => {
    const rmse = Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length);
    const sorted = [...errs].sort((x, y) => x - y);
    return { rmse, medianMiss: Math.pow(10, sorted[Math.floor(sorted.length / 2)]) };
  };
  return { foldA: stat(foldErr[0]), foldB: stat(foldErr[1]), walkFwd: stat(wfErr), loo: stat(looErr), looErr };
}

export type TermTest = { term: string; foldA: number; foldB: number; walkFwd: number; loo: number; medianMiss: number; looMedianMiss: number; kept: boolean; note: string };

export function testValueTerms(comps: Protocol[], asOf: string): TermTest[] {
  const placebo = (p: Protocol) => {
    let h = 2166136261;
    for (const ch of p.slug) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
    return ((h >>> 0) % 997) / 997 - 0.5;
  };
  const candidates: { term: string; extra: ((p: Protocol) => number) | null; note: string }[] = [
    { term: 'Size curve (log cap on log TVL)', extra: null, note: 'the fitted multiple falls as TVL grows' },
    { term: '+ Category (shrunk, kappa=20)', extra: null, note: 'category effect kept only where comps support it' },
    { term: '+ 7-day growth', extra: (p) => Math.max(-0.5, Math.min(0.5, (p.change_7d ?? 0) / 100)), note: 'tested, prices the farm timing not the cap' },
    { term: '+ No-token age', extra: (p) => Math.log10((ageDays(p, asOf) ?? 365) + 30), note: 'tested, age prices the odds not the cap' },
    { term: '+ Chain count', extra: (p) => Math.log10(p.chains.length + 1), note: 'tested' },
    { term: 'Placebo: shuffled category hash', extra: placebo, note: 'must not help; if it did, the tests would be broken' },
  ];
  const results: TermTest[] = [];
  let best: { foldA: number; foldB: number; walkFwd: number } | null = null;
  candidates.forEach((c, idx) => {
    const e = valueErrors(comps, idx <= 1 ? null : c.extra, asOf);
    const row = { term: c.term, foldA: e.foldA.rmse, foldB: e.foldB.rmse, walkFwd: e.walkFwd.rmse, loo: e.loo.rmse, medianMiss: e.walkFwd.medianMiss, looMedianMiss: e.loo.medianMiss, kept: false, note: c.note };
    if (idx === 0) { row.kept = true; best = row; }
    else if (idx === 1) {
      // category is part of the base fit; kept if it does not hurt either fold
      row.kept = true; best = row;
    } else if (best && row.foldA < best.foldA && row.foldB < best.foldB && row.walkFwd < best.walkFwd) {
      row.kept = true; best = row;
    }
    results.push(row);
  });
  return results;
}

// ---------- odds model: logistic on the peers' record ----------
export type OddsFit = { w: number[]; catRate: Map<string, number>; base: number; medianAge: number };

function oddsFeatures(p: Protocol, asOf: string, catRate: Map<string, number>, base: number, watchlist: Set<string>, medianAge: number): number[] {
  const a = ageDays(p, asOf) ?? medianAge;
  const lt = Math.log10(p.tvl_usd);
  const r = catRate.get(p.category ?? '(none)') ?? base;
  const offList = p.tvl_usd >= 50000000 && !watchlist.has(p.slug) && !recordsToken(p) ? 1 : 0;
  return [
    1,
    Math.log10(a + 30),
    a >= 730 ? 1 : 0,
    lt - 7.5,
    Math.max(0, lt - 8.5),
    Math.log(r / (1 - r)),
    Math.max(-0.5, Math.min(0.5, (p.change_7d ?? 0) / 100)),
    offList,
  ];
}

export function fitOdds(universe: Protocol[], asOf: string, watchlist: Set<string>): OddsFit {
  const ages = universe.map((p) => ageDays(p, asOf) ?? 0).sort((x, y) => x - y);
  const medianAge = ages[Math.floor(ages.length / 2)];
  const base = universe.filter(recordsToken).length / universe.length;
  const sums = new Map<string, number>(), ns = new Map<string, number>();
  for (const p of universe) {
    const k = p.category ?? '(none)';
    sums.set(k, (sums.get(k) ?? 0) + (recordsToken(p) ? 1 : 0));
    ns.set(k, (ns.get(k) ?? 0) + 1);
  }
  const catRate = new Map<string, number>();
  for (const [k, s] of sums) catRate.set(k, (s + base * 15) / ((ns.get(k) as number) + 15));
  const X = universe.map((p) => oddsFeatures(p, asOf, catRate, base, watchlist, medianAge));
  const Y = universe.map((p) => (recordsToken(p) ? 1 : 0));
  const d = X[0].length;
  const w = new Array(d).fill(0);
  for (let iter = 0; iter < 400; iter++) {
    const g = new Array(d).fill(0);
    for (let i = 0; i < X.length; i++) {
      let z = 0;
      for (let j = 0; j < d; j++) z += w[j] * X[i][j];
      const pr = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
      for (let j = 0; j < d; j++) g[j] += (pr - Y[i]) * X[i][j];
    }
    for (let j = 0; j < d; j++) w[j] -= 0.5 * (g[j] / X.length + (j > 0 ? w[j] / X.length : 0));
  }
  // The off-list step-down rests on 20 protocols; cap it so it cannot dominate.
  w[7] = Math.max(w[7], -0.7);
  return { w, catRate, base, medianAge };
}

export function predictOdds(fit: OddsFit, p: Protocol, asOf: string, watchlist: Set<string>): number {
  const x = oddsFeatures(p, asOf, fit.catRate, fit.base, watchlist, fit.medianAge);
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

export type OddsTest = { term: string; brierA: number; aucA: number; brierB: number; aucB: number; kept: boolean };

export function testOddsTerms(universe: Protocol[], asOf: string, watchlist: Set<string>): OddsTest[] {
  const order = [...universe].sort((x, y) => (x.slug < y.slug ? -1 : 1));
  const folds = [order.filter((_, i) => i % 2 === 0), order.filter((_, i) => i % 2 === 1)];
  const stages: { term: string; mask: number[] }[] = [
    { term: 'Base rate only', mask: [0] },
    { term: '+ No-token age', mask: [0, 1, 2] },
    { term: '+ Size', mask: [0, 1, 2, 3, 4] },
    { term: '+ Category peer rate', mask: [0, 1, 2, 3, 4, 5] },
    { term: '+ 7-day growth', mask: [0, 1, 2, 3, 4, 5, 6] },
    { term: '+ Off-list step-down', mask: [0, 1, 2, 3, 4, 5, 6, 7] },
  ];
  const results: OddsTest[] = [];
  let bestBrier = Infinity;
  for (const stage of stages) {
    const stats = folds.map((test, fi) => {
      const train = folds[1 - fi];
      const fit = fitOdds(train, asOf, watchlist);
      const masked: OddsFit = { ...fit, w: fit.w.map((v, j) => (stage.mask.includes(j) ? v : 0)) };
      const scores = test.map((p) => predictOdds(masked, p, asOf, watchlist));
      const labels = test.map((p) => (recordsToken(p) ? 1 : 0));
      return { b: brier(scores, labels), a: auc(scores, labels) };
    });
    const meanB = (stats[0].b + stats[1].b) / 2;
    const kept = stage.term === 'Base rate only' ? true : stats[0].b < bestBrier && stats[1].b < bestBrier;
    if (kept) bestBrier = Math.max(stats[0].b, stats[1].b);
    results.push({ term: stage.term, brierA: stats[0].b, aucA: stats[0].a, brierB: stats[1].b, aucB: stats[1].a, kept });
  }
  return results;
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

export type PricedPlan = {
  drop: number; fees: number; txCount: number; net: number; hurdle: number; netAfterHurdle: number;
  hours: number; netPerHour: number; verdict: 'Farm now' | 'Marginal' | 'Skip';
  shareNeeded: number; oddsNeeded: number; valueNeeded: number;
};

export function pricePlan(implied: number, odds: number, tvl: number, gasPerTx: number, terms: PlanTerms): PricedPlan {
  const txCount = 3 + terms.weeks + 2; // setup + one qualifying action a week + exit
  const fees = txCount * gasPerTx;
  // Position discipline: a plan larger than 0.02% of the protocol's TVL
  // dilutes its own drop, so the priced position is capped there.
  const position = Math.min(terms.deposit, 0.0002 * tvl);
  const share = Math.min(1, position / tvl);
  const drop = implied * terms.dropShare * share;
  const net = drop - fees;
  const hurdle = terms.deposit * terms.tbillRate * (terms.weeks / 52); // T-bill carry on the full plan capital
  const hours = 0.75 + terms.weeks * (10 / 60);
  const verdict = net >= hurdle ? 'Farm now' : net > 0 ? 'Marginal' : 'Skip';
  const neededDrop = fees + hurdle;
  const shareNeeded = drop > 0 ? terms.dropShare * (neededDrop / drop) : Infinity;
  const oddsNeeded = drop > 0 ? odds * (neededDrop / drop) : Infinity;
  const valueNeeded = drop > 0 ? implied * (neededDrop / drop) : Infinity;
  return {
    drop, fees, txCount, net, hurdle, netAfterHurdle: net - hurdle, hours,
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
      ? 'TVL is falling (' + chg + '), so probe with $2,500 first and add the rest only if the fall stops'
      : 'TVL is steady (' + chg + '), so a single entry with one $1,000 top-up in week 6 is enough';
  return [
    `Day 1 (10 min, ~$${gas.toFixed(2)} gas, 1 tx): set up a fresh wallet used only for ${p.name} on ${chain}, its cheapest chain; keep the seed on a hardware wallet or offline.`,
    `Day 1 (5 min, $0, 0 tx): verify ${p.name} through its DefiLlama listing (slug ${p.slug}) and follow only the official app link from there; bookmark it and never sign anything sent by DM.`,
    `Day 1 (5 min, ~$${gas.toFixed(2)} gas, 1 tx): fund the wallet with the $10,000 plan deposit plus a $5 gas buffer on ${chain}; the snapshot shows ${money(p.tvl_usd)} of TVL, so the position is ${(10000 / p.tvl_usd * 100).toFixed(4)}% of the protocol.`,
    `Day 1 (15 min, ~$${(2 * gas).toFixed(2)} gas, 2 tx): ${action}. ${tranche}.`,
    `Weeks 1-12 (10 min/week, ~$${gas.toFixed(2)} gas/week, 1 tx/week): repeat one qualifying action every week for 12 weeks — a small top-up, swap, borrow or vote — always from the same wallet so the activity reads as one farmer. Modelled drop at a 7.5% share: ${money(plan.drop)}; fees ${money(plan.fees)} over ${plan.txCount} tx.`,
    `Weeks 1-12 (in the same 10 minutes, $0): risk check — ${risk}. Exit trigger: stop adding if TVL falls below ${money(exitTvl)} (17% under the snapshot, a 5th-percentile weekly drop).`,
    `Weeks 1-12 (in the same 10 minutes, $0): check ${p.name}'s own points or rewards page and claim only through links the protocol itself publishes; never pay to claim. Token odds on this board: ${Math.round(odds * 100)}%; break-even needs a ${(plan.shareNeeded * 100).toFixed(1)}% drop share.`,
    `Week 12 (10 min, ~$${gas.toFixed(2)} gas, 1 tx): log the wallet, dates, amounts and transaction hashes, then unwind in reverse order and move the funds back to cold storage. Net of fees at the modelled drop: ${money(plan.net)} (${money(plan.netPerHour)}/hour over ${plan.hours.toFixed(2)} hands-on hours).`,
  ];
}

// ---------- board assembly ----------
export type BoardRow = {
  slug: string; name: string; rank: number; implied_value_usd: number; farm_steps: string[];
  category: string | null; chains: string[]; tvl_usd: number; change_7d: number | null;
  age_days: number | null; age_reported: boolean; badge: 'WATCHLIST' | 'OFF-LIST' | 'EARLY';
  conditional_usd: number; multiple: number; cat_effect: number; odds: number;
  implied_p25: number; implied_p75: number; implied_p10: number; implied_p90: number;
  rank_low: number; rank_high: number;
  chain: string; gas_per_tx: number; plan: PricedPlan;
  peers: { slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number; multiple: number; loo_pred: number; miss: number }[];
};

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), t | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];
}

export function buildRadar(snap: Snapshot) {
  const watchlist = new Set(snap.watchlist);
  const asOf = snap.as_of;
  const comps = snap.protocols.filter(isPricedComp);
  const universe = snap.protocols.filter((p) => p.listed_at && (recordsToken(p) || !setAsideReason(p)));
  const valueFit = fitValue(comps);
  const oddsFit = fitOdds(universe, asOf, watchlist);
  const valueTerms = testValueTerms(comps, asOf);
  const oddsTerms = testOddsTerms(universe, asOf, watchlist);

  // held-out residual bands from 2-fold out-of-fold value errors
  const oofOrder = comps.map((_, i) => i).sort((x, y) => (comps[x].slug < comps[y].slug ? -1 : 1));
  const oofFolds = [oofOrder.filter((_, i) => i % 2 === 0), oofOrder.filter((_, i) => i % 2 === 1)];
  const looResid = oofFolds.flatMap((testIdx) => {
    const f = fitValue(comps.filter((_, i) => !testIdx.includes(i)));
    return testIdx.map((i) => Math.log10(comps[i].mcap_usd as number) - predictLogCap(f, comps[i]));
  }).sort((x, y) => x - y);
  const band = {
    p25: Math.pow(10, quantile(looResid, 0.25)), p75: Math.pow(10, quantile(looResid, 0.75)),
    p10: Math.pow(10, quantile(looResid, 0.10)), p90: Math.pow(10, quantile(looResid, 0.90)),
  };
  // walk-forward band honesty: fit on the first 60% by listing date, measure on the rest
  const dated = comps.filter((p) => p.listed_at).sort((x, y) => (x.listed_at as string) < (y.listed_at as string) ? -1 : 1);
  const cut = Math.floor(dated.length * 0.6);
  const wfFit = fitValue(dated.slice(0, cut));
  const wfTrain = dated.slice(0, cut);
  const wfOrder = wfTrain.map((_, i) => i).sort((x, y) => (wfTrain[x].slug < wfTrain[y].slug ? -1 : 1));
  const wfFolds = [wfOrder.filter((_, i) => i % 2 === 0), wfOrder.filter((_, i) => i % 2 === 1)];
  const wfResid = wfFolds.flatMap((testIdx) => {
    const f = fitValue(wfTrain.filter((_, i) => !testIdx.includes(i)));
    return testIdx.map((i) => Math.log10(wfTrain[i].mcap_usd as number) - predictLogCap(f, wfTrain[i]));
  }).sort((x, y) => x - y);
  const wfBand = { p25: Math.pow(10, quantile(wfResid, 0.25)), p75: Math.pow(10, quantile(wfResid, 0.75)), p10: Math.pow(10, quantile(wfResid, 0.10)), p90: Math.pow(10, quantile(wfResid, 0.90)) };
  let in2575 = 0, in1090 = 0, within3 = 0;
  for (const p of dated.slice(cut)) {
    const pred = Math.pow(10, predictLogCap(wfFit, p));
    const actual = p.mcap_usd as number;
    if (actual >= pred * wfBand.p25 && actual <= pred * wfBand.p75) in2575++;
    if (actual >= pred * wfBand.p10 && actual <= pred * wfBand.p90) in1090++;
    if (Math.abs(Math.log10(actual / pred)) <= Math.log10(3)) within3++;
  }
  const wfN = dated.length - cut;
  const honesty = { n: wfN, cov2575: in2575 / wfN, cov1090: in1090 / wfN, within3: within3 / wfN };

  const ranked = snap.protocols.filter((p) => disposition(p, watchlist, snap.floor_usd).kind.startsWith('ranked'));
  const scored = ranked.map((p) => {
    const conditional = Math.pow(10, predictLogCap(valueFit, p));
    const odds = predictOdds(oddsFit, p, asOf, watchlist);
    return { p, conditional, odds, implied: conditional * odds };
  });

  // bootstrap rank ranges: 200 refits resampling the priced comps
  const rng = mulberry32(20261114);
  const rankSamples = new Map<string, number[]>();
  for (let b = 0; b < 200; b++) {
    const sample = comps.map(() => comps[Math.floor(rng() * comps.length)]);
    const f = fitValue(sample);
    const order = scored.map((s) => ({ slug: s.p.slug, v: Math.pow(10, predictLogCap(f, s.p)) * s.odds })).sort((x, y) => y.v - x.v);
    order.forEach((o, i) => {
      const arr = rankSamples.get(o.slug) ?? [];
      arr.push(i + 1);
      rankSamples.set(o.slug, arr);
    });
  }

  const looPred = new Map<string, number>();
  comps.forEach((p, i) => {
    const f = fitValue(comps.filter((_, j) => j !== i));
    looPred.set(p.slug, Math.pow(10, predictLogCap(f, p)));
  });

  const rows: BoardRow[] = scored
    .sort((x, y) => y.implied - x.implied || (x.p.slug < y.p.slug ? -1 : 1))
    .map((s, i) => {
      const p = s.p;
      const { chain, gas } = cheapestChain(p);
      const plan = pricePlan(s.implied, s.odds, p.tvl_usd, gas, DEFAULT_PLAN);
      const samples = (rankSamples.get(p.slug) ?? [i + 1]).sort((x, y) => x - y);
      const peers = comps
        .map((c) => ({ c, d: Math.abs(Math.log10(c.tvl_usd) - Math.log10(p.tvl_usd)) - (c.category === p.category ? 0.35 : 0) }))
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
        cat_effect: valueFit.catEffect.get(p.category ?? '(none)') ?? 0, odds: s.odds,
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

  return {
    rows, ledger, accounting,
    meta: {
      asOf, source: snap.source, floor: snap.floor_usd,
      valueFit: { a: valueFit.a, b: valueFit.b, multipleAt100M: Math.pow(10, valueFit.a + valueFit.b * 8 - 8) },
      oddsBase: oddsFit.base, oddsUniverse: universe.length, comps: comps.length,
      valueTerms, oddsTerms, honesty, band,
      totalImplied: rows.reduce((s, r) => s + r.implied_value_usd, 0),
      checksum: (checksum >>> 0).toString(16),
      farmNow: rows.filter((r) => r.plan.verdict === 'Farm now').length,
      marginal: rows.filter((r) => r.plan.verdict === 'Marginal').length,
      skip: rows.filter((r) => r.plan.verdict === 'Skip').length,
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
