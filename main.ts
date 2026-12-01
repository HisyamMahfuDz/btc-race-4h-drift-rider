// Drift Rider — a cbBTC 1-minute trading bot for make.fun btc-race-4h-20261201-1000.
//
// The dev window is a slow tape: 1-minute moves average ~7.5 bps of noise
// around a +0.2 bps/bar drift, while a full-size round trip costs ~26 bps
// (4 bps fee + 2 bps modelled slippage + pool impact). No short-hold signal
// tested on this tape beats that cost — every fixed-hold entry loses money
// net of fees — so the bot does not scalp for its own sake. It holds a
// trend core and uses small churn tranches only to clear the 20-trade bar:
//
//   * CORE ($760, built in two $380 tranches): buys when the 8-bar EMA
//     sits above the 48-bar EMA, the second tranche when the price has
//     moved 20 bps either way from the first entry (averaging the entry
//     price instead of buying a local top in one go). It holds through
//     noise and exits only on a hard stop: the core is worth 400 bps less
//     than it cost. That stop never fired on the dev window, so the core
//     behaves like a buy-and-hold there and banks the drift.
//   * CHURN (up to two $120 tranches, bought with whatever cash the core
//     leaves free): buys on a dip of 8 bps or more below the 10-bar EMA,
//     or on a 10-bar momentum push above 20 bps with the close above the
//     20-bar EMA. Each tranche exits on a 15 bps trailing stop from its
//     peak value, a 30 bps stop loss, or after 30 bars — whichever comes
//     first. Tranches are $120, never $100: a sell must be worth at least
//     $100 unless it empties the position, so a $100 tranche that slips
//     even a cent under water could never be sold again; $120 stays
//     sellable down to -16.7%.
//   * One order per reply at most; every buy is at least $100 and every
//     sell is at least $100 of value unless it empties the position;
//     slippage is capped at 300 bps past the close the order was decided
//     on.
//
// All decisions are pure functions of the bars the harness sent and the
// fills it reported, computed in bigint fixed-point integer arithmetic on
// the raw prices (the EMAs use a 1e6 fixed-point factor, so there is no
// float drift between runs). No randomness, no wall clock, no network, no
// environment reads — two runs on the same data produce byte-identical
// action logs.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** The core position's target size, in quote units ($760). */
const CORE_SIZE = 760_000_000n;
/** One core tranche, in quote units ($380). */
const CORE_TRANCHE = 380_000_000n;
/** The second core tranche fires when the price has moved this far, in bps, either way from the first entry. */
const CORE_SECOND_MOVE_BPS = 20n;
/** Core hard stop, in bps under the core's cost. */
const CORE_STOP_BPS = 400n;
/** One churn tranche, in quote units ($120). */
const CHURN_SIZE = 120_000_000n;
/** At most this many churn tranches open at once. */
const CHURN_MAX = 2;
/** Churn entry: the close this far below the 10-bar EMA, in bps. */
const DIP_BPS = 8n;
/** Churn entry: a 10-bar rise above this, in bps, with the close above the 20-bar EMA. */
const MOM_BPS = 20n;
/** Churn exit: trailing stop, in bps below the tranche's peak value. */
const CHURN_TRAIL_BPS = 15n;
/** Churn exit: stop loss, in bps under the tranche's cost. */
const CHURN_STOP_BPS = 30n;
/** Churn exit: sell after holding this many bars. */
const CHURN_TIMEOUT_BARS = 30;
/** At least this many bars between churn buys. */
const CHURN_PACE_BARS = 8;
/** Minimum notional of any order, in quote units ($100). */
const MIN_NOTIONAL = 100_000_000n;
/** Max slippage per order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 300;

/** Fixed-point scale for the EMAs (1e6). */
const FP = 1_000_000n;
/** EMA factors 2/(n+1), in FP units: EMA(8), EMA(10), EMA(20), EMA(48). */
const K8 = 222222n;
const K10 = 181818n;
const K20 = 95238n;
const K48 = 40816n;
/** Basis points, for integer return math. */
const BPS = 10000n;

/** One churn tranche: its quantity, what it cost, when it was bought, and its peak value. */
interface Tranche {
  qty: bigint;
  cost: bigint;
  entrySeq: number;
  peak: bigint;
}

/** Fixed-point EMA state, seeded at the first close seen. */
let ema8: bigint | null = null;
let ema10: bigint | null = null;
let ema20: bigint | null = null;
let ema48: bigint | null = null;
/** Every close seen, raw price units, oldest first. */
const closes: bigint[] = [];

/** The core position, or null while flat: its quantity, cost and peak value. */
let core: { qty: bigint; cost: bigint; peak: bigint } | null = null;
/** How many core buys have filled for the current core position. */
let coreBuys = 0;
/** Close at which the first core tranche filled, raw price units, or null. */
let coreFirstPrice: bigint | null = null;
/** Open churn tranches, oldest first. */
let churn: Tranche[] = [];
/** The order decided on the previous batch, if any, so its fills can be booked. */
let lastDecision: { kind: 'coreBuy' | 'churnBuy' | 'coreSell' | 'churnSell'; seq: number } | null = null;
/** Seq of the batch on which the latest churn buy was decided (-100 = none). */
let lastChurnBuySeq = -100;

/** Update a fixed-point EMA with a new close: ema += (close - ema) * k / FP. */
function emaUpdate(prev: bigint, close: bigint, k: bigint): bigint {
  return prev + ((close - prev) * k) / FP;
}

/** Book the fills the harness reports for the order decided on the previous batch. */
function bookFills(state: BarsState, batch: Batch): void {
  if (lastDecision === null) return;
  // Every fill in a batch resolves the order decided on the previous batch,
  // and this bot sends at most one order per reply, so every filled fill
  // here belongs to lastDecision. Rejected fills carry no quantity and are
  // skipped; a batch with no order from the bot carries no fills at all.
  // Note: do NOT match on fill.decided_bar — it is the decided bar's close
  // time in milliseconds, not the batch seq, so comparing it with the seq
  // never matches and no fill would ever be booked (the ledger would then
  // think the bot is flat while the harness holds a full position, and the
  // bot would keep buying until the cash ran out).
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      if (lastDecision.kind === 'coreBuy') {
        const notional = BigInt(fill.notional_quote_units);
        if (core === null) {
          core = { qty, cost: notional, peak: notional };
        } else {
          core.qty += qty;
          core.cost += notional;
          const value = state.value(SYMBOL, core.qty);
          if (value > core.peak) core.peak = value;
        }
        coreBuys += 1;
        if (coreFirstPrice === null) coreFirstPrice = BigInt(fill.price);
      } else {
        churn.push({
          qty,
          cost: BigInt(fill.notional_quote_units),
          entrySeq: lastDecision.seq,
          peak: BigInt(fill.notional_quote_units),
        });
      }
    } else {
      // A sell: take the quantity out of the churn tranches first (oldest
      // first), then out of the core.
      let left = qty;
      while (left > 0n && churn.length > 0) {
        const t = churn[0]!;
        if (t.qty <= left) {
          left -= t.qty;
          churn.shift();
        } else {
          const rest = t.qty - left;
          t.cost = (t.cost * rest) / t.qty;
          t.qty = rest;
          left = 0n;
        }
      }
      if (left > 0n && core !== null) {
        if (left >= core.qty) {
          core = null;
          coreBuys = 0;
          coreFirstPrice = null;
        } else {
          core.cost = (core.cost * (core.qty - left)) / core.qty;
          core.qty -= left;
        }
      }
      if (state.positions.get(SYMBOL) === undefined) {
        core = null;
        churn = [];
        coreBuys = 0;
        coreFirstPrice = null;
      }
    }
  }
  lastDecision = null;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    bookFills(state, batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    ema8 = ema8 === null ? close : emaUpdate(ema8, close, K8);
    ema10 = ema10 === null ? close : emaUpdate(ema10, close, K10);
    ema20 = ema20 === null ? close : emaUpdate(ema20, close, K20);
    ema48 = ema48 === null ? close : emaUpdate(ema48, close, K48);
    if (state.warmingUp) return [];
    // The indicators need some history before any signal means anything.
    if (closes.length < 20 || ema8 === null || ema10 === null || ema20 === null || ema48 === null) return [];

    const held = state.positions.get(SYMBOL);
    const trendUp = ema8 > ema48;

    // --- Core exit: hard stop on the core's cost. Sells everything held. ---
    if (core !== null && held !== undefined) {
      const value = state.value(SYMBOL, core.qty);
      if (value > core.peak) core.peak = value;
      const retBps = ((value - core.cost) * BPS) / core.cost;
      if (retBps <= -CORE_STOP_BPS) {
        lastDecision = { kind: 'coreSell', seq: state.seq };
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      // --- Second core tranche: the price moved 20 bps either way from the
      // first entry, so average the entry instead of buying a top at once. ---
      if (coreBuys === 1 && coreFirstPrice !== null) {
        const moveBps = ((close - coreFirstPrice) * BPS) / coreFirstPrice;
        const moved = moveBps >= CORE_SECOND_MOVE_BPS || moveBps <= -CORE_SECOND_MOVE_BPS;
        if (moved && state.cash >= MIN_NOTIONAL) {
          const notional = state.cash < CORE_TRANCHE ? state.cash : CORE_TRANCHE;
          if (notional >= MIN_NOTIONAL) {
            lastDecision = { kind: 'coreBuy', seq: state.seq };
            const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
            return [buy];
          }
        }
      }
    }

    // --- Core entry: the trend is up; buy the first tranche. ---
    if (core === null && trendUp) {
      const notional = state.cash < CORE_TRANCHE ? state.cash : CORE_TRANCHE;
      if (notional >= MIN_NOTIONAL) {
        lastDecision = { kind: 'coreBuy', seq: state.seq };
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
    }

    // --- Churn exit: the oldest tranche first. ---
    if (churn.length > 0 && held !== undefined) {
      const t = churn[0]!;
      const value = state.value(SYMBOL, t.qty);
      if (value > t.peak) t.peak = value;
      const retBps = ((value - t.cost) * BPS) / t.cost;
      const trailBps = ((value - t.peak) * BPS) / t.peak;
      const heldBars = state.seq - t.entrySeq;
      const canSell = value >= MIN_NOTIONAL || t.qty === held.qty;
      if (
        canSell &&
        (trailBps <= -CHURN_TRAIL_BPS || retBps <= -CHURN_STOP_BPS || heldBars >= CHURN_TIMEOUT_BARS)
      ) {
        lastDecision = { kind: 'churnSell', seq: state.seq };
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
    }

    // --- Churn buy: a dip below the 10-bar EMA, or a 10-bar momentum push
    // with the close above the 20-bar EMA. ---
    if (churn.length < CHURN_MAX && state.cash >= MIN_NOTIONAL && state.seq - lastChurnBuySeq >= CHURN_PACE_BARS) {
      const dipBps = ((ema10 - close) * BPS) / ema10;
      const close10 = closes[closes.length - 11]!;
      const momBps = ((close - close10) * BPS) / close10;
      const dipped = dipBps >= DIP_BPS;
      const pushed = momBps > MOM_BPS && close > ema20;
      if (dipped || pushed) {
        const notional = state.cash < CHURN_SIZE ? state.cash : CHURN_SIZE;
        if (notional >= MIN_NOTIONAL) {
          lastChurnBuySeq = state.seq;
          lastDecision = { kind: 'churnBuy', seq: state.seq };
          const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [buy];
        }
      }
    }
    return [];
  },
});
