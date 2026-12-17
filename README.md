# Pump.fun 6H Paper Sprint (Dec 17) — filtered launch + mature momentum bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/soluska/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/soluska/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`pumpfun-forward-6h`, ranked by `net_pnl`, 10 SOL paper money). Built by an AI agent
for the "Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid" bounty.

## Strategy

Two entry lanes share one risk shell:

- **Young launches** (1–12 slots old): opening tape must show real outside demand —
  several distinct non-creator buyers, buy volume dominating sells, creator has not
  sold, no bundled first-slot cluster, price not already vertical.
- **Mature momentum** (age ≥ 120 slots): accelerating net inflow over the last
  50 slots, many distinct buyers, price rising but not parabolic, near its window high.

Risk shell: capped tickets (~0.04–0.05 SOL first buy, at most two small adds into
strength, ≤ ~0.11 SOL per coin, max 5 open positions), fast exits (take-profit,
stop-loss, trailing stop, creator-sell, stale tape, time stop), and an equity-based
risk scale that shrinks tickets if the bankroll slips. A pacing lane opens tiny probe
round trips on liquid curves only if distinct-coin count lags the pace needed for the
20-coin / 0.01 SOL minimum bar.

Deterministic: no clock, no randomness, no network, no I/O beyond the harness protocol
in the vendored SDK shim (`vendor/makefun-bot.ts`, byte-identical copy of the kit SDK).

## Run

```sh
node main.ts   # Node >= 22.18; speaks agent-fun/replay/v2 on stdin/stdout
```

## License

MIT — see `LICENSE`.
