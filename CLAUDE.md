# CTS-A-O — standing instructions

- Owner rules (2026-12-18, set for every CTS project: CTS-G, CTS-A-O, CTS-K-N, CTS-C):
  - **"Always enable working indications and configs by default."** An indication, signal source, strategy or config
    shown to work (executed PF after the strategy pipeline better than the current setting on two independent windows,
    with the order count beside it) is switched on in the shipped defaults (code defaults, presets, desk) in the same
    change. What does not pass stays opt-in and its record says so.
  - **"Always fix performance issues and make it work as fast as possible, but ensure complete functionality and
    correctness."** A slow path found in any session is fixed in that session, never by dropping work: a speed change
    gives identical results (existing tests plus an equality check of old against new on real data, recorded in the
    change), nothing is skipped, sampled or cut unless the owner asks, and time and peak memory are measured before and
    after.
- Keep the positive coordinations in every change: read `docs/positive-coordinations.md` first. Code defaults,
  presets, desk settings and patches keep them on; turning one off needs a causal comparison that beats it, recorded
  in that file. `src/core/positive-defaults.test.ts` pins the defaults.
- Long-running processes (desks, sessions, test runs) start with `MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=1048576`.
- Session reports (`scripts/core-session.mjs`): read `docs/report-integrity.md` before changing them. The page code
  (`clientMain`) never calls a top-level helper of the script; `src/core/report-page.test.ts` and the report's own
  `checks: N/N ok` must pass before a report is published.
- The system↔exchange relation is the primary invariant: read `docs/execution-fidelity.md` before changing live
  control, the live record, the paper book or any reader of live_lane_trades / live_orders / live_fills; every reader
  uses `src/core/relation.ts`; manual quantity is never own; `src/core/relation.test.ts` must pass.
- Own-close windows are config-wide by default: each config is judged on its own last N closes across symbols and sides
  (`gates.positionWindows.scope: "config"`); Micro uses its own symbol × side lane and its config both (`"both"`). Every
  strategy type and Active mode runs on its own lanes and never vetoes another (`docs/strategy-independence.md`).
  Changing a scope default needs a causal comparison on the same window (custom variants: `CTS_CORE_VARIANTS_EXTRA`).
  Explanation and numbers: `docs/config-wide-windows.md`.
- Stable reference states (measured, fully tested merges to compare against and return to): `docs/stable-states.md`;
  the newest is `stable-20261117-block-auto` (`d9bac347`): config-wide windows, Axis per config, Block relations under
  the automatic evaluation per block count.
