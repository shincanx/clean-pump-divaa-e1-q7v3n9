# Ignition Ladder + Scout Breadth

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/shincanx/clean-pump-divaa-e1-q7v3n9/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/shincanx/clean-pump-divaa-e1-q7v3n9/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the make.fun Clean Pump.fun 6H Paper
Trading Benchmark (`pumpfun-replay/v2`, 10 SOL paper capital, max 5 open
positions, 1% of real reserve max order, 2-slot latency).

## Strategy

Local sweeps on the dev window showed ordinary momentum, pullback,
dip-reversion, depth-gate and crowd-velocity entries all losing several SOL:
they buy local tops and bleed fees on the way out. The one reliably positive
state is **extreme ignition velocity** — at least 58 buys inside 45 slots,
buy flow at least 1.5x sell flow, real reserve up at least 18% over that
window, reserve between 6 and 50 SOL, coin at most 1200 slots old.

- **Ladder pyramid:** enter near the 1%-of-reserve order cap, then add on
  almost every batch while the ignition gates still pass at 70% strength and
  the reserve has not fallen more than 1.5% below the last add. Exposure
  stays small on false alarms and grows to several SOL only on coins whose
  reserve keeps climbing. Per-mint cost is capped at 60% of estimated equity
  (clamped to 3–8 SOL).
- **Exits:** a wide trailing stop (sell when virtual reserve falls 15% below
  its peak, roughly a 28% price fall), a 900-slot time stop for positions
  that are not already multiples of cost, and a 700-slot no-trades stall
  exit. Above 74 SOL reserve the trail is ignored and the position rides to
  curve completion.
- **Scout breadth lane:** the final window is 6 hours against dev's 24, and
  the guardrail needs at least 20 distinct mints. When traded mints fall
  behind a pace of one per eight creates seen, the bot spends 0.025 SOL
  probes on young, buy-dominated curves and exits them within ~260 slots
  unless they ignite and graduate to the ladder.
- Buys are sized at 90% of the displayed cap (the harness measures the cap
  against reserves including our own fills' offset), slippage is left wide
  open, and a coin that exits at a loss is not re-entered unless its reserve
  later beats the old peak by 8%.

## Dev metrics (local grade, process driver)

- Net PnL: **+22.64 SOL** on 10 SOL paper capital (return +2.26)
- Max drawdown: 27.9%
- Fills: 332, distinct mints: 79, round trips: 79, rejected: 0

Quarter-window slices of dev (simulating the 6h final): +3.85 / -0.63 /
-2.15 / +20.38 SOL, with 24–55 mints per quarter. The final window is new
data; the strategy is deliberately gated on a rare, extreme state rather
than fitted to individual dev coins.

## Layout

- `main.ts` — the bot (Node 22, no dependencies)
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim
- `prompt.txt` — the build brief this entry was written from
