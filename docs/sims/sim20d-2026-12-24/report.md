# CTS engine: 20 daily trade simulations, 4–23 Dec 2026

Over 4–23 Dec 2026 this configuration **did not make money**: 16 of 20 days ended below the $10 start. One day, 04 Dec, ended at $16.30; compounded over all 20 days, $10 became **$5.55**. Before costs the modeled closes already have PF 0.75, so lower fees alone would not fix it.

Stable-03 with the 0.12% cost fix, 10 symbols, v3 desk (`desk.json`), $10 per day, 2% order unit, maximum leverage per contract. Simulated only. The full page is `index.html`; numbers are in `summary.json`.

| Day | Balance | Equity | PF $ | Funded orders | Green hours | Max DD |
|---|---:|---:|---:|---:|---:|---:|
| 04 Dec | $16.72 | $16.30 | 5.24 | 6,377 | 17/24 | 30.0% |
| 05 Dec | $9.80 | $9.95 | 1.00 | 59,870 | 14/24 | 46.4% |
| 06 Dec | $8.09 | $7.67 | 0.36 | 8,468 | 7/24 | 29.7% |
| 07 Dec | $9.34 | $9.07 | 0.44 | 13,181 | 10/24 | 29.5% |
| 08 Dec | $9.81 | $9.75 | 0.67 | 408 | 8/24 | 7.1% |
| 09 Dec | $9.43 | $9.97 | 0.52 | 730 | 9/24 | 15.1% |
| 10 Dec | $8.93 | $8.83 | 0.10 | 333 | 3/24 | 12.1% |
| 11 Dec | $10.58 | $9.69 | 0.58 | 2,432 | 13/24 | 19.1% |
| 12 Dec | $9.67 | $9.61 | 0.28 | 262 | 7/24 | 6.4% |
| 13 Dec | $10.07 | $9.89 | 1.20 | 722 | 13/24 | 5.7% |
| 14 Dec | $9.40 | $9.05 | 0.57 | 5,964 | 13/24 | 13.6% |
| 15 Dec | $9.09 | $9.67 | 0.17 | 12,837 | 15/24 | 30.1% |
| 16 Dec | $10.21 | $9.33 | 0.49 | 2,258 | 10/24 | 22.1% |
| 17 Dec | $9.07 | $8.72 | 0.19 | 8,754 | 12/24 | 26.4% |
| 18 Dec | $10.54 | $11.59 | 1.14 | 1,313 | 16/24 | 9.2% |
| 19 Dec | $10.26 | $10.62 | 0.35 | 3,995 | 14/24 | 17.0% |
| 20 Dec | $8.58 | $8.53 | 0.11 | 813 | 2/24 | 16.3% |
| 21 Dec | $11.89 | $11.66 | 5.11 | 1,098 | 19/24 | 10.8% |
| 22 Dec | $7.73 | $7.69 | 0.13 | 4,427 | 10/24 | 29.0% |
| 23 Dec | $8.97 | $9.27 | 0.63 | 1,796 | 10/24 | 21.4% |

- Days up (equity): 4/20. Sum of daily results −$3.12; without 04 Dec −$9.42.
- Green hours 222/480. Funded PF 0.96. PF of all closes before costs 0.75, after 0.67.
- Checks 1280/1280; audit of 143,871 closes: no return mismatches.
- Not modeled: funding (checked separately, negligible), queue position, liquidity, exchange minimum order size. Symbols were chosen by 24 Dec volume (hindsight).

## Reproduce

Candles: BingX 1m and 1h for the 10 symbols, 14 Nov–23 Dec, saved as a `--feed` store. Each day:

```bash
CTS_CORE_VARIANTS=0 node --expose-gc --experimental-strip-types scripts/core-session.mjs --feed feed.json --end-at <day+1>T00:00:00Z \
  --symbols 10 --pre 24 --run 24 --balance 10 --pct 0.02 --leverage max --signals on --desk desk.json --html out
```
