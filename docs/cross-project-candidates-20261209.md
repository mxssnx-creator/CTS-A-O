# Cross-project candidates for Micro, Minimal and Short (9 December 2026)

Checked: CTS-C, CTS-K-N, CTS-H, CTS-G, CTS-A and CTS-S (the six most recently active siblings; the other CTS repositories were not
read). Source of the data below: CTS-C `docs/cross-project-review.md`, `docs/CROSS-PROJECT-EXEC-20261207.md` and
`research-data/ctsc-post-base-performing-configs-20261208.json` (revision in `docs/cross-project/candidates-20261209.json`).

## What the siblings found

| Finding | Source |
|---|---|
| No signal source reaches PF 1 on the tight ranges before gating (best pooled: Micro 0.77, Minimal 0.84, Short 0.76; the `mc-*` screen: Micro 0.60, Minimal 0.78, Short 0.96 on 119 entries). Micro is the weakest range of every source. | CTS-C review |
| Families that fade an exhausted move (spike, exhaustion, Bollinger excursion, liquidity-sweep reclaim) lead every range; EMA cross, MACD, Donchian, VWAP score 0.44–0.49 at Micro. | CTS-C review |
| Fixed and trailing exits score within 0.03 PF of each other. | CTS-C review |
| The only transferable settled-forward candidate: inverse PSAR state with DCA, Short TP step 12 / SL step 12, 44 modeled Exec closes on 1–5 Dec at return PF 1.856, cash PF 1.475. Its October sample was one loss; no qualified closes on a four-day tape. | CTS-C `CROSS-PROJECT-EXEC-20261207.md` |
| CTS-H: 185 indication/bracket/direction groups, none net positive in both folds. CTS-X: executed book below 1 in every range except Short (1.32 on 199 closes). | CTS-H, CTS-X (via CTS-C) |

## What was added here

- `docs/cross-project/candidates-20261209.json`: the 39 post-Base candidates (type, range, direction, TP/SL, both folds) and the 4
  native trend-breakout combinations, with provenance.
- `src/core/cross-project-candidates.test.ts`: checks the data's provenance and caveat, that every candidate type maps to an
  indication this engine registers, and that each fold's net and PF follow from its gains and losses.

No indication code was added because none is missing: the `mc-*` micro family came from this repository, and Bollinger, RSI band,
break / break-retest, ADX trend, inverse and trend-breakout profiles are registered here. The strongest candidate,
`inverse-known-sar-std`, is already in the default focus (`indications/context-default-focus.ts`). Defaults, presets and the positive
coordinations are unchanged.

## How to read the candidates

The 39 were chosen because their net return was positive in **both** holdouts of the same 2 × 24 h window, so they are selected on the
data they are scored on. They hold 196 closes in 78 folds (about 2.5 per fold). Their pooled PF is 3.29 (Micro 3.10, Minimal 4.00,
Short 3.45, Low-Range 2.66); that number is the selection effect, not an expectation. Zero of the siblings' tight-range sources cleared
PF 1 out of sample. To test one properly here, run it on a window it was not selected on (`CTS_CORE_VARIANTS_EXTRA`, one causal
comparison per `docs/positive-coordinations.md`), and promote nothing on this page alone.
