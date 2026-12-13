# Micro Base PF 1.02 and replay to modeled execution

Micro has an independent Base floor of 1.02. The range floor and automatic distance steps still govern Main, Real and Exec. Explicit TP and SL PF overrides can raise the Micro Base threshold. The exact context check used by causal replay and paper/live admission applies the Base floor to already completed closes from its own config, symbol and side. Discovery, worker cell selection and Base reports use the same policy.

Modeled forward close statistics are cumulative by stage reached. Each settled order contributes once per stage reached. Earlier historical admissions and endpoint marks are excluded. The latter exposure remains visible separately. Funded execution and historical qualification are reported independently.

## Stable-branch sources

- CTS-C Stable-02 at 3cebed2 supplied Trend Efficiency and Trend ADX with period 20. Both sides match the reference implementation on the 4,000-bar golden case. They are registered as separate one-minute research indications and require explicit focus. The source's Micro shortlist was retrospective and used 0.11% costs. The two ports together gave PF 0.228 over 56 settled modeled orders in the 15-symbol comparison at 0.192% costs.
- CTS-K-N Stable-16 at 53c5b7c was checked for Micro distance and lane verification. Its existing Continuation Intense port was the strongest compared execution source in this study.
- CTS-G Stable-20 at cafe994 supplied the causal Micro/Short comparison and the independent screening receipts. The broader reported Micro source groups were below PF 1 in both of their tested windows. Those profiles remain available only in the existing research catalog.

## Measured profile

The study scores 2–12 December 2026 UTC on 15 BingX symbols, with 72 hours of prior history. The strongest profile by settled order count among profitable arms used CTS-K-N Continuation Intense, 10-minute maximum hold, 0.192% round-trip costs, a 1.45 downstream floor, independent Base windows of 6, 10 and 20 closes, and 24 positive Last-N paths. Its other gates and geometry are recorded in the replay command's desk file.

| Scored forward cohort | Closed orders | Unit-return PF |
| --- | ---: | ---: |
| Base | 8,365 | 0.6185 |
| Main | 1,987 | 0.6459 |
| Real | 682 | 0.7694 |
| Exec, modeled funded | 92 | 1.1097 |

All 92 settlements matched the source tape. All were short, across 11 symbols. Cash-weighted modeled PF was 1.1097. Endpoint historical Main validation qualified 2 of 158 contexts with a valid Base parent (1.27%), or 2 of all 4,320 contexts (0.046%). Its historical passing-window PF was 2.632. The forward Base PF measures later outcomes and can fall below the admission threshold. Changing only the Base floor back to 1.05 in this specific profile reproduced the same 92 settlements and PF. The lower threshold is a requested policy change, not the demonstrated cause of the positive result.

All 92 orders came from the first five days. The separately initialized second five-day run had zero orders. The two prior October windows had one losing order and zero orders. An alternative smaller-window policy reached PF 1.636 on 12 orders. A broader Micro reversion profile reached 871 orders at PF 0.559. The positive profile is a reproducible research configuration. These results do not establish persistent profit, a high order count in every window, or exchange fill performance.

Reproduce the measured profile against the recorded 15-symbol candle feed.

    python scripts/micro-stage-replay.py --feed path/to/feed.json.gz --out path/to/new-report --start 2026-12-02 --end 2026-12-12

The output includes the exact desk, HTML and JSON reports, and checksummed order and source-tape data. No live order is placed.
