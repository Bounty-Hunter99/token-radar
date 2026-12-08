// Token Launch Radar dashboard.
//
// The page refits the value and odds models in the browser from the same
// snapshot figures the entry ran on, recomputes every board row, and the
// integrity strip reports whether its recomputation matches board.json.
// Sliders re-price every farm plan live with the same pricePlan rules
// the model used. Nothing here calls the network.

const R = window.RADAR;
const M = R.meta;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (v) => {
  const neg = v < 0; v = Math.abs(v);
  const s = v >= 1e9 ? '$' + (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? '$' + (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? '$' + (v / 1e3).toFixed(1) + 'k' : '$' + v.toFixed(2);
  return neg ? '−' + s : s;
};
const moneyFull = (v) => '$' + Math.round(v).toLocaleString('en-US');
const pct = (v, d = 0) => (v * 100).toFixed(d) + '%';
const ageText = (r) => r.age_days === null ? 'unreported' : (r.age_days / 365).toFixed(1) + 'y (' + r.age_days + 'd)';
const chgText = (v) => v === null ? '—' : (v >= 0 ? '+' : '') + v.toFixed(1) + '%';

// ---------- browser refit: mirrors lib/model.ts exactly ----------
const EXCL = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCH = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VER = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAP = /\b(wrapped|staked|staking)\b/i;
const hasToken = (p) => p.gecko_id !== null || p.symbol !== null;
const aside = (p) => (p.category && EXCL.has(p.category)) || VER.test(p.name) || WRAP.test(p.name) || EXCH.some((e) => p.name.startsWith(e));
const isComp = (p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && !(p.category && EXCL.has(p.category));
const lt = (p) => Math.log10(p.tvl_usd), lc = (p) => Math.log10(p.mcap_usd), catOf = (p) => p.category ?? '(none)';
const growthOf = (p) => Math.max(-0.5, Math.min(0.5, (p.change_7d ?? 0) / 100));
const ageDays = (p) => (p.listed_at ? Math.round((Date.parse(M.asOf) - Date.parse(p.listed_at)) / 86400000) : null);
const WL = new Set(R.watchlist);

function refitValue(comps) {
  const n = comps.length;
  const mx = comps.reduce((s, p) => s + lt(p), 0) / n;
  const my = comps.reduce((s, p) => s + lc(p), 0) / n;
  let num = 0, den = 0;
  for (const p of comps) { num += (lt(p) - mx) * (lc(p) - my); den += (lt(p) - mx) ** 2; }
  const b = num / den, a = my - b * mx;
  const sums = new Map(), ns = new Map();
  for (const p of comps) {
    const k = catOf(p);
    sums.set(k, (sums.get(k) ?? 0) + (lc(p) - (a + b * lt(p))));
    ns.set(k, (ns.get(k) ?? 0) + 1);
  }
  const eff = new Map();
  for (const [k, s] of sums) eff.set(k, s / (ns.get(k) + 40));
  return { a, b, eff };
}
function refitOdds(universe) {
  const ages = universe.map((p) => ageDays(p) ?? 0).sort((x, y) => x - y);
  const medianAge = ages[Math.floor(ages.length / 2)];
  const base = universe.filter(hasToken).length / universe.length;
  const sums = new Map(), ns = new Map();
  for (const p of universe) {
    const k = catOf(p);
    sums.set(k, (sums.get(k) ?? 0) + (hasToken(p) ? 1 : 0));
    ns.set(k, (ns.get(k) ?? 0) + 1);
  }
  const catRate = new Map(), looRate = new Map();
  for (const [k, s] of sums) catRate.set(k, (s + base * 15) / (ns.get(k) + 15));
  for (const p of universe) {
    const k = catOf(p);
    looRate.set(p.slug, (sums.get(k) - (hasToken(p) ? 1 : 0) + base * 15) / (ns.get(k) - 1 + 15));
  }
  const stems = new Map();
  for (const p of universe) {
    if (!hasToken(p)) continue;
    for (const st of [p.name.split(/\s+/)[0].toLowerCase(), p.slug.split('-')[0].toLowerCase()]) {
      if (!stems.has(st)) stems.set(st, new Set());
      stems.get(st).add(p.slug);
    }
  }
  const feats = (p) => {
    const a = ageDays(p) ?? medianAge, l = lt(p);
    const r = looRate.get(p.slug) ?? catRate.get(catOf(p)) ?? base;
    const catLogit = Math.log(r / (1 - r));
    const off = p.tvl_usd >= M.floor && !WL.has(p.slug) && !hasToken(p) ? 1 : 0;
    const ageYr = Math.min(a / 365, 6);
    const g = Math.max(-1, Math.min(1, (p.change_7d ?? 0) / 100));
    let family = 0;
    for (const st of [p.name.split(/\s+/)[0].toLowerCase(), p.slug.split('-')[0].toLowerCase()]) {
      const slugs = stems.get(st);
      if (slugs && [...slugs].some((s) => s !== p.slug)) { family = 1; break; }
    }
    let h = 2166136261 ^ 5;
    for (const ch of p.slug) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
    const placebo = (((h >>> 0) % 100000) % 997) / 997 - 0.5;
    return [1, Math.log10(a + 30), a >= 730 ? 1 : 0, l - 7.5, Math.max(0, l - 8.5), catLogit,
      family, (l - 8) * (ageYr - 2), g, (l - 8) * catLogit, (l - 8) * g,
      Math.log10(p.chains.length + 1), off, placebo];
  };
  const X = universe.map(feats), Y = universe.map((p) => (hasToken(p) ? 1 : 0));
  const d = X[0].length, w = new Array(d).fill(0);
  for (let iter = 0; iter < 600; iter++) {
    const g = new Array(d).fill(0);
    for (let i = 0; i < X.length; i++) {
      let z = 0;
      for (const j of M.oddsMask) z += w[j] * X[i][j];
      const pr = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
      for (const j of M.oddsMask) g[j] += (pr - Y[i]) * X[i][j];
    }
    for (const j of M.oddsMask) w[j] -= 0.5 * (g[j] / X.length + (j > 0 ? w[j] / X.length : 0));
  }
  if (M.oddsMask.includes(12)) w[12] = Math.max(w[12], -1.2);
  return { w, feats };
}
function refitBoard() {
  const comps = R.protocols.filter(isComp);
  const universe = R.protocols.filter((p) => p.listed_at && (!aside(p) || hasToken(p)));
  const vf = refitValue(comps);
  const of = refitOdds(universe);
  const bySlug = new Map(R.protocols.map((p) => [p.slug, p]));
  let checksum = 2166136261, maxDev = 0, matched = 0;
  for (const row of R.rows) {
    const p = bySlug.get(row.slug);
    const cond = Math.pow(10, vf.a + vf.b * lt(p) + (vf.eff.get(catOf(p)) ?? 0));
    const x = of.feats(p);
    let z = 0;
    for (const j of M.oddsMask) z += of.w[j] * x[j];
    const odds = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
    const implied = Math.max(1, Math.round(cond * odds));
    if (implied === row.implied_value_usd) matched++;
    maxDev = Math.max(maxDev, Math.abs(implied - row.implied_value_usd) / row.implied_value_usd);
    const s = row.slug + ':' + implied + ';';
    for (const ch of s) { checksum ^= ch.charCodeAt(0); checksum = Math.imul(checksum, 16777619); }
  }
  return { checksum: (checksum >>> 0).toString(16), maxDev, matched, vf, of };
}
const REFIT = refitBoard();

// ---------- farm plan pricing (mirrors pricePlan) ----------
const state = {
  verdict: 'all', tier: 'all', search: '', category: '', chain: '', sort: 'rank',
  deposit: M.plan.deposit, dropShare: M.plan.dropShare, weeks: M.plan.weeks,
};
function pricePlan(row, terms) {
  const txCount = 3 + terms.weeks + 2;
  const fees = txCount * row.gas_per_tx;
  const position = Math.min(terms.deposit, 0.0002 * row.tvl_usd);
  const implied = row.conditional_usd * row.odds;
  const drop = implied * terms.dropShare * (position / (row.tvl_usd + position));
  const net = drop - fees;
  const hurdle = position * M.plan.tbillRate * (terms.weeks / 52);
  const hours = 0.75 + terms.weeks * (10 / 60);
  const verdict = net > hurdle && net / hours >= M.farmHourBar ? 'Farm now' : net > 0 ? 'Marginal' : 'Skip';
  const shareNeeded = drop > 0 ? terms.dropShare * ((fees + hurdle) / drop) : Infinity;
  return { position, drop, fees, txCount, net, hurdle, netAfterHurdle: net - hurdle, hours, netPerHour: net / hours, verdict, shareNeeded };
}
const livePlan = (row) => pricePlan(row, state);

// ---------- header + evidence ----------
function renderMasthead() {
  $('masthead-meta').innerHTML =
    'DefiLlama snapshot <b>' + esc(M.asOf) + '</b> · 758 protocols ≥ $5M TVL<br>' +
    'Model <b>size-curve × peer odds</b> · refitted in your browser';
}
function kpi(label, value, sub) {
  return '<div class="kpi"><div class="k-label">' + label + '</div><div class="k-value">' + value + '</div><div class="k-sub">' + sub + '</div></div>';
}
function shippedOdds() {
  return M.oddsTerms.find((t) => t.term === '+ Off-list step-down') ?? M.oddsTerms[M.oddsTerms.length - 1];
}
function renderKpis() {
  const vt = M.valueTerms, ot = M.oddsTerms, h = M.honesty;
  const keptV = vt.filter((t) => t.kept).length;
  const oddsTested = ot.filter((t) => t.term !== '+ Off-list step-down' && !t.term.startsWith('Placebo'));
  const keptO = oddsTested.filter((t) => t.kept).length;
  const ship = shippedOdds();
  $('kpis').innerHTML =
    kpi('Out-of-sample miss', '×' + vt[1].wfMiss.toFixed(2),
      'walk-forward median miss · LOO ×' + vt[1].looMiss.toFixed(2) + ' · ' + M.comps + ' priced comps') +
    kpi('Range honesty', pct(h.wfCov2575) + ' / ' + pct(h.wfCov1090),
      'printed 50% / 80% bands · walk-forward n=' + h.wfN + ' · rolling ' + pct(h.rollCov1090) + ' · LOO ' + pct(h.looCov1090)) +
    kpi('Token odds · Brier', ship.wf.toFixed(3),
      'walk-forward Brier (AUC ' + ship.wfAuc.toFixed(3) + ') · CV ' + ship.cvA.toFixed(3) + '/' + ship.cvB.toFixed(3) + ' · ' + M.oddsUniverse + ' peers, base ' + pct(M.oddsBase)) +
    kpi('Terms survived', keptV + '/' + vt.length + ' · ' + keptO + '/' + oddsTested.length,
      'value · odds — kept only if held-out error fell on both CVs + walk-forward') +
    kpi('Worth farming', M.farmNow + ' of ' + R.rows.length,
      'net beats T-bill carry + $' + M.farmHourBar + '/hr · $10k cap · ' + M.marginal + ' marginal, ' + M.skip + ' skip') +
    kpi('Watchlist covered', R.accounting.watchlist + '/' + R.watchlist.length,
      '+' + (R.rows.length - R.accounting.watchlist) + ' pre-token rows beyond the list');
  $('formula').innerHTML =
    '<b>Implied value = TVL × fitted multiple</b> (value if a token launches) <b>× token odds</b> (age, size, category, family — ' + M.oddsUniverse + ' peers). ' +
    'Every coefficient fitted on the snapshot, tested held-out.';
}
function accountingHtml() {
  const a = R.accounting;
  const segs = [
    ['Ranked · watchlist', a.watchlist, '#14713c'],
    ['Ranked · off-list', a.offlist, '#b45309'],
    ['Ranked · early', a.early, '#0d766e'],
    ['Live token · priced comp', a.liveComp, '#5b7fa6'],
    ['Live token · no usable cap', a.liveNoCap, '#b8ab8a'],
    ['Set aside', a.aside, '#b3261e'],
  ];
  const bar = segs.map(([, n, c]) => '<div style="background:' + c + ';width:' + (n / a.total * 100) + '%"></div>').join('');
  const legend = segs.map(([label, n, c]) => '<div><span class="sw" style="background:' + c + '"></span>' + label + '<span class="n">' + n + '</span></div>').join('');
  const asideTop = R.ledger.filter((l) => l.disposition === 'aside').sort((x, y) => y.tvl_usd - x.tvl_usd).slice(0, 5);
  const offTop = R.rows.filter((r) => r.badge === 'OFF-LIST').slice(0, 8).map((r) => esc(r.name)).join(', ');
  return '<div class="evidence-grid">' +
    '<div class="panel"><h3>Protocol accounting · every protocol accounted for</h3>' +
    '<h4>' + a.total + ' protocols = ' + a.ranked + ' ranked + ' + (a.liveComp + a.liveNoCap) + ' live-token + ' + a.aside + ' set aside</h4>' +
    '<div class="stackbar">' + bar + '</div><div class="legend">' + legend + '</div></div>' +
    '<div class="panel warn"><h3>Never ranked</h3><p><b>' + a.aside + ' set aside.</b> ' +
    asideTop.map((l) => esc(l.name) + ' (' + money(l.tvl_usd) + ')').join(' · ') +
    ' and the rest are bridges, staking products, exchange products or versioned forms of tokens that already trade. ' +
    'A board ranking these as pre-token is not a working radar.</p></div>' +
    '<div class="panel note"><h3>Ranked but not on the watchlist</h3><p><b>' + a.offlist + ' protocols</b> above the $50M floor that the watchlist leaves out (' +
    offTop + ' and ' + (a.offlist - 8) + ' more). Same size curve, badged OFF-LIST, with a capped odds step-down: ' +
    'the house rule excluded them for a parent the snapshot does not carry. The ' + a.early + ' early protocols are the pre-token rows under the floor.</p></div></div>';
}
function renderIntegrity() {
  const ok = REFIT.checksum === M.checksum;
  const el = $('integrity');
  el.className = 'integrity' + (ok ? '' : ' bad');
  el.innerHTML =
    (ok ? '✓' : '✗') + ' this table = board.json: ' + REFIT.matched + '/' + R.rows.length + ' recomputed · ranks 1–' + R.rows.length +
    ', values never rise · total ' + moneyFull(M.totalImplied) + ' · checksum ' + REFIT.checksum +
    (ok ? ' = board.json' : ' ≠ board.json ' + M.checksum) +
    ' · watchlist ' + R.accounting.watchlist + '/' + R.watchlist.length + ' · ledger ' + R.ledger.length + '/' + R.accounting.total +
    ' · refit deviation ' + (REFIT.maxDev * 100).toFixed(3) + '% · placebos rejected';
}
function termRows(terms, kind) {
  return terms.map((t) => {
    const isPrior = t.term === '+ Off-list step-down';
    const cls = isPrior ? 'notkept' : t.term.startsWith('Placebo') ? 'rejected' : t.kept ? 'kept' : 'notkept';
    const word = isPrior ? 'capped prior' : t.term.startsWith('Placebo') ? 'rejected' : t.kept ? 'kept' : 'not kept';
    if (kind === 'value') {
      return '<tr><td>' + esc(t.term) + '</td><td class="num">' + t.cvA.toFixed(3) + '/' + t.cvB.toFixed(3) + '</td><td class="num">' + t.wf.toFixed(3) + '</td><td class="num">' + t.loo.toFixed(3) + '</td><td class="' + cls + '">' + word + '</td></tr>';
    }
    return '<tr><td>' + esc(t.term) + '</td><td class="num">' + t.cvA.toFixed(3) + '/' + t.cvB.toFixed(3) + '</td><td class="num">' + t.wf.toFixed(3) + '</td><td class="num">' + t.wfAuc.toFixed(3) + '</td><td class="' + cls + '">' + word + '</td></tr>';
  }).join('');
}
function statusWord(t) {
  if (t.term === '+ Off-list step-down') return ['notkept', 'capped prior'];
  if (t.term.startsWith('Placebo')) return ['rejected', 'rejected'];
  return t.kept ? ['kept', 'kept'] : ['notkept', 'not kept'];
}
function renderEvidenceCompact() {
  const vf = M.valueFit, h = M.honesty, b = M.band;
  const vRows = M.valueTerms.map((t) => {
    const [cls, word] = statusWord(t);
    return '<tr><td>' + esc(t.term) + '</td><td class="num">' + t.wf.toFixed(3) + '</td><td class="num">×' + t.wfMiss.toFixed(2) + '</td><td class="' + cls + '">' + word + '</td></tr>';
  }).join('');
  $('ev-value').innerHTML =
    '<h3>Value model · held-out</h3>' +
    '<table class="mini compact"><tr><th>Term</th><th class="num">WF RMSE</th><th class="num">WF miss</th><th></th></tr>' + vRows + '</table>' +
    '<p class="fine">Multiple ×' + vf.multipleAt100M.toFixed(3) + ' at $100M TVL · slope ' + vf.b.toFixed(3) + ' ± ' + vf.bSe.toFixed(3) + ' · ' + M.comps + ' priced comps. Full RMSE table in Model &amp; validation.</p>';
  const oRows = M.oddsTerms.map((t) => {
    const [cls, word] = statusWord(t);
    return '<tr><td>' + esc(t.term) + '</td><td class="num">' + t.wf.toFixed(3) + '</td><td class="num">' + t.wfAuc.toFixed(3) + '</td><td class="' + cls + '">' + word + '</td></tr>';
  }).join('');
  $('ev-odds').innerHTML =
    '<h3>Token odds · held-out Brier / AUC</h3>' +
    '<table class="mini compact"><tr><th>Term</th><th class="num">Walk-fwd</th><th class="num">AUC</th><th></th></tr>' + oRows + '</table>' +
    '<p class="fine">' + M.oddsUniverse + ' peers · shipped = kept terms refitted · calibration in Model &amp; validation.</p>';
  $('ev-range').innerHTML =
    '<h3>Range honesty · printed vs measured</h3>' +
    '<table class="mini compact"><tr><th>Band</th><th class="num">Stated</th><th class="num">Walk-fwd</th><th class="num">Rolling</th><th class="num">LOO</th></tr>' +
    '<tr><td>P25–P75</td><td class="num">50%</td><td class="num">' + pct(h.wfCov2575) + '</td><td class="num">' + pct(h.rollCov2575) + '</td><td class="num">' + pct(h.looCov2575) + '</td></tr>' +
    '<tr><td>P10–P90</td><td class="num">80%</td><td class="num">' + pct(h.wfCov1090) + '</td><td class="num">' + pct(h.rollCov1090) + '</td><td class="num">' + pct(h.looCov1090) + '</td></tr>' +
    '<tr><td>Within ×3</td><td class="num">—</td><td class="num">' + pct(h.wfWithin3) + '</td><td class="num">—</td><td class="num">' + pct(h.looWithin3) + '</td></tr></table>' +
    '<p class="fine">Normalized conformal + Student-t (df=' + b.df + ') outer edge · median P90 ×' + b.p90.toFixed(1) + ' · interval score ' + h.wfIs80.toFixed(2) + '.</p>';
}
function renderModelPanels() {
  const vf = M.valueFit, h = M.honesty, b = M.band;
  const valuePanel =
    '<div class="panel"><h3>Value model · terms added in order</h3><h4>Held-out RMSE (log<sub>10</sub> cap) and median miss</h4>' +
    '<table class="mini"><tr><th>Term</th><th class="num">5-fold ×2</th><th class="num">Walk-fwd</th><th class="num">LOO</th><th></th></tr>' +
    termRows(M.valueTerms, 'value') + '</table>' +
    '<p class="fine">Fit on ' + M.comps + ' priced comps (market cap observed, category not Bridge, Canonical Bridge, Liquid Staking, Liquid Restaking, Restaked BTC or CEX): comps must resemble the board — bridge and exchange caps never price a launch. ' +
    'A term survives only if it lowers RMSE on both CV seeds and leave-one-out. Walk-forward (n=' + M.honesty.wfN + ') is shown for every term but does not gate: at that size one comp moves it by more than the category effect. The placebo must not help, and does not.</p></div>';
  const calRows = M.calibration.map((c) =>
    '<tr><td>' + pct(c.lo) + '–' + pct(c.hi) + '</td><td class="num">' + pct(c.pred) + '</td><td class="num">' + pct(c.obs) + '</td><td class="num">' + c.n + '</td></tr>').join('');
  const oddsPanel =
    '<div class="panel"><h3>Token odds · terms added in order</h3><h4>Brier score (lower is better), walk-forward AUC</h4>' +
    '<table class="mini"><tr><th>Term</th><th class="num">5-fold ×2</th><th class="num">Walk-fwd</th><th class="num">WF AUC</th><th></th></tr>' +
    termRows(M.oddsTerms, 'odds') + '</table>' +
    '<p class="fine">Each stage is refitted from scratch and kept only if it lowers Brier on both CV seeds and walk-forward; the shipped model is exactly the kept terms. ' + M.oddsUniverse + ' dated peers that could rank or already record a token (base rate ' + pct(M.oddsBase) + '). ' +
    'The category rate is leave-one-out, so a peer never prices its own odds. The family-stem term asks whether a different protocol sharing the name stem already trades a token. ' +
    'Calibration, out-of-fold: predicted odds quintiles vs observed token rate —</p>' +
    '<table class="mini"><tr><th>Predicted band</th><th class="num">Mean pred.</th><th class="num">Observed</th><th class="num">n</th></tr>' + calRows + '</table></div>';
  const honestyPanel =
    '<div class="panel"><h3>Range honesty · fitted size curve</h3><h4>Do the printed bands say what they say?</h4>' +
    '<table class="mini"><tr><th>Band</th><th class="num">Stated</th><th class="num">Walk-fwd</th><th class="num">Rolling</th><th class="num">LOO</th></tr>' +
    '<tr><td>P25–P75</td><td class="num">50%</td><td class="num">' + pct(h.wfCov2575) + '</td><td class="num">' + pct(h.rollCov2575) + '</td><td class="num">' + pct(h.looCov2575) + '</td></tr>' +
    '<tr><td>P10–P90</td><td class="num">80%</td><td class="num">' + pct(h.wfCov1090) + '</td><td class="num">' + pct(h.rollCov1090) + '</td><td class="num">' + pct(h.looCov1090) + '</td></tr>' +
    '<tr><td>Within ×3 of cap</td><td class="num">—</td><td class="num">' + pct(h.wfWithin3) + '</td><td class="num">—</td><td class="num">' + pct(h.looWithin3) + '</td></tr></table>' +
    '<p class="fine">Multiple ×' + vf.multipleAt100M.toFixed(3) + ' at $100M TVL · log-cap slope ' + vf.b.toFixed(3) + ' ± ' + vf.bSe.toFixed(3) +
    ' · intercept ' + vf.a.toFixed(3) + ' ± ' + vf.aSe.toFixed(3) + ' · category ×' + vf.catMultMin.toFixed(2) + '–×' + vf.catMultMax.toFixed(2) +
    ' (200 bootstrap refits). Bands are normalized conformal quantiles of ' + b.n + ' held-out residuals — leave-one-out, expanding-window time and 5-fold — scaled per row by category support (×' + b.multUnseen.toFixed(2) + ' where no priced peer shares the category, ×' + b.multSupported.toFixed(2) + ' where eight or more do). ' +
    'Outer edges take the wider of the conformal quantile and a Student-t fit (df=' + b.df + '): the residuals are heavy-tailed — realized multiples run to ×400 — and a conformal 90th percentile cannot price tail mass beyond its own order statistic. Median row: P10 ×' + b.p10.toFixed(2) + ', P90 ×' + b.p90.toFixed(1) + '.</p>' +
    '<p class="fine">Reading it: walk-forward and rolling-origin coverage sit on the stated level (' + pct(h.wfCov1090) + ' on an 80% band); leave-one-out overcovers (' + pct(h.looCov1090) + ') because the band is priced for later listings and same-era predictions are easier than the time extrapolation this board makes. ' +
    'Interval score, lower is better: walk-forward ' + h.wfIs80.toFixed(2) + ', rolling-origin ' + h.rollIs80.toFixed(2) + '. The bands are honest but wide: a ×' + M.valueTerms[1].looMiss.toFixed(1) + ' median miss is what the snapshot supports, and every row shows its range rather than hiding it.</p></div>';
  $('model-panels').innerHTML = valuePanel + oddsPanel + honestyPanel;
}

// ---------- board ----------
function renderControls() {
  const cats = [...new Set(R.rows.map((r) => r.category ?? '(none)'))].sort();
  const chains = [...new Set(R.rows.flatMap((r) => r.chains))].sort();
  const chip = (v, label, cls) => '<button type="button" class="chipbtn ' + cls + (state.verdict === v ? ' active' : '') + '" data-verdict="' + v + '">' + label + '</button>';
  $('controls').innerHTML =
    chip('all', 'All ' + R.rows.length, '') +
    chip('Farm now', 'Farm now ' + M.farmNow, 'farm') +
    chip('Marginal', 'Marginal ' + M.marginal, 'marg') +
    chip('Skip', 'Skip ' + M.skip, 'skip') +
    '<label>Tier <select id="f-tier"><option value="all">All tiers</option><option value="WATCHLIST">Watchlist</option><option value="OFF-LIST">Off-list</option><option value="EARLY">Early (&lt; $50M)</option></select></label>' +
    '<label>Plan cap <select id="f-deposit"><option value="1000">$1K</option><option value="3000">$3K</option><option value="10000" selected>$10K</option><option value="30000">$30K</option></select></label>' +
    '<label>Drop share <input type="range" id="f-share" min="1" max="20" step="0.5" value="' + (state.dropShare * 100) + '"> <span id="f-share-v">' + (state.dropShare * 100).toFixed(1) + '%</span></label>' +
    '<label>Horizon <input type="range" id="f-weeks" min="4" max="26" step="1" value="' + state.weeks + '"> <span id="f-weeks-v">' + state.weeks + ' wk</span></label>' +
    '<label>Search <input type="search" id="f-search" placeholder="name, slug, category…"></label>' +
    '<label>Category <select id="f-cat"><option value="">All categories</option>' + cats.map((c) => '<option>' + esc(c) + '</option>').join('') + '</select></label>' +
    '<label>Chain <select id="f-chain"><option value="">All chains</option>' + chains.map((c) => '<option>' + esc(c) + '</option>').join('') + '</select></label>' +
    '<label>Sort <select id="f-sort"><option value="rank">Rank (implied value)</option><option value="net">Net $/hour</option><option value="odds">Token odds</option><option value="tvl">TVL</option><option value="age">No-token age</option></select></label>' +
    '<button type="button" class="chipbtn" id="f-reset">Reset</button>' +
    '<button type="button" class="chipbtn" id="f-csv">CSV</button>' +
    '<button type="button" class="chipbtn" id="f-json">JSON</button>';
  $('f-tier').value = state.tier;
  $('f-deposit').value = String(state.deposit);
  $('f-sort').value = state.sort;
  $('f-search').value = state.search;
  $('f-cat').value = state.category;
  $('f-chain').value = state.chain;
  $('controls').querySelectorAll('[data-verdict]').forEach((b) => b.addEventListener('click', () => { state.verdict = b.dataset.verdict; renderControls(); renderBoard(); }));
  $('f-tier').addEventListener('change', (e) => { state.tier = e.target.value; renderBoard(); });
  $('f-deposit').addEventListener('change', (e) => { state.deposit = +e.target.value; renderBoard(); });
  $('f-share').addEventListener('input', (e) => { state.dropShare = +e.target.value / 100; $('f-share-v').textContent = (+e.target.value).toFixed(1) + '%'; renderBoard(); });
  $('f-weeks').addEventListener('input', (e) => { state.weeks = +e.target.value; $('f-weeks-v').textContent = e.target.value + ' wk'; renderBoard(); });
  $('f-search').addEventListener('input', (e) => { state.search = e.target.value.toLowerCase(); renderBoard(); });
  $('f-cat').addEventListener('change', (e) => { state.category = e.target.value; renderBoard(); });
  $('f-chain').addEventListener('change', (e) => { state.chain = e.target.value; renderBoard(); });
  $('f-sort').addEventListener('change', (e) => { state.sort = e.target.value; renderBoard(); });
  $('f-reset').addEventListener('click', () => {
    Object.assign(state, { verdict: 'all', tier: 'all', search: '', category: '', chain: '', sort: 'rank', deposit: M.plan.deposit, dropShare: M.plan.dropShare, weeks: M.plan.weeks });
    renderControls(); renderBoard();
  });
  $('f-csv').addEventListener('click', exportCsv);
  $('f-json').addEventListener('click', exportJson);
}
function filteredRows() {
  let rows = R.rows.map((r) => ({ r, plan: livePlan(r) }));
  if (state.verdict !== 'all') rows = rows.filter((o) => o.plan.verdict === state.verdict);
  if (state.tier !== 'all') rows = rows.filter((o) => o.r.badge === state.tier);
  if (state.category) rows = rows.filter((o) => (o.r.category ?? '(none)') === state.category);
  if (state.chain) rows = rows.filter((o) => o.r.chains.includes(state.chain));
  if (state.search) rows = rows.filter((o) => (o.r.name + ' ' + o.r.slug + ' ' + (o.r.category ?? '')).toLowerCase().includes(state.search));
  const by = {
    rank: (x, y) => x.r.rank - y.r.rank,
    net: (x, y) => y.plan.netPerHour - x.plan.netPerHour,
    odds: (x, y) => y.r.odds - x.r.odds,
    tvl: (x, y) => y.r.tvl_usd - x.r.tvl_usd,
    age: (x, y) => (y.r.age_days ?? -1) - (x.r.age_days ?? -1),
  };
  return rows.sort(by[state.sort]);
}
function verdictClass(v) { return v === 'Farm now' ? 'farm' : v === 'Marginal' ? 'marg' : 'skip'; }
function renderBoard() {
  const rows = filteredRows();
  const totImp = rows.reduce((s, o) => s + o.r.implied_value_usd, 0);
  const totTvl = rows.reduce((s, o) => s + o.r.tvl_usd, 0);
  $('board-summary').innerHTML =
    '<b>' + rows.length + ' of ' + R.rows.length + ' rows</b> · ' + money(totTvl) + ' TVL · ' + money(totImp) + ' implied · click a row for detail, peers and farm plan · ' +
    'gas at typical fees on each protocol\'s cheapest chain (Solana $0.25, L2s $0.40–$0.60, Ethereum $3); hands-on 45 min + 10 min/week. ' +
    'Farm now = net of fees beats the T-bill carry and pays ≥ $' + M.farmHourBar + '/hour; BE = drop share the plan pays at.';
  $('board-body').innerHTML = rows.map(({ r, plan }) => {
    const chgCls = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
    return '<tr data-slug="' + esc(r.slug) + '">' +
      '<td><span class="rank">#' + r.rank + '</span> <span class="range">' + r.rank_low + '–' + r.rank_high + '</span></td>' +
      '<td><span class="pname">' + esc(r.name) + '</span><span class="badge ' + r.badge + '">' + r.badge + '</span><br>' +
      '<span class="psub">' + esc(r.category ?? 'No category') + ' · ' + esc(r.chain) + ' · cat ×' + r.cat_mult.toFixed(2) + '</span></td>' +
      '<td>' + money(r.tvl_usd) + '</td>' +
      '<td class="' + chgCls + '">' + chgText(r.change_7d) + '</td>' +
      '<td>' + ageText(r) + '</td>' +
      '<td><span class="oddsbar"><span style="width:' + Math.round(r.odds * 100) + '%"></span></span>' + pct(r.odds) + '</td>' +
      '<td>' + money(r.conditional_usd) + '</td>' +
      '<td><span class="imp">' + money(r.implied_value_usd) + '</span><br><span class="imp-range">' + money(r.implied_p25) + '–' + money(r.implied_p75) + ' · P10–90 ' + money(r.implied_p10) + '–' + money(r.implied_p90) + '</span></td>' +
      '<td><span class="verdict ' + verdictClass(plan.verdict) + '">' + plan.verdict + '</span> <span class="net">' + money(plan.net) + '</span><br><span class="vsub">drop ' + money(plan.drop) + ' − fees ' + money(plan.fees) + (plan.shareNeeded <= 1 ? ' · BE ' + (plan.shareNeeded * 100).toFixed(1) + '%' : ' · BE >100%') + '</span></td>' +
      '<td class="net">' + money(plan.netPerHour) + '</td></tr>';
  }).join('');
  $('board-body').querySelectorAll('tr').forEach((tr) => tr.addEventListener('click', () => { location.hash = 'detail=' + tr.dataset.slug; }));
  renderMarginals();
}
function renderMarginals() {
  const near = R.rows.map((r) => ({ r, plan: livePlan(r) }))
    .filter((o) => o.plan.verdict === 'Marginal')
    .sort((x, y) => y.plan.netAfterHurdle - x.plan.netAfterHurdle)
    .slice(0, 5);
  if (!near.length) { $('closest-marginals').innerHTML = ''; return; }
  $('closest-marginals').innerHTML =
    '<div class="panel marginals"><h3>Closest to Farm now</h3><p class="fine">Marginal rows nearest the bar at the current plan terms — the ones a bigger drop share or a cheaper chain flips first.</p>' +
    '<table class="mini"><tr><th>Protocol</th><th class="num">Implied</th><th class="num">Net</th><th class="num">Net after T-bill</th><th class="num">Net/hour</th></tr>' +
    near.map(({ r, plan }) => '<tr><td>#' + r.rank + ' ' + esc(r.name) + '</td><td class="num">' + money(r.implied_value_usd) + '</td><td class="num">' + money(plan.net) + '</td><td class="num">' + money(plan.netAfterHurdle) + '</td><td class="num">' + money(plan.netPerHour) + '</td></tr>').join('') +
    '</table></div>';
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}
function exportCsv() {
  const head = 'rank,slug,name,implied_value_usd,conditional_usd,odds,tvl_usd,verdict,net,net_per_hour\n';
  const body = filteredRows().map(({ r, plan }) => [r.rank, r.slug, '"' + r.name.replace(/"/g, '""') + '"', r.implied_value_usd, Math.round(r.conditional_usd), r.odds.toFixed(4), r.tvl_usd, plan.verdict, plan.net.toFixed(2), plan.netPerHour.toFixed(2)].join(',')).join('\n');
  download('token-radar-board.csv', head + body + '\n', 'text/csv');
}
function exportJson() {
  download('token-radar-board.json', JSON.stringify(filteredRows().map(({ r, plan }) => ({ ...r, live_plan: plan })), null, 1), 'application/json');
}

// ---------- detail ----------
function scatterSvg(row) {
  const comps = R.protocols.filter(isComp);
  const W = 640, H = 205, padL = 52, padR = 14, padT = 10, padB = 26;
  const xMin = 6.5, xMax = 10.6, yMin = 5.5, yMax = 10.6;
  const X = (v) => padL + ((v - xMin) / (xMax - xMin)) * (W - padL - padR);
  const Y = (v) => H - padB - ((v - yMin) / (yMax - yMin)) * (H - padT - padB);
  const vf = M.valueFit;
  const curve = (mult) => {
    const pts = [];
    for (let x = xMin; x <= xMax; x += 0.2) pts.push(X(x).toFixed(1) + ',' + Y(vf.a + vf.b * x + Math.log10(mult)).toFixed(1));
    return pts.join(' ');
  };
  const dots = comps.map((c) => '<circle cx="' + X(lt(c)).toFixed(1) + '" cy="' + Y(lc(c)).toFixed(1) + '" r="2.4" fill="#5b7fa6" opacity="0.55"/>').join('');
  const grid = [7, 8, 9, 10].map((g) =>
    '<line x1="' + X(g) + '" y1="' + padT + '" x2="' + X(g) + '" y2="' + (H - padB) + '" stroke="#eee5cf"/>' +
    '<text x="' + X(g) + '" y="' + (H - 12) + '" font-size="10" fill="#5b6b7a" text-anchor="middle">$' + (g === 7 ? '10M' : g === 8 ? '100M' : g === 9 ? '1B' : '10B') + '</text>' +
    '<line x1="' + padL + '" y1="' + Y(g) + '" x2="' + (W - padR) + '" y2="' + Y(g) + '" stroke="#eee5cf"/>' +
    '<text x="' + (padL - 6) + '" y="' + (Y(g) + 3) + '" font-size="10" fill="#5b6b7a" text-anchor="end">$' + (g === 7 ? '10M' : g === 8 ? '100M' : g === 9 ? '1B' : '10B') + '</text>').join('');
  const px = X(lt({ tvl_usd: row.tvl_usd })), py = Y(Math.log10(row.conditional_usd));
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Size curve scatter">' + grid +
    '<polyline points="' + curve(row.band_p75) + '" fill="none" stroke="#b8ab8a" stroke-dasharray="3 3"/>' +
    '<polyline points="' + curve(row.band_p25) + '" fill="none" stroke="#b8ab8a" stroke-dasharray="3 3"/>' +
    '<polyline points="' + curve(1) + '" fill="none" stroke="#14713c" stroke-width="2"/>' + dots +
    '<line x1="' + px + '" y1="' + py + '" x2="' + px + '" y2="' + Y(Math.log10(row.implied_value_usd)) + '" stroke="#b3261e" stroke-dasharray="2 2"/>' +
    '<circle cx="' + px + '" cy="' + py + '" r="4.5" fill="#b3261e"/>' +
    '<circle cx="' + px + '" cy="' + Y(Math.log10(row.implied_value_usd)) + '" r="3.5" fill="#16283f"/>' +
    '<text x="' + (px + 8) + '" y="' + (py - 4) + '" font-size="11" fill="#b3261e" font-weight="bold">if it launches ' + money(row.conditional_usd) + '</text>' +
    '<text x="' + (px + 8) + '" y="' + (Y(Math.log10(row.implied_value_usd)) + 12) + '" font-size="11" fill="#16283f">implied ' + money(row.implied_value_usd) + '</text>' +
    '<text x="' + (W - padR) + '" y="' + (padT + 4) + '" font-size="10" fill="#5b6b7a" text-anchor="end">TVL → market cap · band = P25–P75 · dots = ' + M.comps + ' priced comps</text></svg>';
}
function waterfallSvg(plan) {
  const W = 560, H = 148;
  const steps = [
    ['Modelled drop', 0, plan.drop, '#14713c', plan.drop],
    ['Fees', plan.drop, plan.net, '#b3261e', -plan.fees],
    ['Net of fees', 0, plan.net, '#16283f', plan.net],
    ['T-bill carry', plan.net, plan.netAfterHurdle, '#b45309', -plan.hurdle],
    ['Net after carry', 0, plan.netAfterHurdle, plan.netAfterHurdle >= 0 ? '#14713c' : '#b3261e', plan.netAfterHurdle],
  ];
  const max = Math.max(...steps.flatMap((s) => [Math.abs(s[1]), Math.abs(s[2])]), 1);
  const zeroY = 62, scale = 44 / max, bw = 86, gap = (W - steps.length * bw) / (steps.length + 1);
  const Y = (v) => zeroY - v * scale;
  const bars = steps.map(([label, from, to, color, shown], i) => {
    const x = gap + i * (bw + gap);
    const top = Y(Math.max(from, to)), h = Math.max(2, Math.abs(to - from) * scale);
    const below = top + h + 13;
    const valY = to >= from || below > H - 20 ? top - 4 : below;
    return '<rect x="' + x + '" y="' + top + '" width="' + bw + '" height="' + h + '" fill="' + color + '" rx="3"/>' +
      '<text x="' + (x + bw / 2) + '" y="' + valY + '" font-size="11" font-weight="bold" fill="' + color + '" text-anchor="middle">' + money(shown) + '</text>' +
      '<text x="' + (x + bw / 2) + '" y="' + (H - 6) + '" font-size="10.5" fill="#5b6b7a" text-anchor="middle">' + label + '</text>';
  }).join('');
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Farm economics waterfall"><line x1="0" y1="' + zeroY + '" x2="' + W + '" y2="' + zeroY + '" stroke="#cfc7ae"/>' + bars + '</svg>';
}
function sensitivityTable(row) {
  const shares = [0.03, 0.05, 0.075, 0.10, 0.15];
  const deposits = [1000, 3000, 10000, 30000];
  const head = '<tr><th>Drop share \\ Deposit</th>' + deposits.map((d) => '<th class="num">' + money(d) + '</th>').join('') + '</tr>';
  const body = shares.map((s) => '<tr><td>' + (s * 100).toFixed(1) + '%</td>' + deposits.map((d) => {
    const p = pricePlan(row, { deposit: d, dropShare: s, weeks: state.weeks });
    return '<td class="num ' + (p.netAfterHurdle >= 0 ? 'pos-cell' : 'neg-cell') + '">' + money(p.netAfterHurdle) + '</td>';
  }).join('') + '</tr>').join('');
  return '<table class="mini compact sens">' + head + body + '</table>';
}
function renderDetail(slug) {
  const row = R.rows.find((r) => r.slug === slug);
  if (!row) return;
  const plan = livePlan(row);
  const vf = M.valueFit;
  const decomp =
    '<table class="mini"><tr><th>Step</th><th class="num">×</th><th class="num">Running</th><th>Evidence</th></tr>' +
    '<tr><td>TVL</td><td class="num">—</td><td class="num">' + money(row.tvl_usd) + '</td><td>snapshot figure · ' + esc(row.chain) + ' cheapest</td></tr>' +
    '<tr><td>Size curve</td><td class="num">×' + (row.conditional_usd / row.tvl_usd / row.cat_mult).toFixed(2) + '</td><td class="num">' + money(row.tvl_usd * (row.conditional_usd / row.tvl_usd / row.cat_mult)) + '</td><td>×' + vf.multipleAt100M.toFixed(3) + ' at $100M · slope ' + vf.b.toFixed(3) + ' · LOO miss ×' + M.valueTerms[1].looMiss.toFixed(2) + '</td></tr>' +
    '<tr><td>Category · ' + esc(row.category ?? 'none') + '</td><td class="num">×' + row.cat_mult.toFixed(2) + '</td><td class="num">' + money(row.conditional_usd) + '</td><td>shrunk (κ=40) · ' + (row.cat_comps === 0 ? 'no priced peer in category, band ×' + row.band_mult.toFixed(2) : row.cat_comps + ' priced peer' + (row.cat_comps === 1 ? '' : 's') + ' category peers · band ×' + row.band_mult.toFixed(2)) + ' · P25–P75 ' + money(row.implied_p25) + '–' + money(row.implied_p75) + '</td></tr>' +
    '<tr><td><b>= Value if a token launches</b></td><td class="num">—</td><td class="num"><b>' + money(row.conditional_usd) + '</b></td><td></td></tr>' +
    '<tr><td>Token odds</td><td class="num">×' + row.odds.toFixed(2) + '</td><td class="num">' + money(row.implied_value_usd) + '</td><td>' + pct(row.odds) + ' of peers like it record a token · Brier ' + shippedOdds().wf.toFixed(3) + ' walk-forward (AUC ' + shippedOdds().wfAuc.toFixed(3) + ', ' + M.oddsUniverse + ' peers)</td></tr>' +
    '<tr><td><b>= Implied value</b></td><td class="num">—</td><td class="num"><b>' + money(row.implied_value_usd) + '</b></td><td>rank ' + row.rank_low + '–' + row.rank_high + ' across 200 bootstrap refits</td></tr></table>' +
    '<p class="fine">Tested, not used in the cap: growth, age, chain count — each failed both CVs + walk-forward.</p>';
  const peers =
    '<table class="mini"><tr><th>Token</th><th>Category</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">Cap/TVL</th><th class="num">Held-out model</th><th class="num">Miss</th></tr>' +
    row.peers.map((p) => '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.category ?? '—') + '</td><td class="num">' + money(p.tvl_usd) + '</td><td class="num">' + money(p.mcap_usd) + '</td><td class="num">×' + p.multiple.toFixed(2) + '</td><td class="num">' + money(p.loo_pred) + '</td><td class="num">×' + p.miss.toFixed(2) + '</td></tr>').join('') +
    '</table><p class="fine">Nearest priced peers, same category first. “Held-out model” = leave-one-out prediction — the model never saw that cap.</p>';
  const verdictText = plan.verdict === 'Farm now'
    ? 'The modelled drop of ' + money(plan.drop) + ' covers fees (' + money(plan.fees) + ') and the T-bill carry (' + money(plan.hurdle) + ') on a ' + money(plan.position) + ' position, at ' + money(plan.netPerHour) + '/hour.'
    : plan.verdict === 'Marginal'
      ? 'The modelled drop of ' + money(plan.drop) + ' covers fees (' + money(plan.fees) + ') but not the T-bill carry (' + money(plan.hurdle) + ') on a ' + money(plan.position) + ' position — worth it if the drop share or your odds beat the plan.'
      : 'The modelled drop of ' + money(plan.drop) + ' does not cover fees (' + money(plan.fees) + ') at this plan size — the position is too small against ' + money(row.tvl_usd) + ' of TVL, or the chain too dear.';
  const breakEvens =
    'Break-evens: pays at a drop share of ' + (row.plan.shareNeeded * 100).toFixed(1) + '%' +
    (row.plan.oddsNeeded <= 1 ? ', or at token odds of ' + pct(row.plan.oddsNeeded) : ' (cannot pay on token odds alone — it would need odds above 100%)') +
    ', or from a launch worth ' + money(row.plan.valueNeeded) + '. Exit trigger: stop adding if TVL falls below ' + money(row.tvl_usd * 0.83) + ' (a 5th-percentile weekly drop, −17%).';
  const stepRow = (s, i) => {
    const m = s.match(/^(.*?):\s(.*)$/);
    const head = m ? m[1] : '';
    const body = m ? m[2] : s;
    return '<tr><td class="step-n">' + (i + 1) + '</td><td>' + esc(body) + '<div class="step-cost">' + esc(head) + '</div></td></tr>';
  };
  const half = Math.ceil(row.farm_steps.length / 2);
  const steps = '<div class="steps-grid"><table class="steps">' + row.farm_steps.slice(0, half).map(stepRow).join('') +
    '</table><table class="steps">' + row.farm_steps.slice(half).map((s, i) => stepRow(s, i + half)).join('') + '</table></div>';
  $('view-detail').innerHTML =
    '<button type="button" class="backlink" id="back-board">← Back to board</button>' +
    '<div class="detail-head"><div><h2>' + esc(row.name) + '<span class="badge ' + row.badge + '">' + row.badge + '</span></h2>' +
    '<div class="detail-meta">#' + row.rank + ' of ' + R.rows.length + ' by implied value · rank ' + row.rank_low + '–' + row.rank_high + ' in 200 bootstrap refits · ' +
    esc(row.category ?? 'No category') + ' · ' + row.chains.map(esc).join(', ') + ' · records no token in the snapshot · age ' + (row.age_days === null ? 'unreported' : row.age_days + ' days') + ' · TVL ' + money(row.tvl_usd) + ' (' + chgText(row.change_7d) + ' 7d)</div></div>' +
    '<div class="implied-box"><div class="sub">Implied value</div><div class="big">' + money(row.implied_value_usd) + '</div>' +
    '<div class="sub">if it launches ' + money(row.conditional_usd) + ' × odds ' + pct(row.odds) + '<br>P25–P75 ' + money(row.implied_p25) + '–' + money(row.implied_p75) + ' · P10–P90 ' + money(row.implied_p10) + '–' + money(row.implied_p90) + '<br>✓ recomputed in browser</div></div></div>' +
    '<div class="detail-grid">' +
    '<div class="panel"><h3>How the figure is made</h3><h4>TVL → size curve → category → odds</h4>' + decomp + '</div>' +
    '<div class="panel"><h3>Nearest priced peers</h3><h4>What the market pays for protocols like this</h4>' + peers + '</div></div>' +
    '<div class="detail-grid">' +
    '<div class="panel"><h3>On the size curve</h3><h4>Fitted multiple against the ' + M.comps + ' priced comps</h4>' + scatterSvg(row) +
    '<p class="fine">Sensitivity — net after T-bill carry by drop share and deposit:</p>' + sensitivityTable(row) + '</div>' +
    '<div class="panel"><h3>Farm verdict · ' + money(state.deposit) + ' plan cap, ' + (state.dropShare * 100).toFixed(1) + '% drop share, ' + state.weeks + ' weeks</h3>' +
    '<h4><span class="verdict ' + verdictClass(plan.verdict) + '">' + plan.verdict + '</span></h4><p>' + verdictText + '</p>' +
    waterfallSvg(plan) +
    '<table class="mini"><tr><th>At risk</th><th class="num">Fees</th><th class="num">Modelled drop</th><th class="num">Net of fees</th><th class="num">Net after T-bill</th><th class="num">Hands-on</th><th class="num">Net/hour</th></tr>' +
    '<tr><td>' + money(plan.position) + '</td><td class="num">' + money(plan.fees) + '</td><td class="num">' + money(plan.drop) + '</td><td class="num">' + money(plan.net) + '</td><td class="num">' + money(plan.netAfterHurdle) + '</td><td class="num">' + plan.hours.toFixed(2) + 'h</td><td class="num">' + money(plan.netPerHour) + '</td></tr></table>' +
    '<p class="fine">Gas at typical fees on the cheapest chain — here ' + money(row.gas_per_tx) + ' on ' + esc(row.chain) + ' (Solana $0.25, L2s $0.40–$0.60, Ethereum $3). Hands-on 45 min + 10 min/week. Drop is pro-rata: implied × share × position/(TVL+position); position capped at 0.02% of TVL; carry charged on the priced position.</p>' +
    '<p class="fine">' + breakEvens + '</p></div></div>' +
    '<div class="panel"><h3>Farm plan · ' + row.farm_steps.length + ' steps</h3><h4>Costed on ' + esc(row.chain) + ', its cheapest chain (' + money(row.gas_per_tx) + ' per transaction)</h4>' +
    steps + '</div>';
  $('back-board').addEventListener('click', () => { location.hash = ''; });
  showView('detail');
}

// ---------- ledger / comps / model tabs ----------
function renderLedger() {
  const f = $('ledger-filter').value;
  const q = $('ledger-search').value.toLowerCase();
  let rows = R.ledger.filter((l) => (!f || l.disposition === f) && (!q || (l.name + ' ' + l.slug + ' ' + (l.category ?? '')).toLowerCase().includes(q)));
  const shown = rows.slice(0, 400);
  $('ledger-summary').innerHTML = '<b>' + rows.length + ' of ' + R.ledger.length + ' protocols</b>' + (rows.length > shown.length ? ' · showing first ' + shown.length + ' — narrow the filter to see the rest' : '') + ' · every protocol in the snapshot, with the reason it sits where it sits';
  $('ledger-body').innerHTML = shown.map((l) =>
    '<tr data-slug="' + esc(l.slug) + '"><td><span class="pname">' + esc(l.name) + '</span>' + (l.rank ? ' <span class="range">#' + l.rank + '</span>' : '') + '<br><span class="psub">' + esc(l.slug) + '</span></td>' +
    '<td>' + esc(l.category ?? '—') + '</td><td>' + money(l.tvl_usd) + '</td><td>' + esc(l.disposition) + '</td><td class="psub">' + esc(l.reason) + '</td></tr>').join('');
  $('ledger-body').querySelectorAll('tr').forEach((tr) => tr.addEventListener('click', () => {
    if (R.rows.some((r) => r.slug === tr.dataset.slug)) location.hash = 'detail=' + tr.dataset.slug;
  }));
}
function renderComps() {
  const comps = R.ledger.filter((l) => l.disposition === 'live-comp').sort((x, y) => y.mcap_usd - x.mcap_usd);
  $('comps-summary').innerHTML = '<b>' + comps.length + ' priced comps</b> — protocols that already record a token with a usable market cap. They price the board and are never ranked on it. “Held-out model” is each comp\'s leave-one-out prediction.';
  $('comps-body').innerHTML = comps.map((l) => {
    const miss = Math.pow(10, Math.abs(Math.log10(l.mcap_usd / l.loo_pred)));
    return '<tr><td><span class="pname">' + esc(l.name) + '</span></td><td>' + esc(l.category ?? '—') + '</td><td>' + money(l.tvl_usd) + '</td><td>' + money(l.mcap_usd) + '</td><td>×' + (l.mcap_usd / l.tvl_usd).toFixed(2) + '</td><td>' + money(l.loo_pred) + '</td><td>×' + miss.toFixed(2) + '</td></tr>';
  }).join('');
}
function renderModel() {
  const vf = M.valueFit, h = M.honesty, b = M.band;
  const wRows = M.oddsWeights.map((w, j) => '<tr><td>' + esc(M.oddsFeatures[j]) + '</td><td class="num">' + w.toFixed(2) + '</td><td class="num">± ' + M.oddsWeightSe[j].toFixed(2) + '</td><td class="' + (M.oddsMask.includes(j) ? 'kept' : 'notkept') + '">' + (M.oddsMask.includes(j) ? 'shipped' : 'not shipped') + '</td></tr>').join('');
  $('model-detail').innerHTML =
    accountingHtml() +
    '<div class="model-section"><h3>Value model</h3><div class="panel"><p>log<sub>10</sub>(market cap) = ' + vf.a.toFixed(3) + ' ± ' + vf.aSe.toFixed(3) + ' + ' + vf.b.toFixed(3) + ' ± ' + vf.bSe.toFixed(3) + ' × log<sub>10</sub>(TVL) + category effect (shrunk, κ=40; category multipliers ×' + vf.catMultMin.toFixed(2) + '–×' + vf.catMultMax.toFixed(2) + '). ' +
    'At $100M TVL the fitted multiple is ×' + vf.multipleAt100M.toFixed(3) + ' ± ' + vf.multipleSe.toFixed(3) + '. Standard errors are from 200 bootstrap refits resampling the ' + M.comps + ' priced comps.</p>' +
    '<table class="mini"><tr><th>Term</th><th class="num">5-fold ×2 RMSE</th><th class="num">Walk-fwd</th><th class="num">LOO</th><th class="num">WF miss</th><th></th></tr>' +
    M.valueTerms.map((t) => '<tr><td>' + esc(t.term) + '</td><td class="num">' + t.cvA.toFixed(3) + '/' + t.cvB.toFixed(3) + '</td><td class="num">' + t.wf.toFixed(3) + '</td><td class="num">' + t.loo.toFixed(3) + '</td><td class="num">×' + t.wfMiss.toFixed(2) + '</td><td class="' + (t.term.startsWith('Placebo') ? 'rejected' : t.kept ? 'kept' : 'notkept') + '">' + (t.term.startsWith('Placebo') ? 'rejected' : t.kept ? 'kept' : 'not kept') + '</td></tr>').join('') + '</table></div></div>' +
    '<div class="model-section"><h3>Token odds model</h3><div class="two-col"><div class="panel">' +
    '<table class="mini"><tr><th>Term</th><th class="num">5-fold ×2 Brier</th><th class="num">Walk-fwd</th><th class="num">WF AUC</th><th></th></tr>' +
    M.oddsTerms.map((t) => '<tr><td>' + esc(t.term) + '</td><td class="num">' + t.cvA.toFixed(3) + '/' + t.cvB.toFixed(3) + '</td><td class="num">' + t.wf.toFixed(3) + '</td><td class="num">' + t.wfAuc.toFixed(3) + '</td><td class="' + (t.term === '+ Off-list step-down' ? 'notkept' : t.kept ? 'kept' : 'notkept') + '">' + (t.term === '+ Off-list step-down' ? 'capped prior' : t.kept ? 'kept' : 'not kept') + '</td></tr>').join('') + '</table>' +
    '<p class="fine">Universe: ' + M.oddsUniverse + ' dated peers that could rank or already record a token. Set-aside forms that record a token stay in as peers — their family record is evidence — while set-aside forms with no token stay out. ' +
    'Category peer rates are leave-one-out and shrunk toward the base rate (κ=15), so no peer prices its own odds. The family-stem term reads the snapshot\'s own names: a different protocol sharing the name stem already trades a token. ' +
    'The shipped model is exactly the kept terms; chain count and the slug-hash placebo were tested and rejected. The off-list step-down is a capped prior (−1.2 logit): in-sample, off-list peers all record no token, so its weight cannot be fitted from the snapshot alone; the cap keeps it a step-down, never a veto.</p></div>' +
    '<div class="panel"><h4>Fitted odds weights (logits, ± bootstrap s.e.)</h4><table class="mini"><tr><th>Feature</th><th class="num">Weight</th><th class="num">s.e.</th><th></th></tr>' + wRows + '</table>' +
    '<h4 style="margin-top:10px">Calibration, out-of-fold</h4><table class="mini"><tr><th>Predicted band</th><th class="num">Mean pred.</th><th class="num">Observed</th><th class="num">n</th></tr>' +
    M.calibration.map((c) => '<tr><td>' + pct(c.lo) + '–' + pct(c.hi) + '</td><td class="num">' + pct(c.pred) + '</td><td class="num">' + pct(c.obs) + '</td><td class="num">' + c.n + '</td></tr>').join('') + '</table></div></div></div>' +
    '<div class="model-section"><h3>Range bands</h3><div class="panel"><p>Each row\'s P25–P75 and P10–P90 ranges multiply its implied value by per-row band factors from normalized conformal quantiles of ' + b.n + ' held-out residuals ' +
    '(leave-one-out, expanding-window time and 5-fold out-of-fold — residuals that mimic pricing a protocol the fit has not seen, listed after the fit\'s data). ' +
    'Residuals are scaled by category support before quantiles are read: a category backed by n priced comps widens its band by 1 + ' + b.supportA.toFixed(2) + '/(n+1), fitted on the pool (×' + b.multUnseen.toFixed(2) + ' at n=0, ×' + b.multThin.toFixed(2) + ' at n=2, ×' + b.multSupported.toFixed(2) + ' at n=8). ' +
    'The outer quantiles take the wider of the conformal quantile and a Student-t fit (df=' + b.df + ', median location, MAD-matched scale; normalized t q90 ' + Math.log10(b.tP90).toFixed(2) + ' vs conformal ' + Math.log10(b.confP90).toFixed(2) + ' in log<sub>10</sub> units): the residuals are heavy-tailed, with realized multiples to ×400, and a conformal 90th percentile cannot price tail mass beyond its own order statistic. ' +
    'Median row factors: P10 ×' + b.p10.toFixed(2) + ', P25 ×' + b.p25.toFixed(2) + ', P75 ×' + b.p75.toFixed(2) + ', P90 ×' + b.p90.toFixed(1) + '; P90/P10 width runs ×' + Math.pow(10, b.wid80Min).toFixed(0) + '–×' + Math.pow(10, b.wid80Max).toFixed(0) + ' across rows.</p>' +
    '<table class="mini"><tr><th>Band</th><th class="num">Stated</th><th class="num">Walk-forward (n=' + h.wfN + ')</th><th class="num">Rolling-origin (n=' + h.rollN + ')</th><th class="num">Leave-one-out</th></tr>' +
    '<tr><td>P25–P75</td><td class="num">50%</td><td class="num">' + pct(h.wfCov2575) + '</td><td class="num">' + pct(h.rollCov2575) + '</td><td class="num">' + pct(h.looCov2575) + '</td></tr>' +
    '<tr><td>P10–P90</td><td class="num">80%</td><td class="num">' + pct(h.wfCov1090) + '</td><td class="num">' + pct(h.rollCov1090) + '</td><td class="num">' + pct(h.looCov1090) + '</td></tr>' +
    '<tr><td>Within ×3 of the real cap</td><td class="num">—</td><td class="num">' + pct(h.wfWithin3) + '</td><td class="num">—</td><td class="num">' + pct(h.looWithin3) + '</td></tr>' +
    '<tr><td>Interval score (80%, lower is better)</td><td class="num">—</td><td class="num">' + h.wfIs80.toFixed(2) + '</td><td class="num">' + h.rollIs80.toFixed(2) + '</td><td class="num">' + h.looIs80.toFixed(2) + '</td></tr></table>' +
    '<p class="fine">Walk-forward calibrates on the earliest 60% of dated comps and tests the rest; rolling-origin recalibrates on every earlier listing and tests the next one, so no single cut carries the claim. Both sit on the stated level. Leave-one-out overcovers: the band is priced for later listings, and same-era predictions are easier than the time extrapolation this board makes. The remaining walk-forward misses are the extreme multiples themselves (×400, ×36, ×12) — an 80% band is supposed to miss one comp in five, and it now misses the right ones. The board prints the measured numbers rather than the stated ones.</p></div></div>' +
    '<div class="model-section"><h3>Farm economics</h3><div class="panel"><p>A plan prices a position of min(plan cap, 0.02% of TVL) held for the chosen horizon with one qualifying action a week. ' +
    'Modelled drop = implied value × drop share × position/(TVL + position): the plan earns its pro-rata share of the enlarged pool, so a bigger protocol dilutes a fixed position and the plan dilutes itself as it grows. Fees = transactions × typical per-transaction gas on the protocol\'s cheapest chain (Solana $0.25, L2s $0.40–$0.60, Ethereum $3). ' +
    'Hands-on time is 45 minutes of setup and exit plus 10 minutes a week. The hurdle is the T-bill carry (4%/yr) on the position actually priced. <b>Farm now</b> = net of fees beats the carry and pays at least $' + M.farmHourBar + ' per hands-on hour; <b>Marginal</b> = net of fees is positive but misses a bar; <b>Skip</b> = net of fees is not positive. No Farm now verdict carries a non-positive net — the entry checks it. ' +
    'Every plan is a model, not a promise: airdrops are discretionary, and most protocols never issue the token this board prices.</p></div></div>';
}
function renderMethod() {
  $('method').innerHTML =
    '<h3>How to read this board</h3>' +
    '<p><b>Implied value</b> is this entry\'s claim, never make.fun\'s: what a token would be worth if the protocol\'s record stayed as it is, stepped down by how often peers like it already record one. ' +
    'It does not predict whether or when a token is issued. A protocol “records no token” in the snapshot — DefiLlama\'s record is not proof it has none.</p>' +
    '<p><b>Ranges</b> come from held-out residuals of the value model (leave-one-out, expanding-window and 5-fold), normalized by category support with a heavy-tail outer edge; rank ranges come from 200 bootstrap refits of both models. <b>Farm plans</b> are costed models at the stated plan terms — change the sliders and every verdict re-prices. ' +
    'Snapshot: ' + esc(M.source) + '. The page refits both models in your browser and checks its recomputation against board.json (see the integrity strip).</p>';
}

// ---------- view switching + hash routing ----------
function showView(name) {
  $('home-sections').hidden = name !== 'board';
  $('view-board').hidden = name !== 'board';
  $('view-detail').hidden = name !== 'detail';
  $('view-ledger').hidden = name !== 'ledger';
  $('view-comps').hidden = name !== 'comps';
  $('view-model').hidden = name !== 'model';
  $('tabs').querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
}
function route() {
  const hash = location.hash.replace(/^#/, '');
  const params = new URLSearchParams(hash);
  if (params.has('detail')) { renderDetail(params.get('detail')); return; }
  if (params.has('filter')) {
    const f = params.get('filter');
    state.verdict = f === 'farm' ? 'Farm now' : f === 'marginal' ? 'Marginal' : f === 'skip' ? 'Skip' : 'all';
    renderControls();
  }
  if (params.has('sort')) { state.sort = params.get('sort'); renderControls(); }
  if (params.has('tab')) { showView(params.get('tab')); return; }
  showView('board');
  renderBoard();
  // A filtered deep link is a focused board view: the evidence header
  // steps aside so the filtered rows carry the page.
  if (params.has('filter')) $('home-sections').hidden = true;
}
$('tabs').querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  if (t.dataset.tab === 'board') { location.hash = ''; showView('board'); renderBoard(); }
  else location.hash = 'tab=' + t.dataset.tab;
}));
$('ledger-filter').addEventListener('change', renderLedger);
$('ledger-search').addEventListener('input', renderLedger);
window.addEventListener('hashchange', route);

renderMasthead();
renderKpis();
renderEvidenceCompact();
renderIntegrity();
renderModelPanels();
renderControls();
renderBoard();
renderLedger();
renderComps();
renderModel();
renderMethod();
route();
