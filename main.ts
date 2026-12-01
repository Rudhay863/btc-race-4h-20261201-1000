// BTC scalp race bot — cbBTC vs USDC on 1-minute bars (agent-fun/bars-replay/v1).
//
// Strategy (my own design, built from the kit's dev data, not from any prior
// entry). Two layers, one position:
//
//   CORE — trend rider. Enters on a fresh EMA8 cross above EMA21 with the
//   close above EMA50 (85% of cash), then holds through the noise and exits
//   only on a 100 bps trailing stop off the best price since entry. On the
//   dev window a 1-minute move has sd ~7.5 bps while a full-size round trip
//   costs ~38 bps, so fast EMA exits just chop the position into ~40 bps
//   losses; the slow trailing exit is what lets the big 50–110-bar trends
//   pay. A 10-bar cooldown after each exit avoids immediate re-entry.
//
//   SATELLITES — $110 dip/rip and momentum flips that keep the bot trading
//   (the race needs >= 20 trades per 240 bars) while the core rides. A dip
//   satellite buys $110 when the trailing 10-bar return is <= -12 bps and
//   sells when the 5-bar return is >= +10 bps, after 15 bars, or at -100 bps.
//   A momentum satellite (at most 1 outstanding) buys $110 when the 10-bar
//   return is >= +20 bps and sells when the 5-bar return is <= -5 bps, after
//   15 bars, or at -100 bps. At most 3 satellites outstanding; $110 (not
//   $100) so a losing sell is still worth >= $100 at the latest close and is
//   never rejected as below the minimum notional.
//
//   One order per reply at most, so fills are unambiguous. Fully
//   deterministic: no clock, no environment, no randomness — the same bars
//   always produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_HISTORY = 52; // need 51 closes before the first decision
const COOLDOWN_BARS = 10;
const CORE_FRACTION_NUM = 85n;
const CORE_FRACTION_DEN = 100n;
const TRAIL_BPS = 100; // core trailing stop, from the peak since entry
const SAT_NOTIONAL = 110_000_000n; // $110, keeps losing sells >= $100
const MAX_SATS = 3;
const MAX_MOM_SATS = 1;
const DIP_BPS = 12; // 10-bar return <= -12 bps: buy a dip satellite
const RIP_BPS = 10; // 5-bar return >= +10 bps: sell a dip satellite
const MOM_BPS = 20; // 10-bar return >= +20 bps: buy a momentum satellite
const MOM_EXIT_BPS = 5; // 5-bar return <= -5 bps: sell a momentum satellite
const SAT_MAX_HOLD = 15;
const SAT_SL_BPS = 100; // satellite stop-loss, -100 bps from its fill
const MAX_SLIPPAGE_BPS = 300;

interface Sat {
  qty: bigint;
  price: number; // fill price, USDC per cbBTC
  bar: number; // seq of the fill
  kind: 'dip' | 'mom';
}

const closes: number[] = [];
let emaFast = 0;
let emaSlow = 0;
let emaTrend = 0;
let emaFastPrev = 0;
let emaSlowPrev = 0;
let emaReady = false;

let coreQty = 0n;
let coreEntry = 0; // fill price of the core position
let corePeak = 0;
let lastExitSeq = -1_000_000;
const sats: Sat[] = [];
let momSats = 0;

// The order decided on the previous batch (at most one is ever outstanding);
// its fill lands on this batch, and the kind tells the fill what it was.
let pendingBuyKind: 'core' | 'dip' | 'mom' | null = null;
let pendingSellKind: 'core' | 'sat' | null = null;

function emaUpdate(prev: number, price: number, period: number): number {
  const k = 2 / (period + 1);
  return emaReady ? price * k + prev * (1 - k) : price;
}

function trailingReturn(n: number): number {
  if (closes.length < n + 1) return 0;
  return (closes[closes.length - 1] / closes[closes.length - 1 - n] - 1) * 10_000; // bps
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(BigInt(bar.c)) / 1e6; // price_scale 6: micro-USDC
    closes.push(close);
    emaFastPrev = emaFast;
    emaSlowPrev = emaSlow;
    emaFast = emaUpdate(emaFast, close, 8);
    emaSlow = emaUpdate(emaSlow, close, 21);
    emaTrend = emaUpdate(emaTrend, close, 50);
    emaReady = true;

    // Reconcile the previous batch's order: its fill (or rejection) lands
    // here. A buy fill opens the core or adds a satellite; a sell fill
    // closes the core (whole position) or the oldest satellite (FIFO).
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        const kind = pendingBuyKind;
        pendingBuyKind = null;
        if (fill.status !== 'filled' || kind === null) continue;
        const price = Number(BigInt(fill.price)) / 1e6;
        if (kind === 'core') {
          coreQty += BigInt(fill.qty);
          if (coreEntry === 0) {
            coreEntry = price;
            corePeak = price;
          }
        } else {
          sats.push({ qty: BigInt(fill.qty), price, bar: state.seq, kind });
          if (kind === 'mom') momSats++;
        }
      } else if (fill.side === 'sell') {
        const kind = pendingSellKind;
        pendingSellKind = null;
        if (fill.status !== 'filled' || kind === null) continue;
        if (kind === 'core') {
          coreQty = 0n;
          coreEntry = 0;
          corePeak = 0;
          sats.length = 0;
          momSats = 0;
          lastExitSeq = state.seq;
        } else {
          const s0 = sats.shift();
          if (s0 !== undefined && s0.kind === 'mom') momSats--;
        }
      }
    }

    if (state.warmingUp) return [];
    if (closes.length < MIN_HISTORY) return [];

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;

    // --- core exit: trailing stop off the peak since entry ---
    if (coreQty > 0n && qty > 0n) {
      if (close > corePeak) corePeak = close;
      const downPeakBps = ((corePeak - close) / corePeak) * 10_000;
      if (downPeakBps >= TRAIL_BPS) {
        pendingSellKind = 'core';
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // --- core entry: fresh EMA8 cross above EMA21, close above EMA50 ---
    // (fires even while satellites are held, exactly as the design intends:
    // the core is a separate layer on top of the same position)
    if (coreQty === 0n && state.seq - lastExitSeq >= COOLDOWN_BARS) {
      const freshCross = emaFastPrev <= emaSlowPrev && emaFast > emaSlow;
      if (freshCross && close > emaTrend) {
        const notional = (state.cash * CORE_FRACTION_NUM) / CORE_FRACTION_DEN;
        if (notional >= 100_000_000n) {
          pendingBuyKind = 'core';
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    // --- satellite sell (oldest first): rip / momentum reversal / hold / stop ---
    if (sats.length > 0) {
      const s0 = sats[0];
      const pnlBps = ((close - s0.price) / s0.price) * 10_000;
      const r5 = trailingReturn(5);
      const ripHit = s0.kind === 'mom' ? r5 <= -MOM_EXIT_BPS : r5 >= RIP_BPS;
      if (ripHit || state.seq - s0.bar >= SAT_MAX_HOLD || pnlBps <= -SAT_SL_BPS) {
        pendingSellKind = 'sat';
        return [{ side: 'sell', symbol: SYMBOL, qty: s0.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // --- satellite buy: dip ---
    if (sats.length < MAX_SATS && state.cash >= SAT_NOTIONAL && trailingReturn(10) <= -DIP_BPS) {
      pendingBuyKind = 'dip';
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SAT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // --- satellite buy: momentum ---
    if (momSats < MAX_MOM_SATS && sats.length < MAX_SATS && state.cash >= SAT_NOTIONAL && trailingReturn(10) >= MOM_BPS) {
      pendingBuyKind = 'mom';
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SAT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    return [];
  },
});
