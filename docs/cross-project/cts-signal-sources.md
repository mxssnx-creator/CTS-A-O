# CTS-S sibling Signal source candidates

## Selection

CTS-A-O now exposes six shortlisted CTS-S/CTS-K-N trend and breakout profiles as independent, short-range Signal sources. They reuse the existing causal `short-kn-*` indication implementations, run only on the native 1-minute lane, and have no synthetic Medium aliases. The existing per-source, per-config, per-symbol, per-direction qualification still decides whether any set may advance or execute.

The upstream CTS-S candidate file was produced from a 50-symbol breadth replay plus an independent three-symbol archive replay (CTS-S revision `17db1614b0d48628dbfb54547e0f467da88a7765`). CTS-K-N carries the corresponding measured-profile adapter (revision `e8cca94c85741b4505d7d618d21f38b69d90dec6`). The source-file scores below aggregate across its recorded scenario cells; they are selection evidence, not a single portfolio return or CTS-A-O validation.

| Source | Profile | Positive folds / stress folds | Scenario closes | Sum of scenario net |
| --- | --- | ---: | ---: | ---: |
| `cts-trend-40-drawdown-recovery` | `trend/40/1/drawdown-recovery-strict` | 4 / 2 | 70 | +0.07198 |
| `cts-trend-20-5x15-efficiency` | `trend/20/5+15/efficiency` | 4 / 3 | 31 | +0.07892 |
| `cts-breakout-10-5x15-plain` | `breakout/10/5+15/plain` | 4 / 3 | 58 | +0.03541 |
| `cts-trend-10-5x15x30-efficiency` | `trend/10/5+15+30/efficiency-strict` | 5 / 2 | 37 | +0.04428 |
| `cts-breakout-20-recent-activity` | `breakout/20/1/recent-activity` | 4 / 3 | 55 | +0.06371 |
| `cts-trend-10-5x15-efficiency` | `trend/10/5+15/efficiency-strict` | 4 / 3 | 42 | +0.03611 |

The selected profiles each have positive summed net, at least four positive folds, two positive cost-stress folds, and 30 or more scenario closes in the sibling replay. The `breakout/10/1+5/recent-return` profile was left out: its sibling scenario-net sum is negative. CTS-G's 12-symbol Signal source report showed sign flips between its early and late windows, so it was not used to promote extra sources. The four familiar EMA/MACD/Bollinger sources from that report already exist in CTS-A-O.

CTS-C's 39 exact post-Base candidates are already represented in `candidates-20261209.json` and the generated cross-project research desk. Each is tied to a symbol, side, indication type, range and exit geometry; the source study selected them from only two 24-hour folds in one 48-hour window. They remain available for that exact-config replay, but were not generalized into default Signal sources from this small in-sample sample. In the checked sibling artifacts, no other indication shortlist had comparable per-profile, multi-fold evidence.

## CTS-A-O checks

The new source aliases reuse their underlying indication function; they do not carry the sibling project's performance scores into this runtime. Focused tests verify the candidate evidence thresholds, source identity and allowed range/lane, causal formula parity, coordinator masks, Normal/Trailing/trailing-only tape generation, worker parity, serialization, and existing long/short catalog behavior.

The full 8-symbol, 10-day all-catalog replay remains a separate requirement. Its prior attempts were interrupted by the history-spill storage bottleneck and are not performance evidence for these additions.
