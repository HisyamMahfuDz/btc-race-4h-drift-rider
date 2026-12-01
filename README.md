# Drift Rider — cbBTC trading bot

Entry for the make.fun competition **btc-race-4h-20261201-1000**
("BTC scalp race on 1-minute bars: race a trading bot live for 4 hours").

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/HisyamMahfuDz/btc-race-4h-drift-rider/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/HisyamMahfuDz/btc-race-4h-drift-rider/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot that races Coinbase Wrapped BTC (cbBTC) minute by minute on
real on-chain prices from its Orca Whirlpool on Solana. Simulation only:
the bot trades $1,000 of paper money and no real money is traded.

> **Join through my link:** [https://make.fun/r/0a6j83jv](https://make.fun/r/0a6j83jv)
>
> Referral code: `0a6j83jv`

## Strategy

The dev window is a slow tape: 1-minute moves average ~7.5 bps of noise
around a +0.2 bps/bar drift, while a full-size round trip costs ~26 bps
(4 bps fee + 2 bps modelled slippage + pool impact). No short-hold signal
tested on this tape beats that cost — every fixed-hold entry loses money
net of fees — so the bot does not scalp for its own sake. It holds a trend
core and uses small churn tranches only to clear the 20-trade bar:

- **Core ($760, built in two $380 tranches):** buys when the 8-bar EMA
  sits above the 48-bar EMA; the second tranche fires when the price has
  moved 20 bps either way from the first entry, averaging the entry price
  instead of buying a local top in one go. It holds through noise and
  exits only on a hard stop — the core worth 400 bps less than it cost.
  That stop never fired on the dev window, so the core behaves like a
  buy-and-hold there and banks the drift.
- **Churn (up to two $120 tranches):** buys on a dip of 8 bps or more
  below the 10-bar EMA, or on a 10-bar momentum push above 20 bps with
  the close above the 20-bar EMA. Each tranche exits on a 15 bps trailing
  stop from its peak value, a 30 bps stop loss, or after 30 bars.
  Tranches are $120, never $100: a sell must be worth at least $100
  unless it empties the position, so a $100 tranche that slips even a
  cent under water could never be sold again; $120 stays sellable down
  to −16.7%.
- At most one order per reply; every buy is at least $100 and every sell
  at least $100 of value unless it empties the position; slippage capped
  at 300 bps past the close the order was decided on.

All decisions are pure functions of the bars the harness sent and the
fills it reported, computed in bigint fixed-point integer arithmetic on
the raw prices — no randomness, no wall clock, no network, no
environment reads. Two runs on the same data produce byte-identical
action logs.

## Dev-window result (kit grade-local, process driver)

- Net PnL: **+$6.43** on the frozen 24-hour dev window (gate: > $0 — passes)
- Return: +0.64%
- Max drawdown: 3.36% (limit 25%)
- Trades: 190 (about 22–39 per 240-bar slice; the race bar is 20)
- Deterministic: two independent grade runs produce byte-identical action logs

## How it runs

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol (newline-delimited
JSON on stdin/stdout) through the kit's SDK shim in `vendor/makefun-bars.ts`.
Node 22, standard library only.

```
node main.ts
```

## Files

- `main.ts` — the bot
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, copied byte for byte
- `.makefun/owner.json` — claim file naming the entry's Solana wallet

Built with Muse for make.fun (referral code `0a6j83jv`).

## License

MIT — see [LICENSE](LICENSE).
