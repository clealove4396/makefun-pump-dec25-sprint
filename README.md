# Plague Ledger — Breadth-Gated Momentum for Pump.fun Replay

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/clealove4396/makefun-pump-dec25-sprint/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/clealove4396/makefun-pump-dec25-sprint/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A risk-controlled paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`). It speaks the hello / batch / orders protocol over
stdin/stdout via the vendored SDK shim in `vendor/makefun-bot.ts`; all
strategy logic is original code in `main.ts`, with no dependencies.

## Strategy

- **Breadth-gated momentum entries.** A coin is only bought when recent
  flow shows a crowd: several distinct buyers, buy volume dominating sell
  volume, and a price rising but not vertical (and not already rolling
  over from its window peak). Brand-new curves, stale curves and thin
  reserves are skipped.
- **Sizing under the caps.** Tickets scale with signal score but stay a
  small fraction of equity, never exceed the per-order cap of 1% of the
  coin's real SOL reserve, keep a cash floor uncommitted, and halve
  under drawdown. At most two new buys per batch, well inside the
  16-orders-per-batch limit, and never more than the open-position cap.
- **Mechanical exits.** Take profit, hard stop-loss, a trailing exit
  once a position is meaningfully up, soft/hard time stops, a
  liquidity-vanishing exit, and a crowd-leaving exit when recent flow
  flips to mostly sells. A cooldown after each exit prevents fee-burning
  instant rebuys.
- **Breadth guardrail.** Fresh mints get a scoring bonus until 20+
  distinct coins are banked, and the entry filter loosens in tiers as
  slot time passes if breadth lags, so the minimum-activity bar is met
  without forcing trades early.
- **Deterministic.** No clock, environment or randomness: decisions
  derive only from the hello message and subsequent batches, so two
  executions produce identical orders.

## Run

Requires Node 22.18+ (TypeScript runs as-is, no build step):

```sh
node main.ts
```

The bot reads one JSON line per batch on stdin and writes one reply line
of orders per batch on stdout, echoing the batch `seq`; orders decided
on a slot fill after the harness latency. Diagnostics, if any, go to
stderr.

## License

MIT — see [LICENSE](LICENSE).

Built for a free make.fun competition: https://make.fun/?ref=clealove4396
