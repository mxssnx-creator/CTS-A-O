# Master checklist — every request of this session, with its real status (8 Dec 2026)

Status: [x] done and verified, [~] partly done, [ ] open. Measured numbers go to `docs/checklist-20261208.md` (the
causal-arm checklist). Nothing here claims profit: a result counts only when measured on a recorded window.

## 1. Simulation and reports
- [~] 3-day, 30-symbol trade sim (72 h pre-history, 72 h run, all strategy toggles on): launcher
  `scratchpad/sim3d-d5/launch.sh`, resumable since `--record-feed` reloads its recording. **No finished run yet**: the
  host restarts the container every 20-40 min; Base alone is about 15-20 min, backfill about 10 min.
- [x] 4-hour block roll-up (`scripts/session-4h-report.mjs`, PR #307).
- [ ] Detailed HTML report of the 3-day run: stage PF, orders, types, strategy coordinations, TP/SL steps, winning and losing symbols.
- [ ] Every 4-hour block listed line by line for the 3-day run.
- [ ] Types / ranges / coordinations with zero results: list and fix (needs the finished run; the processing audit below).

## 2. Stages, Last-N, validated sets
- [x] Optional `End` stage after Exec (`positionWindows.end`, `blocks.end`, e.g. short 20); off by default; tests.
- [ ] End stage in the settings UI and the report variants (`settings.tsx` stage lists, `report-variants.ts`, `evaluator.ts`).
- [ ] Arm: End off / `blocks.end` short 20 positive / `end: 20` on the same window.
- [ ] Base Last-N grid: long 10-30 step 10, short 4-8 step 4, last 1-4 step 1 (positive and negative); ranges short 8-16 step 4 (positive only), last 1-4 (both). `defaultProcessedWindowGrid` today: base longs 10-50, shorts 4-16 (`src/core/sim/processed-replay.ts`). Result-changing: needs an arm.
- [ ] Main works only on Base-validated sets; each lane judged independently; new sets on new stages; active entries tied to their own set / lane (audit with the finished run).
- [ ] PF post-Base high and rising over the stages: stage PF table from the baseline.

## 3. Block and Axis
- [x] Block Auto PF per Set: cached verdict, recalculation pause `block.auto.every` (default 1 = unchanged results), UI field, tests; CI green on `2b406ca9`.
- [ ] Block arms: Auto key vs rule, `min` 15 vs 30, `maxMult` 4 vs 8, Block off, "extra once after the independent per-count steps" (CTS-A idea).
- [ ] Block docs vs code: `block.auto` is `{min 30, scope key}` in code, `{min 15, scope rule}` in `docs/stable-states.md` and `docs/positive-coordinations.md`.
- [ ] Axis: Wide Axis is off by default (`grid.tp: []`); arm with Wide on; wire or remove `admitEntry`; tests for `pairEventAxisOwn`, the default skip and `baseWideLadderPairs`.
- [x] `cts-k-n`, `CTS-A`, `CTS-K` read: nothing measured and portable (see `docs/checklist-20261208.md`, section D).
- [ ] Stable-01/02/03/B-01 branches: indications / strategies `main` lacks.

## 4. Micro, Minimal, Short coordinations
- [ ] Not examined in this session. Needs the finished run to see which of them open zero orders, then one fix per cause.

## 5. Performance, DB, memory, disk
- [x] Profile (V8 tick log, earlier): hot path is the bar-by-bar simulator (`simCore`, `ratchetTrail`), not Last-N.
- [x] Block Auto verdict cache (no repeated PF over the window per decision).
- [x] Session recorder resumable; `core-session` waits longer for an incomplete replay history.
- [ ] `simCore` / `ratchetTrail` optimisation with byte-identical golden digests (`node scripts/core-golden.mjs --check` never completed in the container: killed by restarts; run it detached once a baseline is stable).
- [ ] `baseLastNOf` rescans all trades on every call (`src/core/pipeline/base-lastn.ts`): candidate, not confirmed by the profile.
- [ ] DB size, memory (RSS peaks: 2.4 GB at Base, 30 symbols) and disk (feed 80 MB, dump size) measured and reduced.

## 6. Live x01
- [~] Headless runner `scratchpad/live/run-x01.mjs` (80 symbols, all strategies, keys only through env): boots, applies settings, `live.enabled` on, writes `status.json`.
- [ ] **No order has opened.** Base built 0 configs in every run, so readiness (rolling simulated PF >= min) never passed; the gate is not waived and not lowered.
- [ ] Volume factor effective, stacking, positions per symbol and direction, latency and cycle times: only observable once orders open.
- [ ] Live shows positions per symbol and direction and orders with their values.
- [ ] Rotate the BingX keys (they were pasted in chat several times).
- [ ] A continuous live run needs a host that does not restart (this container restarts every 20-40 min).

## 7. GitHub
- [x] Branch `claude/optimistic-heisenberg-gmtzwe` merged with latest `main` (no conflicts); PR #307; CI green at `2b406ca9` (policy, verify, features).
- [ ] Merge PR #307 to `main`: only after the measured result table is in the PR and CI is green on the final commit.
