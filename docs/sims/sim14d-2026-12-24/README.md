# CTS-A-O: 14-Tage-Simulation der v3-Configs, 30 Coins (10.12. 16:00 bis 24.12.2026 16:00 UTC)

Nur Simulation auf öffentlichen BingX-1m-Kursen, nichts gehandelt, kein Nachweis an der Börse.

## Ergebnis

Die Oktober-Configs sind in diesen 14 Tagen nicht profitabel: Profitfaktor 0,81 bei 8.007 geschlossenen Orders, 3 von 14 Tagen im Plus,
10,00 $ werden zu 7,55 $ (offene Orders eingerechnet 7,57 $). Konsistenzprüfungen 994/994.

## So wurde gerechnet, und was vom Oktober-Lauf abweicht

- 14 einzelne 24-h-Läufe, je 24 h Vorlauf und eigene Base-Auswahl. Offene Orders am Tagesende sind zum Marktpreis bewertet.
- Coins je Tag neu nach 1-h-Volatilität zum Tagesbeginn gewählt (XRP, SOL, BCH fest). Grundmenge sind die heute liquiden Coins.
- Stop-Verhältnisse über 2,5 entfallen (heutige Grenze), Sizing 2 % vom Kontostand je Einheit, 10x.
- Ohne die seit November hinzugekommenen Taktik-Einstiege (disabledKinds "tactic") und ohne die neuen Positionsfenster
  (gates.positionWindows aus), weil beides im Oktober nicht existierte.
- Der Code ist der heutige main, nicht der Stand vom Oktober. Ob der Unterschied am Markt oder am Code liegt, klärt erst der Gegenlauf
  auf dem Oktober-Fenster.

## Gegenlauf auf dem Oktober-Fenster (05.10. 15:00 bis 06.10. 15:00 UTC)

Gleicher Desk, heutiger Code, 29 der damals 30 Coins (LYN ist delistet): 294 Orders (291 geschlossen), Profitfaktor 1,69, sized +2,9 %,
Prüfungen 71/71. Am 6. Oktober lieferte der damalige Code auf demselben Fenster 10.714 Orders mit Profitfaktor 3,65 (Desk mit
Stop-Verhältnissen bis 5). Der Unterschied liegt also zu einem großen Teil am seither geänderten Code und den Grenzen, nicht nur am Markt.

## Zahlen (Profitfaktor je Order mit 1 Einheit, netto = Summe der Order-Renditen)

Tage: 14 of 14 · consistency checks 994/994

Closed orders: 8007 · unit PF 0.81 · net -1364.79 % (sum of order returns)
Open at each day's end (marked to market): 971 · net -54.82 %
Closed and open together: 8978 · unit PF 0.82 · net -1419.62 %
Sized, days chained from $10.00: closed $7.55 · last day's equity with open $7.57 · 3 of 14 days up

| window start (UTC) | closed orders | unit PF | net | open at end | open net | sized closed | sized with open |
|---|---:|---:|---:|---:|---:|---:|---:|
| 2026-12-10 16:00 | 487 | 1.37 | +94.39 % | 19 | -8.61 % | +1.90 % | +1.70 % |
| 2026-12-11 16:00 | 231 | 0.47 | -152.57 % | 15 | -3.12 % | -3.00 % | -3.10 % |
| 2026-12-12 16:00 | 487 | 0.55 | -200.23 % | 93 | -112.03 % | -4.00 % | -6.20 % |
| 2026-12-13 16:00 | 278 | 0.39 | -154.71 % | 12 | -7.52 % | -3.10 % | -3.20 % |
| 2026-12-14 16:00 | 671 | 0.60 | -234.28 % | 18 | -7.33 % | -4.80 % | -4.90 % |
| 2026-12-15 16:00 | 356 | 0.69 | -94.93 % | 58 | +84.57 % | -1.90 % | -0.20 % |
| 2026-12-16 16:00 | 352 | 0.73 | -85.07 % | 76 | -67.75 % | -1.70 % | -3.10 % |
| 2026-12-17 16:00 | 1011 | 0.42 | -750.61 % | 40 | +46.46 % | -15.00 % | -14.20 % |
| 2026-12-18 16:00 | 1025 | 2.49 | +764.96 % | 369 | -72.27 % | +15.70 % | +14.20 % |
| 2026-12-19 16:00 | 932 | 0.66 | -385.54 % | 35 | -29.15 % | -6.90 % | -7.50 % |
| 2026-12-20 16:00 | 676 | 1.84 | +226.14 % | 100 | +143.04 % | +4.60 % | +7.40 % |
| 2026-12-21 16:00 | 363 | 0.59 | -110.38 % | 63 | -31.80 % | -2.20 % | -2.80 % |
| 2026-12-22 16:00 | 318 | 0.57 | -170.60 % | 3 | -2.53 % | -3.40 % | -3.40 % |
| 2026-12-23 16:00 | 820 | 0.86 | -111.36 % | 70 | +13.22 % | -1.20 % | -0.90 % |

| range | orders | unit PF | net |
|---|---:|---:|---:|
| signals | 4982 | 0.83 | -653.09 % |
| sh | 1868 | 0.82 | -345.92 % |
| mc | 536 | 0.67 | -78.83 % |
| gn | 453 | 0.77 | -162.25 % |
| lg | 168 | 0.66 | -124.70 % |

| type | orders | unit PF | net |
|---|---:|---:|---:|
| trailing-only | 4295 | 0.82 | -676.72 % |
| trailing | 2562 | 0.85 | -296.30 % |
| normal | 1120 | 0.78 | -279.35 % |
| axis | 30 | 0.11 | -112.42 % |

| side | orders | unit PF | net |
|---|---:|---:|---:|
| long | 4737 | 0.92 | -358.73 % |
| short | 3270 | 0.63 | -1006.07 % |

Nachrechnen: `scripts/sim-multiday.mjs` (collect, run, report), Desk `docs/sims/sim14d-2026-12-24/desk.json`.
