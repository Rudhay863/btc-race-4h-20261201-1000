# BTC Scalp Race Bot — btc-race-4h-20261201-1000

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Rudhay863/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Rudhay863/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A trading bot for [make.fun's BTC scalp race bounty](https://make.fun/bounty/btc-race-4h-20261201-1000) — it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting with 1,000 USDC of paper money, for the highest net PnL over a 4-hour race window.

Join make.fun with my referral: https://make.fun/r/xk7vph3j

## Strategy

A two-layer trend bot, designed around the race's real costs: on the dev
window a 1-minute move has a standard deviation of ~7.5 bps while a
full-size round trip costs ~38 bps in fees, slippage and price impact, so
single-minute noise cannot pay — only multi-minute trends clear the cost.

- **Core (trend rider):** enters on a fresh EMA8 cross above EMA21 with the
  close above EMA50 (85% of cash), then holds through the noise and exits
  only on a 100 bps trailing stop off the best price since entry, with a
  10-bar cooldown after each exit. Fast EMA exits just chop the position
  into ~40 bps losses; the slow trailing exit lets the big 50–110-bar
  trends pay.
- **Satellites ($110 dip/rip and momentum flips):** keep the bot trading —
  the race needs at least 20 trades per 240 bars — while the core rides. A
  dip satellite buys $110 when the trailing 10-bar return is ≤ −12 bps and
  sells when the 5-bar return is ≥ +10 bps, after 15 bars, or at −100 bps.
  A momentum satellite (at most 1 outstanding) buys $110 when the 10-bar
  return is ≥ +20 bps and sells when the 5-bar return is ≤ −5 bps, after
  15 bars, or at −100 bps. At most 3 satellites outstanding; $110 (not
  $100) so a losing sell is still worth ≥ $100 at the latest close and is
  never rejected as below the minimum notional.
- **Sizing:** one position at a time; the core is 80% of cash, satellites
  $110 each. Orders decided on a bar fill at the next bar's open, so every
  signal is judged on closed bars only and entry/exit prices come from the
  fills. At most one order per reply.
- **Deterministic:** no clock, no environment, no randomness — the same bars
  always produce the same orders.

Local dev grade (kit `grade-local`, process driver): net PnL +$10.46 USDC,
285 trades, max drawdown 2.06%. The same strategy, checked on every
sliding 240-bar window of the dev data, never falls below 24 trades per
window (the race needs 20) — the momentum satellite is what keeps the
count up in strong rallies, where dips are rare. Honest caveat: the dev
window rose ~2.9% overall and this bot is long-biased, so a flat or
falling race window would score worse; the dev profit does not guarantee
a live profit.

## Run

Node 22 (erasable TypeScript, standard library only):

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout).
The SDK shim is vendored byte-for-byte under `vendor/makefun-bars.ts`.

## Grade locally

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
