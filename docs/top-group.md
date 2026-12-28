# "Top" group and losing hours (28 Dec)

## What it is
`settings.top` = `{ enabled, volumeFactor, indications }` (`src/core/top-group.ts`). A member indication trades at
`volumeFactor` times its range factor. Sizing only: entries, gates, unit returns and all other indications are
unchanged. Members are exact indication ids with their lane, from any range and from signals, so the group sits
next to Micro rather than inside it (only 1 of the 11 is a Micro method). Edit the list to change membership.
Shipped on at 4x on the operator's request (27 Dec).

## How the 11 were chosen
No earlier list of "performing" indications was found, so they were ranked from a new replay: 14 separate 24 h runs
(10–24 Dec, 24 h pre-history each, 20 symbols, desk `docs/sims/sim14d-2026-12-24/desk.json` with the speed work of
PR 397: position windows off, tactic kind off). Ranking: summed net of executed orders (open ones at their mark),
at least 10 distinct entries, PF above 1.

| indication | orders | distinct entries | PF | net (sum of returns) | days 1–7 PF (orders) | days 8–14 PF (orders) | days up |
|---|---:|---:|---:|---:|---|---|---|
| r-session-trend@m30 | 56 | 55 | 1.89 | +34.9 % | 3.79 (7) | 1.67 (49) | 5/7 |
| r-session-trend-m@m15c | 23 | 23 | 5.38 | +31.4 % | none | 5.38 (23) | 2/2 |
| mfi-14-20@m30 | 24 | 24 | 2.21 | +29.3 % | 2.74 (13) | 1.23 (11) | 2/3 |
| r-fakeout@m15c | 14 | 14 | 3.35 | +20.9 % | 1.94 (7) | 6.88 (7) | 4/6 |
| inverse-micro-5-break-direction-fast@m5 | 27 | 27 | 3.57 | +20.8 % | none | 3.57 (27) | 3/3 |
| r-pdhl@m15 | 18 | 14 | 1.71 | +20.2 % | none | 1.71 (18) | 3/3 |
| rel-div-48@m15 | 38 | 17 | 1.59 | +19.5 % | 1.55 (37) | no loss (1) | 2/3 |
| sig-r-awesome-m@m15 | 67 | 36 | 1.33 | +19.4 % | 1.71 (50) | 0.42 (17) | 3/5 |
| trend-st-21-5@m15 | 14 | 14 | 2.93 | +18.7 % | none | 2.93 (14) | 1/1 |
| r-cvd-div-m@m30 | 15 | 15 | 1.87 | +18.1 % | 1.87 (15) | none | 1/2 |
| rel-div-48@m30 | 29 | 10 | 1.51 | +18.1 % | none | 1.51 (29) | 1/1 |

Members together: 325 orders, PF 1.92, +251 %. All others: 6,001 orders, PF 0.69, −1,907 %. All: 6,326 orders,
PF 0.74. With members at 4x the volume-weighted PF of the same orders is 0.87 instead of 0.74.

## The ranking does not hold out of sample
Those figures are in-sample: the members were picked on the same orders. Picking the top 11 on earlier days only:

| pick on | applied to | orders | PF | net |
|---|---|---:|---:|---:|
| days 1–7 | days 8–14 | 313 | 0.69 | −88 % |
| days 8–14 | days 1–7 | 131 | 0.67 | −41 % |
| all earlier days, repeated daily | days 5–14 | 440 | 0.64 | −145 % |

All orders of days 5–14 ran at PF 0.74. So a top-11 picked this way has done **worse** than the average order on
days it was not picked from, and 4x on it should be expected to lose more, not less. It does not pass the standing
two-window rule; it is on because the operator asked for it. To turn it off: `top.enabled: false`.

## Losing hours (same orders)
197 of 326 entry hours lost. Stop-loss exits carry the loss (both halves); targets and trails are positive.
Filters applied to the recorded orders afterwards (not an engine replay: a skipped order frees no slot here):

| rule | orders | PF days 1–7 | PF days 8–14 |
|---|---:|---:|---:|
| none | 6,326 | 0.67 | 0.81 |
| skip when 4 or more symbols enter the same side in one minute | 4,115 | 0.77 | 0.83 |
| pause a side after 5 stops in 60 min | 5,468 | 0.67 | 0.88 |
| pause a side after 10 stops in 120 min | 5,834 | 0.69 | 0.88 |
| pause a side while its last 180 min closed negative | 3,607 | 0.75 | 0.72 |
| no re-entry for 240 min after a stop (symbol and side) | 4,545 | 0.65 | 0.76 |

No rule reaches PF 1 on either half, and the pause and re-entry rules do not help on both. The one that helps on
both, the same-minute cap, gives up a third of the orders and is small on days 8–14; it is not built.
