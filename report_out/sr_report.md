# Phase 3 report: graded S/R levels vs alert outcomes
Generated 2026-12-06T14:03Z. Engine v1, grading from 2026-04-01 (in memory, same code as the DB). Alerts: Phase 1 ATR outcomes, setups only, all signals, SPY/QQQ/IWM. n = setups.

Grading rules: test = within 0.1 x dATR; HELD = reversal >= 0.5 x dATR off the extreme with no close beyond by > 0.1 x dATR; BROKE = 3 closes beyond; FAKEOUT = reclaimed within 3. Strength = (holds+1)/(tests+2), half-life 20 sessions, 5m tests. High strength = >= 0.6 with >= 2 tests.

## Levels found
| Symbol | Zones | Whole dollars | 3-touch lines | 2-point lines | 5m tests (counted / all) | Daily tests (counted / all) |
|---|---|---|---|---|---|---|
| SPY | 56 | 173 | 636 | 2574 | 2493 / 3467 | 1003 / 1003 |
| QQQ | 59 | 231 | 615 | 2555 | 3334 / 4671 | 1421 / 1421 |
| IWM | 44 | 80 | 632 | 2533 | 1547 / 2192 | 591 / 591 |

### Outcome mix of all tests
| Target / timeframe | n (all) | Held | Broke | Fakeout | Unresolved |
|---|---|---|---|---|---|
| zone / 5m | 2866 | 25.5% (731/2866) | 41.0% (1174/2866) | 4.9% (140/2866) | 28.6% (821/2866) |
| zone / 1d | 787 | 48.8% (384/787) | 26.8% (211/787) | 24.4% (192/787) | 0.0% (0/787) |
| whole_dollar / 5m | 7464 | 25.8% (1926/7464) | 40.5% (3024/7464) | 5.1% (379/7464) | 28.6% (2135/7464) |
| whole_dollar / 1d | 2228 | 47.1% (1050/2228) | 28.6% (637/2228) | 24.3% (541/2228) | 0.0% (0/2228) |
| touch3 / 5m | 1033 | 18.5% (191/1033) | 34.2% (353/1033) | 3.0% (31/1033) | 44.3% (458/1033) |
| two_point / 5m | 3668 | 10.9% (400/3668) | 38.7% (1421/3668) | 4.9% (181/3668) | 45.4% (1666/3668) |

## Alerts at graded levels (all signals)
2930 setups scored against levels (0 skipped: before 2026-04-01 or no data).

| Bucket | n | Win % (W/(W+L)) | Avg R flat ± SE | Avg R scaled | Total R flat |
|---|---|---|---|---|---|
| All alerts | 2930 | 65.0% (1809/2785) | -0.038 ± 0.013 | -0.019 | -112.8 |
| Not at a zone | 958 | 65.5% (593/906) | -0.036 ± 0.023 | -0.004 | -34.8 |
| At a zone (any) | 1972 | 64.7% (1216/1879) | -0.040 ± 0.016 | -0.027 | -77.9 |
| At a HIGH-strength zone (>= 0.6, >= 2 tests) | 117 | 63.6% (70/110) | -0.044 ± 0.065 | -0.060 | -5.1 |
| At a LOW-strength zone | 1726 | 64.8% (1068/1647) | -0.038 ± 0.017 | -0.023 | -65.9 |
| At a zone with < 2 prior counted tests | 129 | 63.9% (78/122) | -0.054 ± 0.062 | -0.048 | -6.9 |
| At a zone with 0 prior holds | 228 | 67.0% (146/218) | -0.008 ± 0.046 | +0.007 | -1.8 |
| At a zone with 1 prior holds | 154 | 59.5% (88/148) | -0.109 ± 0.059 | -0.063 | -16.8 |
| At a zone with 2 prior holds | 178 | 61.7% (103/167) | -0.079 ± 0.053 | -0.061 | -14.0 |
| At a zone with 3 prior holds | 151 | 65.5% (97/148) | -0.018 ± 0.058 | -0.014 | -2.8 |
| At a zone with 4+ prior holds | 1261 | 65.3% (782/1198) | -0.034 ± 0.020 | -0.025 | -42.5 |
| At a FLIPPED zone | 1810 | 64.5% (1114/1728) | -0.043 ± 0.017 | -0.034 | -78.1 |
| At a zone, not flipped | 162 | 67.5% (102/151) | +0.001 ± 0.054 | +0.051 | +0.2 |
| At a zone FLIPPED in the last 5 sessions | 1146 | 65.5% (715/1092) | -0.028 ± 0.021 | -0.017 | -32.7 |
| At a zone whose last test was a FAKEOUT (<= 5 sessions) | 99 | 70.2% (66/94) | +0.030 ± 0.069 | +0.042 | +2.9 |
| At a zone, aligned (bullish at/above it, bearish at/below) | 997 | 64.4% (614/953) | -0.044 ± 0.022 | -0.031 | -43.6 |
| At a zone, against it | 975 | 65.0% (602/926) | -0.035 ± 0.022 | -0.022 | -34.4 |
| At a whole dollar | 2777 | 64.6% (1707/2641) | -0.043 ± 0.013 | -0.026 | -119.1 |
| Not at a whole dollar | 153 | 70.8% (102/144) | +0.041 ± 0.054 | +0.097 | +6.3 |

## Horizontal vs diagonal (all signals)

| Bucket | n | Win % (W/(W+L)) | Avg R flat ± SE | Avg R scaled | Total R flat |
|---|---|---|---|---|---|
| At a horizontal zone only | 897 | 62.8% (537/855) | -0.068 ± 0.024 | -0.042 | -60.7 |
| At a diagonal only (either kind) | 546 | 65.5% (342/522) | -0.032 ± 0.030 | +0.003 | -17.3 |
| At both | 1075 | 66.3% (679/1024) | -0.016 ± 0.021 | -0.014 | -17.2 |
| At a >= 3-touch line | 825 | 63.8% (500/784) | -0.052 ± 0.025 | -0.030 | -42.6 |
| At a 2-point line | 1248 | 66.6% (794/1192) | -0.015 ± 0.020 | -0.006 | -19.2 |
| At a 2-point line, not a 3-touch line | 796 | 68.4% (521/762) | +0.010 ± 0.024 | +0.014 | +8.0 |
| At neither line | 1309 | 63.6% (788/1239) | -0.060 ± 0.020 | -0.033 | -78.2 |

## DIV only (the one live signal)

| Bucket | n | Win % (W/(W+L)) | Avg R flat ± SE | Avg R scaled | Total R flat |
|---|---|---|---|---|---|
| All alerts | 335 | 71.6% (229/320) | +0.059 ± 0.037 | +0.069 | +19.8 |
| Not at a zone | 114 | 70.9% (78/110) | +0.058 ± 0.063 | +0.085 | +6.6 |
| At a zone (any) | 221 | 71.9% (151/210) | +0.060 ± 0.045 | +0.061 | +13.2 |
| At a HIGH-strength zone (>= 0.6, >= 2 tests) | 17 | 53.3% (8/15) | -0.165 ± 0.178 | -0.087 | -2.8 |
| At a LOW-strength zone | 194 | 73.0% (135/185) | +0.072 ± 0.048 | +0.066 | +14.0 |
| At a FLIPPED zone | 203 | 71.1% (138/194) | +0.047 ± 0.048 | +0.047 | +9.5 |
| At a zone, not flipped | 18 | 81.3% (13/16) | +0.205 ± 0.135 | +0.210 | +3.7 |
| At a zone FLIPPED in the last 5 sessions | 136 | 72.2% (96/133) | +0.073 ± 0.058 | +0.065 | +9.9 |
| At a zone whose last test was a FAKEOUT (<= 5 sessions) | 12 | 83.3% (10/12) | +0.250 ± 0.169 | +0.111 | +3.0 |
| At a zone, aligned (bullish at/above it, bearish at/below) | 118 | 71.2% (79/111) | +0.041 ± 0.062 | +0.060 | +4.8 |
| At a zone, against it | 103 | 72.7% (72/99) | +0.081 ± 0.065 | +0.061 | +8.4 |
| At a whole dollar | 308 | 71.7% (210/293) | +0.059 ± 0.038 | +0.061 | +18.3 |
| Not at a whole dollar | 27 | 70.4% (19/27) | +0.056 ± 0.134 | +0.159 | +1.5 |

## Do repeated tests make a level stronger or weaker?
Each test is classified by the level's history BEFORE it. "Counted" = held + broke + fakeout. Caveat: levels that keep getting tested are the ones price keeps returning to, so later tests come from a selected set of levels.

**zone levels, 5m tests - by which counted test it is (1st, 2nd, ...)**

| Test # | n (counted) | Held | Broke | Fakeout | Unresolved (of all) |
|---|---|---|---|---|---|
| 1 | 133 | 27.1% (36/133) | 67.7% (90/133) | 5.3% (7/133) | 32.8% (65/198) |
| 2 | 124 | 31.5% (39/124) | 65.3% (81/124) | 3.2% (4/124) | 37.1% (73/197) |
| 3 | 116 | 41.4% (48/116) | 53.4% (62/116) | 5.2% (6/116) | 33.7% (59/175) |
| 4 | 110 | 40.9% (45/110) | 53.6% (59/110) | 5.5% (6/110) | 23.1% (33/143) |
| 5 | 105 | 32.4% (34/105) | 58.1% (61/105) | 9.5% (10/105) | 25.0% (35/140) |
| 6+ | 1457 | 36.3% (529/1457) | 56.3% (821/1457) | 7.3% (107/1457) | 27.6% (556/2013) |

**zone, 5m - by prior holds and the previous counted outcome**

| History before this test | n (counted) | Held | Broke | Fakeout | Unresolved (of all) |
|---|---|---|---|---|---|
| prior holds 0 / prev broke | 232 | 35.3% (82/232) | 59.5% (138/232) | 5.2% (12/232) | 37.3% (138/370) |
| prior holds 0 / prev fakeout | 17 | 23.5% (4/17) | 76.5% (13/17) | 0.0% (0/17) | 37.0% (10/27) |
| prior holds 0 / prev none | 133 | 27.1% (36/133) | 67.7% (90/133) | 5.3% (7/133) | 32.8% (65/198) |
| prior holds 1 / prev broke | 148 | 36.5% (54/148) | 56.8% (84/148) | 6.8% (10/148) | 27.8% (57/205) |
| prior holds 1 / prev fakeout | 15 | 26.7% (4/15) | 60.0% (9/15) | 13.3% (2/15) | 16.7% (3/18) |
| prior holds 1 / prev held | 109 | 42.2% (46/109) | 54.1% (59/109) | 3.7% (4/109) | 16.8% (22/131) |
| prior holds 2 / prev broke | 146 | 32.2% (47/146) | 61.6% (90/146) | 6.2% (9/146) | 30.1% (63/209) |
| prior holds 2 / prev fakeout | 20 | 35.0% (7/20) | 40.0% (8/20) | 25.0% (5/20) | 4.8% (1/21) |
| prior holds 2 / prev held | 98 | 38.8% (38/98) | 55.1% (54/98) | 6.1% (6/98) | 18.3% (22/120) |
| prior holds 3 / prev broke | 106 | 35.8% (38/106) | 56.6% (60/106) | 7.5% (8/106) | 34.6% (56/162) |
| prior holds 3 / prev fakeout | 21 | 57.1% (12/21) | 28.6% (6/21) | 14.3% (3/21) | 12.5% (3/24) |
| prior holds 3 / prev held | 82 | 32.9% (27/82) | 54.9% (45/82) | 12.2% (10/82) | 17.2% (17/99) |
| prior holds 4+ / prev broke | 483 | 38.9% (188/483) | 54.5% (263/483) | 6.6% (32/483) | 33.9% (248/731) |
| prior holds 4+ / prev fakeout | 60 | 26.7% (16/60) | 60.0% (36/60) | 13.3% (8/60) | 27.7% (23/83) |
| prior holds 4+ / prev held | 375 | 35.2% (132/375) | 58.4% (219/375) | 6.4% (24/375) | 19.9% (93/468) |

**zone levels, 1d tests - by which counted test it is (1st, 2nd, ...)**

| Test # | n (counted) | Held | Broke | Fakeout | Unresolved (of all) |
|---|---|---|---|---|---|
| 1 | 133 | 54.1% (72/133) | 29.3% (39/133) | 16.5% (22/133) | 0.0% (0/133) |
| 2 | 107 | 42.1% (45/107) | 28.0% (30/107) | 29.9% (32/107) | 0.0% (0/107) |
| 3 | 95 | 44.2% (42/95) | 21.1% (20/95) | 34.7% (33/95) | 0.0% (0/95) |
| 4 | 77 | 53.2% (41/77) | 23.4% (18/77) | 23.4% (18/77) | 0.0% (0/77) |
| 5 | 69 | 59.4% (41/69) | 20.3% (14/69) | 20.3% (14/69) | 0.0% (0/69) |
| 6+ | 306 | 46.7% (143/306) | 29.4% (90/306) | 23.9% (73/306) | 0.0% (0/306) |

**zone, 1d - by prior holds and the previous counted outcome**

| History before this test | n (counted) | Held | Broke | Fakeout | Unresolved (of all) |
|---|---|---|---|---|---|
| prior holds 0 / prev broke | 63 | 28.6% (18/63) | 34.9% (22/63) | 36.5% (23/63) | 0.0% (0/63) |
| prior holds 0 / prev fakeout | 57 | 52.6% (30/57) | 17.5% (10/57) | 29.8% (17/57) | 0.0% (0/57) |
| prior holds 0 / prev none | 133 | 54.1% (72/133) | 29.3% (39/133) | 16.5% (22/133) | 0.0% (0/133) |
| prior holds 1 / prev broke | 28 | 53.6% (15/28) | 14.3% (4/28) | 32.1% (9/28) | 0.0% (0/28) |
| prior holds 1 / prev fakeout | 43 | 72.1% (31/43) | 11.6% (5/43) | 16.3% (7/43) | 0.0% (0/43) |
| prior holds 1 / prev held | 87 | 41.4% (36/87) | 25.3% (22/87) | 33.3% (29/87) | 0.0% (0/87) |
| prior holds 2 / prev broke | 29 | 58.6% (17/29) | 27.6% (8/29) | 13.8% (4/29) | 0.0% (0/29) |
| prior holds 2 / prev fakeout | 22 | 63.6% (14/22) | 13.6% (3/22) | 22.7% (5/22) | 0.0% (0/22) |
| prior holds 2 / prev held | 73 | 50.7% (37/73) | 27.4% (20/73) | 21.9% (16/73) | 0.0% (0/73) |
| prior holds 3 / prev broke | 34 | 35.3% (12/34) | 41.2% (14/34) | 23.5% (8/34) | 0.0% (0/34) |
| prior holds 3 / prev fakeout | 25 | 24.0% (6/25) | 52.0% (13/25) | 24.0% (6/25) | 0.0% (0/25) |
| prior holds 3 / prev held | 56 | 41.1% (23/56) | 33.9% (19/56) | 25.0% (14/56) | 0.0% (0/56) |
| prior holds 4+ / prev broke | 23 | 52.2% (12/23) | 17.4% (4/23) | 30.4% (7/23) | 0.0% (0/23) |
| prior holds 4+ / prev fakeout | 26 | 65.4% (17/26) | 19.2% (5/26) | 15.4% (4/26) | 0.0% (0/26) |
| prior holds 4+ / prev held | 88 | 50.0% (44/88) | 26.1% (23/88) | 23.9% (21/88) | 0.0% (0/88) |

**whole_dollar levels, 5m tests - by which counted test it is (1st, 2nd, ...)**

| Test # | n (counted) | Held | Broke | Fakeout | Unresolved (of all) |
|---|---|---|---|---|---|
| 1 | 360 | 35.8% (129/360) | 61.4% (221/360) | 2.8% (10/360) | 29.7% (152/512) |
| 2 | 324 | 30.2% (98/324) | 61.4% (199/324) | 8.3% (27/324) | 35.2% (176/500) |
| 3 | 306 | 36.9% (113/306) | 55.9% (171/306) | 7.2% (22/306) | 32.3% (146/452) |
| 4 | 287 | 36.9% (106/287) | 57.1% (164/287) | 5.9% (17/287) | 24.3% (92/379) |
| 5 | 270 | 41.1% (111/270) | 51.1% (138/270) | 7.8% (21/270) | 23.3% (82/352) |
| 6+ | 3782 | 36.2% (1369/3782) | 56.3% (2131/3782) | 7.5% (282/3782) | 28.2% (1487/5269) |

**whole_dollar, 5m - by prior holds and the previous counted outcome**

| History before this test | n (counted) | Held | Broke | Fakeout | Unresolved (of all) |
|---|---|---|---|---|---|
| prior holds 0 / prev broke | 576 | 31.1% (179/576) | 62.0% (357/576) | 6.9% (40/576) | 35.7% (320/896) |
| prior holds 0 / prev fakeout | 47 | 38.3% (18/47) | 59.6% (28/47) | 2.1% (1/47) | 38.2% (29/76) |
| prior holds 0 / prev none | 360 | 35.8% (129/360) | 61.4% (221/360) | 2.8% (10/360) | 29.7% (152/512) |
| prior holds 1 / prev broke | 382 | 38.2% (146/382) | 57.9% (221/382) | 3.9% (15/382) | 27.7% (146/528) |
| prior holds 1 / prev fakeout | 47 | 38.3% (18/47) | 51.1% (24/47) | 10.6% (5/47) | 20.3% (12/59) |
| prior holds 1 / prev held | 290 | 38.6% (112/290) | 51.4% (149/290) | 10.0% (29/290) | 19.2% (69/359) |
| prior holds 2 / prev broke | 290 | 39.7% (115/290) | 52.1% (151/290) | 8.3% (24/290) | 30.8% (129/419) |
| prior holds 2 / prev fakeout | 49 | 38.8% (19/49) | 51.0% (25/49) | 10.2% (5/49) | 21.0% (13/62) |
| prior holds 2 / prev held | 247 | 38.9% (96/247) | 52.6% (130/247) | 8.5% (21/247) | 16.3% (48/295) |
| prior holds 3 / prev broke | 264 | 37.1% (98/264) | 57.6% (152/264) | 5.3% (14/264) | 33.0% (130/394) |
| prior holds 3 / prev fakeout | 32 | 53.1% (17/32) | 40.6% (13/32) | 6.3% (2/32) | 27.3% (12/44) |
| prior holds 3 / prev held | 218 | 39.4% (86/218) | 51.8% (113/218) | 8.7% (19/218) | 12.4% (31/249) |
| prior holds 4+ / prev broke | 1350 | 36.1% (488/1350) | 57.3% (773/1350) | 6.6% (89/1350) | 34.8% (722/2072) |
| prior holds 4+ / prev fakeout | 188 | 29.3% (55/188) | 58.5% (110/188) | 12.2% (23/188) | 22.0% (53/241) |
| prior holds 4+ / prev held | 989 | 35.4% (350/989) | 56.3% (557/989) | 8.3% (82/989) | 21.4% (269/1258) |

## Sensitivity: reversal threshold x hold bars
Rankings compared on zones with >= 3 counted 5m tests under the default (0.5 / 3). Spearman = rank correlation of final raw strength with the default; top-20% overlap = share of the default's strongest fifth that stays in the strongest fifth.

| Reversal x dATR | Hold bars | Zones compared | Spearman vs default | Top-20% overlap | Held / Broke / Fakeout / Unresolved (zone 5m, all tests) |
|---|---|---|---|---|---|
| 0.3 | 2 | 116 | 0.699 | 56.5% (13/23) | 48.4% / 35.7% / 1.7% / 14.3% (n=2975) |
| 0.3 | 3 | 116 | 0.725 | 65.2% (15/23) | 48.2% / 32.9% / 4.2% / 14.7% (n=2910) |
| 0.3 | 5 | 116 | 0.679 | 65.2% (15/23) | 47.9% / 28.7% / 8.5% / 14.9% (n=2811) |
| 0.5 | 2 | 116 | 0.972 | 91.3% (21/23) | 25.9% / 44.2% / 1.9% / 27.9% (n=2939) |
| 0.5 | 3 | 116 | 1.000 | 100.0% (23/23) | 25.5% / 41.0% / 4.9% / 28.6% (n=2866) |
| 0.5 | 5 | 116 | 0.958 | 91.3% (21/23) | 25.0% / 36.2% / 9.9% / 28.9% (n=2743) |
| 0.75 | 2 | 116 | 0.697 | 65.2% (15/23) | 11.4% / 46.8% / 2.1% / 39.8% (n=2926) |
| 0.75 | 3 | 116 | 0.713 | 65.2% (15/23) | 11.2% / 43.4% / 5.0% / 40.4% (n=2852) |
| 0.75 | 5 | 116 | 0.688 | 60.9% (14/23) | 11.0% / 38.2% / 10.3% / 40.6% (n=2726) |

_Runtime 162 s._
