# Pump.fun 6H Paper Sprint (Dec 16) — pullback core + pyramid + pacer

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/hungndp/pump-paper-dec16-20261216/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/hungndp/pump-paper-dec16-20261216/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`agent-fun/replay/v2` NDJSON over stdin/stdout, Node 22, no dependencies).
Paper money only; nothing is traded for real.

## Strategy

- **Core tier (0.5 SOL, capped at 1% of real reserve):** proven runners only —
  age 40–1800 slots, real SOL reserve 18–120, a recent peak (240-slot
  lookback, ≤40 slots old) at ≥2.5× create price, still ≥1.8× create after a
  12–35% pullback, last-12-trade flow ≥7 buys / net ≥+0.3 SOL / no sell
  ≥2 SOL, creator has not sold. Half out at +10%; the remainder rides to a
  −7% stop, a 450-slot cap, a 60-slot stall exit, or an immediate exit on a
  creator dump.
- **Pyramid add:** a core position jumping straight through +12% with flow in
  control adds 50% of its initial stake instead of taking profit, then exits
  on a −8% trailing stop off its best mark (700-slot cap). Scaling rides
  winners rather than raising the initial stake.
- **Pacer tier (0.011 SOL):** guardrail insurance for the ≥20-coin round-trip
  floor on a fresh 6h final — one committed trip per 1200 slots after slot
  2000, target 32, quick +3%/−3% flips with a 25-slot cap on liquid coins.
  When behind schedule the pacer filters widen (the sampled universe is
  thin), but never onto a core-shaped coin, since one buy per coin ever
  means a pacer grab could delete a future core runner. Pre-existing coins
  without a CreateEvent in the stream may serve as pacer tickets via a
  first-seen pseudo-create; the core tier still requires a true create.
- **No scout tier:** small exploratory positions occupied the five position
  slots and blocked later core entries on the same coins.
- **Risk:** marked equity under 9.2 SOL stops core entries and adds; the
  pacer keeps the guardrail. One buy per coin ever (refused buys are
  forgotten), at most two new positions per batch, at most five open.
  Deterministic: no clock, environment, or randomness.

## Run

The harness speaks first: `hello`, then `batch` messages (events, marks,
fills, account); the bot replies once per batch with `orders`, and exits on
`done`.

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
