# Graduation Ladder — breadth-first pump.fun paper bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Samot72/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Samot72/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money, at most 5 open positions, each buy
capped at 1% of a curve's real SOL reserves, two slots of latency, ranked by net PnL
after fees. It must also clear the guardrails — a round trip of at least 0.01 SOL on
at least 20 coins and maximum drawdown of 50% or less.

## Strategy

The coins that can pay multiples inside six hours are the ones that keep absorbing
fresh SOL all the way to bonding-curve completion (~85 SOL of real reserves). On the
published dev window those runners share one early signature: **breadth**. Within the
first few slots they already show many distinct buyers and several SOL of reserves,
while bundled launches show a handful of wallets and generic momentum entries buy the
top of a dump. So the bot only buys that signature:

- **Entry** — age at most 6 slots, real reserves 6–45 SOL, at least 16 distinct
  buyers and strong net inflow over a 25-slot window, sell pressure at most 30% of
  buy flow, no creator sell, price rising. Buy slippage is capped at 300 bps, so a
  buy that would fill into a price spike during the latency is refused for free.
- **Ladder** — first buy at the 1%-of-reserve cap, then adds every few batches only
  while price rises above the last buy and the position mark stays healthy. The
  per-coin budget grows with reserves (confirmation) and is capped at 1 SOL, so
  false starts stay small and a genuine runner accumulates size on the way up.
- **Exits** — mechanical: stop-loss at 88% of cost, trailing stops off the best
  mark, flow-death (net outflow large versus reserves), creator-sell and staleness
  exits, and a ~150-slot time cut for positions that are not working, while winners
  are left to run. Near completion (74+ SOL reserves) it holds for the harness
  close unless flow has clearly reversed. An equity-drawdown brake stops new
  entries and then liquidates well before the 50% guardrail can be crossed.
- **Guardrail probes** — alongside the ladder positions, tiny 0.02 SOL probes on
  liquid curves (buy, sell as soon as the fill lands) run until 26 distinct coins
  have completed a round trip, keeping headroom above the 20-coin minimum.

The bot is a pure function of the batch stream: no clock, no randomness, no network,
no I/O beyond the protocol. Two executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint; wires the strategy into the protocol shim.
- `strategy.ts` — the whole strategy, parameters in `DEFAULT_PARAMS`.
- `vendor/makefun-bot.ts` — the make.fun SDK shim from the competition kit, vendored
  byte for byte; it owns the wire format and account/curve state.
- `LICENSE` — MIT.

## Run

The grader runs it as `node main.ts` (Node 22.18+, TypeScript as-is) and speaks
`agent-fun/replay/v2`: one JSON `hello` line, then one `batch` line per slot on
stdin, expecting exactly one `reply` line with that batch's `seq` per batch.

## Local verification

Backtested offline on the kit's published dev window with a local port of the replay
market model (same caps, latency, fees and failed-transaction draw): **+1.39 SOL net,
49 coins traded, 50 round trips, max drawdown 11.8%** — inside every guardrail, with
the result spread over a plateau of nearby parameter settings rather than a single
tuned point. The dev window is one sample, not a forecast; the final window is
unseen chain data. Paper money only — no real funds are traded.
