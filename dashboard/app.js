// Token Launch Radar dashboard.
//
// Everything on this page renders from window.RADAR, the data file the
// program writes beside the page from the same run that produced
// board.json: the cover numbers, the ranked rows, each detail view and
// the validation table all come from that one object, so the page can
// never show a figure the model did not compute.
//
// Ranking recap for anyone reading the source: conditional value is a
// Huber-robust ridge estimate of log10(market cap) over a log-TVL size
// curve; launch odds is a ridge logistic estimate that a protocol
// records a token, with shrunk peer launch rates; expected value is
// their product and the board ranks by it. Farm net per hour prices a
// $1,000, twelve-week scenario (27 transactions, 6.75 hours, a 10%
// community pool split 55% by capital share and 45% by activity).

(function () {
  var R = window.RADAR;
  if (!R) return;

  function el(id) { return document.getElementById(id); }
  function money(v) {
    if (v === null || v === undefined) return '—';
    var a = Math.abs(v);
    if (a >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'k';
    return '$' + Math.round(v);
  }
  function pct(v) { return v === null || v === undefined ? '—' : (v > 0 ? '+' : '') + v.toFixed(1) + '%'; }
  function ageText(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days < 365) return days + 'd';
    return (days / 365).toFixed(1) + 'y';
  }
  function esc(t) {
    return String(t === null || t === undefined ? '' : t)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function verdictClass(v) {
    return v === 'Farm hard' ? 'v-hard' : v === 'Farm' ? 'v-farm' : v === 'Selective' ? 'v-sel' : v === 'Watch' ? 'v-watch' : 'v-skip';
  }

  var state = { q: '', cat: '', chain: '', verdict: '', watchOnly: false, sort: 'rank', view: 'board', selected: null };

  // Hash presets let a screenshot (or a shared link) open an exact view:
  // #detail=<slug>, #cat=<category>, #verdict=<verdict>, #view=live.
  function applyHash() {
    var h = window.location.hash.replace(/^#/, '');
    if (!h) return;
    h.split('&').forEach(function (pair) {
      var kv = pair.split('=');
      var k = kv[0], v = decodeURIComponent(kv[1] || '');
      if (k === 'detail') state.selected = v;
      if (k === 'cat') state.cat = v;
      if (k === 'chain') state.chain = v;
      if (k === 'verdict') state.verdict = v;
      if (k === 'watch') state.watchOnly = v === '1';
      if (k === 'sort') state.sort = v;
      if (k === 'view') state.view = v;
      if (k === 'q') state.q = v;
    });
  }

  function renderMeta() {
    el('snapmeta').innerHTML =
      '<b>Snapshot ' + esc(R.as_of) + '</b>' +
      'Model ' + esc(R.model_version) + ' · watchlist floor ' + money(R.floor_usd) + '<br>' +
      esc(R.source.replace(/^DefiLlama\s+/, 'DefiLlama · ').split(', fetched')[0]);
    var ig = R.integrity;
    var chips = [
      '<span class="chip"><b>' + ig.counted + '</b> protocols counted</span>',
      '<span class="chip"><b>' + ig.live + '</b> already record a token</span>',
      '<span class="chip"><b>' + ig.pre_token + '</b> record no token</span>',
      '<span class="chip good"><b>' + ig.ranked + '</b> ranked on the board</span>',
      '<span class="chip good">watchlist covered <b>' + ig.watchlist_covered + '/' + ig.watchlist_total + '</b></span>',
    ];
    var excludedTotal = ig.excluded.reduce(function (a, e) { return a + e.count; }, 0);
    chips.push('<span class="chip warn"><b>' + excludedTotal + '</b> pre-token products excluded with reasons (methodology)</span>');
    el('integrity').innerHTML = chips.join('');
    el('footline').textContent =
      'Snapshot ' + R.as_of + ' · ' + R.source + ' · board of ' + R.rows.length +
      ' ranked pre-token protocols from ' + ig.counted + ' counted.';
  }

  function renderKpis() {
    var v = R.validation;
    var top = R.rows[0];
    var farmable = R.rows.filter(function (r) { return r.farm.verdict === 'Farm hard' || r.farm.verdict === 'Farm'; }).length;
    el('kpis').innerHTML =
      '<div class="kpi"><div class="label">Launch-odds AUC, held out</div>' +
      '<div class="value">' + v.odds_auc_seed_a.toFixed(3) + ' <span class="unit">/ ' + v.odds_auc_seed_b.toFixed(3) + '</span></div>' +
      '<div class="note">Logistic + forest ensemble, two 5-fold CVs over all ' + v.odds_train_rows + ' protocols. Peer-rate-only baseline: ' + v.odds_baseline_auc.toFixed(3) + '.</div></div>' +
      '<div class="kpi"><div class="label">Value-model AUC, held out</div>' +
      '<div class="value">' + v.value_auc_mcap_seed_a.toFixed(3) + ' <span class="unit">/ ' + v.value_auc_mcap_seed_b.toFixed(3) + '</span></div>' +
      '<div class="note">Two-target blend, recalibrated. TVL alone scores ' + v.value_baseline_tvl_auc.toFixed(3) + '; median held-out error ' + v.value_median_error_factor + '&times;.</div></div>' +
      '<div class="kpi"><div class="label">Board coverage</div>' +
      '<div class="value">' + R.integrity.ranked + ' <span class="unit">ranked</span></div>' +
      '<div class="note">Every rankable pre-token protocol, watchlist ' + R.integrity.watchlist_covered + '/' + R.integrity.watchlist_total + ' included; ' + farmable + ' clear the Farm bar.</div></div>' +
      '<div class="kpi"><div class="label">Top expected value</div>' +
      '<div class="value">' + money(top.implied_value_usd) + '</div>' +
      '<div class="note">' + esc(top.name) + ': ' + money(top.conditional_value_usd) + ' conditional &times; ' + Math.round(top.launch_odds * 100) + '% launch odds.</div></div>';
  }

  function fillFilters() {
    var cats = [];
    var chains = [];
    R.rows.forEach(function (r) {
      if (r.category && cats.indexOf(r.category) < 0) cats.push(r.category);
      r.chains.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
    });
    cats.sort(); chains.sort();
    el('cat').innerHTML = '<option value="">All categories</option>' + cats.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('');
    el('chain').innerHTML = '<option value="">All chains</option>' + chains.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('');
    el('cat').value = state.cat;
    el('chain').value = state.chain;
    el('verdict').value = state.verdict;
    el('sort').value = state.sort;
    el('q').value = state.q;
    el('watchOnly').checked = state.watchOnly;
  }

  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    var rows = R.rows.filter(function (r) {
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && r.chains.indexOf(state.chain) < 0) return false;
      if (state.verdict && r.farm.verdict !== state.verdict) return false;
      if (state.watchOnly && !r.watchlist) return false;
      if (q && (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var key = {
      rank: function (r) { return r.rank; },
      conditional: function (r) { return -r.conditional_value_usd; },
      odds: function (r) { return -r.launch_odds; },
      tvl: function (r) { return -r.tvl_usd; },
      growth: function (r) { return -(r.change_7d === null ? -999 : r.change_7d); },
      net: function (r) { return -r.farm.net_per_hour; },
    }[state.sort];
    return rows.sort(function (a, b) { return key(a) - key(b) || a.rank - b.rank; });
  }

  function renderBoard() {
    var live = state.view === 'live';
    el('boardTable').hidden = live;
    el('liveWrap').hidden = !live;
    el('viewBoard').className = live ? '' : 'on';
    el('viewLive').className = live ? 'on' : '';
    if (live) {
      el('liveRows').innerHTML = R.live.map(function (r, i) {
        return '<tr><td class="rank">' + (i + 1) + '</td>' +
          '<td><span class="pname">' + esc(r.name) + '</span><span class="pslug">' + esc(r.slug) + '</span></td>' +
          '<td>' + esc(r.category || '—') + '</td>' +
          '<td class="num">' + money(r.tvl_usd) + '</td>' +
          '<td class="num">' + money(r.mcap_usd) + '</td>' +
          '<td class="num">' + (r.multiple === null ? '—' : r.multiple.toFixed(2) + '&times;') + '</td>' +
          '<td class="num ' + ((r.change_7d || 0) >= 0 ? 'pos' : 'neg') + '">' + pct(r.change_7d) + '</td></tr>';
      }).join('');
      el('count').textContent = 'Top ' + R.live.length + ' live-token protocols by market cap (training market, not ranked)';
      return;
    }
    var rows = filteredRows();
    if (rows.length && !rows.some(function (r) { return r.slug === state.selected; })) {
      state.selected = rows[0].slug;
    }
    el('count').textContent = rows.length + ' of ' + R.rows.length + ' ranked protocols';
    el('rows').innerHTML = rows.map(function (r) {
      var sel = state.selected === r.slug ? ' class="selected"' : '';
      return '<tr data-slug="' + esc(r.slug) + '"' + sel + '>' +
        '<td class="rank">' + r.rank + '</td>' +
        '<td><span class="pname">' + esc(r.name) + '</span>' + (r.watchlist ? '<span class="wbadge">WATCHLIST</span>' : '') +
        '<span class="pslug">' + esc(r.slug) + ' · ' + esc(r.chains.slice(0, 3).join(', ')) + (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num ' + ((r.change_7d || 0) >= 0 ? 'pos' : 'neg') + '">' + pct(r.change_7d) + '</td>' +
        '<td class="num">' + ageText(r.age_days) + '</td>' +
        '<td class="num">' + money(r.conditional_value_usd) + '</td>' +
        '<td><span class="oddsbar"><span class="track"><span class="fill" style="width:' + Math.round(r.launch_odds * 100) + '%"></span></span>' + Math.round(r.launch_odds * 100) + '%</span></td>' +
        '<td class="num"><b>' + money(r.implied_value_usd) + '</b></td>' +
        '<td class="num"><span class="verdict ' + verdictClass(r.farm.verdict) + '">' + esc(r.farm.verdict) + '</span>' +
        '<span class="net">' + (r.farm.net_per_hour >= 0 ? '$' : '-$') + Math.abs(r.farm.net_per_hour).toFixed(2) + '/hr</span></td></tr>';
    }).join('');
    Array.prototype.forEach.call(el('rows').querySelectorAll('tr'), function (tr) {
      tr.addEventListener('click', function () { select(tr.getAttribute('data-slug'), true); });
    });
    renderDetail();
  }

  function select(slug, scroll) {
    state.selected = slug;
    renderBoard();
    renderDetail();
    if (scroll && window.innerWidth <= 1080) el('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderDetail() {
    var r = R.rows.filter(function (x) { return x.slug === state.selected; })[0] || R.rows[0];
    if (!r) return;
    var f = r.farm;
    var steps = r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    el('detail').innerHTML =
      '<h2>#' + r.rank + ' ' + esc(r.name) + (r.watchlist ? '<span class="wbadge">WATCHLIST</span>' : '') + '</h2>' +
      '<p class="dsub">' + esc(r.slug) + ' · ' + esc(r.category || 'Uncategorised') + ' · ' + esc(r.chains.join(', ')) +
      '<br>Records no token in the snapshot of ' + esc(R.as_of) + (r.listed_at ? '; tracked since ' + esc(r.listed_at) : '; listing date not reported') + '.</p>' +
      '<div class="dgrid">' +
      '<div class="dcell"><div class="l">Expected value</div><div class="v">' + money(r.implied_value_usd) + '</div><div class="n">rank ' + r.rank + ' of ' + R.rows.length + '</div></div>' +
      '<div class="dcell"><div class="l">Farm verdict</div><div class="v">' + esc(f.verdict) + '</div><div class="n">' + (f.net_per_hour >= 0 ? '$' : '-$') + Math.abs(f.net_per_hour).toFixed(2) + '/hr on $1k · ' + (f.net_per_hour_large >= 0 ? '$' : '-$') + Math.abs(f.net_per_hour_large).toFixed(2) + '/hr on $5k</div></div>' +
      '<div class="dcell"><div class="l">Conditional value</div><div class="v">' + money(r.conditional_value_usd) + '</div><div class="n">' + r.value_multiple.toFixed(2) + '&times; TVL if it traded today<br>range ' + money(r.conditional_low_usd) + ' – ' + money(r.conditional_high_usd) + ' (held-out deciles)</div></div>' +
      '<div class="dcell"><div class="l">Launch odds</div><div class="v">' + Math.round(r.launch_odds * 100) + '%</div><div class="n">logistic ' + Math.round(r.odds_logistic * 100) + '% · forest ' + Math.round(r.odds_forest * 100) + '%<br>peers like it record a token ' + Math.round(r.peer_launch_rate * 100) + '% of the time</div></div>' +
      '</div>' +
      '<h3>Why the model ranks it here</h3>' +
      '<table class="mini">' +
      '<tr><td>TVL (size band ' + esc(r.size_band) + ')</td><td>' + money(r.tvl_usd) + '</td></tr>' +
      '<tr><td>Seven-day TVL change</td><td>' + pct(r.change_7d) + '</td></tr>' +
      '<tr><td>Age with no token recorded</td><td>' + ageText(r.age_days) + '</td></tr>' +
      '<tr><td>Category peer multiple (shrunk)</td><td>' + r.peer_category_multiple.toFixed(2) + '&times;</td></tr>' +
      '<tr><td>Model multiple applied</td><td>' + r.value_multiple.toFixed(2) + '&times;</td></tr>' +
      '<tr><td>Expected = conditional &times; odds</td><td>' + money(r.conditional_value_usd) + ' &times; ' + r.launch_odds.toFixed(2) + '</td></tr>' +
      '<tr><td>Conditional range (held-out deciles)</td><td>' + money(r.conditional_low_usd) + ' – ' + money(r.conditional_high_usd) + '</td></tr>' +
      '<tr><td>Odds votes: logistic / forest</td><td>' + Math.round(r.odds_logistic * 100) + '% / ' + Math.round(r.odds_forest * 100) + '%</td></tr>' +
      '<tr><td>$1k position as share of TVL</td><td>' + (f.position_share_pct >= 0.01 ? f.position_share_pct.toFixed(3) + '%' : 'under 0.01%') + '</td></tr>' +
      '</table>' +
      '<h3>Farm economics (standard scenario)</h3>' +
      '<table class="mini">' +
      '<tr><td>Cheapest chain used</td><td>' + esc(f.chain) + '</td></tr>' +
      '<tr><td>Assumed community pool (10% of expected)</td><td>' + money(f.pool_usd) + '</td></tr>' +
      '<tr><td>Gross reward, $1k position</td><td>' + money(f.gross_usd) + '</td></tr>' +
      '<tr><td>Gas, 27 transactions</td><td>$' + f.gas_usd.toFixed(2) + '</td></tr>' +
      '<tr><td>Time, 12 weeks</td><td>' + f.hours.toFixed(2) + ' hours</td></tr>' +
      '<tr><td>Net per hour</td><td>' + (f.net_per_hour >= 0 ? '$' : '-$') + Math.abs(f.net_per_hour).toFixed(2) + '</td></tr>' +
      '</table>' +
      '<h3>Farm plan</h3><ol class="steps">' + steps + '</ol>' +
      '<p class="risk">Risk note: the snapshot records no token for ' + esc(r.name) + ', which is not proof that none exists. ' +
      'Expected value is a probability-weighted median, and the farm scenario assumes a community allocation the protocol has not promised. ' +
      'Cap any position at money whose loss would not matter, and re-check TVL and official channels before each deposit.</p>';
  }

  function renderMethod() {
    var v = R.validation;
    el('validation').innerHTML =
      '<table class="data"><thead><tr><th>Model</th><th>Held-out test</th><th class="num">Seed A</th><th class="num">Seed B</th><th>Reading</th></tr></thead><tbody>' +
      '<tr><td>Launch odds ensemble (logistic ' + Math.round(v.odds_blend_weight_logistic * 100) + '% + forest ' + Math.round((1 - v.odds_blend_weight_logistic) * 100) + '%)</td><td>AUC for records-a-token, 5-fold CV, n=' + v.odds_train_rows + '</td><td class="num">' + v.odds_auc_seed_a.toFixed(3) + '</td><td class="num">' + v.odds_auc_seed_b.toFixed(3) + '</td><td>Members alone: logistic ' + v.odds_logistic_auc.toFixed(3) + ', forest ' + v.odds_forest_auc.toFixed(3) + '; peer-rate baseline ' + v.odds_baseline_auc.toFixed(3) + '.</td></tr>' +
      '<tr><td>Conditional value (two-target blend, recalibrated)</td><td>AUC for above-median market cap, 5-fold CV, n=' + v.value_train_rows + '</td><td class="num">' + v.value_auc_mcap_seed_a.toFixed(3) + '</td><td class="num">' + v.value_auc_mcap_seed_b.toFixed(3) + '</td><td>TVL alone scores ' + v.value_baseline_tvl_auc.toFixed(3) + '; the model adds category, age and peer structure on top of size.</td></tr>' +
      '<tr><td>Conditional value</td><td>Multiple ranking AUC / R&sup2; on log cap / Spearman</td><td class="num">' + v.value_auc_multiple.toFixed(3) + '</td><td class="num">' + v.value_r2.toFixed(2) + ' / ' + v.value_spearman.toFixed(2) + '</td><td>Median held-out error ' + v.value_median_error_factor + '&times;: wide, and stated on every row as a range.</td></tr>' +
      '</tbody></table>';
    function foldBars(label, folds, cls) {
      return folds.map(function (a, i) {
        var w = Math.max(2, Math.round((a - 0.5) * 200));
        return '<div class="barrow"><span>' + label + ' fold ' + (i + 1) + '</span><span class="track"><span class="fill ' + cls + '" style="width:' + w + '%"></span></span><span class="val">' + a.toFixed(3) + '</span></div>';
      }).join('');
    }
    el('foldchart').innerHTML = '<div class="bars">' +
      foldBars('Odds A', v.odds_folds_seed_a, '') + foldBars('Odds B', v.odds_folds_seed_b, 'alt') +
      foldBars('Value A', v.value_folds_seed_a, '') + foldBars('Value B', v.value_folds_seed_b, 'alt') +
      '<div class="barrow"><span>Odds baseline</span><span class="track"><span class="fill neg" style="width:' + Math.max(2, Math.round((v.odds_baseline_auc - 0.5) * 200)) + '%"></span></span><span class="val">' + v.odds_baseline_auc.toFixed(3) + '</span></div>' +
      '<div class="barrow"><span>Value baseline (TVL)</span><span class="track"><span class="fill neg" style="width:' + Math.max(2, Math.round((v.value_baseline_tvl_auc - 0.5) * 200)) + '%"></span></span><span class="val">' + v.value_baseline_tvl_auc.toFixed(3) + '</span></div>' +
      '</div><p class="muted">Bars start at 0.5 (chance). Fold spread is the honest uncertainty: with ' + v.value_train_rows + ' priced live protocols, one fold of the value model can dip while the pooled AUC holds.</p>';
    var maxCal = Math.max.apply(null, R.calibration.map(function (c) { return c.actual_usd; }).concat([1]));
    el('calibration').innerHTML = '<div class="bars">' + R.calibration.map(function (c) {
      return '<div class="barrow"><span>q' + Math.round(c.quantile * 100) + ' predicted</span><span class="track"><span class="fill" style="width:' + Math.max(1, Math.round(100 * c.predicted_usd / maxCal)) + '%"></span></span><span class="val">' + money(c.predicted_usd) + '</span></div>' +
        '<div class="barrow"><span>q' + Math.round(c.quantile * 100) + ' actual</span><span class="track"><span class="fill alt" style="width:' + Math.max(1, Math.round(100 * c.actual_usd / maxCal)) + '%"></span></span><span class="val">' + money(c.actual_usd) + '</span></div>';
    }).join('') + '</div><p class="muted">Log-spread of held-out predictions, 5th to 95th percentile: ' + v.calibration_spread_before.toFixed(2) + ' before recalibration, ' + v.calibration_spread_after.toFixed(2) + ' after, matching the live market.</p>';
    var maxMult = Math.max.apply(null, R.size_curve.map(function (b) { return b.median_multiple; }).concat([0.01]));
    el('sizecurve').innerHTML = '<div class="bars">' + R.size_curve.map(function (b) {
      return '<div class="barrow"><span>' + esc(b.band) + '</span><span class="track"><span class="fill" style="width:' + Math.round(100 * b.median_multiple / maxMult) + '%"></span></span>' +
        '<span class="val">' + b.median_multiple.toFixed(3) + '&times; · ' + money(b.median_mcap_usd) + ' · n=' + b.live_rows + '</span></div>';
    }).join('') + '</div>';
    el('catpeers').innerHTML =
      '<table class="data"><thead><tr><th>Category</th><th class="num">Live with cap</th><th class="num">Median mcap/TVL</th><th class="num">Share recording a token</th></tr></thead><tbody>' +
      R.category_peers.map(function (c) {
        return '<tr><td>' + esc(c.category) + '</td><td class="num">' + c.live_rows + '</td><td class="num">' + c.median_multiple.toFixed(2) + '&times;</td><td class="num">' + Math.round(c.launch_rate * 100) + '%</td></tr>';
      }).join('') + '</tbody></table>';
    var maxCoef = Math.max.apply(null, R.odds_drivers.map(function (d) { return Math.abs(d.coefficient); }).concat([0.01]));
    el('drivers').innerHTML = '<div class="bars">' + R.odds_drivers.map(function (d) {
      return '<div class="barrow"><span>' + esc(d.feature) + '</span><span class="track"><span class="fill' + (d.coefficient < 0 ? ' neg' : '') + '" style="width:' + Math.round(100 * Math.abs(d.coefficient) / maxCoef) + '%"></span></span>' +
        '<span class="val">' + (d.coefficient >= 0 ? '+' : '') + d.coefficient.toFixed(2) + ' log-odds</span></div>';
    }).join('') + '</div>';
    el('exclusions').innerHTML =
      '<table class="data"><thead><tr><th>Exclusion reason</th><th class="num">Protocols</th></tr></thead><tbody>' +
      R.integrity.excluded.map(function (e) {
        return '<tr><td>' + esc(e.reason) + '</td><td class="num">' + e.count + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function bind() {
    el('q').addEventListener('input', function () { state.q = this.value; renderBoard(); });
    el('cat').addEventListener('change', function () { state.cat = this.value; renderBoard(); });
    el('chain').addEventListener('change', function () { state.chain = this.value; renderBoard(); });
    el('verdict').addEventListener('change', function () { state.verdict = this.value; renderBoard(); });
    el('sort').addEventListener('change', function () { state.sort = this.value; renderBoard(); });
    el('watchOnly').addEventListener('change', function () { state.watchOnly = this.checked; renderBoard(); });
    el('viewBoard').addEventListener('click', function () { state.view = 'board'; renderBoard(); });
    el('viewLive').addEventListener('click', function () { state.view = 'live'; renderBoard(); });
  }

  applyHash();
  if (!state.selected && R.rows[0]) state.selected = R.rows[0].slug;
  renderMeta();
  renderKpis();
  fillFilters();
  bind();
  renderBoard();
  renderDetail();
  renderMethod();
})();
