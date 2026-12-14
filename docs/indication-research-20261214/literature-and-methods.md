# Indication research: literature and implementation rationale

## What the literature supports

Technical patterns should be defined mechanically and tested statistically. Lo, Mamaysky, and Wang's 2000 *Journal of Finance* paper uses nonparametric smoothing to make head-and-shoulders and double-bottom patterns reproducible, then compares conditional with unconditional return distributions on U.S. equities from 1962–1996. It reports incremental distributional information for some patterns in that market and period. That does not establish profitable minute-crypto entries after costs. It does support fixed pivot rules, explicit tolerance, and a separate cost-aware validation gate.

The multiple-testing problem is central here. Sullivan, Timmermann, and White apply White's Reality Check bootstrap to the complete universe of technical rules they examine, explicitly adjusting for data-snooping. Park and Irwin's 2007 review of 95 modern technical-analysis studies reports 56 positive, 20 negative, and 19 mixed results, and calls out data snooping, ex-post rule selection, and transaction-cost estimation as recurring weaknesses. Bailey et al.'s Probability of Backtest Overfitting framework further warns that an in-sample winner selected from many alternatives can fail out of sample. Consequently, this 149-source × many-config replay is a discovery screen; a winner still needs an untouched chronological holdout and multiplicity-aware scoring before promotion.

Crypto-specific technical-rule studies exist, including Corbet et al. (2019) and Grobys, Ahmed, and Sapkota (2020). Their existence is not evidence that these exact minute-bar sources work. This implementation therefore evaluates net modeled returns through CTS-A-O's ordinary per-range and post-Base stage gates and preserves all losing candidates in the denominator.

Time-series momentum research by Moskowitz, Ooi, and Pedersen finds persistence over 1–12 month horizons in a broad futures sample. Those horizons and instruments differ sharply from one-minute perpetual contracts; this motivates testing a causal directional-efficiency baseline, not transferring the reported effect. Moreira and Muir's volatility-managed portfolio results concern changing risk exposure as volatility changes. That is a sizing/risk idea, not a directional forecast. CTS-A-O's relational volume weights are therefore applied to order notional only; primary qualification remains one-unit, net-return PF after costs.

The Fibonacci paper by Tsinaslanidis, Guijarro, and Voukelatos specifically studies automatic identification and evaluation of retracements in three equity markets. The available record establishes that scope, not a result transferable to crypto. The code treats 38.2%, 50%, and 61.8% as a small, declared candidate family with confirmed swing anchors; the percentages themselves are not labeled predictive facts.

Volume deserves a separate control from directional inference. Karpoff's survey reviews the empirical price-change/trading-volume relationship; Catania and Sandholdt analyze Bitcoin at high frequency. Those literatures motivate testing activity-aware controls, but a 1-minute candle's total volume does not reveal aggressor side, queue position, or executable depth. The implemented ratios therefore scale new-order notional under exact scope keys and do not claim order-flow prediction. The neutral `1.0×` default is deliberate: no ratio is called optimal until a chronological out-of-sample risk/utility comparison selects it.

## Candidate definitions

All new methods use completed bars. Any indicator warmup, pivots, swing levels, regression fits, and higher-timeframe confirmations read only information available at the candidate bar. A gap or invalid bar resets the required recursive/window state.

| Family | Deterministic candidate | Key test control |
|---|---|---|
| Patterns | Double top/bottom and head-and-shoulders/inverse; pivots must be confirmed by bars on both sides; a neckline break emits a directional state | Pivot span and swing tolerance are identities; no visual hindsight labels |
| Fibonacci | Confirmed swing low→high or high→low; 38.2%, 50%, or 61.8% level reclaim | Swing order, age, prior close, and crossing bar are explicit |
| Forecast | Rolling OLS on log close; forecast horizon and expected move are compared with the larger of round-trip cost or a volatility hurdle | The same regression math serves trend and geometry; future fitted points are never read |
| Geometry | Prior-bar log highs/lows fit a narrowing triangle or directional channel; a boundary break emits state | The current breakout bar is excluded from the fitted boundary |
| Trend | Log-price directional efficiency over a fixed window plus EMA alignment | Threshold and window are independent candidate parameters |
| Multi-calculation | 3-of-5 or 4-of-5 votes from EMA alignment, cost-hurdled OLS, RSI, MACD histogram, and candle-derived signed-volume flow | The inputs share prices and are correlated; “confluence” does not mean statistically independent evidence |
| Micro | Nine method families × fast/selective profile × seven 1/5/15m subsets | Each subset has its own identity and anchor lane; a higher-timeframe vote must be closed and aligned |

The candle-derived flow vote is a close-location-in-range volume proxy, similar in form to Chaikin Money Flow. It is not aggressor-side trade flow, order-book imbalance, or verified buy/sell volume.

## Volume-ratio semantics

Ratio scopes are independent keys for indication type, indication/lane, exact ConfigTape id, direction, strategy type, coordination id, range, and symbol. Matching ratios multiply once for a new entry. A default of `1.0×` preserves existing notional. Settings can add any exact config key without a processing-count cutoff. Existing held positions retain their original size. The venue/account's ordinary risk, exposure, minimum-order, and position controls remain separate from indication processing.

Sizing cannot change the source's one-unit return, gross-win/loss PF, or its stage qualification. No ratio is called “optimal” without a separate, out-of-sample risk/utility study that includes leverage, margin, liquidity, liquidation, and drawdown.

## Sources

- Lo, A. W., Mamaysky, H., and Wang, J. (2000). “Foundations of Technical Analysis: Computational Algorithms, Statistical Inference, and Empirical Implementation.” *Journal of Finance*, 55(4). [doi:10.1111/0022-1082.00265](https://doi.org/10.1111/0022-1082.00265)
- Sullivan, R., Timmermann, A., and White, H. (1999). “Data-Snooping, Technical Trading Rule Performance, and the Bootstrap.” *Journal of Finance*, 54(5). [doi:10.1111/0022-1082.00163](https://doi.org/10.1111/0022-1082.00163)
- Park, C.-H., and Irwin, S. H. (2007). “What Do We Know About the Profitability of Technical Analysis?” *Journal of Economic Surveys*, 21(4). [doi:10.1111/j.1467-6419.2007.00519.x](https://doi.org/10.1111/j.1467-6419.2007.00519.x)
- Bailey, D., Borwein, J., López de Prado, M., and Zhu, Q. J. (2016). “The Probability of Backtest Overfitting.” *Journal of Computational Finance*. [doi:10.21314/jcf.2016.322](https://doi.org/10.21314/jcf.2016.322)
- Corbet, S., Eraslan, V., Lucey, B., and Sensoy, A. (2019). “The Effectiveness of Technical Trading Rules in Cryptocurrency Markets.” *Finance Research Letters*. [doi:10.1016/j.frl.2019.04.027](https://doi.org/10.1016/j.frl.2019.04.027)
- Grobys, K., Ahmed, S., and Sapkota, N. (2020). “Technical Trading Rules in the Cryptocurrency Market.” *Finance Research Letters*, 32. [doi:10.1016/j.frl.2019.101396](https://doi.org/10.1016/j.frl.2019.101396)
- Moskowitz, T. J., Ooi, Y. H., and Pedersen, L. H. (2012). “Time Series Momentum.” *Journal of Financial Economics*, 104(2). [doi:10.1016/j.jfineco.2011.11.003](https://doi.org/10.1016/j.jfineco.2011.11.003)
- Moreira, A., and Muir, T. (2017). “Volatility-Managed Portfolios.” *Journal of Finance*, 72(4). [doi:10.1111/jofi.12513](https://doi.org/10.1111/jofi.12513)
- Tsinaslanidis, P., Guijarro, F., and Voukelatos, N. (2021). “Automatic Identification and Evaluation of Fibonacci Retracements: Empirical Evidence from Three Equity Markets.” *Expert Systems with Applications*, 175. [doi:10.1016/j.eswa.2021.115893](https://doi.org/10.1016/j.eswa.2021.115893)
- Karpoff, J. M. (1987). “The Relation Between Price Changes and Trading Volume: A Survey.” *The Journal of Financial and Quantitative Analysis*, 22(1). [doi:10.2307/2330874](https://doi.org/10.2307/2330874)
- Catania, L., and Sandholdt, M. (2019). “Bitcoin at High Frequency.” *Journal of Risk and Financial Management*, 12(1), 36. [doi:10.3390/jrfm12010036](https://doi.org/10.3390/jrfm12010036)
- Gonzalez de Freitas Pinto, M. (2025). “High-frequency dynamics of Bitcoin futures: An examination of market microstructure.” *Borsa Istanbul Review*, 25(6), 1378–1390. [doi:10.1016/j.bir.2025.07.016](https://doi.org/10.1016/j.bir.2025.07.016)
