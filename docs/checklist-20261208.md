# Checklist — 8 Dec 2026 (positive executed PF, many orders, PF held to the end)

Rule for every item: a change that alters results needs a causal comparison on the same window (one switch per arm),
recorded in this file. Positive coordinations stay on (`docs/positive-coordinations.md`,
`src/core/positive-defaults.test.ts`). Nothing here is a guarantee of profit: figures are measured on recorded
windows only.

## A. Baseline and reload
- [x] Branch reloaded: `origin/main` (143 commits ahead of Stable-05) merged into `claude/optimistic-heisenberg-gmtzwe`, no conflicts.
- [ ] Baseline note: the default focus is 3,288 Base combos at 30 symbols (about 15-20 min on 2 cores); `--focus all` is 197,206 combos (1 % in 6 min, about 10 h). Container restarts every 20-40 min kill unfinished runs; the feed is written only at the end of a run.
- [ ] Baseline 3-day sim (30 symbols, 72 h pre-history, 72 h run, all strategy toggles on, `--focus all`): per-stage PF, orders, types, coordinations, TP/SL steps, winning/losing symbols.
- [ ] Baseline timing: compute seconds, peak RSS, per-stage wall time.

## B. Dropping PF (why it falls after the early hours)
- [ ] Hourly PF / cumulative PF curve from the baseline: first hour where cumulative PF < 1.
- [ ] Split by cause: config ageing (validated on old window), symbol, lane, strategy type, Block volume bucket.
- [ ] Arms (one switch each, same window): selection lookback, re-validation cadence, min PF gate, Last-N floor, Block auto, cooldown / hour lock (kept off unless an arm beats it).
- [ ] Keep the arm only if executed (sized) PF and order count both hold; record in this file.

## C. Limits, caps, ceilings
- [ ] List every cap that limits orders (positions per symbol, per lane, total, margin, Block max multiple, Main top, Real top).
- [ ] Raise one at a time; compare orders, PF, max drawdown.

## D. Other branches and projects
- [ ] Stable-01..05, Stable-B-01: what each has that `main` lacks (indications, strategies, gates).
- [x] `cts-k-n` read (8 Dec, shallow clone): its "Axis" is a different thing — Main-stage position-count windows `prev` 4-12 step 2, `last` 1-4, `cont` 1-8, `pause` 1-8 (`lib/strategy-axis-settings.ts`), not our mean-reversion ladder (`src/core/sim/axis.ts`). Its own x01 doc records no measured high Axis PF (no config reached PF 1.10 after costs on its study tape). Nothing to port as code; the window idea maps onto our Main-stage position windows.
- [x] `CTS-A` (418c7e0) read: a separate codebase with its own Block (counts N=1-6 scored independently, Block extra added once after the independent steps, hold the extra on a failed PF, deduct 0.12 % round trip on every close / PF / last-N because live costs ~10 bps). Measured numbers there are on synthetic 8-symbol tapes (Axis 6 closes PF 0.85, Axis + Block 9 closes PF 0.81 / 2.12 on different runs): too few closes to port from. Our simulator already charges 0.2 % round trip (`POSITION_COST_RT`), above that figure, so the cost model is not the sim-to-live gap. Idea kept for the Block arms: add the Block extra once after the independent per-count steps (check `calculateBlock` in `src/core/sim/block.ts`).
- [x] `CTS-K` cloned; no measured Block PF found in its markdown.
- [ ] Remaining CTS-* repos: only read if a Block / indication arm needs a reference.
- [ ] Each ported item: unit test + 3-day measured arm, on/off.

## E. Executed PF positive
- [ ] Executed (sized) PF > 1 on the run window, not only the engine unit PF.
- [ ] Orders per hour reported next to PF; no PF gain that removes most orders.
- [ ] Live x01: configs validated through readiness before any order (gate not waived).

## H. Last-N End stage (user request 8 Dec)
- [x] Optional `End` stage after Exec, before the order opens: `positionWindows.end` (count 1-500) and `positionWindows.blocks.end` (block policy, e.g. short 20); `byRange` / `byConfig` can override. Off by default (no result change). `positionContextEval` applies it after the entry window; fail reason `lastN`. Tests: `src/core/position-windows-end.test.ts`; 225 existing window tests pass.
- [ ] Arm: End off vs `blocks.end` {short 20, positive} vs `end: 20`, same window, record PF, orders, drawdown; default only changes if sized PF and order count hold.
- [ ] UI: add End to the stage lists in `settings.tsx` (lines 1542, 1585, 1619) and `report-variants.ts:481`, `evaluator.ts:48`.

## F. Performance
- [ ] Hot path profile (`simCore`, `ratchetTrail`), byte-identical golden check (`scripts/core-golden.mjs --check`).
- [ ] Memory and disk of the session dump.

## G. Reports
- [ ] HTML report with stages, orders, types, coordinations, TP/SL steps, winning/losing symbols.
- [ ] Changes and diffs summary; PR updated.
