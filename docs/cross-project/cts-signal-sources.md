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

## Additional sibling Signals and replay profile

The cross-project desk now includes an opt-in Signal allow-list for a destination-engine replay:

- CTS-C's five named starting sources: EMA cross, RSI reversal, Donchian, MACD cross and VWAP. Its report calls these a research starting set; it did not select them from its forward interval.
- CTS-G's four retained sources: MACD cross, Bollinger bounce, EMA cross and EMA trend. In its 12-symbol, 120-hour study, every one was above PF 1 in only one of the first 80 or last 40 hours. Their full-window PFs were 0.90, 0.79, 0.90 and 1.18, respectively. CTS-G described them as relative improvements over its baseline, not proven edges.
- The six CTS-S / CTS-K-N one-minute profiles above.

The allow-list exists only in the generated research desk. Runtime Signal sets remain independent and must clear CTS-A-O's own stage and exact-config gates. The desk uses a narrow percentage-exit grid so each source can be compared on the same destination feed; it does not change `DEFAULT_SIGNALS`.

CTS-S later published a 120-symbol, five-day realized continuation audit with eight forward Exec closes (0 wins, PF 0.00) and one allocated close (a loss). That run did not attribute those outcomes to the six imported profile identities, so it is a warning about the broader sibling cohort, not a source-level decision. No candidate is promoted or disabled from that aggregate report.

The CTS-C cross-project desk now preserves the exact source identities present in its post-Base manifest for Tactic (`mc-bbx-25`), Inverse (`inverse-failed-break-20`, `inverse-known-sar-std`) and Low-Range (`low-range-6-edge-turn-standalone`, `low-range-12-compression-break-breakout`) rows. Type-only candidate rows still use their nearest registered CTS-A-O indication family and are labeled as candidate mappings, not exact formula ports.

## CTS-A-O destination replay

The focused desk was run on all 39 CTS-C indication candidates (38 follow/revert identities across the mapped families) and the 13-source cross-project Signal allow-list. It used the eight frozen symbols, 150 hours of prehistory, the 240-hour window from 4–14 December 2026, 1-minute cycles, all four configured Signal lanes, and the destination's 0.192% round-trip cost. Signal sources, lanes and positions were uncapped. This is a continuous 10-day sample, not the separately requested random-day sample, and it is not the full 5,693-identity catalog replay.

Base passed 68 of 879 engine pairs across its configured ranges (range rows overlap); Signals passed 0 of 62 Base diagnostic pairs at their 1.50 reference floor. The engine produced 45,403 candidate tapes and 2,299 distinct configs passed at least one causal config-evaluation step, but the strict own-position continuation report had 173,072 contexts: 195 had complete Validation evidence, all 195 failed, and 172,877 were insufficient. No set qualified for Real or Exec; all 173,072 downstream contexts were parent-blocked. The simulated book opened and settled zero orders, so execution PF is unavailable. The 70/70 session checks passed. Compute time was 1,874 seconds, peak RSS stayed about 2.5 GiB, maximum loop delay was 2.577 seconds, and the SQLite file was 340 KB.

The report's active-Signal-unit diagnostic is useful for source triage, but these rows are not post-Base validation or funded execution. Unit PF is after the 0.192% modeled cost; fewer than 30 closes is treated as insufficient evidence.

| Source | Active configs | Closes | Unit PF | Reading |
| --- | ---: | ---: | ---: | --- |
| `bollinger` | 18 | 93 | 0.44 | Diagnostic below 1; no post-Base qualification |
| `donchian` | 19 | 45 | 0.36 | Diagnostic below 1; no post-Base qualification |
| `ema-cross` | 2 | 2 | ∞ (no loss) | Insufficient |
| `ema-trend` | 16 | 39 | 0.47 | Diagnostic below 1; no post-Base qualification |
| `macd-cross` | 28 | 103 | 0.29 | Diagnostic below 1; no post-Base qualification |
| `rsi-reversal` | 8 | 20 | 0.06 | Insufficient |
| `vwap` | 8 | 9 | 0.10 | Insufficient |
| `cts-breakout-10-5x15-plain` | 3 | 4 | 1.68 | Positive, insufficient |
| `cts-breakout-20-recent-activity` | 1 | 1 | 0.00 | Insufficient |
| `cts-trend-10-5x15-efficiency` | 6 | 8 | 0.00 | Insufficient |
| `cts-trend-10-5x15x30-efficiency` | 6 | 16 | 0.20 | Insufficient |
| `cts-trend-20-5x15-efficiency` | 5 | 16 | 0.09 | Insufficient |
| `cts-trend-40-drawdown-recovery` | 5 | 7 | 0.42 | Insufficient |

No source is promoted or disabled from this sample: the destination's strict post-Base report had no qualified windows, and each CTS-S/CTS-K-N profile had fewer than 30 active-unit closes. The wider all-catalog replay remains incomplete; the earlier all-catalog attempts exceeded the workspace's disk budget during tape generation. The full raw session and report from this focused run were retained under `work/cross-project-10d/` for follow-up analysis.

## CTS-A-O checks

The source aliases reuse their underlying indication functions; they do not carry sibling PF scores into this runtime. Focused tests verify exact mapped Tactic/Inverse/Low-Range identities, the external-study Signal allow-list, allowed range/lane, causal formula parity, coordinator masks, Normal/Trailing/trailing-only tape generation, worker parity, serialization, and existing long/short catalog behavior.

The full 8-symbol, 10-day all-catalog replay remains a separate requirement. Its prior attempts were interrupted by the history-spill storage bottleneck and are not performance evidence for these additions.
