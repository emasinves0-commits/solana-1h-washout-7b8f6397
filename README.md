# Washout Recycler + Trend Rider — Solana 1H Bars

[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/emasinves0-commits/solana-1h-washout-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/emasinves0-commits/solana-1h-washout-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic trading bot for make.fun's `solana-bars-1h` replay harness
(hourly OHLCV bars, 10,000 USDC, long only, 25% max weight per symbol,
10bps fee + 5bps slippage, one-bar latency). It speaks the
`agent-fun/bars-replay/v1` line protocol directly in `main.ts` — no
dependencies, no network, no files, no randomness.

## Strategy

- **Washout recycler (core):** dip-buys only the high-beta memes
  (FARTCOIN, POPCAT, RAY, WIF) — the low-volatility legs bounce too little
  to pay round-trip costs. A 24h return of -3.5% or worse buys 25% of
  equity; cold-open tiers (12h <= -4.55%, 6h <= -3.5%) cover the first day
  of the 72h final window, which starts with no history.
- **Fast capital recycling:** bank at +0.8% once price slips 0.4% from the
  peak, scale out two thirds at +2.5% and trail the rest, hard stop -6%,
  stall exit after 10h under +0.2%, maximum hold 36h.
- **Trend rider sleeve:** any symbol up +5% over 24h/12h with a calm last
  hour buys 18% — insurance so a rallying final window is not spent in
  cash while buy-and-hold runs away.
- **Guardrail fallback:** if fills are scarce late in the run, dip
  thresholds relax and then the strongest basket names are bought small,
  so the 8-trade minimum is met even in a quiet window.

Parameters were chosen by backtest on the published dev window (decide at
bar close, fill at next bar open, fees/slippage/pool impact included, no
lookahead), scored lexicographically: guardrails first, then rolling-72h
median and tail, dev PnL, and drawdown — not by fitting the dev schedule.

## Dev-window result (grade-local, process driver)

- Net PnL **+698.18 USDC** (+6.98%) vs buy-and-hold **-869.34 USDC**
- 61 trades over 4 symbols, win rate 69%, max drawdown 3.30%
- Guardrails met, 0 rejected orders, reproduced byte for byte on regrade

The final is scored on the 72-hour forward window after the deadline;
dev numbers are evidence the bot behaves as designed, not a promise.
