// DipBounce: a cbBTC scalp bot for make.fun's "BTC scalp race on 1-minute bars".
//
// The edge, measured on the kit's frozen 24h dev window (1,440 one-minute bars of
// cbBTC/USDC, BTC +1.04% over the window, 1-minute return std ~5.7 bps):
//   - After a sharp 15-minute drop, price bounces: a 15-minute return of -30 bps
//     or worse is followed by +46 bps on average over the next 60 minutes
//     (median +22 bps, n = 65). 10-minute drops of -30 bps bounce +50 bps over
//     60 minutes. Small 1-minute and 5-minute moves carry no usable edge, and
//     plain EMA-crossover / momentum baselines lose money on the window
//     (ema-cross -$91, rsi-bollinger -$41, adx-momentum -$43), mostly to the
//     ~13-26 bps round-trip cost (4 bps fee + 2 bps slippage + price impact).
//   - The bounce is slow: it takes about an hour to materialise, so the bot
//     holds up to 3 hours and sells into strength rather than flipping.
//
// Rules (all constants below were picked on the dev window and kept round):
//   - Entry: the 15-minute return is at or below -25 bps AND the market is
//     actually moving (the 30-bar close range is at least 60 bps). While both
//     hold, buy $100 of cbBTC per bar, up to $1,000 of position. Buying in
//     $100 slices keeps each fill's price impact near zero (a $100 trade on a
//     ~$1.38M-deep pool moves its own price under 1 bp) and gives the entry
//     the trades the race guardrail counts.
//   - Exit: the whole position is sold in $120 slices (above the $100 minimum
//     notional, so no slice is ever rejected for size). A slice sells when the
//     close is at least 40 / 60 / 80 bps above the position's average cost
//     (one slice per step), when the close is 100 bps under the average cost,
//     or when the position has been held 180 bars. The final slice sells
//     whatever is left, which empties the position.
//   - Flat otherwise: no position, no orders. The bot never shorts, never uses
//     leverage, never reads the clock, the environment or any randomness: every
//     decision is a pure function of the bars it has been sent, so two runs on
//     the same data send the same orders.
//
// Dev-window grade (kit grade-local, process driver, 2026-11-29): net PnL
// +$16.84375 on the $1,000 start, 45 trades (26 buys, 19 sells), maximum
// drawdown 0.00985, two executions reproduced byte for byte.
// The trade count is lumpy by design: the signal fires only when the market
// drops hard, so a quiet 4-hour race window may see few trades while a
// volatile one like the dev window's last 8 hours sees 30+.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** 15-minute return at or below this (bps) starts a buy. */
const DROP_BPS = -25;
/** 30-bar close range (bps) must be at least this: only trade a moving market. */
const VOL_MIN_BPS = 60;
/** Buy slice, quote units: $100 (the minimum notional). */
const BUY_SLICE = 100_000_000n;
/** Largest position, quote units: $1,000 (the whole start). */
const MAX_POSITION = 1_000_000_000n;
/** Sell slice target, quote units: $120 (above the $100 minimum, so a slice is never too small). */
const SELL_SLICE = 120_000_000n;
/** Take-profit steps above the average cost (bps), one slice per step. */
const TP_STEPS_BPS = [40, 60, 80];
/** Stop loss below the average cost (bps). */
const STOP_BPS = 100;
/** Longest hold, bars. */
const MAX_HOLD_BARS = 180;
/** Slippage cap on every order (bps past the latest close). */
const MAX_SLIPPAGE_BPS = 100;

/** Closes in arrival order (one per batch that carried the symbol). */
const closes: number[] = [];
/** Bars since the current position opened (reset on every new buy slice). */
let heldBars = 0;
/** Take-profit steps already sold on this position. */
const soldSteps = new Set<number>();

/** 15-minute return in bps, or null without 16 closes. */
function ret15Bps(): number | null {
  if (closes.length < 16) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 16];
  return ((now - then) / then) * 10_000;
}

/** 30-bar close range in bps, or null without 31 closes. */
function range30Bps(): number | null {
  if (closes.length < 31) return null;
  const w = closes.slice(closes.length - 31);
  let hi = -Infinity;
  let lo = Infinity;
  for (const c of w) {
    if (c > hi) hi = c;
    if (c < lo) lo = c;
  }
  return ((hi - lo) / closes[closes.length - 1]) * 10_000;
}

/** Average cost as a price (same scale as a bar close), or null when flat. */
function avgCostPrice(state: BarsState): number | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty === 0n) return null;
  // value = qty * price / 10^7, so price = cost * 10^7 / qty.
  return (Number(held.cost) * 10_000_000) / Number(held.qty);
}

/** How much of the symbol, in base units, $`usdQuoteUnits` is worth at `price`. Rounded up, so the slice is never worth less than asked. */
function qtyForValue(usdQuoteUnits: bigint, price: bigint): bigint {
  // qty = usd * 10^7 / price, rounded up.
  return (usdQuoteUnits * 10_000_000n + price - 1n) / price;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
    }
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const closeNum = Number(close);

    if (heldQty === 0n) {
      heldBars = 0;
      soldSteps.clear();
    } else {
      heldBars += 1;
    }

    const r15 = ret15Bps();
    const vol = range30Bps();
    const posValue = heldQty === 0n ? 0n : state.value(SYMBOL, heldQty);

    // Entry: sharp 15-minute drop in a moving market; buy $100 per bar up to $1,000.
    if (r15 !== null && vol !== null && r15 <= DROP_BPS && vol >= VOL_MIN_BPS) {
      if (posValue < MAX_POSITION && state.cash >= BUY_SLICE) {
        let slice = BUY_SLICE;
        const room = MAX_POSITION - posValue;
        if (slice > room) slice = room;
        if (slice > state.cash) slice = state.cash;
        if (slice >= BUY_SLICE) {
          heldBars = 0;
          soldSteps.clear();
          const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [order];
        }
      }
    }

    // Exit: sell $120 slices on a take-profit step, the stop, or the time limit.
    if (heldQty > 0n) {
      const avg = avgCostPrice(state);
      if (avg !== null) {
        let sell = false;
        for (let i = 0; i < TP_STEPS_BPS.length; i++) {
          if (!soldSteps.has(i) && closeNum >= avg * (1 + TP_STEPS_BPS[i] / 10_000)) {
            soldSteps.add(i);
            sell = true;
            break;
          }
        }
        if (!sell && closeNum <= avg * (1 - STOP_BPS / 10_000)) sell = true;
        if (!sell && heldBars >= MAX_HOLD_BARS) sell = true;
        if (sell) {
          let qty = qtyForValue(SELL_SLICE, close);
          if (qty > heldQty) qty = heldQty;
          const order: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [order];
        }
      }
    }

    return [];
  },
});
