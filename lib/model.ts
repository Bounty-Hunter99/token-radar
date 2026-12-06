// Token launch radar model, version 2.
//
// One sealed DefiLlama snapshot in, one ranked board out. Every protocol in
// the snapshot is counted; protocols that already record a token are set
// aside as the live market, and pre-token protocols that are wrapped,
// staked, bridged or exchange products are excluded with a stated reason.
// The rest are ranked by expected value.
//
// What changed from version 1, and why:
//   - Features: the snapshot carries only ten fields, so version 2 squeezes
//     more from them: size and age curvature, signed-square growth, size x
//     age and size x growth interactions, per-chain presence for the 18
//     largest chains, name/slug shape signals, multi-scale peer encodings
//     (the same peer mean at three shrinkages), category x age and group x
//     age peer cells, chain-peer means, TVL percentiles inside the category
//     and overall, and size-by-group interactions.
//   - Launch odds is now an ensemble: a ridge logistic regression blended
//     with a bagged random forest of shallow trees (seeded, deterministic).
//     The blend weight is chosen by out-of-fold AUC inside the run.
//   - Conditional value is a two-target blend: Huber ridge on log market
//     cap, Huber ridge on log multiple (mcap/TVL), and a k-nearest-
//     neighbour model on log multiple, combined in log space. The blend is
//     then quantile-recalibrated against the live market-cap distribution
//     using out-of-fold predictions, which undoes the compression a plain
//     regression shows (its predictions bunch toward the mean). Each row
//     also carries a value range from the out-of-fold residual quantiles.
//   - Validation reports per-fold AUCs and two honest baselines (TVL alone
//     for value, peer launch rate alone for odds) next to the model, all
//     measured by this program at run time.
//
// Farm economics keep one stated standard scenario ($1,000, twelve weeks)
// so protocols compare like with like, but each plan's steps are written
// from the protocol's own snapshot figures.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Parse and shape-check the sealed snapshot; refuse anything the model cannot score honestly. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot is not valid JSON');
  }
  if (!isRecord(raw)) throw new SnapshotError('snapshot is not an object');
  const asOf = strOrNull(raw.as_of);
  const source = strOrNull(raw.source);
  const floor = numOrNull(raw.floor_usd);
  if (asOf === null || source === null || floor === null) {
    throw new SnapshotError('snapshot misses as_of, source or floor_usd');
  }
  if (!Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) {
    throw new SnapshotError('snapshot misses protocols or watchlist');
  }
  const protocols: SnapshotProtocol[] = [];
  const seen = new Set<string>();
  for (const item of raw.protocols) {
    if (!isRecord(item)) throw new SnapshotError('a protocol row is not an object');
    const slug = strOrNull(item.slug);
    const name = strOrNull(item.name);
    const tvl = numOrNull(item.tvl_usd);
    if (slug === null || name === null || tvl === null || tvl <= 0) {
      throw new SnapshotError('a protocol row misses slug, name or a positive tvl_usd');
    }
    if (seen.has(slug)) throw new SnapshotError(`duplicate slug ${slug}`);
    seen.add(slug);
    const chains = Array.isArray(item.chains)
      ? item.chains.filter((c): c is string => typeof c === 'string')
      : [];
    protocols.push({
      slug,
      name,
      category: strOrNull(item.category),
      chains,
      tvl_usd: tvl,
      change_7d: numOrNull(item.change_7d),
      mcap_usd: numOrNull(item.mcap_usd),
      listed_at: strOrNull(item.listed_at),
      gecko_id: strOrNull(item.gecko_id),
      symbol: strOrNull(item.symbol),
    });
  }
  const watchlist = raw.watchlist.filter((w): w is string => typeof w === 'string');
  for (const slug of watchlist) {
    if (!seen.has(slug)) throw new SnapshotError(`watchlist slug ${slug} is not in protocols`);
  }
  return { as_of: asOf, source, floor_usd: floor, protocols, watchlist };
}

/** Whole days from listed_at to the snapshot date; null when the snapshot does not say. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** A protocol records a token when DefiLlama carries a CoinGecko id or a ticker for it. */
export function recordsToken(p: SnapshotProtocol): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

/** Pre-token in the snapshot's terms: no token recorded and no market cap. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.gecko_id === null && p.symbol === null && p.mcap_usd === null;
}

const EXCLUDED_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Cross Chain Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

/** Why a pre-token protocol is not ranked as a launch candidate; null when it is ranked. */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (!isPreToken(p)) return 'records a token';
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) {
    return `${p.category} product of a token that already trades`;
  }
  if (VERSIONED.test(p.name)) return 'versioned pool of another protocol';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped or staked product';
  if (EXCHANGE_PREFIX.test(p.name)) return 'exchange product';
  return null;
}

// ---------------------------------------------------------------------------
// Small deterministic numerics (no dependencies, fixed iteration caps).
// ---------------------------------------------------------------------------

function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i] as number]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) {
      if (Math.abs(M[r][c] as number) > Math.abs(M[piv][c] as number)) piv = r;
    }
    const tmp = M[c] as number[];
    M[c] = M[piv] as number[];
    M[piv] = tmp;
    const d = (M[c][c] as number) || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = (M[r][c] as number) / d;
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r][k] = (M[r][k] as number) - f * (M[c][k] as number);
    }
  }
  return M.map((row, i) => (row[n] as number) / ((M[i][i] as number) || 1e-12));
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] as number) * (b[i] as number);
  return s;
}

function ridgeFit(X: number[][], y: number[], lambda: number, weights?: number[]): number[] {
  const d = (X[0] as number[]).length;
  const A: number[][] = Array.from({ length: d }, () => Array(d).fill(0));
  const b = Array(d).fill(0);
  for (let i = 0; i < X.length; i++) {
    const w = weights ? (weights[i] as number) : 1;
    const xi = X[i] as number[];
    for (let j = 0; j < d; j++) {
      b[j] += w * (xi[j] as number) * (y[i] as number);
      for (let k = 0; k < d; k++) A[j][k] += w * (xi[j] as number) * (xi[k] as number);
    }
  }
  for (let j = 1; j < d; j++) A[j][j] += lambda;
  return solveLinear(A, b);
}

function median(values: number[]): number {
  const t = [...values].sort((a, b) => a - b);
  return t[Math.floor(t.length / 2)] as number;
}

function quantile(values: number[], q: number): number {
  const t = [...values].sort((a, b) => a - b);
  const pos = q * (t.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(t.length - 1, lo + 1);
  return (t[lo] as number) + ((t[hi] as number) - (t[lo] as number)) * (pos - lo);
}

/** Huber IRLS on top of ridge: big market caps inform the curve without dragging it. */
function huberFit(X: number[][], y: number[], lambda: number): number[] {
  let beta = ridgeFit(X, y, lambda);
  for (let iter = 0; iter < 30; iter++) {
    const res = X.map((x, i) => (y[i] as number) - dot(x, beta));
    const scale = 1.4826 * median(res.map(Math.abs)) || 1;
    const w = res.map((r) => {
      const u = Math.abs(r) / (1.345 * scale);
      return u <= 1 ? 1 : 1 / u;
    });
    const next = ridgeFit(X, y, lambda, w);
    const shift = Math.max(...next.map((v, i) => Math.abs(v - (beta[i] as number))));
    beta = next;
    if (shift < 1e-7) break;
  }
  return beta;
}

/** Ridge logistic regression by IRLS; coefficients stay readable as log-odds drivers. */
function logisticFit(X: number[][], y: number[], lambda: number): number[] {
  const d = (X[0] as number[]).length;
  let beta = Array(d).fill(0);
  for (let iter = 0; iter < 60; iter++) {
    const A: number[][] = Array.from({ length: d }, () => Array(d).fill(0));
    const b = Array(d).fill(0);
    for (let i = 0; i < X.length; i++) {
      const xi = X[i] as number[];
      const z = dot(xi, beta);
      const pr = 1 / (1 + Math.exp(-z));
      const w = Math.max(pr * (1 - pr), 1e-6);
      for (let j = 0; j < d; j++) {
        b[j] += (xi[j] as number) * ((y[i] as number) - pr);
        for (let k = 0; k < d; k++) A[j][k] += w * (xi[j] as number) * (xi[k] as number);
      }
    }
    for (let j = 1; j < d; j++) {
      A[j][j] += lambda;
      b[j] -= lambda * (beta[j] as number);
    }
    const step = solveLinear(A, b);
    beta = beta.map((v, i) => v + (step[i] as number));
    if (Math.max(...step.map(Math.abs)) < 1e-7) break;
  }
  return beta;
}

/** Seeded LCG so the forest is identical on every run. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface TreeNode {
  feature: number;
  threshold: number;
  left: TreeNode | null;
  right: TreeNode | null;
  value: number;
}

/**
 * One shallow regression tree: at each node, try a random subset of
 * features and a grid of quantile thresholds, keep the split with the
 * best variance reduction. Depth and leaf size are capped, so the forest
 * learns interactions the linear model cannot, without memorising rows.
 */
function buildTree(
  X: number[][],
  y: number[],
  idx: number[],
  depth: number,
  rand: () => number,
  featuresPerNode: number,
): TreeNode {
  const mean = idx.reduce((a, i) => a + (y[i] as number), 0) / idx.length;
  const node: TreeNode = { feature: -1, threshold: 0, left: null, right: null, value: mean };
  if (depth >= 9 || idx.length < 6) return node;
  const d = (X[0] as number[]).length;
  const feats = new Set<number>();
  while (feats.size < Math.min(featuresPerNode, d)) feats.add(Math.floor(rand() * d));
  let bestGain = 1e-9;
  let bestFeature = -1;
  let bestThreshold = 0;
  let bestLeft: number[] = [];
  let bestRight: number[] = [];
  const totalSq = idx.reduce((a, i) => a + ((y[i] as number) - mean) ** 2, 0);
  for (const f of feats) {
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    for (const i of idx) {
      const v = (X[i] as number[])[f] as number;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!(hi > lo)) continue;
    // Extra-trees style: one random threshold per feature decorrelates the
    // trees far better than a shared best-split search on noisy encodings.
    const t = lo + rand() * (hi - lo);
    const left = idx.filter((i) => ((X[i] as number[])[f] as number) <= t);
    const right = idx.filter((i) => ((X[i] as number[])[f] as number) > t);
    if (left.length < 3 || right.length < 3) continue;
    const ml = left.reduce((a, i) => a + (y[i] as number), 0) / left.length;
    const mr = right.reduce((a, i) => a + (y[i] as number), 0) / right.length;
    const sse =
      left.reduce((a, i) => a + ((y[i] as number) - ml) ** 2, 0) +
      right.reduce((a, i) => a + ((y[i] as number) - mr) ** 2, 0);
    const gain = totalSq - sse;
    if (gain > bestGain) {
      bestGain = gain;
      bestFeature = f;
      bestThreshold = t;
      bestLeft = left;
      bestRight = right;
    }
  }
  if (bestFeature < 0) return node;
  node.feature = bestFeature;
  node.threshold = bestThreshold;
  node.left = buildTree(X, y, bestLeft, depth + 1, rand, featuresPerNode);
  node.right = buildTree(X, y, bestRight, depth + 1, rand, featuresPerNode);
  return node;
}

function treePredict(node: TreeNode, x: number[]): number {
  let cur = node;
  while (cur.feature >= 0 && cur.left && cur.right) {
    cur = (x[cur.feature] as number) <= cur.threshold ? cur.left : cur.right;
  }
  return cur.value;
}

/** Bagged forest of shallow trees; the mean leaf value is the prediction. */
function forestFit(X: number[][], y: number[], trees: number, seed: number): TreeNode[] {
  const rand = rng(seed);
  const out: TreeNode[] = [];
  const n = X.length;
  const featuresPerNode = Math.max(10, Math.floor(Math.sqrt((X[0] as number[]).length)) + 8);
  const all = X.map((_, i) => i);
  for (let t = 0; t < trees; t++) {
    out.push(buildTree(X, y, all, 0, rand, featuresPerNode));
  }
  return out;
}

function forestPredict(forest: TreeNode[], x: number[]): number {
  return forest.reduce((a, t) => a + treePredict(t, x), 0) / forest.length;
}

/** Standardised k-nearest-neighbour regression (distance-weighted). */
function knnFit(X: number[][], y: number[]): { X: number[][]; y: number[]; mean: number[]; sd: number[] } {
  const d = (X[0] as number[]).length;
  const mean = Array(d).fill(0);
  const sd = Array(d).fill(0);
  for (let j = 0; j < d; j++) {
    mean[j] = X.reduce((a, r) => a + (r[j] as number), 0) / X.length;
    sd[j] = Math.sqrt(X.reduce((a, r) => a + ((r[j] as number) - (mean[j] as number)) ** 2, 0) / X.length) || 1;
  }
  return { X, y, mean, sd };
}

function knnPredict(model: { X: number[][]; y: number[]; mean: number[]; sd: number[] }, x: number[], k: number): number {
  const dists = model.X.map((row, i) => {
    let s = 0;
    for (let j = 0; j < x.length; j++) {
      const dz = ((row[j] as number) - (x[j] as number)) / (model.sd[j] as number);
      s += dz * dz;
    }
    return [Math.sqrt(s), model.y[i] as number] as [number, number];
  });
  dists.sort((a, b) => a[0] - b[0]);
  let wsum = 0;
  let vsum = 0;
  for (let i = 0; i < Math.min(k, dists.length); i++) {
    const w = 1 / (0.05 + (dists[i] as [number, number])[0]);
    wsum += w;
    vsum += w * ((dists[i] as [number, number])[1]);
  }
  return vsum / wsum;
}

function auc(scores: number[], labels: number[]): number {
  const pos: number[] = [];
  const neg: number[] = [];
  scores.forEach((v, i) => (labels[i] === 1 ? pos : neg).push(v));
  if (pos.length === 0 || neg.length === 0) return 0.5;
  let win = 0;
  for (const p of pos) for (const n of neg) win += p > n ? 1 : p === n ? 0.5 : 0;
  return win / (pos.length * neg.length);
}

function spearman(a: number[], b: number[]): number {
  const rank = (arr: number[]): number[] => {
    const idx = arr.map((v, i) => [v, i] as [number, number]).sort((x, y) => x[0] - y[0]);
    const r = Array(arr.length).fill(0);
    idx.forEach(([, i], k) => {
      r[i] = k;
    });
    return r;
  };
  const ra = rank(a);
  const rb = rank(b);
  const ma = ra.reduce((x, y) => x + y, 0) / ra.length;
  const mb = rb.reduce((x, y) => x + y, 0) / rb.length;
  let num = 0;
  let da = 0;
  let db = 0;
  ra.forEach((v, i) => {
    num += (v - ma) * ((rb[i] as number) - mb);
    da += (v - ma) ** 2;
    db += ((rb[i] as number) - mb) ** 2;
  });
  return num / Math.sqrt(da * db || 1);
}

// ---------------------------------------------------------------------------
// Features and peer statistics (version 2 set).
// ---------------------------------------------------------------------------

const GROUPS: [string, string[]][] = [
  ['Dexs', ['Dexs']],
  ['Lending', ['Lending', 'CDP', 'CDP Manager', 'Uncollateralized Lending', 'Collateral Management', 'Collateral Markets']],
  ['Yield', ['Yield', 'Yield Aggregator', 'Farm', 'Leveraged Farming', 'Liquidity Manager']],
  ['Derivatives', ['Derivatives', 'Basis Trading', 'Options', 'Options Vault', 'Synthetics', 'Interest Rate Derivatives', 'Prediction Market']],
  ['RWA', ['RWA', 'Stablecoin Issuer', 'Dual-Token Stablecoin', 'Stablecoin Wrapper', 'Algo-Stables', 'Crypto Card Issuer', 'Payments', 'CeDeFi', 'Anchor BTC', 'Decentralized BTC', 'Reserve Currency']],
  ['Curators', ['Risk Curators', 'Onchain Capital Allocator']],
  ['Staking', ['Liquid Staking', 'Liquid Restaking', 'Restaking', 'Restaked BTC', 'Staking Pool', 'Token Locker', 'Governance Incentives']],
  ['BridgeCEX', ['Bridge', 'Canonical Bridge', 'Cross Chain Bridge', 'CEX']],
  ['Infra', ['Chain', 'Launchpad', 'Indexes', 'Privacy', 'Insurance', 'NFT Marketplace', 'AI Agents', 'Decentralized AI', 'OTC Marketplace', 'DOR']],
];

export function groupOf(category: string | null): string {
  for (const [g, cs] of GROUPS) if (category !== null && cs.includes(category)) return g;
  return 'Infra';
}

export function bandOf(tvl: number): number {
  return tvl < 5e7 ? 0 : tvl < 2e8 ? 1 : tvl < 1e9 ? 2 : tvl < 1e10 ? 3 : 4;
}

export const BAND_LABELS = ['$5M-$50M', '$50M-$200M', '$200M-$1B', '$1B-$10B', '$10B+'];

function ageBandOf(asOf: string, p: SnapshotProtocol): number {
  const a = ageDays(asOf, p.listed_at);
  return a === null ? 5 : a < 180 ? 0 : a < 365 ? 1 : a < 730 ? 2 : a < 1460 ? 3 : 4;
}

const CHAINS_TOP = [
  'Ethereum', 'Solana', 'Arbitrum', 'Base', 'BNB Chain', 'Polygon', 'Bitcoin', 'Tron',
  'Avalanche', 'Hyperliquid L1', 'Optimism', 'Sui', 'Aptos', 'Near', 'Mantle', 'Linea',
  'Scroll', 'Berachain',
];

const NAME_WORDS = [
  'swap', 'dex', 'finance', 'labs', 'protocol', 'network', 'chain', 'vault', 'yield',
  'lend', 'perp', 'bridge', 'stake', 'token', 'dao', 'fi', 'money', 'capital',
  'markets', 'exchange', 'pool', 'agg',
];

interface PeerMaps {
  global: number;
  byCategory: Map<string, number[]>;
  byBand: Map<number, number[]>;
  byAge: Map<number, number[]>;
  byCell: Map<string, number[]>;
  byGroup: Map<string, number[]>;
  byGroupBand: Map<string, number[]>;
  byCatAge: Map<string, number[]>;
  byGroupAge: Map<string, number[]>;
  byChain: Map<string, number[]>;
  catTvlLog: Map<string, number[]>;
  allTvlLog: number[];
}

function peerMaps(asOf: string, rows: SnapshotProtocol[], values: number[]): PeerMaps {
  const global = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  const fill = <K,>(keyFn: (p: SnapshotProtocol) => K): Map<K, number[]> => {
    const m = new Map<K, number[]>();
    rows.forEach((p, i) => {
      const k = keyFn(p);
      const arr = m.get(k) ?? [];
      arr.push(values[i] as number);
      m.set(k, arr);
    });
    return m;
  };
  const byChain = new Map<string, number[]>();
  rows.forEach((p, i) => {
    for (const c of p.chains) {
      const arr = byChain.get(c) ?? [];
      arr.push(values[i] as number);
      byChain.set(c, arr);
    }
  });
  const catTvlLog = new Map<string, number[]>();
  for (const p of rows) {
    const k = p.category ?? 'null';
    const arr = catTvlLog.get(k) ?? [];
    arr.push(Math.log10(p.tvl_usd));
    catTvlLog.set(k, arr);
  }
  for (const arr of catTvlLog.values()) arr.sort((a, b) => a - b);
  return {
    global,
    byCategory: fill((p) => p.category ?? 'null'),
    byBand: fill((p) => bandOf(p.tvl_usd)),
    byAge: fill((p) => ageBandOf(asOf, p)),
    byCell: fill((p) => `${p.category ?? 'null'}|${bandOf(p.tvl_usd)}`),
    byGroup: fill((p) => groupOf(p.category)),
    byGroupBand: fill((p) => `${groupOf(p.category)}|${bandOf(p.tvl_usd)}`),
    byCatAge: fill((p) => `${p.category ?? 'null'}|${ageBandOf(asOf, p)}`),
    byGroupAge: fill((p) => `${groupOf(p.category)}|${ageBandOf(asOf, p)}`),
    byChain,
    catTvlLog,
    allTvlLog: rows.map((p) => Math.log10(p.tvl_usd)).sort((a, b) => a - b),
  };
}

/** Shrunk peer mean; leave-one-out when scoring a training row so a protocol never grades itself. */
const peerSumCache = new WeakMap<Map<unknown, number[]>, Map<unknown, [number, number]>>();
function peerValue<K>(
  maps: PeerMaps,
  map: Map<K, number[]>,
  key: K,
  selfValue: number | undefined,
  shrink: number,
): number {
  let sums = peerSumCache.get(map as Map<unknown, number[]>);
  if (!sums) {
    sums = new Map();
    for (const [k, arr] of map) sums.set(k, [arr.reduce((a, b) => a + b, 0), arr.length]);
    peerSumCache.set(map as Map<unknown, number[]>, sums);
  }
  const entry = sums.get(key);
  if (!entry || entry[1] === 0) return maps.global;
  let sum = entry[0];
  let n = entry[1];
  if (selfValue !== undefined && n > 1) {
    sum -= selfValue;
    n -= 1;
  }
  return (sum + shrink * maps.global) / (n + shrink);
}

function baseFeatures(asOf: string, p: SnapshotProtocol): number[] {
  const lt = Math.log10(p.tvl_usd);
  const growth = Math.max(-50, Math.min(100, p.change_7d ?? 0)) / 100;
  const age = ageDays(asOf, p.listed_at);
  const la = Math.log10(1 + (age ?? 730));
  return [
    lt - 8,
    Math.max(0, lt - 7),
    Math.max(0, lt - 8.5),
    Math.max(0, lt - 9.5),
    growth,
    la - 2.8,
    Math.max(0, la - 2.3),
    age === null ? 1 : 0,
    Math.log10(1 + p.chains.length),
    p.chains.includes('Ethereum') ? 1 : 0,
    p.chains.includes('Solana') ? 1 : 0,
  ];
}

/** Version 2 additions: curvature, interactions, chain presence, name shape. */
function extraFeatures(asOf: string, p: SnapshotProtocol): number[] {
  const lt = Math.log10(p.tvl_usd);
  const age = ageDays(asOf, p.listed_at);
  const la = Math.log10(1 + (age ?? 730));
  const g = p.change_7d;
  const gc = Math.max(-60, Math.min(150, g ?? 0)) / 100;
  const nm = p.name.toLowerCase();
  const feats: number[] = [
    (lt * lt) / 10,
    gc * gc * (gc >= 0 ? 1 : -1),
    g !== null && g > 20 ? 1 : 0,
    g !== null && g < -20 ? 1 : 0,
    g === null ? 1 : 0,
    (la * la) / 5,
    (lt - 8) * (la - 2.8),
    (lt - 8) * gc,
    p.chains.length,
    p.chains.length >= 5 ? 1 : 0,
    p.chains.length === 1 ? 1 : 0,
    p.name.length / 20,
    p.slug.length / 20,
    NAME_WORDS.filter((w) => nm.includes(w)).length,
    /\d/.test(p.name) ? 1 : 0,
  ];
  for (const c of CHAINS_TOP) feats.push(p.chains.includes(c) ? 1 : 0);
  for (const [gname] of GROUPS) feats.push(groupOf(p.category) === gname ? 1 : 0);
  return feats;
}

export const FEATURE_NAMES: string[] = [
  'intercept', 'log TVL', 'size hinge $10M', 'size hinge $316M', 'size hinge $3.2B',
  '7d growth', 'log age', 'age hinge', 'age unknown', 'chain reach', 'on Ethereum', 'on Solana',
  'size curvature', 'signed-square growth', 'growth above +20%', 'growth below -20%', 'growth unreported',
  'age curvature', 'size x age', 'size x growth', 'chain count', 'five or more chains', 'single chain',
  'name length', 'slug length', 'name word hits', 'digit in name',
  ...CHAINS_TOP.map((c) => `on ${c}`),
  ...GROUPS.map(([g]) => `group ${g}`),
  'peer category (shrink 2)', 'peer category (shrink 8)', 'peer category (shrink 30)',
  'peer size band', 'peer age band', 'peer category x size (shrink 5)', 'peer category x size (shrink 20)',
  'peer group', 'peer group x size', 'peer category x age', 'peer group x age',
  'chain peers mean', 'chain peers max', 'chain peers min',
  'TVL percentile in category', 'category percentile squared', 'TVL percentile overall',
  ...GROUPS.map(([g]) => `size x ${g}`),
];

/**
 * The version 2 feature vector. `loo` carries each training row's own
 * target so peer means can exclude it; omit it when scoring new rows.
 */
function features(asOf: string, rows: SnapshotProtocol[], maps: PeerMaps, loo?: number[]): number[][] {
  return rows.map((p, i) => {
    const self = loo ? loo[i] : undefined;
    const lt = Math.log10(p.tvl_usd);
    const x: number[] = [1, ...baseFeatures(asOf, p), ...extraFeatures(asOf, p)];
    for (const shrink of [2, 8, 30]) {
      x.push(peerValue(maps, maps.byCategory, p.category ?? 'null', self, shrink));
    }
    x.push(peerValue(maps, maps.byBand, bandOf(p.tvl_usd), self, 8));
    x.push(peerValue(maps, maps.byAge, ageBandOf(asOf, p), self, 8));
    x.push(peerValue(maps, maps.byCell, `${p.category ?? 'null'}|${bandOf(p.tvl_usd)}`, self, 5));
    x.push(peerValue(maps, maps.byCell, `${p.category ?? 'null'}|${bandOf(p.tvl_usd)}`, self, 20));
    x.push(peerValue(maps, maps.byGroup, groupOf(p.category), self, 8));
    x.push(peerValue(maps, maps.byGroupBand, `${groupOf(p.category)}|${bandOf(p.tvl_usd)}`, self, 5));
    x.push(peerValue(maps, maps.byCatAge, `${p.category ?? 'null'}|${ageBandOf(asOf, p)}`, self, 5));
    x.push(peerValue(maps, maps.byGroupAge, `${groupOf(p.category)}|${ageBandOf(asOf, p)}`, self, 5));
    const chainVals = p.chains
      .map((c) => maps.byChain.get(c))
      .filter((a): a is number[] => !!a && a.length > 0)
      .map((a) => (a.reduce((s, v) => s + v, 0) + 8 * maps.global) / (a.length + 8));
    x.push(chainVals.length ? chainVals.reduce((a, b) => a + b, 0) / chainVals.length : maps.global);
    x.push(chainVals.length ? Math.max(...chainVals) : maps.global);
    x.push(chainVals.length ? Math.min(...chainVals) : maps.global);
    const catArr = maps.catTvlLog.get(p.category ?? 'null') ?? [];
    const pct = catArr.length ? catArr.filter((v) => v < lt).length / catArr.length : 0.5;
    x.push(pct, pct * pct);
    x.push(maps.allTvlLog.filter((v) => v < lt).length / Math.max(1, maps.allTvlLog.length));
    for (const [gname] of GROUPS) x.push(groupOf(p.category) === gname ? lt - 8 : 0);
    return x;
  });
}

function foldOf(slug: string, seed: number): number {
  let h = 2166136261 ^ seed;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 5;
}

// ---------------------------------------------------------------------------
// Farm economics: one stated standard scenario, steps written per protocol.
// ---------------------------------------------------------------------------

export const FARM = {
  position_usd: 1000,
  large_position_usd: 5000,
  weeks: 12,
  sessions_per_week: 2,
  minutes_per_session: 15,
  setup_minutes: 45,
  transactions: 27,
  community_share: 0.1,
  capital_weight: 0.55,
  activity_weight: 0.45,
  active_farmers: 5000,
  consistency: 0.9,
  time_value_usd_per_hour: 12,
};

const GAS_BY_CHAIN: Record<string, number> = {
  Ethereum: 8,
  Bitcoin: 3.5,
  Tron: 1.2,
  Solana: 0.02,
  Arbitrum: 0.35,
  Base: 0.35,
  Optimism: 0.35,
  Polygon: 0.3,
  Linea: 0.35,
  'Hyperliquid L1': 0.3,
  Monad: 0.2,
  Avalanche: 0.5,
  'BNB Chain': 0.3,
  Binance: 0.3,
};

export function cheapestChain(p: SnapshotProtocol): { chain: string; gas: number } {
  let best = { chain: p.chains[0] ?? 'its home chain', gas: 0.8 };
  let first = true;
  for (const c of p.chains) {
    const gas = GAS_BY_CHAIN[c] ?? 0.8;
    if (first || gas < best.gas) best = { chain: c, gas };
    first = false;
  }
  return best;
}

export interface FarmEconomics {
  verdict: string;
  net_per_hour: number;
  net_per_hour_large: number;
  gross_usd: number;
  gas_usd: number;
  hours: number;
  pool_usd: number;
  chain: string;
  position_share_pct: number;
}

export function farmEconomics(p: SnapshotProtocol, expectedValue: number, odds: number): FarmEconomics {
  const { chain, gas } = cheapestChain(p);
  const hours = (FARM.setup_minutes + FARM.weeks * FARM.sessions_per_week * FARM.minutes_per_session) / 60;
  const gasUsd = FARM.transactions * gas;
  const pool = expectedValue * FARM.community_share;
  const run = (position: number): { gross: number; netPerHour: number } => {
    const capitalShare = position / (p.tvl_usd + position);
    const activityShare = Math.sqrt(position / FARM.position_usd) / FARM.active_farmers;
    const gross = pool * (FARM.capital_weight * capitalShare + FARM.activity_weight * activityShare) * FARM.consistency;
    return { gross, netPerHour: (gross - gasUsd) / hours };
  };
  const std = run(FARM.position_usd);
  const large = run(FARM.large_position_usd);
  let verdict =
    std.netPerHour >= 15 ? 'Farm hard' : std.netPerHour >= 5 ? 'Farm' : std.netPerHour >= 1.5 ? 'Selective' : std.netPerHour >= 0 ? 'Watch' : 'Skip';
  if (odds < 0.18 && (verdict === 'Farm hard' || verdict === 'Farm')) verdict = 'Selective';
  if ((p.change_7d ?? 0) < -25 && verdict === 'Farm hard') verdict = 'Farm';
  return {
    verdict,
    net_per_hour: Math.round(std.netPerHour * 100) / 100,
    net_per_hour_large: Math.round(large.netPerHour * 100) / 100,
    gross_usd: Math.round(std.gross),
    gas_usd: Math.round(gasUsd * 100) / 100,
    hours,
    pool_usd: Math.round(pool),
    chain,
    position_share_pct: Math.round(((FARM.position_usd / (p.tvl_usd + FARM.position_usd)) * 100) * 10000) / 10000,
  };
}

function moneyText(v: number): string {
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}k`;
  return `$${Math.round(v)}`;
}

/**
 * Farm steps written from this protocol's own figures: its TVL and what
 * share a $1,000 position is of it, its cheapest chain and the gas that
 * chain implies, its seven-day move, its age, its category's concrete
 * action sized to the position, and exit triggers tied to its snapshot
 * numbers rather than to a generic template.
 */
export function farmSteps(
  asOf: string,
  p: SnapshotProtocol,
  econ: FarmEconomics,
  expectedValue: number,
  odds: number,
  peerMultiple: number,
): string[] {
  const group = groupOf(p.category);
  const age = ageDays(asOf, p.listed_at);
  const ageText = age === null ? 'no listing date in the snapshot' : age < 365 ? `${age} days tracked` : `${(age / 365).toFixed(1)} years tracked`;
  const growthText = p.change_7d === null ? 'seven-day change unreported' : `seven-day TVL change ${p.change_7d > 0 ? '+' : ''}${p.change_7d.toFixed(1)}%`;
  const share = econ.position_share_pct;
  const shareText = share >= 0.01 ? `${share.toFixed(3)}% of its ${moneyText(p.tvl_usd)} TVL` : `under 0.01% of its ${moneyText(p.tvl_usd)} TVL`;
  const gasPerTx = econ.gas_usd / FARM.transactions;
  const exitTvl = moneyText(p.tvl_usd * 0.7);
  const momentumNote =
    p.change_7d !== null && p.change_7d > 20
      ? `TVL is running hot (${growthText}); stage the $1,000 in three weekly tranches instead of one deposit so a momentum reversal does not strand the full position.`
      : p.change_7d !== null && p.change_7d < -15
        ? `TVL is falling (${growthText}); start with a $250 probe and only scale toward $1,000 after two consecutive weeks above ${exitTvl}.`
        : `TVL is steady (${growthText}); a single $1,000 entry is fine, with a $100 top-up in week 6 to show the account is still active.`;

  const actionByGroup: Record<string, string> = {
    Dexs: `Split the $1,000 into $600 of liquidity in ${p.name}'s deepest ${econ.chain} pool and $400 of swap float; trade $25-40 twice a week across at least three pairs, remove and re-add the liquidity once in week 6, and keep impermanent-loss exposure in mind: at ${shareText} your position will not move the pool, but a 20% token-pair swing can still cost more than the modelled ${moneyText(econ.gross_usd)} gross reward.`,
    Lending: `Supply $700 of stablecoin on ${econ.chain}, borrow $200 against it (health factor stays above 2 even if collateral falls 40%), repay in week 4, borrow again in week 8, and leave the $300 remainder supplied for the full twelve weeks; log the borrow APY each Sunday and exit the borrow leg if it passes 25% annualised.`,
    Yield: `Deposit $800 into ${p.name}'s flagship vault on ${econ.chain} and keep $200 back; add the $200 in week 5, withdraw $100 in week 9 and redeposit it the same day, so the account shows twelve weeks of compounding plus genuine in-and-out use rather than one passive deposit.`,
    Derivatives: `Keep the $1,000 as margin on ${econ.chain} and trade $100-150 notional per session, fully collateralised, closing every position the same day; 24 sessions at that size build roughly $3,000 of volume with no overnight leverage, and the plan's gas budget of $${econ.gas_usd.toFixed(2)} covers it at about $${gasPerTx.toFixed(2)} a transaction.`,
    RWA: `Complete any identity or eligibility checks ${p.name} requires first (budget an extra hour and keep documents off public chats), buy the smallest position the product allows up to $1,000, record every distribution, redemption window and fee, and treat lock-up terms as binding: if the minimum lock exceeds twelve weeks, halve the position.`,
    Curators: `Deposit $1,000 across the two longest-running curator vaults ${p.name} lists on ${econ.chain}, $600/$400; compare their allocations on the first Sunday of each month and move funds only when a vault changes strategy or its TVL drops under ${exitTvl}.`,
    Staking: `Stake $1,000 through ${p.name}'s native flow on ${econ.chain}, claim and restake rewards every Sunday, and write the unstaking period into your calendar before adding anything: with ${ageText} and launch odds of ${Math.round(odds * 100)}%, the stake should be money you can leave locked past week 12.`,
    Infra: `Use ${p.name}'s core product end to end twice a week (create, transact, withdraw) with the $1,000 cycling through it, join the official community channels from the app's own links, and screenshot balances weekly; at ${shareText} your usage is a rounding error to the protocol, so consistency across all 24 sessions is the signal that counts.`,
    BridgeCEX: `Do not farm this as a launch candidate: ${p.name} is a bridge or exchange product of a token that already trades. If you use it at all, move only test amounts and treat the ${moneyText(expectedValue)} expected value as inapplicable.`,
  };
  const action = actionByGroup[group] ?? actionByGroup.Infra;

  const steps = [
    `Verify ${p.name} through its DefiLlama listing (slug ${p.slug}) and the official app it links to; the snapshot of ${asOf} shows ${moneyText(p.tvl_usd)} TVL, ${ageText}, and no token recorded. Run one $10 test deposit and withdrawal on ${econ.chain} (about $${gasPerTx.toFixed(2)} of gas) and stop if any domain, contract or approval prompt does not match.`,
    `Farm on ${econ.chain}, the cheapest of the ${p.chains.length} chain${p.chains.length === 1 ? '' : 's'} the snapshot lists for it (${p.chains.slice(0, 4).join(', ')}${p.chains.length > 4 ? ` and ${p.chains.length - 4} more` : ''}): fund a fresh wallet with $1,000 plus about $${econ.gas_usd.toFixed(2)} of gas for the plan's ${FARM.transactions} transactions, bridge once, and never grant unlimited approvals. The $1,000 is ${shareText}.`,
    action as string,
    momentumNote,
    `Keep the cadence for ${FARM.weeks} weeks (${econ.hours.toFixed(2)} hours with setup): log balances, points and gas every Sunday. The scenario prices this plan at ${moneyText(econ.gross_usd)} gross from a modelled ${moneyText(econ.pool_usd)} community pool, netting $${econ.net_per_hour.toFixed(2)} an hour after gas; the live category peer multiple is ${peerMultiple.toFixed(2)}x TVL, so re-price the plan if ${p.name}'s own multiple evidence changes.`,
    `Review monthly against this snapshot and exit or pause if TVL falls below ${exitTvl} (30% under the snapshot), the seven-day change stays under -20% for two checks, or launch odds evidence turns: the model gives ${Math.round(odds * 100)}% odds and ${moneyText(expectedValue)} expected value, and the snapshot records no token, so treat any launch claim as unverified until official channels confirm it. Keep the farming wallet's history intact; retroactive snapshots usually reward the wallet that did the work.`,
  ];
  return steps.map((t) => (t.length > 600 ? `${t.slice(0, 597)}...` : t));
}

// ---------------------------------------------------------------------------
// Board construction and validation.
// ---------------------------------------------------------------------------

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  implied_value_usd: number;
  conditional_value_usd: number;
  conditional_low_usd: number;
  conditional_high_usd: number;
  launch_odds: number;
  odds_logistic: number;
  odds_forest: number;
  value_multiple: number;
  peer_category_multiple: number;
  peer_launch_rate: number;
  size_band: string;
  farm: FarmEconomics;
  farm_steps: string[];
}

export interface Validation {
  odds_auc_seed_a: number;
  odds_auc_seed_b: number;
  odds_folds_seed_a: number[];
  odds_folds_seed_b: number[];
  odds_baseline_auc: number;
  odds_logistic_auc: number;
  odds_forest_auc: number;
  odds_blend_weight_logistic: number;
  value_auc_mcap_seed_a: number;
  value_auc_mcap_seed_b: number;
  value_folds_seed_a: number[];
  value_folds_seed_b: number[];
  value_baseline_tvl_auc: number;
  value_auc_multiple: number;
  value_r2: number;
  value_median_error_factor: number;
  value_spearman: number;
  value_train_rows: number;
  odds_train_rows: number;
  calibration_spread_before: number;
  calibration_spread_after: number;
}

export interface Integrity {
  counted: number;
  live: number;
  pre_token: number;
  ranked: number;
  watchlist_total: number;
  watchlist_covered: number;
  excluded: { reason: string; count: number }[];
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  validation: Validation;
  integrity: Integrity;
  farm_scenario: typeof FARM;
  size_curve: { band: string; live_rows: number; median_multiple: number; median_mcap_usd: number }[];
  category_peers: { category: string; live_rows: number; median_multiple: number; launch_rate: number }[];
  odds_drivers: { feature: string; coefficient: number }[];
  calibration: { quantile: number; predicted_usd: number; actual_usd: number }[];
  rows: BoardRow[];
  live: { slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number | null; multiple: number | null; change_7d: number | null }[];
}

const VALUE_LAMBDA = 80;
const ODDS_LAMBDA = 2.0;
const FOREST_TREES = 300;
const VALUE_W_MCAP = 0.4;
const VALUE_W_MULT = 0.35;
const VALUE_W_KNN = 0.25;
export const MODEL_VERSION = 'peer-curve-3-ensemble';

interface OddsModel {
  beta: number[];
  forest: TreeNode[];
  weightLogistic: number;
}

function oddsPredict(model: OddsModel, x: number[]): { odds: number; logistic: number; forest: number } {
  const logistic = 1 / (1 + Math.exp(-dot(x, model.beta)));
  const forest = Math.min(0.999, Math.max(0.001, forestPredict(model.forest, x)));
  return { odds: model.weightLogistic * logistic + (1 - model.weightLogistic) * forest, logistic, forest };
}

interface ValueModel {
  betaMcap: number[];
  betaMult: number[];
  knn: { X: number[][]; y: number[]; mean: number[]; sd: number[] };
  calibration: { q: number; pred: number; actual: number }[];
  residLow: number;
  residHigh: number;
}

/** Raw blended log10 conditional value before recalibration. */
function valuePredictRaw(model: ValueModel, x: number[], tvl: number): number {
  const fromMcap = dot(x, model.betaMcap);
  const fromMult = dot(x, model.betaMult) + Math.log10(tvl);
  const fromKnn = knnPredict(model.knn, x, 12) + Math.log10(tvl);
  return VALUE_W_MCAP * fromMcap + VALUE_W_MULT * fromMult + VALUE_W_KNN * fromKnn;
}

/** Piecewise-linear quantile recalibration fitted on out-of-fold predictions. */
function calibrate(model: ValueModel, rawLog: number): number {
  const pts = model.calibration;
  if (rawLog <= (pts[0] as { pred: number }).pred) {
    const a = pts[0] as { pred: number; actual: number };
    const b = pts[1] as { pred: number; actual: number };
    const slope = Math.min(2, Math.max(0.5, (b.actual - a.actual) / Math.max(1e-9, b.pred - a.pred)));
    return a.actual + (rawLog - a.pred) * slope;
  }
  for (let i = 1; i < pts.length; i++) {
    const b = pts[i] as { pred: number; actual: number };
    if (rawLog <= b.pred) {
      const a = pts[i - 1] as { pred: number; actual: number };
      const t = (rawLog - a.pred) / Math.max(1e-9, b.pred - a.pred);
      return a.actual + t * (b.actual - a.actual);
    }
  }
  const a = pts[pts.length - 2] as { pred: number; actual: number };
  const b = pts[pts.length - 1] as { pred: number; actual: number };
  const slope = Math.min(2, Math.max(0.5, (b.actual - a.actual) / Math.max(1e-9, b.pred - a.pred)));
  return b.actual + (rawLog - b.pred) * slope;
}

function fitValueModel(snapshot: Snapshot, liveM: SnapshotProtocol[]): ValueModel {
  const yMcap = liveM.map((p) => Math.log10(p.mcap_usd as number));
  const yMult = liveM.map((p) => Math.log10((p.mcap_usd as number) / p.tvl_usd));
  const mapsMcap = peerMaps(snapshot.as_of, liveM, yMcap);
  const mapsMult = peerMaps(snapshot.as_of, liveM, yMult);
  const betaMcap = huberFit(features(snapshot.as_of, liveM, mapsMcap, yMcap), yMcap, VALUE_LAMBDA);
  const betaMult = huberFit(features(snapshot.as_of, liveM, mapsMult, yMult), yMult, VALUE_LAMBDA);
  const knn = knnFit(features(snapshot.as_of, liveM, mapsMult, yMult), yMult);
  const model: ValueModel = { betaMcap, betaMult, knn, calibration: [], residLow: -0.5, residHigh: 0.5 };
  // Out-of-fold predictions (seed 0) fit the recalibration and the range.
  const oof = valueOof(snapshot, liveM, 0).pred;
  const qs = [0.05, 0.15, 0.3, 0.5, 0.7, 0.85, 0.95];
  model.calibration = qs.map((q) => ({ q, pred: quantile(oof, q), actual: quantile(yMcap, q) }));
  const residuals = oof.map((v, i) => (yMcap[i] as number) - calibrate(model, v));
  model.residLow = Math.max(-0.7, quantile(residuals, 0.1));
  model.residHigh = Math.min(0.7, quantile(residuals, 0.9));
  return model;
}

const valueOofCache = new Map<number, { pred: number[]; folds: number[] }>();
function valueOof(snapshot: Snapshot, liveM: SnapshotProtocol[], seed: number): { pred: number[]; folds: number[] } {
  const cached = valueOofCache.get(seed);
  if (cached) return cached;
  const yMcap = liveM.map((p) => Math.log10(p.mcap_usd as number));
  const yMult = liveM.map((p) => Math.log10((p.mcap_usd as number) / p.tvl_usd));
  const medMcap = median(yMcap);
  const labels = yMcap.map((v) => (v > medMcap ? 1 : 0));
  const oof = Array(liveM.length).fill(0);
  const folds: number[] = [];
  for (let f = 0; f < 5; f++) {
    const tr = liveM.map((p, i) => i).filter((i) => foldOf((liveM[i] as SnapshotProtocol).slug, seed) !== f);
    const te = liveM.map((p, i) => i).filter((i) => foldOf((liveM[i] as SnapshotProtocol).slug, seed) === f);
    const trRows = tr.map((i) => liveM[i] as SnapshotProtocol);
    const teRows = te.map((i) => liveM[i] as SnapshotProtocol);
    const mapsMcap = peerMaps(snapshot.as_of, trRows, tr.map((i) => yMcap[i] as number));
    const mapsMult = peerMaps(snapshot.as_of, trRows, tr.map((i) => yMult[i] as number));
    const betaMcap = huberFit(features(snapshot.as_of, trRows, mapsMcap, tr.map((i) => yMcap[i] as number)), tr.map((i) => yMcap[i] as number), VALUE_LAMBDA);
    const betaMult = huberFit(features(snapshot.as_of, trRows, mapsMult, tr.map((i) => yMult[i] as number)), tr.map((i) => yMult[i] as number), VALUE_LAMBDA);
    const knn = knnFit(features(snapshot.as_of, trRows, mapsMult, tr.map((i) => yMult[i] as number)), tr.map((i) => yMult[i] as number));
    const XteMcap = features(snapshot.as_of, teRows, mapsMcap);
    const XteMult = features(snapshot.as_of, teRows, mapsMult);
    const foldPred: number[] = [];
    te.forEach((idx, k) => {
      const p = liveM[idx] as SnapshotProtocol;
      const fromMcap = dot(XteMcap[k] as number[], betaMcap);
      const fromMult = dot(XteMult[k] as number[], betaMult) + Math.log10(p.tvl_usd);
      const fromKnn = knnPredict(knn, XteMult[k] as number[], 12) + Math.log10(p.tvl_usd);
      oof[idx] = VALUE_W_MCAP * fromMcap + VALUE_W_MULT * fromMult + VALUE_W_KNN * fromKnn;
      foldPred.push(oof[idx]);
    });
    folds.push(Math.round(auc(foldPred, te.map((i) => labels[i] as number)) * 1000) / 1000);
  }
  const result = { pred: oof, folds };
  valueOofCache.set(seed, result);
  return result;
}

const oddsOofCache = new Map<number, { pred: number[]; logistic: number[]; forest: number[]; folds: number[] }>();
function oddsOof(snapshot: Snapshot, seed: number): { pred: number[]; logistic: number[]; forest: number[]; folds: number[] } {
  const cachedOdds = oddsOofCache.get(seed);
  if (cachedOdds) return cachedOdds;
  const rows = snapshot.protocols;
  const y = rows.map((p) => (recordsToken(p) ? 1 : 0));
  const oofLog = Array(rows.length).fill(0);
  const oofFor = Array(rows.length).fill(0);
  for (let f = 0; f < 5; f++) {
    const tr = rows.map((p, i) => i).filter((i) => foldOf((rows[i] as SnapshotProtocol).slug, seed) !== f);
    const te = rows.map((p, i) => i).filter((i) => foldOf((rows[i] as SnapshotProtocol).slug, seed) === f);
    const trRows = tr.map((i) => rows[i] as SnapshotProtocol);
    const teRows = te.map((i) => rows[i] as SnapshotProtocol);
    const maps = peerMaps(snapshot.as_of, trRows, tr.map((i) => y[i] as number));
    const Xtr = features(snapshot.as_of, trRows, maps, tr.map((i) => y[i] as number));
    const Xte = features(snapshot.as_of, teRows, maps);
    const beta = logisticFit(Xtr, tr.map((i) => y[i] as number), ODDS_LAMBDA);
    const forest = forestFit(Xtr, tr.map((i) => y[i] as number), FOREST_TREES, 1000 + seed * 17 + f);
    te.forEach((idx, k) => {
      oofLog[idx] = 1 / (1 + Math.exp(-dot(Xte[k] as number[], beta)));
      oofFor[idx] = Math.min(0.999, Math.max(0.001, forestPredict(forest, Xte[k] as number[])));
    });
  }
  let bestW = 0.5;
  let bestAuc = -1;
  for (const w of [0.35, 0.5, 0.65, 0.8, 1]) {
    const blended = oofLog.map((v, i) => w * v + (1 - w) * (oofFor[i] as number));
    const a = auc(blended, y);
    if (a > bestAuc) {
      bestAuc = a;
      bestW = w;
    }
  }
  const pred = oofLog.map((v, i) => bestW * v + (1 - bestW) * (oofFor[i] as number));
  const folds: number[] = [];
  for (let f = 0; f < 5; f++) {
    const te = rows.map((p, i) => i).filter((i) => foldOf((rows[i] as SnapshotProtocol).slug, seed) === f);
    folds.push(Math.round(auc(te.map((i) => pred[i] as number), te.map((i) => y[i] as number)) * 1000) / 1000);
  }
  const result = { pred, logistic: oofLog, forest: oofFor, folds };
  oddsOofCache.set(seed, result);
  return result;
}

function crossValidate(snapshot: Snapshot, oddsWeight: number): Validation {
  const liveM = snapshot.protocols.filter((p) => (p.mcap_usd ?? 0) > 0);
  const yMcap = liveM.map((p) => Math.log10(p.mcap_usd as number));
  const yMult = liveM.map((p) => Math.log10((p.mcap_usd as number) / p.tvl_usd));
  const medMcap = median(yMcap);
  const medMult = median(yMult);
  const yOdds = snapshot.protocols.map((p) => (recordsToken(p) ? 1 : 0));

  const va = valueOof(snapshot, liveM, 0);
  const vb = valueOof(snapshot, liveM, 7);
  const yMean = yMcap.reduce((a, b) => a + b, 0) / yMcap.length;
  const r2 = 1 - va.pred.reduce((a, v, i) => a + (v - (yMcap[i] as number)) ** 2, 0) / yMcap.reduce((a, v) => a + (v - yMean) ** 2, 0);

  const oa = oddsOof(snapshot, 0);
  const ob = oddsOof(snapshot, 7);
  // Baseline: shrunk category x size peer launch rate alone, leave-one-out.
  const baseMaps = peerMaps(snapshot.as_of, snapshot.protocols, yOdds);
  const baselinePred = snapshot.protocols.map((p, i) =>
    peerValue(baseMaps, baseMaps.byCell, `${p.category ?? 'null'}|${bandOf(p.tvl_usd)}`, yOdds[i] as number, 5),
  );

  const qs = [0.05, 0.15, 0.3, 0.5, 0.7, 0.85, 0.95];
  const calib: ValueModel['calibration'] = qs.map((q) => ({ q, pred: quantile(va.pred, q), actual: quantile(yMcap, q) }));
  const probe: ValueModel = { betaMcap: [], betaMult: [], knn: { X: [], y: [], mean: [], sd: [] }, calibration: calib, residLow: 0, residHigh: 0 };
  const spreadBefore = quantile(va.pred, 0.95) - quantile(va.pred, 0.05);
  const spreadAfter = quantile(va.pred.map((v) => calibrate(probe, v)), 0.95) - quantile(va.pred.map((v) => calibrate(probe, v)), 0.05);

  const round3 = (v: number): number => Math.round(v * 1000) / 1000;
  return {
    odds_auc_seed_a: round3(auc(oa.pred, yOdds)),
    odds_auc_seed_b: round3(auc(ob.pred, yOdds)),
    odds_folds_seed_a: oa.folds,
    odds_folds_seed_b: ob.folds,
    odds_baseline_auc: round3(auc(baselinePred, yOdds)),
    odds_logistic_auc: round3(auc(oa.logistic, yOdds)),
    odds_forest_auc: round3(auc(oa.forest, yOdds)),
    odds_blend_weight_logistic: oddsWeight,
    value_auc_mcap_seed_a: round3(auc(va.pred, yMcap.map((v) => (v > medMcap ? 1 : 0)))),
    value_auc_mcap_seed_b: round3(auc(vb.pred, yMcap.map((v) => (v > medMcap ? 1 : 0)))),
    value_folds_seed_a: va.folds,
    value_folds_seed_b: vb.folds,
    value_baseline_tvl_auc: round3(auc(liveM.map((p) => Math.log10(p.tvl_usd)), yMcap.map((v) => (v > medMcap ? 1 : 0)))),
    value_auc_multiple: round3(auc(va.pred.map((v, i) => v - Math.log10((liveM[i] as SnapshotProtocol).tvl_usd)), yMult.map((v) => (v > medMult ? 1 : 0)))),
    value_r2: round3(r2),
    value_median_error_factor: Math.round(Math.pow(10, median(va.pred.map((v, i) => Math.abs(v - (yMcap[i] as number))))) * 100) / 100,
    value_spearman: round3(spearman(va.pred, yMcap)),
    value_train_rows: liveM.length,
    odds_train_rows: snapshot.protocols.length,
    calibration_spread_before: Math.round(spreadBefore * 1000) / 1000,
    calibration_spread_after: Math.round(spreadAfter * 1000) / 1000,
  };
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const liveM = snapshot.protocols.filter((p) => (p.mcap_usd ?? 0) > 0);
  const valueModel = fitValueModel(snapshot, liveM);
  const yMcap = liveM.map((p) => Math.log10(p.mcap_usd as number));
  const yMult = liveM.map((p) => Math.log10((p.mcap_usd as number) / p.tvl_usd));
  const mapsMcap = peerMaps(snapshot.as_of, liveM, yMcap);
  const mapsMult = peerMaps(snapshot.as_of, liveM, yMult);

  const yOdds = snapshot.protocols.map((p) => (recordsToken(p) ? 1 : 0));
  const oddsMaps = peerMaps(snapshot.as_of, snapshot.protocols, yOdds);
  const Xodds = features(snapshot.as_of, snapshot.protocols, oddsMaps, yOdds);
  const oddsBeta = logisticFit(Xodds, yOdds, ODDS_LAMBDA);
  const oddsForest = forestFit(Xodds, yOdds, FOREST_TREES, 4242);
  // Blend weight chosen on seed-0 out-of-fold predictions.
  const oof0 = oddsOof(snapshot, 0);
  let weightLogistic = 0.5;
  let bestAuc = -1;
  for (const w of [0.35, 0.5, 0.65, 0.8, 1]) {
    const blended = oof0.logistic.map((v, i) => w * v + (1 - w) * (oof0.forest[i] as number));
    const a = auc(blended, yOdds);
    if (a > bestAuc) {
      bestAuc = a;
      weightLogistic = w;
    }
  }
  const oddsModel: OddsModel = { beta: oddsBeta, forest: oddsForest, weightLogistic };

  const watchlist = new Set(snapshot.watchlist);
  const excludedCounts = new Map<string, number>();
  const candidates: SnapshotProtocol[] = [];
  for (const p of snapshot.protocols) {
    const reason = exclusionReason(p);
    if (reason === null) candidates.push(p);
    else if (isPreToken(p)) excludedCounts.set(reason, (excludedCounts.get(reason) ?? 0) + 1);
  }

  const globalMedianMultiple = median(liveM.map((p) => (p.mcap_usd as number) / p.tvl_usd));
  const scored = candidates.map((p) => {
    const xvMcap = features(snapshot.as_of, [p], mapsMcap)[0] as number[];
    const xvMult = features(snapshot.as_of, [p], mapsMult)[0] as number[];
    const fromMcap = dot(xvMcap, valueModel.betaMcap);
    const fromMult = dot(xvMult, valueModel.betaMult) + Math.log10(p.tvl_usd);
    const fromKnn = knnPredict(valueModel.knn, xvMult, 12) + Math.log10(p.tvl_usd);
    const rawLog = VALUE_W_MCAP * fromMcap + VALUE_W_MULT * fromMult + VALUE_W_KNN * fromKnn;
    const calLog = calibrate(valueModel, rawLog);
    const conditional = Math.pow(10, calLog);
    const conditionalLow = Math.pow(10, calLog + valueModel.residLow);
    const conditionalHigh = Math.pow(10, calLog + valueModel.residHigh);
    const xo = features(snapshot.as_of, [p], oddsMaps)[0] as number[];
    const { odds, logistic, forest } = oddsPredict(oddsModel, xo);
    const expected = conditional * odds;
    return { p, conditional, conditionalLow, conditionalHigh, odds, logistic, forest, expected };
  });
  scored.sort((a, b) => b.expected - a.expected || b.conditional - a.conditional || (a.p.slug < b.p.slug ? -1 : 1));

  const board: BoardRow[] = scored.map((s, i) => {
    const econ = farmEconomics(s.p, s.expected, s.odds);
    const implied = Math.max(1, Math.round(s.expected));
    const catPeers = liveM.filter((p) => p.category === s.p.category);
    const catMedianMultiple = catPeers.length
      ? median(catPeers.map((p) => (p.mcap_usd as number) / p.tvl_usd))
      : globalMedianMultiple;
    const peerCategoryMultiple = Math.pow(
      10,
      (catPeers.length * Math.log10(catMedianMultiple) + 3 * Math.log10(globalMedianMultiple)) / (catPeers.length + 3),
    );
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      listed_at: s.p.listed_at,
      age_days: ageDays(snapshot.as_of, s.p.listed_at),
      watchlist: watchlist.has(s.p.slug),
      implied_value_usd: implied,
      conditional_value_usd: Math.round(s.conditional),
      conditional_low_usd: Math.round(s.conditionalLow),
      conditional_high_usd: Math.round(s.conditionalHigh),
      launch_odds: Math.round(s.odds * 1000) / 1000,
      odds_logistic: Math.round(s.logistic * 1000) / 1000,
      odds_forest: Math.round(s.forest * 1000) / 1000,
      value_multiple: Math.round((s.conditional / s.p.tvl_usd) * 1000) / 1000,
      peer_category_multiple: Math.round(peerCategoryMultiple * 1000) / 1000,
      peer_launch_rate: Math.round(peerValue(oddsMaps, oddsMaps.byCell, `${s.p.category ?? 'null'}|${bandOf(s.p.tvl_usd)}`, undefined, 5) * 1000) / 1000,
      size_band: BAND_LABELS[bandOf(s.p.tvl_usd)] as string,
      farm: econ,
      farm_steps: farmSteps(snapshot.as_of, s.p, econ, s.expected, s.odds, peerCategoryMultiple),
    };
  });

  const sizeCurve = BAND_LABELS.map((label, band) => {
    const rows = liveM.filter((p) => bandOf(p.tvl_usd) === band);
    return {
      band: label,
      live_rows: rows.length,
      median_multiple: rows.length ? Math.round(median(rows.map((p) => (p.mcap_usd as number) / p.tvl_usd)) * 1000) / 1000 : 0,
      median_mcap_usd: rows.length ? Math.round(median(rows.map((p) => p.mcap_usd as number))) : 0,
    };
  });

  const catMap = new Map<string, SnapshotProtocol[]>();
  for (const p of snapshot.protocols) {
    const k = p.category ?? 'Uncategorised';
    const arr = catMap.get(k) ?? [];
    arr.push(p);
    catMap.set(k, arr);
  }
  const categoryPeers = [...catMap.entries()]
    .map(([category, rows]) => {
      const withMcap = rows.filter((p) => (p.mcap_usd ?? 0) > 0);
      return {
        category,
        live_rows: withMcap.length,
        median_multiple: withMcap.length ? Math.round(median(withMcap.map((p) => (p.mcap_usd as number) / p.tvl_usd)) * 1000) / 1000 : 0,
        launch_rate: Math.round((rows.filter(recordsToken).length / rows.length) * 1000) / 1000,
      };
    })
    .filter((c) => c.live_rows >= 3)
    .sort((a, b) => b.median_multiple - a.median_multiple)
    .slice(0, 12);

  const oddsDrivers = oddsBeta
    .map((coefficient, i) => ({ feature: FEATURE_NAMES[i] ?? `feature ${i}`, coefficient: Math.round(coefficient * 1000) / 1000 }))
    .filter((d) => d.feature !== 'intercept')
    .sort((a, b) => Math.abs(b.coefficient) - Math.abs(a.coefficient))
    .slice(0, 10);

  const live = snapshot.protocols
    .filter(recordsToken)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, 24)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      multiple: p.mcap_usd ? Math.round((p.mcap_usd / p.tvl_usd) * 1000) / 1000 : null,
      change_7d: p.change_7d,
    }));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    validation: crossValidate(snapshot, weightLogistic),
    integrity: {
      counted: snapshot.protocols.length,
      live: snapshot.protocols.filter(recordsToken).length,
      pre_token: snapshot.protocols.filter(isPreToken).length,
      ranked: board.length,
      watchlist_total: snapshot.watchlist.length,
      watchlist_covered: board.filter((r) => r.watchlist).length,
      excluded: [...excludedCounts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    },
    farm_scenario: FARM,
    size_curve: sizeCurve,
    category_peers: categoryPeers,
    odds_drivers: oddsDrivers,
    calibration: valueModel.calibration.map((c) => ({
      quantile: c.q,
      predicted_usd: Math.round(Math.pow(10, c.pred)),
      actual_usd: Math.round(Math.pow(10, c.actual)),
    })),
    rows: board,
    live,
  };
  return { board, radar };
}

/** The gate's board rules, checked locally so a bad board fails here, not at grading. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `board holds ${board.length} rows, outside 100 to 4000`;
  const slugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  const ranks = new Set<number>();
  let prev = Number.POSITIVE_INFINITY;
  let allSame = true;
  const first = board[0]?.implied_value_usd;
  for (const row of board) {
    if (!slugs.has(row.slug)) return `slug ${row.slug} is not in the snapshot`;
    if (seen.has(row.slug)) return `slug ${row.slug} appears twice`;
    seen.add(row.slug);
    if (!row.name) return `row ${row.slug} has no name`;
    if (!Number.isInteger(row.rank) || row.rank < 1 || ranks.has(row.rank)) return `rank ${row.rank} is not a unique positive whole number`;
    ranks.add(row.rank);
    if (!Number.isInteger(row.implied_value_usd) || row.implied_value_usd < 1 || row.implied_value_usd > 100_000_000_000_000) {
      return `implied value for ${row.slug} is outside the gate's range`;
    }
    if (row.implied_value_usd > prev) return `implied value rises at rank ${row.rank}`;
    if (row.implied_value_usd !== first) allSame = false;
    prev = row.implied_value_usd;
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) return `${row.slug} has ${row.farm_steps.length} farm steps`;
    for (const step of row.farm_steps) {
      const t = step.trim();
      if (t.length < 20 || t.length > 600) return `a farm step for ${row.slug} is ${t.length} characters`;
    }
  }
  for (let r = 1; r <= board.length; r++) if (!ranks.has(r)) return `rank ${r} is missing`;
  if (allSame) return 'every implied value is the same';
  for (const slug of snapshot.watchlist) if (!seen.has(slug)) return `watchlist slug ${slug} is not on the board`;
  return null;
}

/** The dashboard's data file: one assignment, no network, byte-stable across runs. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR = ${JSON.stringify(radar)};\n`;
}
