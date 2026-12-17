# CTS-A-O 15-symbol, 7-day replay checklist — attempt 29

## Frozen scope and hard admission rules

- [x] 15-symbol universe, 168-hour causal fit/warmup, 168-hour forward window.
- [x] One-minute continuous decision cadence: 10,080 forward cycles.
- [x] All 5,967 registered identities and 5,692 engine identities included; 117/117 Signal sources enabled.
- [x] Every enabled Base identity/config, strategy coordination, range, protection cell, direction and Last-N lane; no candidate/config/lane/order caps.
- [x] Per-set PF is computed from its own validated closed trades. A set advances only when it passes its effective minimum; Base failures cannot contribute downstream. Stage summary PF is the arithmetic mean of the individually validated sets; pooled return PF is reported separately.
- [x] Micro Base discovery floor 0.90; every post-Base/later-stage set must have finite PF > 1 and meet its effective floor (1.05 minimum in this run).
- [x] `grid.completeProcessing:true`, `grid.allSets:false`, `baseRanges:true`, `baseTargets:true`, and `wf.seatSet:"validated"`.
- [x] Open positions are retained and reported separately; they do not count as closed Last-N samples.
- [x] DDT limits: 12 h for TP steps 1–6, 20 h for steps 7–12, and 40 h for steps 13+.
- [x] Strict-complete mode, one engine invocation, compressed checksummed sidecars, and data/results retained in the session dump.

## Verification before scoring

- [x] Full `npm run test:all`: 597/597 files; 6,366 passed, zero failed/cancelled, 11 skipped, 96.2% line coverage. See `docs/tests/report-2026-12-17.md`.
- [x] `npm run typecheck` passed.
- [x] Targeted Base, stage-gate, PF-mean and progress regressions passed: 43/43.
- [x] Frozen preflight verified symbols, feed hash, stage gates, unlimited caps, one-minute cadence and full enabled identity inventory.
- [x] `git diff --check` and Python reader compilation passed.
- [ ] Complete all stage evaluations with reconciled denominators. Only Base-qualified pairs were allowed into Main; later stages use closed-position evidence and strict per-set floors. This gate behavior is regression-tested, but attempt 29 is incomplete.
- [ ] Complete all 168 forward hours and confirm all 10,080 minute cycles.
- [ ] Confirm no memory fallback, abort, incomplete denominator, or disk-reserve breach. Attempt 29 was stopped cleanly at 6% of tape generation when its spill reached about 4 GB; the run produced no score. The workspace had 23 GB free at stop and the runner preserves a 3 GB reserve. No disk expansion option is exposed by this environment.
- [ ] Verify dump, report, sidecar hashes and frozen-feed/settings/source hashes.
- [ ] Pass the independent audit, including qualified post-Base PF > 1 and effective floors per set/lane.
- [ ] Reconcile built/evaluated/empty/passed/closed/open/held/executed counts; report opens separately. The current audit has one open-position increment per exact/family summary; verify this against the dump.
- [x] Accepted Micro Base sets below PF 1.0 appear in the validated-set mean, including finite PF ≤ 1. Downstream per-set admission stays strictly PF > 1 and at its effective floor. Progress displays use tenths and cap an active compute at 99.9% until completion.

## Results to produce after the audit

- [ ] Every coordination × range × strategy × indication/config × symbol/direction × Last-N lane row.
- [ ] Performing, non-performing and insufficient-evidence lists; complete trailing and trailing-only lists.
- [ ] Stage PFs and order counts with closed-only PF and open/held positions shown separately.
- [ ] Signal sources separated into Short, Medium and Long; classify only with completed forward evidence.
- [ ] Adjust defaults only from completed forward results; keep sparse and unknown evidence distinct.
- [ ] Re-run verification for any evidence-backed settings changes.

## GitHub

- [x] Rechecked all 12 open PRs after attempt 29; none is safe to merge into this source. The three ready PRs (#303, #305 and #168) are currently not mergeable; #303 and #305 target Stable-04 and #168 targets main. The other nine are drafts.
- [x] Pushed and merged the tested gate/progress fixes in PR #362. Scoring and evidence-based indication/default decisions remain blocked on a complete audited run.

## Attempt 29 status

- Status: interrupted at 6% of strategy-tape generation; `scoringEligible:false`. The attempt is incomplete and has no report or scored results.
- Started: 2026-12-17 14:09 UTC.
- Last active sample: strategy tapes 6% (job 72%); Base completed 206,062/206,062 candidates; Main completed and transitioned to Tapes after its late 100%-displayed tail. At 11,276 elapsed seconds, the trace reported 1,903,926 tape records, 2,589,265 opens and 199.8 million closes. Peak sampled RSS was about 6.0 GB, cgroup memory was about 12.4 GB, and the disk-backed history file was about 4.3 GB with 23 GB free. Attempt 29 was stopped cleanly before its 3 GB reserve guard; the wrapper recorded `status: interrupted`, `scoringEligible:false`, and no report. The attempt log and manifest are retained.
- Resource baseline and live progress are recorded in `docs/indication-research-15x7d/run-manifest-attempt-29.json` and `docs/indication-research-15x7d/attempt-29.log`.
- Attempt 28 remains preserved as interrupted diagnostic evidence and is not eligible for scoring.
