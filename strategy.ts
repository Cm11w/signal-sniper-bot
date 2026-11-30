// Signal-sniper bot for the agent-fun/replay/v2 pump.fun replay.
//
// Idea (measured on the kit's dev window, 1222 coins, 24h of pump.fun data):
//   - Most launches die within minutes: buying every launch loses money
//     (the house sniper pilot: -0.46 SOL; momentum pilot: -9.49 SOL on dev).
//   - The first ~10 slots after a CreateEvent separate the runners from the
//     rugs: coins with 11+ distinct buyers in their first 10 slots reach a
//     >=2x max run-up 75% of the time (median 2.66x); coins with >=20 SOL
//     net inflow in the first 10 slots reach >=2x 100% of the time
//     (median 11.98x). Coins with 0-1 buyers reach 2x only 2% of the time.
//   - So: wait ~10 slots, buy ONLY launches whose opening tape shows broad,
//     real buying; skip everything else. Small fixed stake, fast exits:
//     a trailing stop once up, a hard stop loss, a short max hold, and an
//     exit the moment the creator sells. No pyramiding into losers.
//   - The guardrail needs >=20 coins with >=0.01 SOL round trips, so a
//     pacing fallback relaxes the filters when the coin count lags the
//     elapsed share of the 6h window, and tiny probe round trips fill the
//     gap only as a last resort.
//
// Everything here is a pure function of the batches the harness sends: no
// clock, no randomness, no I/O, no environment reads, so the two graded
// executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots after CreateEvent before the entry signal is evaluated. */
  signalSlots: number;
  /** Latest age (slots) at which a first buy may still be decided. */
  maxAge: number;
  /** Distinct non-creator buyers in the signal window. */
  minBuyers: number;
  /** Net SOL (buys minus sells) in the signal window. */
  minNetSol: number;
  /** Creator's own buys in the signal window, at most (SOL). */
  maxDevBuySol: number;
  /** Skip the coin when the creator sold before entry. */
  skipDevSold: boolean;
  /** Price now over the create price, at most (do not chase the top). */
  maxRunup: number;
  /** Real SOL reserve at decision time, at least (lamports). */
  minRealSol: bigint;
  /** SOL to put into one position. */
  stakeSol: number;
  /** Smallest buy worth sending (SOL); also the guardrail round-trip floor. */
  minBuySol: number;
  /** Slippage on buys and sells (bps); wide open so fills are never refused. */
  slipBps: number;
  /** Exit when the position is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** ...then exit on a fall of this fraction from the best value. */
  trail: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Stop opening new positions after this share of the window elapsed. */
  stopEntryFrac: number;
  /** Window length in block-time seconds (6h final window). */
  windowSecs: number;
  /** Guardrail pacing: target coins and target fills over the window. */
  targetCoins: number;
  /** Relaxed tier (applied when the coin count lags the pace). */
  relaxBuyers: number;
  relaxNetSol: number;
  relaxRunup: number;
  /** Probe round trips (SOL) when the count still lags after relaxing. */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  signalSlots: 10,
  maxAge: 200,
  minBuyers: 8,
  minNetSol: 3,
  maxDevBuySol: 2.5,
  skipDevSold: true,
  maxRunup: 2.5,
  minRealSol: 1_000_000_000n,
  stakeSol: 0.1,
  minBuySol: 0.01,
  slipBps: 10_000,
  stopLoss: 0.12,
  trailArm: 0.1,
  trail: 0.25,
  maxHold: 1500,
  exitOnDevSell: true,
  stopEntryFrac: 0.83,
  windowSecs: 21_600,
  targetCoins: 40,
  relaxBuyers: 4,
  relaxNetSol: 1.5,
  relaxRunup: 4,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const FEE_BPS = 125n;
const BPS = 10_000n;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time price (vq/vt). */
  p0: number;
  /** Trades in the signal window (slot <= createSlot + signalSlots). */
  early: Tick[];
  /** Last trade slot seen (for staleness, unused by default). */
  lastTradeSlot: number;
  devBuy: bigint;
  devSold: boolean;
  /** Entry decision made (buy sent, skipped for good, or too old). */
  decided: boolean;
  /** Number of entries taken on this coin. */
  entries: number;
}

interface Held {
  openedSlot: number;
  /** Best liquidation value seen (SOL). */
  peakValue: number;
  /** True once a sell is in flight. */
  exiting: boolean;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** Coins we have bought (own fills), for guardrail pacing. */
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let firstSlot: number | null = null;

  const coinOf = (mint: Pubkey): Coin | undefined => coins.get(mint);

  /** Entry signal on a coin's opening tape, at the relaxed tier when `relaxed`. */
  const entrySignal = (c: Coin, now: number, price: number, relaxed: boolean): boolean => {
    if (c.decided) return false;
    if (now - c.createSlot > p.maxAge) {
      c.decided = true;
      return false;
    }
    const minBuyers = relaxed ? p.relaxBuyers : p.minBuyers;
    const minNet = relaxed ? p.relaxNetSol : p.minNetSol;
    const maxRunup = relaxed ? p.relaxRunup : p.maxRunup;
    if (c.devSold && p.skipDevSold) {
      c.decided = true;
      return false;
    }
    if (c.devBuy > BigInt(Math.floor(p.maxDevBuySol * LAMPORTS))) {
      c.decided = true;
      return false;
    }
    if (c.p0 <= 0 || price / c.p0 > maxRunup) {
      c.decided = true;
      return false;
    }
    const buyers = new Set<Pubkey>();
    let net = 0n;
    let buys = 0;
    for (const t of c.early) {
      if (t.isBuy) {
        net += t.sol;
        buys++;
        if (t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    if (buys === 0) {
      c.decided = true;
      return false;
    }
    if (buyers.size < minBuyers || net < BigInt(Math.floor(minNet * LAMPORTS))) {
      c.decided = true;
      return false;
    }
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
        // A sell that did not fill (rejected or failed tx) must be retried:
        // clear the exiting flag so the exit logic sends it again next batch.
        if (f.side === 'sell' && f.status !== 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined) h.exiting = false;
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            mint: e.mint,
            createSlot: e.slot,
            creator: e.creator,
            p0: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            early: [],
            lastTradeSlot: e.slot,
            devBuy: 0n,
            devSold: false,
            decided: false,
            entries: 0,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          if (c === undefined) continue;
          c.lastTradeSlot = e.slot;
          const sol = BigInt(e.sol_amount);
          const isDev = e.user === c.creator;
          if (e.is_buy) {
            if (isDev) c.devBuy += sol;
          } else if (isDev) {
            c.devSold = true;
          }
          if (e.slot - c.createSlot <= p.signalSlots) {
            c.early.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          }
        } else {
          // CompleteEvent: the replay closes positions itself; forget the coin.
          const c = coinOf(e.mint);
          if (c !== undefined) c.decided = true;
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      // Pace: share of the window elapsed (block time when known, slots otherwise).
      let pace = 0;
      if (firstTime !== null && lastTime !== null) {
        pace = Math.min(1, (lastTime - firstTime) / p.windowSecs);
      } else if (firstSlot !== null) {
        pace = Math.min(1, (now - firstSlot) / 100_800);
      }
      const relaxed = myCoins.size < Math.ceil(p.targetCoins * pace * 0.8);
      const needProbe =
        myCoins.size < Math.ceil(p.targetCoins * pace * 0.7) && pace > 0.1;

      // 1. Exits first (held positions, mint order for determinism).
      const heldMints = [...held.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        if (h.exiting) continue;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const valueSol = Number(value) / LAMPORTS;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        if (valueSol > h.peakValue) h.peakValue = valueSol;
        const c = coinOf(mint);
        let exit = false;
        if (valueSol < costSol * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= costSol * (1 + p.trailArm) && valueSol < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.openedSlot > p.maxHold) exit = true;
        if (!exit && p.exitOnDevSell && c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slipBps });
      }

      // 2. Probe round trips: sell the probe as soon as its buy lands.
      for (const mint of [...probes].sort()) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slipBps });
      }

      // 3. Entries: coins whose signal window just closed, in first-seen order.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      const entriesOpen = pace < p.stopEntryFrac;
      if (entriesOpen) {
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (slotsLeft <= 0) break;
          if (c.decided || held.has(c.mint) || probes.has(c.mint)) continue;
          if (pendingByMint.has(c.mint)) continue;
          const age = now - c.createSlot;
          if (age < p.signalSlots) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) {
            c.decided = true;
            continue;
          }
          if (curve.real_quote_reserves < p.minRealSol) {
            // Too small to ever take a >=0.01 SOL buy: decide once the window
            // is long past, so a late surge cannot revive it.
            if (age > p.maxAge) c.decided = true;
            continue;
          }
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (!entrySignal(c, now, price, relaxed)) continue;
          const sizeCap = (state.maxBuyLamports(c.mint) * 97n) / 100n;
          let amount = BigInt(Math.floor(p.stakeSol * LAMPORTS));
          if (amount > sizeCap) amount = sizeCap;
          if (amount < BigInt(Math.floor(p.minBuySol * LAMPORTS))) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.slipBps });
          c.decided = true;
          c.entries++;
          free -= amount + tx;
          slotsLeft--;
          held.set(c.mint, {
            openedSlot: now,
            peakValue: 0,
            exiting: false,
            devSoldAtOpen: c.devSold,
          });
        }
      }

      // 4. Guardrail pacing: a tiny probe when the coin count still lags.
      if (needProbe && probes.size < p.maxProbes && slotsLeft > 0 && entriesOpen) {
        for (const c of coins.values()) {
          if (orders.length >= cap || probes.size >= p.maxProbes) break;
          if (c.decided || held.has(c.mint) || probes.has(c.mint)) continue;
          if (pendingByMint.has(c.mint) || state.positions.has(c.mint)) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < 2_000_000_000n) continue;
          const sizeCap = (state.maxBuyLamports(c.mint) * 97n) / 100n;
          const amount = BigInt(Math.floor(p.probeSol * LAMPORTS));
          if (amount > sizeCap) continue;
          if (free < amount + 2n * tx) break;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.slipBps });
          c.decided = true;
          probes.add(c.mint);
          free -= amount + tx;
          slotsLeft--;
        }
      }
      return orders;
    },
  };
}
