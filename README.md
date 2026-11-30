# Signal-Sniper Bot — $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Cm11w/signal-sniper-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Cm11w/signal-sniper-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the `agent-fun/replay/v2` pump.fun bonding-curve
replay. It trades 10 SOL of paper money on a 6-hour replay of Solana
memecoin data; places go by net PnL in SOL, best first, and a prize needs a
net PnL above holding cash.

## Strategy

Measured on the kit's dev window (1,222 coins, 24 h of pump.fun data):

- Most launches die within minutes. Buying every launch loses money: the
  house sniper pilot scores **-0.46 SOL** and the house momentum pilot
  **-9.49 SOL** on the same dev data.
- The first ~10 slots after a `CreateEvent` separate runners from rugs:
  coins with **11+ distinct buyers** in their first 10 slots reach a ≥2x
  max run-up 75% of the time (median 2.66x); coins with **≥20 SOL net
  inflow** in the first 10 slots reach ≥2x 100% of the time (median
  11.98x). Coins with 0–1 buyers reach 2x only 2% of the time.

So the bot:

1. Watches every `CreateEvent` and records its opening tape (first 10
   slots): distinct non-creator buyers, net SOL inflow, the creator's own
   buys, whether the creator sold.
2. Buys **only** launches that pass the signal (≥8 distinct buyers, ≥3 SOL
   net inflow, creator buy ≤2.5 SOL, creator has not sold, price run-up
   from create ≤2.5x). Small fixed stake of 0.1 SOL per coin, sized down
   to the 1%-of-real-reserve order cap.
3. Exits fast: trailing stop (arms at +10%, trails 25% from the peak),
   hard stop loss −12%, max hold 1,500 slots, and an immediate exit when
   the creator sells. No pyramiding into losers.
4. Keeps the guardrail (≥20 coins with ≥0.01 SOL round trips) with a
   pacing fallback: when the traded-coin count lags the elapsed share of
   the 6 h window, the filters relax (≥4 buyers, ≥1.5 SOL net inflow),
   and tiny 0.01 SOL probe round trips fill the gap only as a last resort.
   New entries stop after 83% of the window has elapsed.

Everything is a pure function of the batches the harness sends: no clock,
no randomness, no I/O, no environment reads, so the two graded executions
produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`.
- `strategy.ts` — the bot (signal, exits, pacing). Parameters at the top
  in `DEFAULT_PARAMS`.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored
  byte for byte.

## Grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## License

MIT — see `LICENSE`.
