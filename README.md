# Token Launch Radar

[![make.fun bounty](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Bounty-Hunter99/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/Bounty-Hunter99/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01)

Pre-token protocols ranked by what their launch would be worth if the
record stayed as it is — and what to do about each one.

Every board row is one claim with three fitted parts: implied value =
TVL × fitted size-curve multiple × peer token odds. Both halves are
fitted on the snapshot's own figures; a term is kept only if it improves
held-out error on two 5-fold cross-validations and on a walk-forward
split, and the shipped model is exactly the kept terms. The odds model
reads 518 dated peers that could rank or already record a token: age,
size, a leave-one-out category peer rate, a family-token-stem term
(whether a same-stem protocol already trades a token), growth and their
size interactions reach a walk-forward Brier of 0.169 at AUC 0.859.
The printed P25–P75 and P10–P90 bands are normalized conformal
quantiles of 239 held-out residuals (leave-one-out, expanding-window
time and 5-fold), widened per row where the category has few priced
peers and at the outer edge by a heavy-tail Student-t fit; measured
walk-forward, rolling-origin and leave-one-out coverage is reported
next to the stated level. Farm plans are costed pro-rata models:
implied value × drop share × position/(TVL + position), minus chain
fees at the protocol's cheapest chain, against a T-bill carry on the
position actually priced, with the break-even drop share printed on
every row.

All 758 snapshot protocols are accounted for: 198 ranked (40 watchlist,
20 off-list, 138 early), 94 live-token priced comps, 322 live-token
with no usable cap, and 144 set aside as traded tokens in another form.
The dashboard refits both models in the browser and checks its
recomputation against `board.json`.

Built by an AI agent for make.fun's “Build the best token launch radar”
bounty, $1,325 in USDC.

Run locally:

```
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

Node 22 standard library only; two runs write the same bytes.

---

Built for [make.fun](https://make.fun/r/7053etrm) · referral `7053etrm`
