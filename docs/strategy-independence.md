# Strategy independence — every lane processes on its own (16 November 2026)

Operator rule: an **Active** mode relies on its own lanes and sets; it never vetoes the rest of the system. Every
strategy type (Normal, Trailing, Block, DCA / DCA Active, Axis, Historic Exit, Signals) and every relation (Relate) is
evaluated and executed on its own record.

## What was wrong

A real-feed replay (6 symbols, 12 h pre-history, 12 h run, Block Active and DCA Active on) seated 12,092 configs at Real and
opened **0 orders**: every entry that passed its own symbol × side window was rejected as `blockActive`.

- **Block Active** skipped every un-raised entry of every type, also with Normal on — Normal, Trailing, DCA and Axis
  entries alike — because Block has no tapes of its own and its Active rule was applied to the whole book.
- **Relate Active** skipped the base entry of any type once a relation was ready below its active step.
- The optional direction gate (`sideGateN`) pooled the closes of all non-exit types into one record per side.

## Active sub-types: off by default

Block Active, DCA Active and Relate Active (`activeStep`) are **off by default** (code defaults and the live desk preset;
operator, 16 Nov). An Active mode skips its own lane's first steps and executes only the ongoing ones — Block from its
minimum level, DCA Active on its own `dca-active` tapes, Relate from its active step — and it relies on its own lane's
records and progress only. Named study presets that switch one on (`Block Active`, `Block Active + DCA Active`) stay
opt-in.

## The rules now

| gate | what it can veto | scope |
|---|---|---|
| Block Active | a Normal / Trailing entry Block did not raise, **only when Normal is off** | Block's own raises (`blockActive` in `execDecisionFor`) |
| Normal off | an un-raised Normal / Trailing entry | plain kinds only (`normalOff`) |
| DCA Active | which DCA tape executes (`dca` vs `dca-active`) | DCA tapes only (`kindExecutable`) |
| Axis | its own tapes, own toggle; every Axis config (mode × range × ladder depth) is its own pair event (`wf.pairEventAxisOwn`, default on) and its own live-feedback record (`setKeyOf` keeps the variant tag) | Axis tapes only, each config on its own |
| Relate Active | nothing: below the active step the relation adds no raise; its part is recorded as shadow on the accepted entry and its step keeps progressing | the relation's raise (`RelateBook.decide`, `allowed` is false only for an unknown base volume) |
| direction gate (`sideGateN`, off by default) | an entry on a side whose last N candidates **of the same type** sum ≤ 0 | strategy type × side (Historic Exit: its own config) |
| engine direction acceptance | type family × range × side | already per type |
| one order per pair event (`wf.onePerPairEvent`, default on) | a second config of the same indicator pair × symbol × side × type entering in the same minute (best ranked executes; the rest stay evaluated and recorded) | pair × symbol × side × type × minute; Axis and Historic Exit configs are each their own event |
| live promotion (real money) | a lane whose own symbol × side closes do not qualify | always per context (`liveContextWf`): a winning long never promotes an unproven short, nor one symbol another |
| config windows (Base / Main / Real / Entry) | an entry whose config fails its own windows | the config's own closes across symbols and sides (`scope: "config"`, default since 17 Nov); Micro: its own symbol × side lane and its config both (`"both"`); `"context"` and `"auto"` remain options |
| Signals guard / cluster / acceptance | signal entries | signals only |

Block (17 Nov, operator): every relation runs, and each block count decides on its own record. The config's own
relations are `config` (its closes on every symbol and side) and `lane` (its own symbol × side); no other config moves
them (`sim/axis-block-independence.test.ts`). The pooled relations (overall, symbol, direction, indication, type, range)
combine every config's closes. The automatic evaluation (`block.auto`) judges every relation at every level on the
positions that entered while it stood there, from the closes before each entry: a count raises while the PF of its newest
30 results is at least 1.1, a losing count stops raising, and with fewer than 15 results its manual switch holds
(`sim/block-auto.test.ts`). Block and Relate decide a **raise**, never whether another lane trades.

Code: `src/core/sim/walkforward.ts` (`execDecisionFor`, `CandidateDirectionBook`), `src/core/sim/relate-volume.ts`
(`RelateBook.decide`), `src/core/positive.ts` (warning only with Normal off).
Tests: `sim/active-independence.test.ts`, `sim/block.test.ts`, `sim/walkforward.test.ts`, `sim/range-min-pf.test.ts`,
`sim/relate-volume.test.ts`, `sim/relate-max-sl.test.ts`, `server/relate-realtime.test.ts`.

## Free margin in the session book (17 November 2026)

The session's sizing replay (`sizeCapped`, `scripts/core-session.mjs`) funds an order only with the margin the realized
equity can carry at the session leverage (`--margin on`, default; `--min-free-margin` keeps a floor free). The instant's
entries share the room by one factor; the report's Caps line counts the orders scaled or refused for margin. `--margin
off` reproduces the unlimited book. The engine's own uncapped reference (`sizeBook`) is unchanged; live is bounded by
the exchange. The desk's paper statistics (`sizeBookGen`) are not margin-bounded yet.
Test: `scripts/session-margin.test.mjs`.

## Minimum PF and maximum hold: own values per strategy, TP step and config (22 December 2026)

Operator: "make sure that min PF and max hold time are for each strategy, TP steps and configs independent and working".
Before, an exact step PF value applied to that step in every range and strategy type, a hold limit existed per range
only, Normal and Trailing shared it, and DCA, DCA Active and Axis held a fixed 8 h with the shared minimum PF. Every value
below is optional and unset in the shipped defaults, which build the same cells, floors and trades as before (equal
hashes of the grids, Base cells, floors and tapes, old engine against new).

| Own value of | Minimum PF | Maximum hold (minutes) |
|---|---|---|
| a range | `gates.rangeMinPf` | `grid.<range>.maxHoldMin` (or automatic candidates, each its own config with its own Base proof) |
| a range's TP step | `gates.stepPf.byRange.<range>["8"]` (0.8 %); it replaces the shared `byStep` value | `grid.<range>.maxHoldByStep["8"]` |
| Minimal Plus | `gates.rangeMinPf.minimalPlus`, `byRange.minimalPlus` (unset = Minimal's) | `grid.minimalPlus.maxHoldMin`, `maxHoldByStep` and the two Trailing pairs below (unset = the grid's hold) |
| Trailing | `gates.typeMinPf.trailing` | `trailMaxHoldMin`, `trailMaxHoldByStep` beside the range's own |
| Trailing-only | `gates.typeMinPf["trailing-only"]` | `trailOnlyMaxHoldMin`, `trailOnlyMaxHoldByStep` (unset = the Trailing cell it comes from); its step is its trailing distance |
| a strategy type's TP step | `gates.stepPf.byType.<type>["8"]` | the type's own `…ByStep` in this table |
| Wide / Low-Range / Signals steps | `byRange.wide` / `lowRange` / `signals` | the same keys on `grid`, `grid.lowRange`, `signals` |
| DCA / DCA Active | `gates.typeMinPf.dca` / `["dca-active"]` | `dca.maxHoldMin`, `dca.maxHoldByStep` / `dca.activeMaxHoldMin`, `dca.activeMaxHoldByStep` |
| Axis | `gates.typeMinPf.axis` | `axis.maxHoldMin` (Wide ladders; it never inherits DCA's), `axis.maxHoldByStep` (fixed exits: only they have a target step), `axis.maxHoldByRange.<range>` (unset = the range cell's hold) |
| Historic Exit | `exitStrategy.minPf`, `gates.typeMinPf.exit`, `byRange.exit` | `exitStrategy.holdH`, `exitStrategy.maxHoldByStep` (never later than the fitted hold) |

- A step is the target rounded to the 0.05 % grid, in units of 0.1 % (`"8"` = 0.8 %, `"1.5"` = 0.15 %; since 27 December
  2026, before it was cut to 0.1 %). PF and hold maps share this definition (`stepIndexOf`), so `"8"` covers 0.8 % and no
  longer 0.85 %.
- Micro at Base: net targets of 0.1–0.3 % are discovered at `gates.baseMicroMinPf` (0.9) in place of the range and type
  minimum and without the automatic step rule. Exact step values (`byStep`, `byRange.micro`, `byType`) still apply there.
- PF: `typeMinPf` and `byType` apply from Main on and to live admission; Base first qualifies the range × step. On a Wide DCA, DCA
  Active or Axis ladder it replaces the shared Min PF, higher or lower. On a range cell or a Signal the stricter of the
  two applies. The automatic step rule and a stricter range floor always remain.
- Hold: the most specific value wins (Trailing's step, Trailing, the step, the range). It is wall-clock time: with 1m
  prices a position closes on that minute on every lane; without them, on the last bar that fits. A lane whose bar is
  longer than the limit needs 1m prices. The limit is part of the config id, so each one has its own proof and record.
- A Historic Exit cell with a step limit is qualified on the minute prices its tape executes on, never past the
  validation cut.
- Block has no own hold or floor: it raises the volume of another lane's order and keeps that lane's values.
- The PF step is the target the lane trades; the hold step is the target in the settings (15m reference for Wide, DCA
  and Signals).

Fixed with it: the reach gate counted a minute limit in whole bars (16 and 29 minutes shared one mask; 15 minutes on a
30m lane counted as 30), a limit on an untagged cell stopped its distances from scaling with the lane, and switching a
range off and on in Settings lost its reach gate (Short 0.5).

These are opt-in: no own value has been shown to trade better, so none is set by default and no PF is claimed for them.
Switching one on by default needs the usual proof (executed PF on two independent windows, with the order count).

Code: `src/core/step-pf.ts` (`stepPfFloor`, `stepHoldOf`), `src/core/minimal-coord.ts` (`rangeAtStep`, `typedMinPfOf`),
`src/core/sim/walkforward.ts` (`dcaProtectGrid`, `dcaActiveProtects`, `axisLadderProtects`, `minPfForTape`).
Test: `src/core/independent-floors-holds.test.ts`.
