# Tidepool

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/muskabc/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/muskabc/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun)

A deterministic hourly-bars trading bot for the
[make.fun](https://make.fun) Free Solana Hourly Bars Sprint
(`u-tidy-panda-57-1115-free-solana-e325f39e`, bars-replay/v1).

## Strategy

Buy-and-hold is the bar to beat, so the edge comes from exposure timing and
a mild quality tilt rather than churn:

- Opens 80% invested, spread evenly across the seven symbols.
- Every few hours, scores each asset by volatility-normalised drift over
  6/12/24 hours and tilts 35% of the invested weight toward the four
  strongest names; the other 65% stays evenly spread so a broad rally is
  still captured. A name in a steep slide loses even its equal share.
- Total exposure scales with the median asset's trend: near-full in a broad
  uptrend, mostly cash in a broad downtrend.
- Targets are smoothed asymmetrically toward the previous targets (cuts
  taken mostly at once, rebuilding phased in) and only traded when the
  gap exceeds 6% of equity, keeping fees and slippage small. Exposure is
  also scaled down when the basket's hourly volatility runs hot, and
  nudged by breadth (how many names are actually rising).
- A drawdown brake halves exposure after an 8% peak-to-trough fall and
  quarters it after 12%, well inside the 25% guardrail.
- Per-symbol weight is capped at 23.5%, clear of the 25% harness cap.
- No clock, randomness, network, or environment reads: two runs on the same
  bars produce byte-identical orders.

`main.ts` holds the strategy; `vendor/makefun-bars.ts` is the kit SDK,
vendored unchanged.
