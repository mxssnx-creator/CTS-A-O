# Replay screening defaults

The filters apply to new calculations and admissions. Existing paper positions retain their own protection and use the held-position path. Each Signal source can be enabled explicitly. The exact indication exclusions can be changed in Settings or in a preset. An empty exclusion list restores those indication lanes.

## Factory shortlist

| Source or indication lane | First observed cohort | Second observed cohort |
| --- | ---: | ---: |
| Signal `atr-break` | 18 closes, PF 0.184 | 22 closes, PF 0.050 |
| Signal `r-nr-break` | 5 closes, PF 0.128 | 29 closes, PF 0.142 |
| `follow\|mc-vwapd-3@m1` | 14 closes, PF 0.890 | 13 closes, PF 0.322 |

The Signal rows come from the two funded modeled control windows in the [Signal post-Base audit](../signal-postbase-gates-20261025/REPORT.md), at 0.15% modeled round-trip cost. The ordinary row uses the Overall execution replays represented by `all1` and `all2`, at 0.192% modeled round-trip cost. The shortlist requires repeated losses, with five or more closes in each of two windows. A prior candidate, `mc-rsi2-25@m1`, remains eligible because its 144-path replay produced PF 1.378 despite losses in other cohorts. These are retrospective windows.

## PF defaults

| Range | Previous | Factory |
| --- | ---: | ---: |
| Micro | 1.05 | 1.05 |
| Minimal | 1.08 | 1.10 |
| Short | 1.12 | 1.15 |
| General | 1.25 | 1.25 |
| Long | 1.50 | 1.50 |
| Low-Range | 1.08 | 1.10 |
| Signals | 1.50 | 1.50 |

The small increases in Minimal, Short and Low-Range are conservative factory choices for the historical selection gates. Custom saved range values keep their existing settings. The evidence does not establish optimal thresholds, TP/SL distances, or future returns.
