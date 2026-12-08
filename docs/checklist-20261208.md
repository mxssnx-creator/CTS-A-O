# Checklist — 8 Dec 2026 (positive executed PF, many orders, PF held to the end)

Rule for every item: a change that alters results needs a causal comparison on the same window (one switch per arm),
recorded in this file. Positive coordinations stay on (`docs/positive-coordinations.md`,
`src/core/positive-defaults.test.ts`). Nothing here is a guarantee of profit: figures are measured on recorded
windows only.

## A. Baseline and reload
- [x] Branch reloaded: `origin/main` (143 commits ahead of Stable-05) merged into `claude/optimistic-heisenberg-gmtzwe`, no conflicts.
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
- [ ] Other CTS-* repositories: indications / strategies with good measured results; port only what can be tested here.
- [ ] Each ported item: unit test + 3-day measured arm, on/off.

## E. Executed PF positive
- [ ] Executed (sized) PF > 1 on the run window, not only the engine unit PF.
- [ ] Orders per hour reported next to PF; no PF gain that removes most orders.
- [ ] Live x01: configs validated through readiness before any order (gate not waived).

## F. Performance
- [ ] Hot path profile (`simCore`, `ratchetTrail`), byte-identical golden check (`scripts/core-golden.mjs --check`).
- [ ] Memory and disk of the session dump.

## G. Reports
- [ ] HTML report with stages, orders, types, coordinations, TP/SL steps, winning/losing symbols.
- [ ] Changes and diffs summary; PR updated.
