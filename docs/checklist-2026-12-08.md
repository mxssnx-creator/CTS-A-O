# Checklist — 8 December 2026 (autonomous round)

Status: **DONE** = verified in this repository · **TESTED** = run or measured, result recorded here · **OPEN** = not started · **BLOCKED** = cannot finish on this machine (reason given).

## Replay and data

| # | Item | Status | Evidence |
|---|---|---|---|
| 1 | Unavailable symbols replaced by ranked spares (replay universe) | DONE | commit `261c250`; `replay-universe.test.ts` 9/9 |
| 2 | Bounded retry for symbols with no history (3 tries) | DONE | commit `ad6c6b4` |
| 3 | BingX rate-limit answers (100410) retried with backoff, not treated as missing history | DONE | commit `87dd53f6`; `bingx.test.ts` 19/19; root cause of the holdout stall (ARB, INJ, BLESS) |
| 4 | Transient replay retry does not abort the session | DONE (upstream) | upstream `nextCycleAt` guard kept |

## Engine stability

| # | Item | Status | Evidence |
|---|---|---|---|
| 5 | Memory guard aborted a compute on a single hard reading | DONE | commit `f1d25674`: hard pressure must persist 10 s; `memguard-rss.test.ts`, 27/27 memory-guard tests |
| 6 | Holdout 2026-12-06, 4 symbols × 4 h + 4 h, on the new guard | TESTED (running) | run `hold4`: 0 memory aborts through Real stage start; result pending |
| 7 | Real stage superlinear cost | DIAGNOSED | 1 symbol 2 h: Real 30 s; the earlier aborts restarted the compute; fixed by 5 and 6 |

## Profile (2 symbols × 2 h + 2 h, worker threads)

| # | Item | Status | Evidence |
|---|---|---|---|
| 8 | Hot spots | DONE | `simCore` 28 %, `ratchetTrail` 16 %, GC 9 %, `base-cell-stats` stats 3 %, research2 closures 5 % |
| 9 | Bit-exact speed-up of `simCore` / `ratchetTrail` | OPEN | baseline dump `/home/user/scratch-sim/base1/raw.json` (1 symbol 2 h + 2 h); change must reproduce it exactly |

## Coordination, types and ranges

| # | Item | Status | Evidence |
|---|---|---|---|
| 10 | Zero-result audit (types, ranges, coordinations) | PARTIAL | 2-symbol diagnostic: Wide 2.5 % of pairs pass Base, Micro 8 %, Minimal 25 %; "closes" and drawdown-ratio gates remove most |
| 11 | Micro/Minimal/Short coordinations fully working | OPEN | `micro-range.test.ts:328` routing assertion is failing on the base (wrong argument in the test, to be decided) |
| 12 | Raise limits/caps/ceilings | OPEN | each cap change needs a causal comparison (`docs/positive-coordinations.md`) |

## Axis and Block

| # | Item | Status | Evidence |
|---|---|---|---|
| 13 | CTS-K, CTS-K-C, CTS-K-V attached read-only | DONE | clones under `/home/user/mxssnx-creator/`; different codebase (strategy-coordinator, "axis Sets") |
| 14 | Axis and Block behaviour compared on the same window | OPEN | needs a holdout run per arm |

## Validation discipline

| # | Item | Status | Evidence |
|---|---|---|---|
| 15 | Tune on window A, judge on window B | OPEN | holdout B = 2026-12-06 (`hold4`) |
| 16 | Positive executed PF | BLOCKED | no run so far shows it; the earlier 2-symbol run had return PF 0.72 |
| 17 | 20 symbols × 2 days | BLOCKED | one 20-symbol 1 h + 1 h run stopped at the 2 h cap in the Real stage |

## Known pre-existing check failures on the base (not caused by these changes)

Inverse tape count (`inverse.test.ts:306`), low-range feedback (`low-range-base-feedback.test.ts`), Micro/Minimal routing (`micro-range.test.ts:328`), incremental-boundary and stage-consistency tests, the UI text assertion (`ui-functional.test.mjs`), audit/processing tests (`audit-negative`, `processing`, `candidate-lifetime`).

Merge policy (decided): fix these expectations before merging.

## Update: holdout run `hold4` on the sustained-pressure guard (12:32 UTC)

| Item | Status | Evidence |
|---|---|---|
| Guard debounce | DONE, but the abort is real | in `hold4` the hard level persisted ≥ 10 s (940 MB available, process 5.1 GB); the Real stage peak is close to the cgroup budget (13.7 GB) |
| Real-stage memory peak | OPEN (root cause) | workers (2 GB heap each) plus the main process reach ~12.5 GB on 4 symbols × 4 h |
| Lighter-retry fallback | OPEN (correctness) | the retry carries micro and Low-Range forward, so those indications are not fully processed after a memory abort |
| `hold4` result | RUNNING | Real stage at 78 % at 12:32 UTC |
