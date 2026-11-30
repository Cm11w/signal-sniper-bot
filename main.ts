// Signal-sniper bot for the $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot
// (agent-fun/replay/v2). Run by the grader as `node /bot/main.ts`.
//
// Strategy (see strategy.ts and README.md): wait ~10 slots after each
// CreateEvent, buy only launches whose opening tape shows broad, real
// buying (≥8 distinct buyers, ≥3 SOL net inflow, creator buy ≤2.5 SOL,
// creator has not sold, run-up from create ≤2.5x), 0.1 SOL per coin,
// fast exits (trailing stop arms at +10% and trails 25% from the peak,
// hard stop loss −12%, max hold 1,500 slots, exit when the creator
// sells). The SDK shim is vendored byte for byte in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
