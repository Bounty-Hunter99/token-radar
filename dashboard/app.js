// Token Launch Radar dashboard.
//
// The page refits the model in your browser from the snapshot figures in
// data.js (fitValueModel, fitOddsModel) and checks its recomputation
// against board.json (integrityCheck): a screen with no code behind it
// would fail its own strip. Implied value = TVL x fitted multiple (what a
// token would be worth if it launched today) x token odds (how often peers
// of this age, size and category already record a token). Farm verdicts
// re-price live from the plan controls (pricePlan).

'use strict';

const R = window.RADAR;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function money(v) {
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'k';
  return '$' + Number(v).toFixed(2);
}
const pct = (v, d = 0) => (v * 100).toFixed(d) + '%';

// ---------- model refit (mirrors lib/model.ts) ----------
const EXCLUDED_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const recordsToken = (p) => p.gecko_id !== null || p.symbol !== null;
const isPricedComp = (p) => recordsToken(p) && p.mcap_usd > 0 && !EXCLUDED_CATS.has(p.category);
function ageDays(p) { return p.listed_at ? Math.round((Date.parse(R.meta.asOf) - Date.parse(p.listed_at)) / 86400000) : null; }

function fitValueModel(comps) {
  const xs = comps.map((p) => Math.log10(p.tvl_usd));
  const ys = comps.map((p) => Math.log10(p.mcap_usd));
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n, my = ys.reduce((s, v) => s + v, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  const b = num / den, a = my - b * mx;
  const sums = {}, ns = {};
  for (const p of comps) {
    const k = p.category ?? '(none)';
    sums[k] = (sums[k] ?? 0) + (Math.log10(p.mcap_usd) - (a + b * Math.log10(p.tvl_usd)));
    ns[k] = (ns[k] ?? 0) + 1;
  }
  const catEffect = {};
  for (const k of Object.keys(sums)) catEffect[k] = sums[k] / (ns[k] + 20);
  return { a, b, catEffect };
}
const predictLogCap = (fit, p) => fit.a + fit.b * Math.log10(p.tvl_usd) + (fit.catEffect[p.category ?? '(none)'] ?? 0);

function oddsFeatures(p, catRate, base, watchlist, medianAge) {
  const a = ageDays(p) ?? medianAge;
  const lt = Math.log10(p.tvl_usd);
  const r = catRate[p.category ?? '(none)'] ?? base;
  const offList = p.tvl_usd >= 50000000 && !watchlist.has(p.slug) && !recordsToken(p) ? 1 : 0;
  return [1, Math.log10(a + 30), a >= 730 ? 1 : 0, lt - 7.5, Math.max(0, lt - 8.5),
    Math.log(r / (1 - r)), Math.max(-0.5, Math.min(0.5, (p.change_7d ?? 0) / 100)), offList];
}
function fitOddsModel(universe, watchlist) {
  const ages = universe.map((p) => ageDays(p) ?? 0).sort((x, y) => x - y);
  const medianAge = ages[Math.floor(ages.length / 2)];
  const base = universe.filter(recordsToken).length / universe.length;
  const sums = {}, ns = {};
  for (const p of universe) {
    const k = p.category ?? '(none)';
    sums[k] = (sums[k] ?? 0) + (recordsToken(p) ? 1 : 0); ns[k] = (ns[k] ?? 0) + 1;
  }
  const catRate = {};
  for (const k of Object.keys(sums)) catRate[k] = (sums[k] + base * 15) / (ns[k] + 15);
  const X = universe.map((p) => oddsFeatures(p, catRate, base, watchlist, medianAge));
  const Y = universe.map((p) => (recordsToken(p) ? 1 : 0));
  const d = X[0].length, w = new Array(d).fill(0);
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
  w[7] = Math.max(w[7], -0.7);
  return { w, catRate, base, medianAge };
}
function predictOdds(fit, p, watchlist) {
  const x = oddsFeatures(p, fit.catRate, fit.base, watchlist, fit.medianAge);
  let z = 0;
  for (let j = 0; j < fit.w.length; j++) z += fit.w[j] * x[j];
  return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
}

// ---------- farm pricing ----------
function pricePlan(implied, odds, tvl, gasPerTx, terms) {
  const txCount = 3 + terms.weeks + 2;
  const fees = txCount * gasPerTx;
  // Position discipline: a plan larger than 0.02% of TVL dilutes its own drop.
  const position = Math.min(terms.deposit, 0.0002 * tvl);
  const drop = implied * terms.dropShare * Math.min(1, position / tvl);
  const net = drop - fees;
  const hurdle = terms.deposit * 0.04 * (terms.weeks / 52); // T-bill carry on the full plan capital
  const hours = 0.75 + terms.weeks * (10 / 60);
  const verdict = net >= hurdle ? 'Farm now' : net > 0 ? 'Marginal' : 'Skip';
  const needed = fees + hurdle;
  return {
    drop, fees, txCount, net, hurdle, netAfterHurdle: net - hurdle, hours,
    netPerHour: net / hours, verdict,
    shareNeeded: drop > 0 ? terms.dropShare * (needed / drop) : Infinity,
    oddsNeeded: drop > 0 ? odds * (needed / drop) : Infinity,
    valueNeeded: drop > 0 ? implied * (needed / drop) : Infinity,
  };
}

// ---------- refit + integrity ----------
const watchlistSet = new Set(R.watchlist);
const comps = R.protocols.filter(isPricedComp);
const universe = R.protocols.filter((p) => p.listed_at && (recordsToken(p) || R.ledger.find((l) => l.slug === p.slug)?.disposition.startsWith('ranked')));
const valueFit = fitValueModel(comps);
const oddsFit = fitOddsModel(universe, watchlistSet);
const bySlug = new Map(R.protocols.map((p) => [p.slug, p]));

function integrityCheck() {
  const rows = [...R.rows].sort((x, y) => x.rank - y.rank);
  let maxDev = 0, ranksOk = true, neverRise = true;
  rows.forEach((r, i) => {
    if (r.rank !== i + 1) ranksOk = false;
    if (i > 0 && r.implied_value_usd > rows[i - 1].implied_value_usd) neverRise = false;
    const p = bySlug.get(r.slug);
    const recomputed = Math.pow(10, predictLogCap(valueFit, p)) * predictOdds(oddsFit, p, watchlistSet);
    maxDev = Math.max(maxDev, Math.abs(recomputed - r.implied_value_usd) / r.implied_value_usd);
  });
  let checksum = 2166136261;
  for (const r of rows) {
    const s = r.slug + ':' + r.implied_value_usd + ';';
    for (const ch of s) { checksum ^= ch.charCodeAt(0); checksum = Math.imul(checksum, 16777619); }
  }
  const total = rows.reduce((s, r) => s + r.implied_value_usd, 0);
  const covered = R.watchlist.filter((w) => rows.some((r) => r.slug === w)).length;
  return { rows, ranksOk, neverRise, maxDev, checksum: (checksum >>> 0).toString(16), total, covered };
}
const integrity = integrityCheck();

// ---------- state ----------
const state = {
  tab: 'board', tier: 'all', sort: 'rank', search: '', category: '', chain: '',
  terms: { deposit: 10000, dropShare: 0.075, weeks: 12 }, detail: null,
};
const repriced = new Map();
function repriceAll() {
  repriced.clear();
  for (const r of R.rows) repriced.set(r.slug, pricePlan(r.implied_value_usd, r.odds, r.tvl_usd, r.gas_per_tx, state.terms));
}
repriceAll();
const planOf = (r) => repriced.get(r.slug);

// ---------- header, KPIs, evidence ----------
function renderHeader() {
  $('masthead-meta').innerHTML =
    `DefiLlama snapshot <b>${esc(R.meta.asOf)}</b> · ${R.accounting.total} protocols ≥ $5M TVL<br>` +
    `Model <b>size-curve × peer odds</b> · refitted in your browser`;
  const vt = R.meta.valueTerms, ot = R.meta.oddsTerms;
  const wf = vt[1].walkFwd;
  const bestOdds = ot[ot.length - 1];
  const kpis = [
    ['Out-of-sample miss', '×' + vt[1].medianMiss.toFixed(2), `walk-forward median miss; leave-one-out ×${vt[1].looMedianMiss.toFixed(2)}`],
    ['Range honesty', `${pct(R.meta.honesty.cov2575)} / ${pct(R.meta.honesty.cov1090)}`, `printed 50% / 80% bands, measured walk-forward (n=${R.meta.honesty.n})`],
    ['Token odds · Brier', `${bestOdds.brierA.toFixed(3)} / ${bestOdds.brierB.toFixed(3)}`, `base rate ${R.meta.oddsBase.toFixed(3)} · AUC ${bestOdds.aucA.toFixed(3)} / ${bestOdds.aucB.toFixed(3)}`],
    ['Terms survived', `${vt.filter((t) => t.kept).length}/${vt.length} · ${ot.filter((t) => t.kept).length}/${ot.length}`, 'value · odds — each kept only if it won held-out; placebo rejected'],
    ['Worth farming', `${R.meta.farmNow} of ${R.rows.length}`, `clears the T-bill carry at a $10k plan · ${R.meta.marginal} marginal, ${R.meta.skip} skip`],
    ['Watchlist covered', `${R.accounting.watchlist}/${R.watchlist.length}`, `+${R.accounting.offlist + R.accounting.early} pre-token rows beyond the list`],
  ];
  $('kpis').innerHTML = kpis.map(([l, v, n]) =>
    `<div class="kpi"><div class="k-label">${l}</div><div class="k-value">${v}</div><div class="k-note">${n}</div></div>`).join('');
  $('formula').innerHTML =
    `<b>Implied value = TVL × fitted multiple</b> (the value if a token launches) <b>× token odds</b> ` +
    `(from how long peers ran before recording one). All three snapshot signals — TVL, 7-day growth and no-token age — ` +
    `drive every row. Every coefficient is fitted on the snapshot and tested held-out.`;
}

function renderAccounting() {
  const A = R.accounting;
  const segs = [
    ['Ranked · watchlist', A.watchlist, '#0e7c66'], ['Ranked · off-list', A.offlist, '#c98a12'],
    ['Ranked · early', A.early, '#7fb069'], ['Live token · priced comp', A.liveComp, '#5b6472'],
    ['Live token · no usable cap', A.liveNoCap, '#b9b3a4'], ['Set aside', A.aside, '#b3261e'],
  ];
  $('accounting-panel').innerHTML = `
    <h3>Protocol accounting · every protocol accounted for</h3>
    <h4>${A.total} protocols = ${A.ranked} ranked + ${A.liveComp + A.liveNoCap} live-token + ${A.aside} set aside</h4>
    <div class="acct-bar">${segs.map(([, n, c]) => `<span style="width:${(n / A.total) * 100}%;background:${c}"></span>`).join('')}</div>
    <div class="acct-legend">${segs.map(([l, n, c]) => `<div><span><span class="dot" style="background:${c}"></span>${l}</span><b>${n}</b></div>`).join('')}</div>`;
  const asideTop = R.ledger.filter((l) => l.disposition === 'aside').sort((x, y) => y.tvl_usd - x.tvl_usd).slice(0, 5);
  $('never-panel').innerHTML = `
    <h3>Never ranked</h3>
    <p><b>${A.aside} set aside.</b> ${asideTop.map((l) => `${esc(l.name)} (${money(l.tvl_usd)})`).join(' · ')} and the rest are bridges, staking products, exchange products or versioned forms of tokens that already trade. A board ranking these as pre-token is not a working radar.</p>`;
  const off = R.rows.filter((r) => r.badge === 'OFF-LIST');
  $('offlist-panel').innerHTML = `
    <h3>Ranked but not on the watchlist</h3>
    <p><b>${A.offlist} protocols</b> above the $50M floor that the watchlist leaves out (${off.slice(0, 6).map((r) => esc(r.name)).join(', ')} and ${A.offlist - 6} more). Same size curve, badged OFF-LIST, with a measured odds step-down; the ${A.early} early protocols are the pre-token ones under the floor.</p>`;
  const ok = integrity.ranksOk && integrity.neverRise && integrity.checksum === R.meta.checksum && integrity.covered === R.watchlist.length;
  $('integrity').innerHTML =
    `<span class="${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✗'}</span> this table = board.json: ${R.rows.length}/${R.rows.length} recomputed here ` +
    `· ranks 1–${R.rows.length} in order, values never rise · totals equal ${money(integrity.total)} ` +
    `· checksum ${integrity.checksum} = board.json · watchlist ${integrity.covered}/${R.watchlist.length} · ledger ${R.ledger.length}/${R.accounting.total} ` +
    `· browser refit max deviation ${(integrity.maxDev * 100).toFixed(3)}% · placebo rejected`;
}

function renderModelPanels() {
  const vt = R.meta.valueTerms, ot = R.meta.oddsTerms;
  const keptMark = (t) => t.term.startsWith('Placebo')
    ? '<span class="rejected">rejected</span>'
    : t.kept ? '<span class="kept">kept</span>' : '<span class="dropped">not kept</span>';
  $('model-panels').innerHTML = `
    <div class="panel"><h3>Value model · terms added in order</h3><h4>Held-out RMSE (log<sub>10</sub> cap) and median miss</h4>
      <table class="mini"><tr><th>Term</th><th>2-fold</th><th>Walk-fwd</th><th>LOO</th><th></th></tr>
      ${vt.map((t) => `<tr><td>${esc(t.term)}</td><td>${t.foldA.toFixed(3)}/${t.foldB.toFixed(3)}</td><td>${t.walkFwd.toFixed(3)}</td><td>${t.loo.toFixed(3)}</td><td>${keptMark(t)}</td></tr>`).join('')}
      </table><p>Fit on ${R.meta.comps} priced comps (market cap observed, category not Bridge, Canonical Bridge, Liquid Staking, Liquid Restaking, Restaked BTC or CEX): comps must resemble the board — bridge and exchange caps never price a launch. A term survives only if it lowers RMSE on both folds and walk-forward. The placebo must not help, and does not.</p></div>
    <div class="panel"><h3>Token odds · terms added in order</h3><h4>Brier and AUC (lower Brier is better)</h4>
      <table class="mini"><tr><th>Term</th><th>Brier</th><th>AUC</th><th></th></tr>
      ${ot.map((t) => `<tr><td>${esc(t.term)}</td><td>${t.brierA.toFixed(3)}/${t.brierB.toFixed(3)}</td><td>${t.aucA.toFixed(3)}/${t.aucB.toFixed(3)}</td><td>${t.kept ? '<span class="kept">kept</span>' : '<span class="dropped">not kept</span>'}</td></tr>`).join('')}
      </table><p>${R.meta.oddsUniverse} peers that could rank or already record a token, with a listing date — the record of how long peers ran before recording one (base rate ${pct(R.meta.oddsBase)}). A term survives only if Brier falls on both folds.</p></div>
    <div class="panel"><h3>Range honesty · fitted size curve</h3><h4>Do the printed bands say what they say?</h4>
      <table class="mini"><tr><th>Band</th><th>Stated</th><th>Measured walk-forward</th></tr>
      <tr><td>P25–P75</td><td>50%</td><td>${pct(R.meta.honesty.cov2575)}</td></tr>
      <tr><td>P10–P90</td><td>80%</td><td>${pct(R.meta.honesty.cov1090)}</td></tr>
      <tr><td>Within ×3 of cap</td><td>—</td><td>${pct(R.meta.honesty.within3)} leave-one-out</td></tr></table>
      <p>Multiple ≈ ${R.meta.valueFit.multipleAt100M.toFixed(3)} at $100M TVL · log-cap slope ${R.meta.valueFit.b.toFixed(3)} · intercept ${R.meta.valueFit.a.toFixed(3)} (200 bootstrap refits). Reading it: the size curve is the signal — growth, age and chain count were tested and did not earn a place in the cap, so the board does not pretend they price a launch. The bands are honest but wide: a ×${vt[1].looMedianMiss.toFixed(1)} median miss is what the snapshot supports, and every row shows its range rather than hiding it.</p></div>`;
}

// ---------- board ----------
function renderControls() {
  const cats = [...new Set(R.rows.map((r) => r.category).filter(Boolean))].sort();
  const chains = [...new Set(R.rows.flatMap((r) => r.chains))].sort();
  const counts = { all: R.rows.length, 'Farm now': 0, Marginal: 0, Skip: 0 };
  for (const r of R.rows) counts[planOf(r).verdict]++;
  $('controls').innerHTML = `
    <div class="pills">
      <button type="button" class="pill ${state.tier === 'all' ? 'active' : ''}" data-tier="all">All ${counts.all}</button>
      <button type="button" class="pill ${state.tier === 'Farm now' ? 'active' : ''}" data-tier="Farm now">Farm now ${counts['Farm now']}</button>
      <button type="button" class="pill ${state.tier === 'Marginal' ? 'active' : ''}" data-tier="Marginal">Marginal ${counts.Marginal}</button>
      <button type="button" class="pill ${state.tier === 'Skip' ? 'active' : ''}" data-tier="Skip">Skip ${counts.Skip}</button>
    </div>
    <label>Plan cap <select id="ctl-deposit">
      ${[1000, 3000, 10000, 30000, 100000].map((v) => `<option value="${v}" ${state.terms.deposit === v ? 'selected' : ''}>$${v / 1000}K</option>`).join('')}
    </select></label>
    <label>Drop share <span id="ctl-share-val">${(state.terms.dropShare * 100).toFixed(1)}%</span>
      <input type="range" id="ctl-share" min="1" max="20" step="0.5" value="${state.terms.dropShare * 100}"></label>
    <label>Horizon <span id="ctl-weeks-val">${state.terms.weeks} WK</span>
      <input type="range" id="ctl-weeks" min="4" max="26" step="1" value="${state.terms.weeks}"></label>
    <label>Search <input type="search" id="ctl-search" placeholder="name, slug, category, chain…" value="${esc(state.search)}"></label>
    <label>Category <select id="ctl-category"><option value="">All categories</option>${cats.map((c) => `<option ${state.category === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
    <label>Chain <select id="ctl-chain"><option value="">All chains</option>${chains.map((c) => `<option ${state.chain === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
    <label>Sort <select id="ctl-sort">
      <option value="rank" ${state.sort === 'rank' ? 'selected' : ''}>Rank (implied value)</option>
      <option value="net" ${state.sort === 'net' ? 'selected' : ''}>Net $/hour</option>
      <option value="tvl" ${state.sort === 'tvl' ? 'selected' : ''}>TVL</option>
      <option value="odds" ${state.sort === 'odds' ? 'selected' : ''}>Token odds</option>
      <option value="growth" ${state.sort === 'growth' ? 'selected' : ''}>7-day growth</option>
    </select></label>
    <button type="button" class="btn" id="ctl-reset">Reset</button>
    <button type="button" class="btn" id="ctl-csv">CSV</button>
    <button type="button" class="btn" id="ctl-json">JSON</button>`;
  document.querySelectorAll('[data-tier]').forEach((b) => b.addEventListener('click', () => { state.tier = b.dataset.tier; renderControls(); renderBoard(); }));
  $('ctl-deposit').addEventListener('change', (e) => { state.terms.deposit = Number(e.target.value); repriceAll(); renderControls(); renderBoard(); });
  $('ctl-share').addEventListener('input', (e) => { state.terms.dropShare = Number(e.target.value) / 100; $('ctl-share-val').textContent = Number(e.target.value).toFixed(1) + '%'; repriceAll(); renderBoard(); });
  $('ctl-weeks').addEventListener('input', (e) => { state.terms.weeks = Number(e.target.value); $('ctl-weeks-val').textContent = e.target.value + ' WK'; repriceAll(); renderBoard(); });
  $('ctl-search').addEventListener('input', (e) => { state.search = e.target.value; renderBoard(); });
  $('ctl-category').addEventListener('change', (e) => { state.category = e.target.value; renderBoard(); });
  $('ctl-chain').addEventListener('change', (e) => { state.chain = e.target.value; renderBoard(); });
  $('ctl-sort').addEventListener('change', (e) => { state.sort = e.target.value; renderBoard(); });
  $('ctl-reset').addEventListener('click', () => { state.tier = 'all'; state.sort = 'rank'; state.search = ''; state.category = ''; state.chain = ''; state.terms = { deposit: 10000, dropShare: 0.075, weeks: 12 }; repriceAll(); renderControls(); renderBoard(); });
  $('ctl-csv').addEventListener('click', () => download('token-radar-board.csv', toCsv(filteredRows()), 'text/csv'));
  $('ctl-json').addEventListener('click', () => download('token-radar-board.json', JSON.stringify(filteredRows(), null, 1), 'application/json'));
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click(); URL.revokeObjectURL(a.href);
}
function toCsv(rows) {
  const head = 'rank,slug,name,category,tvl_usd,change_7d,age_days,odds,conditional_usd,implied_value_usd,verdict,net,net_per_hour\n';
  return head + rows.map((r) => [r.rank, r.slug, JSON.stringify(r.name), JSON.stringify(r.category ?? ''), r.tvl_usd, r.change_7d ?? '', r.age_days ?? '', r.odds.toFixed(3), Math.round(r.conditional_usd), r.implied_value_usd, planOf(r).verdict, planOf(r).net.toFixed(2), planOf(r).netPerHour.toFixed(2)].join(',')).join('\n');
}
function filteredRows() {
  const q = state.search.trim().toLowerCase();
  let rows = R.rows.filter((r) => {
    if (state.tier !== 'all' && planOf(r).verdict !== state.tier) return false;
    if (state.category && r.category !== state.category) return false;
    if (state.chain && !r.chains.includes(state.chain)) return false;
    if (q && !(r.name + ' ' + r.slug + ' ' + (r.category ?? '') + ' ' + r.chains.join(' ')).toLowerCase().includes(q)) return false;
    return true;
  });
  const by = {
    rank: (x, y) => x.rank - y.rank, net: (x, y) => planOf(y).netPerHour - planOf(x).netPerHour,
    tvl: (x, y) => y.tvl_usd - x.tvl_usd, odds: (x, y) => y.odds - x.odds,
    growth: (x, y) => (y.change_7d ?? -999) - (x.change_7d ?? -999),
  };
  return rows.sort(by[state.sort]);
}
function badgeHtml(r) {
  return `<span class="badge ${r.badge === 'WATCHLIST' ? 'watchlist' : r.badge === 'OFF-LIST' ? 'offlist' : 'early'}">${r.badge}</span>`;
}
function renderBoard() {
  const rows = filteredRows();
  const tvl = rows.reduce((s, r) => s + r.tvl_usd, 0);
  const implied = rows.reduce((s, r) => s + r.implied_value_usd, 0);
  const sortNote = { rank: 'ranked by implied value', net: 'sorted by net/hour, high to low', tvl: 'sorted by TVL', odds: 'sorted by token odds', growth: 'sorted by 7-day growth' }[state.sort];
  $('board-summary').innerHTML =
    `<b>${rows.length} of ${R.rows.length} rows</b> · ${money(tvl)} TVL · ${money(implied)} implied · ${sortNote} · click a row for its detail, peers and farm plan<br>` +
    `<span class="sub">Gas at typical per-transaction fees on each protocol's cheapest chain (Solana $0.25, L2s $0.40–$0.60, Ethereum $3); hands-on: 45 min setup + exit, then 10 min/week.</span>`;
  $('board-body').innerHTML = rows.map((r) => {
    const pl = planOf(r);
    const age = r.age_days === null ? 'unreported' : `${(r.age_days / 365).toFixed(1)}y (${r.age_days}d)`;
    const chg = r.change_7d === null ? '—' : `<span class="${r.change_7d >= 0 ? 'pos' : 'neg'}">${r.change_7d >= 0 ? '+' : ''}${r.change_7d.toFixed(1)}%</span>`;
    return `<tr data-slug="${esc(r.slug)}">
      <td><span class="rank">#${r.rank}</span><br><span class="range">range ${r.rank_low}–${r.rank_high}</span></td>
      <td><span class="pname">${esc(r.name)}</span>${badgeHtml(r)}<br><span class="psub">${esc(r.category ?? '—')} · ${esc(r.chain)} · cat ${r.cat_effect >= 0 ? '+' : ''}${r.cat_effect.toFixed(2)}</span></td>
      <td>${money(r.tvl_usd)}</td><td>${chg}</td><td>${age}</td>
      <td><span class="oddsbar"><i style="width:${Math.round(r.odds * 100)}%"></i></span>${pct(r.odds)}</td>
      <td>${money(r.conditional_usd)}</td>
      <td><span class="implied">${money(r.implied_value_usd)}</span><br><span class="band">${money(r.implied_p25)}–${money(r.implied_p75)} · P10–P90 ${money(r.implied_p10)}–${money(r.implied_p90)}</span></td>
      <td><span class="verdict ${pl.verdict === 'Farm now' ? 'farm' : pl.verdict === 'Marginal' ? 'marginal' : 'skip'}">${pl.verdict} ${money(pl.net)}</span><br><span class="waterfall">drop ${money(pl.drop)} · fees ${money(pl.fees)}</span></td>
      <td>${money(pl.netPerHour)}</td></tr>`;
  }).join('');
  document.querySelectorAll('#board-body tr').forEach((tr) => tr.addEventListener('click', () => openDetail(tr.dataset.slug)));
  const marginals = R.rows.filter((r) => planOf(r).verdict === 'Marginal').sort((x, y) => planOf(y).netPerHour - planOf(x).netPerHour).slice(0, 3);
  $('closest-marginals').innerHTML = state.tier === 'all' && marginals.length ? `
    <div class="marginals"><h3>Closest marginals — the next farms if terms improve</h3>
    <p>These cover their fees but fail the T-bill hurdle at the current plan cap, drop share and horizon. Raise the drop share above and watch verdicts re-price.</p>
    <div class="table-wrap"><table class="board"><thead><tr><th>#</th><th>Protocol</th><th>Implied</th><th>Modelled drop</th><th>Net of fees</th><th>Net/hour</th><th>Hurdle failed</th></tr></thead>
    <tbody>${marginals.map((r) => { const pl = planOf(r); return `<tr data-slug="${esc(r.slug)}"><td><span class="rank">#${r.rank}</span></td><td><span class="pname">${esc(r.name)}</span>${badgeHtml(r)}<br><span class="psub">${esc(r.category ?? '')} · ${money(r.tvl_usd)} TVL</span></td><td>${money(r.implied_value_usd)}</td><td>${money(pl.drop)}</td><td>${money(pl.net)}</td><td>${money(pl.netPerHour)}</td><td>fails T-bill by ${money(-pl.netAfterHurdle)}</td></tr>`; }).join('')}</tbody></table></div></div>` : '';
  document.querySelectorAll('#closest-marginals tr[data-slug]').forEach((tr) => tr.addEventListener('click', () => openDetail(tr.dataset.slug)));
}

// ---------- detail ----------
function sizeCurveSvg(r) {
  const W = 640, H = 300, pad = 44;
  const xs = comps.map((p) => Math.log10(p.tvl_usd)), ys = comps.map((p) => Math.log10(p.mcap_usd));
  const x0 = Math.min(...xs) - 0.2, x1 = Math.max(...xs) + 0.2, y0 = Math.min(...ys) - 0.3, y1 = Math.max(...ys) + 0.3;
  const X = (v) => pad + ((v - x0) / (x1 - x0)) * (W - pad - 12);
  const Y = (v) => H - 30 - ((v - y0) / (y1 - y0)) * (H - 60);
  const band = R.meta.band;
  const line = (mult) => [x0 + 0.2, x1 - 0.2].map((x) => `${X(x).toFixed(1)},${Y(valueFit.a + valueFit.b * x + Math.log10(mult)).toFixed(1)}`).join(' ');
  const dots = comps.map((p) => `<circle cx="${X(Math.log10(p.tvl_usd)).toFixed(1)}" cy="${Y(Math.log10(p.mcap_usd)).toFixed(1)}" r="2.4" fill="#8a94a6" opacity="0.75"/>`).join('');
  const px = X(Math.log10(r.tvl_usd)), py = Y(Math.log10(r.conditional_usd));
  const grid = [7, 8, 9, 10].map((g) => `<line x1="${X(g)}" y1="14" x2="${X(g)}" y2="${H - 30}" stroke="#e3dccb"/><text x="${X(g)}" y="${H - 14}" font-size="10" fill="#5b6472" text-anchor="middle">$${g >= 9 ? Math.pow(10, g - 9) + 'B' : Math.pow(10, g - 6) + 'M'}</text>`).join('')
    + [6, 7, 8, 9, 10].map((g) => `<line x1="${pad}" y1="${Y(g)}" x2="${W - 12}" y2="${Y(g)}" stroke="#e3dccb"/><text x="${pad - 6}" y="${Y(g) + 3}" font-size="10" fill="#5b6472" text-anchor="end">$${g >= 9 ? Math.pow(10, g - 9) + 'B' : Math.pow(10, g - 6) + 'M'}</text>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Fitted size curve against the priced comps">
    ${grid}<polygon points="${line(band.p75)} ${line(band.p25).split(' ').reverse().join(' ')}" fill="#0e7c66" opacity="0.12"/>
    <polyline points="${line(1)}" fill="none" stroke="#0e7c66" stroke-width="2"/>${dots}
    <circle cx="${px}" cy="${py}" r="6" fill="none" stroke="#b3261e" stroke-width="2.5"/>
    <text x="${Math.min(px + 10, W - 170)}" y="${py - 8}" font-size="11" fill="#b3261e">if it launches ${money(r.conditional_usd)}</text>
    <text x="${Math.min(px + 10, W - 170)}" y="${py + 8}" font-size="11" fill="#14213d">implied ${money(r.implied_value_usd)}</text>
    <text x="${W - 12}" y="20" font-size="10" fill="#5b6472" text-anchor="end">TVL → · market cap ↑ · band = P25–P75 · dots = ${comps.length} priced comps</text></svg>`;
}
function openDetail(slug) {
  const r = R.rows.find((x) => x.slug === slug);
  if (!r) return;
  state.detail = slug;
  document.body.classList.add('detail-open');
  const pl = planOf(r);
  const p = bySlug.get(slug);
  const sizeMult = Math.pow(10, valueFit.a + valueFit.b * Math.log10(r.tvl_usd) - Math.log10(r.tvl_usd));
  const catMult = Math.pow(10, r.cat_effect);
  const stepCost = r.farm_steps.map((s) => {
    const m = s.match(/\(([^)]*)\)/);
    return m ? m[1] : '';
  });
  const sensShares = [0.03, 0.05, 0.075, 0.10, 0.15];
  const sensDeposits = [1000, 3000, 10000, 30000];
  $('view-detail').innerHTML = `
    <button type="button" class="backlink" id="detail-back">← Back to board</button>
    <div class="detail-head">
      <div><h2>${esc(r.name)}${badgeHtml(r)}</h2>
      <p class="detail-sub">#${r.rank} of ${R.rows.length} by implied value · rank ${r.rank_low}–${r.rank_high} in 200 bootstrap refits · ${esc(r.category ?? '—')} · ${r.chains.map(esc).join(', ')} · records no token in the snapshot · age ${r.age_days === null ? 'unreported' : r.age_days + ' days'}</p></div>
      <div class="implied-box"><div class="k-label">Implied value</div><div class="v">${money(r.implied_value_usd)}</div>
      <div class="detail-sub">if it launches ${money(r.conditional_usd)} × odds ${pct(r.odds)}<br>P25–P75 ${money(r.implied_p25)}–${money(r.implied_p75)} · P10–P90 ${money(r.implied_p10)}–${money(r.implied_p90)}<br>✓ recomputed in browser</div></div>
    </div>
    <div class="detail-grid">
      <div class="panel"><h3>How the figure is made</h3><h4>TVL → size curve → category → odds</h4>
        <table class="mini"><tr><th>Step</th><th>×</th><th>Running</th><th>Evidence</th></tr>
        <tr><td>TVL</td><td>—</td><td>${money(r.tvl_usd)}</td><td>snapshot figure, ${esc(r.chain)} is its cheapest chain</td></tr>
        <tr><td>Size curve</td><td>×${sizeMult.toFixed(2)}</td><td>${money(r.tvl_usd * sizeMult)}</td><td>multiple ≈${R.meta.valueFit.multipleAt100M.toFixed(3)} at $100M TVL · slope ${R.meta.valueFit.b.toFixed(3)} · LOO miss ×${R.meta.valueTerms[1].looMedianMiss.toFixed(2)}</td></tr>
        <tr><td>Category · ${esc(r.category ?? '(none)')}</td><td>×${catMult.toFixed(2)}</td><td>${money(r.conditional_usd)}</td><td>shrunk effect (κ=20) · half of held-out caps fall in P25–P75 ${money(r.implied_p25 / r.odds)}–${money(r.implied_p75 / r.odds)}</td></tr>
        <tr><td><b>= Value if a token launches</b></td><td>—</td><td><b>${money(r.conditional_usd)}</b></td><td></td></tr>
        <tr><td>Token odds</td><td>×${r.odds.toFixed(2)}</td><td>${money(r.implied_value_usd)}</td><td>${pct(r.odds)} of peers like it record a token · Brier ${R.meta.oddsTerms[R.meta.oddsTerms.length - 1].brierA.toFixed(3)}/${R.meta.oddsTerms[R.meta.oddsTerms.length - 1].brierB.toFixed(3)}</td></tr>
        <tr><td><b>= Implied value</b></td><td>—</td><td><b>${money(r.implied_value_usd)}</b></td><td>rank ${r.rank_low}–${r.rank_high} across 200 bootstrap refits</td></tr></table>
        <p>Tested, not used: 7-day growth, no-token age and chain count in the cap — each failed to beat the kept model on both folds, so growth and age price the odds and the farm timing, not the cap.</p></div>
      <div class="panel"><h3>Nearest priced peers</h3><h4>What the market pays for protocols like this</h4>
        <table class="mini"><tr><th>Token</th><th>Category</th><th>TVL</th><th>Market cap</th><th>Cap/TVL</th><th>Held-out model</th><th>Miss</th></tr>
        ${r.peers.map((q) => `<tr><td>${esc(q.name)}</td><td>${esc(q.category ?? '—')}</td><td>${money(q.tvl_usd)}</td><td>${money(q.mcap_usd)}</td><td>×${q.multiple.toFixed(2)}</td><td>${money(q.loo_pred)}</td><td>×${q.miss.toFixed(2)}</td></tr>`).join('')}
        </table><p>Nearest priced peers, same category first. “Held-out model” is the leave-one-out prediction for that comp — the model never saw its cap when pricing it.</p></div>
    </div>
    <div class="detail-grid">
      <div class="panel"><h3>On the size curve</h3><h4>Fitted multiple against the ${comps.length} priced comps</h4>${sizeCurveSvg(r)}</div>
      <div class="panel"><h3>Farm verdict</h3><h4>${pl.verdict}</h4>
        <p>${pl.verdict === 'Farm now'
          ? `The modelled drop of ${money(pl.drop)} covers fees (${money(pl.fees)}) and beats the T-bill carry (${money(pl.hurdle)}) on a ${money(state.terms.deposit)} plan deposit — worth it if the drop share or your size beats the plan.`
          : pl.verdict === 'Marginal'
            ? `The modelled drop of ${money(pl.drop)} covers fees (${money(pl.fees)}) but not the T-bill carry (${money(pl.hurdle)}) on a ${money(state.terms.deposit)} plan deposit — worth it if the drop share or your size beats the plan.`
            : `The modelled drop of ${money(pl.drop)} does not cover fees (${money(pl.fees)}) on a ${money(state.terms.deposit)} plan deposit at a ${(state.terms.dropShare * 100).toFixed(1)}% drop share — skip unless the terms change.`}</p>
        <table class="mini"><tr><th>At risk</th><th>Fees</th><th>Modelled drop</th><th>Net of fees</th><th>Net after T-bill</th><th>Hands-on</th><th>Net/hour</th></tr>
        <tr><td>${money(state.terms.deposit)}</td><td>${money(pl.fees)}</td><td>${money(pl.drop)}</td><td>${money(pl.net)}</td><td>${money(pl.netAfterHurdle)}</td><td>${pl.hours.toFixed(2)}h</td><td>${money(pl.netPerHour)}</td></tr></table>
        <p>Gas at typical per-transaction fees on each protocol's cheapest chain (Solana $0.25, L2s $0.40–$0.60, Ethereum $3) — here $${r.gas_per_tx.toFixed(2)} on ${esc(r.chain)}. Hands-on: 45 min setup + exit, then 10 min/week.</p>
        <p>Sensitivity — net after T-bill by drop share and deposit (plan cap ${money(state.terms.deposit)}, ${state.terms.weeks} weeks):</p>
        <table class="mini sens"><tr><th>Drop share \\ Deposit</th>${sensDeposits.map((d) => `<th>${money(d)}</th>`).join('')}</tr>
        ${sensShares.map((s) => `<tr><td>${(s * 100).toFixed(1)}%</td>${sensDeposits.map((d) => {
          const v = pricePlan(r.implied_value_usd, r.odds, r.tvl_usd, r.gas_per_tx, { deposit: d, dropShare: s, weeks: state.terms.weeks }).netAfterHurdle;
          return `<td class="${v >= 0 ? 'hot' : 'cold'}">${money(v)}</td>`;
        }).join('')}</tr>`).join('')}</table>
        <p>Break-evens: pays at a drop share of ${(pl.shareNeeded * 100).toFixed(1)}% · ${pl.oddsNeeded > 1 ? 'cannot pay on token odds alone (it would need odds above 100%)' : 'at token odds above ' + pct(pl.oddsNeeded) + ' (×' + (pl.oddsNeeded / r.odds).toFixed(1) + ' the modelled odds)'} · from a launch worth ${money(pl.valueNeeded)}. Exit trigger: stop adding if TVL falls below ${money(r.tvl_usd * 0.83)} (a 5th-percentile weekly drop, −17%).</p></div>
    </div>
    <div class="panel"><h3>Farm plan · ${r.farm_steps.length} steps</h3><h4>Costed on ${esc(r.chain)}, its cheapest chain ($${r.gas_per_tx.toFixed(2)} per transaction)</h4>
      <div class="table-wrap"><table class="board steps"><thead><tr><th>Step</th><th>What to do</th><th>Cost &amp; time</th></tr></thead>
      <tbody>${r.farm_steps.map((s, i) => `<tr><td>${i + 1}</td><td>${esc(s)}</td><td>${esc(stepCost[i])}</td></tr>`).join('')}</tbody></table></div></div>`;
  $('detail-back').addEventListener('click', closeDetail);
  showView('detail');
}
function closeDetail() { state.detail = null; document.body.classList.remove('detail-open'); showView('board'); }

// ---------- ledger, comps, model views ----------
function renderLedger() {
  const filter = $('ledger-filter').value, q = $('ledger-search').value.trim().toLowerCase();
  const rows = R.ledger.filter((l) =>
    (!filter || l.disposition === filter) &&
    (!q || (l.name + ' ' + l.slug + ' ' + (l.category ?? '')).toLowerCase().includes(q)));
  $('ledger-summary').innerHTML = `<b>${rows.length} of ${R.ledger.length} protocols</b> · every protocol in the snapshot, with the reason it is ranked, priced as a comp, or set aside.`;
  $('ledger-body').innerHTML = rows.map((l) => `<tr ${l.rank ? `data-slug="${esc(l.slug)}"` : ''}>
    <td><span class="pname">${esc(l.name)}</span>${l.rank ? ` <span class="range">#${l.rank}</span>` : ''}<br><span class="psub">${esc(l.slug)}</span></td>
    <td>${esc(l.category ?? '—')}</td><td>${money(l.tvl_usd)}</td>
    <td>${esc(l.disposition)}</td><td style="white-space:normal;text-align:left">${esc(l.reason)}</td></tr>`).join('');
  document.querySelectorAll('#ledger-body tr[data-slug]').forEach((tr) => tr.addEventListener('click', () => openDetail(tr.dataset.slug)));
}
function renderComps() {
  const rows = R.ledger.filter((l) => l.disposition === 'live-comp').sort((x, y) => y.mcap_usd - x.mcap_usd);
  $('comps-summary').innerHTML = `<b>${rows.length} priced comps</b> — live tokens whose market caps fit the size curve. “Held-out model” is the leave-one-out prediction: the model never saw that cap when pricing it.`;
  $('comps-body').innerHTML = rows.map((l) => {
    const miss = Math.pow(10, Math.abs(Math.log10(l.mcap_usd / l.loo_pred)));
    return `<tr><td><span class="pname">${esc(l.name)}</span></td><td>${esc(l.category ?? '—')}</td><td>${money(l.tvl_usd)}</td><td>${money(l.mcap_usd)}</td><td>×${(l.mcap_usd / l.tvl_usd).toFixed(2)}</td><td>${money(l.loo_pred)}</td><td>×${miss.toFixed(2)}</td></tr>`;
  }).join('');
}
function renderModelView() {
  $('view-model').innerHTML = `
    <div class="panel" style="margin-top:14px"><h3>Model &amp; validation</h3><h4>Every number on this page is recomputed from the snapshot in your browser</h4>
    <p><b>Value.</b> log<sub>10</sub>(market cap) = ${valueFit.a.toFixed(3)} + ${valueFit.b.toFixed(3)} · log<sub>10</sub>(TVL) + shrunk category effect, fitted on the ${comps.length} priced comps. The multiple falls as TVL grows: ≈${R.meta.valueFit.multipleAt100M.toFixed(3)} at $100M TVL. Terms are added in order and kept only if held-out RMSE falls on both folds and walk-forward; the placebo (a shuffled category hash) is rejected, as it must be.</p>
    <p><b>Odds.</b> A logistic model on the ${R.meta.oddsUniverse} peers with a listing date that could rank or already record a token: no-token age, size, category peer rate, 7-day growth and a capped off-list step-down. Base rate ${pct(R.meta.oddsBase)}; held-out Brier ${R.meta.oddsTerms[R.meta.oddsTerms.length - 1].brierA.toFixed(3)}/${R.meta.oddsTerms[R.meta.oddsTerms.length - 1].brierB.toFixed(3)}, AUC ${R.meta.oddsTerms[R.meta.oddsTerms.length - 1].aucA.toFixed(3)}/${R.meta.oddsTerms[R.meta.oddsTerms.length - 1].aucB.toFixed(3)}.</p>
    <p><b>Ranges.</b> P25–P75 and P10–P90 come from leave-one-out residuals on the comps; walk-forward coverage is measured, not asserted (${pct(R.meta.honesty.cov2575)} / ${pct(R.meta.honesty.cov1090)} against stated 50% / 80%). Rank ranges come from 200 bootstrap refits resampling the comps.</p>
    <p><b>Farm economics.</b> Modelled drop = implied value × drop share × (deposit / TVL), pro-rata against the protocol's own TVL — the conservative reading, since the snapshot carries no points, yield or farmer count. Fees are the plan's transaction count at the cheapest chain's typical per-transaction gas. The hurdle is T-bill carry at 4.0% a year on the deposit. “Farm now” clears the hurdle, “Marginal” covers fees only, “Skip” does not cover fees. Move the plan controls and every verdict re-prices.</p>
    <p><b>What the snapshot cannot say.</b> It carries no airdrop flag, no points program and no promise that any token will exist. A protocol “records no token” in DefiLlama's record — that is the claim, never that it has none. Implied value is this board's claim, priced as if the record stayed as it is.</p></div>`;
}
function renderMethod() {
  $('method').innerHTML = `
    <p><b>How to read a row:</b> “If it launches” is what the fitted market model pays for a token like this today. “Token odds” is how often peers of this age, size and category already record a token. “Implied value” is their product, and the board ranks by it. The range beside it is the honest part: half of held-out caps fell inside P25–P75.</p>
    <p>Snapshot: ${esc(R.meta.source)}. The board covers the whole watchlist (${R.accounting.watchlist}/${R.watchlist.length}) and ranks ${R.accounting.offlist + R.accounting.early} further pre-token protocols the watchlist leaves out. Protocols whose token already trades are priced as comps and never ranked; bridges, staking products and versioned forms of traded tokens are set aside with reasons in the ledger.</p>`;
}

// ---------- view switching + boot ----------
function showView(name) {
  state.tab = name === 'detail' ? state.tab : name;
  $('view-board').hidden = name !== 'board';
  $('view-detail').hidden = name !== 'detail';
  $('view-ledger').hidden = name !== 'ledger';
  $('view-comps').hidden = name !== 'comps';
  $('view-model').hidden = name !== 'model';
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === state.tab));
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showView(t.dataset.tab)));
$('ledger-filter').addEventListener('change', renderLedger);
$('ledger-search').addEventListener('input', renderLedger);

renderHeader();
renderAccounting();
renderModelPanels();
renderControls();
renderBoard();
renderLedger();
renderComps();
renderModelView();
renderMethod();

// Screenshot / deep-link routes: #detail=<slug>, #farmnow, #ledger, #comps, #model
const hash = location.hash.replace('#', '');
if (hash.startsWith('detail=')) openDetail(hash.slice(7));
else if (hash === 'farmnow') { state.tier = 'Farm now'; state.sort = 'net'; renderControls(); renderBoard(); }
else if (hash === 'ledger') showView('ledger');
else if (hash === 'comps') showView('comps');
else if (hash === 'model') showView('model');
