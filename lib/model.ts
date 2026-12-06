// Token launch radar model.
//
// One sealed DefiLlama snapshot in, one ranked board out. Every protocol in the
// snapshot is counted; protocols that already record a token are set aside as
// the live market, and pre-token protocols that are wrapped, staked, bridged
// or exchange products are excluded with a stated reason. The rest are ranked.
//
// Two fitted models drive the ranking, both trained only on snapshot figures:
//
//   Conditional value  a Huber-robust ridge regression of log10(market cap) on
//                      a log-TVL size curve (hinges), seven-day growth, age,
//                      chain reach and category-group effects, fitted on the
//                      live protocols that report a market cap. It answers:
//                      if this protocol's token traded today, what would the
//                      market pay for it?
//   Launch odds        a ridge logistic regression for "records a token" on
//                      the same size, growth and age terms plus shrunk peer
//                      launch rates (category, size band, age band, and
//                      category-by-size cells). It answers: how often do
//                      peers like this one already have a token?
//
// The board ranks by expected value = conditional value x launch odds, and
// that product is the row's implied_value_usd. Both models are validated
// inside this program with two independent deterministic 5-fold
// cross-validations; the dashboard prints the held-out numbers the run
// actually measured, so the page and the code cannot drift apart.
//
// Farm economics use one stated standard scenario (a $1,000 position, twelve
// weeks, two short sessions a week) so protocols compare like with like.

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
// Small deterministic linear algebra (no dependencies, fixed iteration caps).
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
// Features and peer statistics.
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

interface PeerStats {
  global: number;
  byCategory: Map<string, number[]>;
  byBand: Map<number, number[]>;
  byAge: Map<number, number[]>;
  byCell: Map<string, number[]>;
}

function peerStats(asOf: string, rows: SnapshotProtocol[], values: number[]): PeerStats {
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
  return {
    global,
    byCategory: fill((p) => p.category ?? 'null'),
    byBand: fill((p) => bandOf(p.tvl_usd)),
    byAge: fill((p) => ageBandOf(asOf, p)),
    byCell: fill((p) => `${p.category ?? 'null'}|${bandOf(p.tvl_usd)}`),
  };
}

/** Shrunk peer mean; leave-one-out when scoring a training row so a protocol never grades itself. */
function peerValue<K>(
  stats: PeerStats,
  map: Map<K, number[]>,
  key: K,
  selfValue: number | undefined,
  shrink: number,
): number {
  const arr = map.get(key);
  if (!arr || arr.length === 0) return stats.global;
  let sum = arr.reduce((a, b) => a + b, 0);
  let n = arr.length;
  if (selfValue !== undefined && n > 1) {
    sum -= selfValue;
    n -= 1;
  }
  return (sum + shrink * stats.global) / (n + shrink);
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

function valueFeatures(asOf: string, rows: SnapshotProtocol[], stats: PeerStats, loo?: number[]): number[][] {
  return rows.map((p, i) => {
    const self = loo ? loo[i] : undefined;
    const x = [1, ...baseFeatures(asOf, p)];
    for (const [g] of GROUPS) x.push(groupOf(p.category) === g ? 1 : 0);
    x.push(peerValue(stats, stats.byCategory, p.category ?? 'null', self, 8));
    x.push(peerValue(stats, stats.byBand, bandOf(p.tvl_usd), self, 8));
    return x;
  });
}

function oddsFeatures(asOf: string, rows: SnapshotProtocol[], stats: PeerStats, loo?: number[]): number[][] {
  return rows.map((p, i) => {
    const self = loo ? loo[i] : undefined;
    return [
      1,
      ...baseFeatures(asOf, p),
      peerValue(stats, stats.byCategory, p.category ?? 'null', self, 8),
      peerValue(stats, stats.byBand, bandOf(p.tvl_usd), self, 8),
      peerValue(stats, stats.byAge, ageBandOf(asOf, p), self, 8),
      peerValue(stats, stats.byCell, `${p.category ?? 'null'}|${bandOf(p.tvl_usd)}`, self, 5),
    ];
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
// Farm economics: one stated standard scenario for every protocol.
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
}

export function farmEconomics(p: SnapshotProtocol, expectedValue: number, odds: number): FarmEconomics {
  const { chain, gas } = cheapestChain(p);
  const hours = (FARM.setup_minutes + FARM.weeks * FARM.sessions_per_week * FARM.minutes_per_session) / 60;
  const gasUsd = FARM.transactions * gas;
  const pool = expectedValue * FARM.community_share;
  const run = (position: number): { gross: number; netPerHour: number } => {
    const capitalShare = position / (p.tvl_usd + position);
    // Activity rewards scale with the square root of position: a larger
    // farmer generates more volume and points, with diminishing returns.
    const activityShare = Math.sqrt(position / FARM.position_usd) / FARM.active_farmers;
    const gross = pool * (FARM.capital_weight * capitalShare + FARM.activity_weight * activityShare) * FARM.consistency;
    return { gross, netPerHour: (gross - gasUsd) / hours };
  };
  const std = run(FARM.position_usd);
  const large = run(FARM.large_position_usd);
  let verdict =
    std.netPerHour >= 15 ? 'Farm hard' : std.netPerHour >= 5 ? 'Farm' : std.netPerHour >= 1.5 ? 'Selective' : std.netPerHour >= 0 ? 'Watch' : 'Skip';
  if (odds < 0.18 && (verdict === 'Farm hard' || verdict === 'Farm')) verdict = 'Watch';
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
  };
}

const CATEGORY_ACTIONS: Record<string, string> = {
  Dexs: 'swap small amounts weekly and add liquidity to the deepest pools, then remove and re-add once so the account shows real trading history, not a single deposit',
  Lending: 'supply a stablecoin, borrow a small amount against it and repay on schedule, keeping health factor above 2 so the position survives a volatile week',
  Yield: 'deposit into the flagship vault, let it compound for the full twelve weeks, and make one small top-up and one partial withdrawal to record genuine use',
  Derivatives: 'open small, fully-collateralised positions, close them within the same session, and repeat weekly so volume builds without leaving leveraged exposure overnight',
  RWA: 'complete any identity checks the product requires, buy the smallest tokenised position available, and hold it while recording each distribution or redemption window',
  Curators: 'deposit into the curator-managed vaults with the longest track record, compare their allocations monthly, and move only when a vault changes strategy',
  Staking: 'stake a modest amount through the native flow, claim and restake rewards weekly, and keep the unstaking period in the calendar before adding more',
  Infra: 'use the core product end to end each week (create, transact, withdraw), join the official community channels, and keep screenshots of balances as your own record',
};

export function farmSteps(p: SnapshotProtocol, econ: FarmEconomics, expectedValue: number, odds: number): string[] {
  const group = groupOf(p.category);
  const action = CATEGORY_ACTIONS[group] ?? CATEGORY_ACTIONS.Infra;
  const tvlText = `$${Math.round(p.tvl_usd / 1e6)}M`;
  const steps = [
    `Verify ${p.name} only through its DefiLlama listing and the official app it links to; run one $10 test deposit and withdrawal first (about $${econ.gas_usd.toFixed(2)} of gas across the whole plan, 10 minutes) and stop if any domain or contract does not match.`,
    `Farm on ${econ.chain}, the cheapest chain the snapshot lists for it: fund a fresh wallet with $${FARM.position_usd} plus gas money, bridge once, and never grant unlimited token approvals (setup about 45 minutes).`,
    `Use the product for real: ${action} (two 15-minute sessions a week).`,
    `Keep the cadence for ${FARM.weeks} weeks (${econ.hours.toFixed(2)} hours total with setup): log balances, points and gas every Sunday, and favour consistency over one large burst, because retroactive programmes usually weight sustained activity.`,
    `Review monthly against this snapshot: pause or exit if TVL falls 30% below ${tvlText}, the seven-day change stays under -20%, or the model's expected value drops under $1M. The snapshot records no token for ${p.name} (launch odds ${(odds * 100).toFixed(0)}%, expected value $${Math.round(expectedValue / 1e6)}M), so treat any launch claim as unverified until official channels confirm it.`,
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
  launch_odds: number;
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
  value_auc_mcap_seed_a: number;
  value_auc_mcap_seed_b: number;
  value_auc_multiple: number;
  value_r2: number;
  value_median_error_factor: number;
  value_spearman: number;
  value_train_rows: number;
  odds_train_rows: number;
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
  rows: BoardRow[];
  live: { slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number | null; multiple: number | null; change_7d: number | null }[];
}

const VALUE_LAMBDA = 8;
const ODDS_LAMBDA = 0.5;
export const MODEL_VERSION = 'peer-curve-2';

function crossValidate(snapshot: Snapshot): Validation {
  const liveM = snapshot.protocols.filter((p) => (p.mcap_usd ?? 0) > 0);
  const yLogMcap = liveM.map((p) => Math.log10(p.mcap_usd as number));
  const yMult = liveM.map((p) => Math.log10((p.mcap_usd as number) / p.tvl_usd));
  const medMcap = median(yLogMcap);
  const medMult = median(yMult);
  const yOdds = snapshot.protocols.map((p) => (recordsToken(p) ? 1 : 0));

  const runValue = (seed: number): { aucMcap: number; aucMult: number; r2: number; medErr: number; spear: number } => {
    const oof = Array(liveM.length).fill(0);
    for (let f = 0; f < 5; f++) {
      const tr = liveM.map((p, i) => i).filter((i) => foldOf((liveM[i] as SnapshotProtocol).slug, seed) !== f);
      const te = liveM.map((p, i) => i).filter((i) => foldOf((liveM[i] as SnapshotProtocol).slug, seed) === f);
      const stats = peerStats(snapshot.as_of, tr.map((i) => liveM[i] as SnapshotProtocol), tr.map((i) => yLogMcap[i] as number));
      const beta = huberFit(
        valueFeatures(snapshot.as_of, tr.map((i) => liveM[i] as SnapshotProtocol), stats, tr.map((i) => yLogMcap[i] as number)),
        tr.map((i) => yLogMcap[i] as number),
        VALUE_LAMBDA,
      );
      const Xte = valueFeatures(snapshot.as_of, te.map((i) => liveM[i] as SnapshotProtocol), stats);
      te.forEach((idx, k) => {
        oof[idx] = dot(Xte[k] as number[], beta);
      });
    }
    const yMean = yLogMcap.reduce((a, b) => a + b, 0) / yLogMcap.length;
    const r2 = 1 - oof.reduce((a, v, i) => a + (v - (yLogMcap[i] as number)) ** 2, 0) / yLogMcap.reduce((a, v) => a + (v - yMean) ** 2, 0);
    return {
      aucMcap: auc(oof, yLogMcap.map((v) => (v > medMcap ? 1 : 0))),
      aucMult: auc(oof.map((v, i) => v - Math.log10((liveM[i] as SnapshotProtocol).tvl_usd)), yMult.map((v) => (v > medMult ? 1 : 0))),
      r2,
      medErr: Math.pow(10, median(oof.map((v, i) => Math.abs(v - (yLogMcap[i] as number))))),
      spear: spearman(oof, yLogMcap),
    };
  };

  const runOdds = (seed: number): number => {
    const oof = Array(snapshot.protocols.length).fill(0);
    for (let f = 0; f < 5; f++) {
      const tr = snapshot.protocols.map((p, i) => i).filter((i) => foldOf((snapshot.protocols[i] as SnapshotProtocol).slug, seed) !== f);
      const te = snapshot.protocols.map((p, i) => i).filter((i) => foldOf((snapshot.protocols[i] as SnapshotProtocol).slug, seed) === f);
      const stats = peerStats(snapshot.as_of, tr.map((i) => snapshot.protocols[i] as SnapshotProtocol), tr.map((i) => yOdds[i] as number));
      const beta = logisticFit(
        oddsFeatures(snapshot.as_of, tr.map((i) => snapshot.protocols[i] as SnapshotProtocol), stats, tr.map((i) => yOdds[i] as number)),
        tr.map((i) => yOdds[i] as number),
        ODDS_LAMBDA,
      );
      const Xte = oddsFeatures(snapshot.as_of, te.map((i) => snapshot.protocols[i] as SnapshotProtocol), stats);
      te.forEach((idx, k) => {
        oof[idx] = dot(Xte[k] as number[], beta);
      });
    }
    return auc(oof, yOdds);
  };

  const va = runValue(0);
  const vb = runValue(7);
  const round3 = (v: number): number => Math.round(v * 1000) / 1000;
  return {
    odds_auc_seed_a: round3(runOdds(0)),
    odds_auc_seed_b: round3(runOdds(7)),
    value_auc_mcap_seed_a: round3(va.aucMcap),
    value_auc_mcap_seed_b: round3(vb.aucMcap),
    value_auc_multiple: round3(va.aucMult),
    value_r2: round3(va.r2),
    value_median_error_factor: Math.round(va.medErr * 100) / 100,
    value_spearman: round3(va.spear),
    value_train_rows: liveM.length,
    odds_train_rows: snapshot.protocols.length,
  };
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const liveM = snapshot.protocols.filter((p) => (p.mcap_usd ?? 0) > 0);
  const yLogMcap = liveM.map((p) => Math.log10(p.mcap_usd as number));
  const valueStats = peerStats(snapshot.as_of, liveM, yLogMcap);
  const valueBeta = huberFit(
    valueFeatures(snapshot.as_of, liveM, valueStats, yLogMcap),
    yLogMcap,
    VALUE_LAMBDA,
  );

  const yOdds = snapshot.protocols.map((p) => (recordsToken(p) ? 1 : 0));
  const oddsStats = peerStats(snapshot.as_of, snapshot.protocols, yOdds);
  const oddsBeta = logisticFit(
    oddsFeatures(snapshot.as_of, snapshot.protocols, oddsStats, yOdds),
    yOdds,
    ODDS_LAMBDA,
  );

  const watchlist = new Set(snapshot.watchlist);
  const excludedCounts = new Map<string, number>();
  const candidates: SnapshotProtocol[] = [];
  for (const p of snapshot.protocols) {
    const reason = exclusionReason(p);
    if (reason === null) candidates.push(p);
    else if (isPreToken(p)) excludedCounts.set(reason, (excludedCounts.get(reason) ?? 0) + 1);
  }

  const scored = candidates.map((p) => {
    const xv = valueFeatures(snapshot.as_of, [p], valueStats)[0] as number[];
    const xo = oddsFeatures(snapshot.as_of, [p], oddsStats)[0] as number[];
    const conditional = Math.pow(10, dot(xv, valueBeta));
    const odds = 1 / (1 + Math.exp(-dot(xo, oddsBeta)));
    const expected = conditional * odds;
    return { p, conditional, odds, expected };
  });
  scored.sort((a, b) => b.expected - a.expected || b.conditional - a.conditional || (a.p.slug < b.p.slug ? -1 : 1));

  const board: BoardRow[] = scored.map((s, i) => {
    const econ = farmEconomics(s.p, s.expected, s.odds);
    const implied = Math.max(1, Math.round(s.expected));
    // Category peer multiple: the live market's median mcap/TVL in this
    // protocol's category, shrunk toward the global median when the
    // category has few priced peers.
    const catPeers = liveM.filter((p) => p.category === s.p.category);
    const globalMedianMultiple = median(liveM.map((p) => (p.mcap_usd as number) / p.tvl_usd));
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
      launch_odds: Math.round(s.odds * 1000) / 1000,
      value_multiple: Math.round((s.conditional / s.p.tvl_usd) * 1000) / 1000,
      peer_category_multiple: Math.round(peerCategoryMultiple * 1000) / 1000,
      peer_launch_rate: Math.round(peerValue(oddsStats, oddsStats.byCell, `${s.p.category ?? 'null'}|${bandOf(s.p.tvl_usd)}`, undefined, 5) * 1000) / 1000,
      size_band: BAND_LABELS[bandOf(s.p.tvl_usd)] as string,
      farm: econ,
      farm_steps: farmSteps(s.p, econ, s.expected, s.odds),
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

  const driverNames = [
    'intercept', 'log TVL', 'size hinge $10M', 'size hinge $316M', 'size hinge $3.2B',
    '7d growth', 'log age', 'age hinge', 'age unknown', 'chain reach', 'on Ethereum', 'on Solana',
    'peer category launch rate', 'peer size-band launch rate', 'peer age-band launch rate', 'peer category x size launch rate',
  ];
  const oddsDrivers = oddsBeta
    .map((coefficient, i) => ({ feature: driverNames[i] ?? `feature ${i}`, coefficient: Math.round(coefficient * 1000) / 1000 }))
    .filter((d) => d.feature !== 'intercept')
    .sort((a, b) => Math.abs(b.coefficient) - Math.abs(a.coefficient))
    .slice(0, 8);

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
    validation: crossValidate(snapshot),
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
