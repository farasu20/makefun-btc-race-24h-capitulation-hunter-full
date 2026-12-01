// Capitulation Hunter: a long-only CBBTC bot for the make.fun BTC 24h race.
// It waits for a capitulation dip (price at least 1.5% below its 240-bar rolling maximum) and buys
// the confirmed bounce with all available cash; it sells at +4%, -2%, a 1% trailing stop after +1%,
// or after 720 bars held, with at most three entries in the window.
// It speaks agent-fun/bars-replay/v1 through the vendored shim (vendor/makefun-bars.ts).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const CONFIG = {
  LOOKBACK_BARS: 240,
  DIP_FRAC: 0.015,
  TURN_FRAC: 0.008,
  CONFIRM_BARS: 2,
  DD_KEEP_FRAC: 0.5,
  TP_FRAC: 0.04,
  SL_FRAC: 0.02,
  TRAIL_AT_FRAC: 0.01,
  TRAIL_FRAC: 0.01,
  MAX_HOLD_BARS: 720,
  COOLDOWN_BARS: 180,
  MAX_TRADES: 3,
  POSITION_FRAC: 1.0,
  MAX_SLIPPAGE_BPS: 100,
};

const SYMBOL = 'CBBTC';
// Cooldown after a buy that never turned into a position (a rejected order).
const FAILED_ENTRY_COOLDOWN_BARS = 30;

let priceScale = 0;
let qtyScale = 0;

let closes: number[] = [];
let entryPrice: number | null = null;
let peakSinceEntry = 0;
let barsHeld = 0;
let lowPrice: number | null = null;
let lowAt = -1;
let cooldown = 0;
let trades = 0;
let pendingBuy = false;

function toPrice(raw: string | bigint | number): number {
  return Number(raw) / 10 ** priceScale;
}

/** Price units per asset unit implied by a position's cost and quantity. */
function costPerUnit(cost: bigint, qty: bigint): number {
  return Number(cost) / 10 ** 6 / (Number(qty) / 10 ** qtyScale);
}

function positionQty(state: BarsState): bigint | null {
  return state.positions.get(SYMBOL)?.qty ?? null;
}

/** The entry test of the flat state: every condition must hold. `low` is the recorded dip low, `lowAt` its index in `closes`. */
function shouldEnter(k: number, price: number, dd: number, low: number | null, lowAt: number, tradesSoFar: number): boolean {
  return low !== null
    && k - lowAt >= CONFIG.CONFIRM_BARS
    && price >= low * (1 + CONFIG.TURN_FRAC)
    && dd <= -CONFIG.DIP_FRAC * CONFIG.DD_KEEP_FRAC
    && tradesSoFar < CONFIG.MAX_TRADES;
}

function onHello(state: BarsState): void {
  const sym = state.hello.symbols[0]!;
  priceScale = sym.price_scale;
  qtyScale = sym.qty_scale;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // 1. Adopt a position we do not know about (entryPrice === null but the account holds one).
  const held = positionQty(state);
  if (held !== null && entryPrice === null) {
    entryPrice = costPerUnit(state.positions.get(SYMBOL)!.cost, held);
    barsHeld = 0;
    peakSinceEntry = 0;
  }

  // 2. Fold this batch's close in.
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar !== undefined) closes.push(toPrice(bar.c));
  if (closes.length === 0) return [];

  const price = closes[closes.length - 1]!;

  // A buy decided on the previous batch that never became a position: a failed entry.
  if (pendingBuy) {
    pendingBuy = false;
    if (held === null && entryPrice !== null) {
      entryPrice = null;
      cooldown = FAILED_ENTRY_COOLDOWN_BARS;
    }
  }

  // 3. Holding: manage the exit.
  if (entryPrice !== null && held !== null) {
    barsHeld += 1;
    peakSinceEntry = Math.max(peakSinceEntry, price);
    const r = price / entryPrice - 1;
    const trailing = peakSinceEntry >= entryPrice * (1 + CONFIG.TRAIL_AT_FRAC) && price <= peakSinceEntry * (1 - CONFIG.TRAIL_FRAC);
    if (r >= CONFIG.TP_FRAC || r <= -CONFIG.SL_FRAC || trailing || barsHeld >= CONFIG.MAX_HOLD_BARS) {
      entryPrice = null;
      cooldown = CONFIG.COOLDOWN_BARS;
      return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: CONFIG.MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // 4. Flat: look for a capitulation dip and its confirmed bounce.
  if (cooldown > 0) {
    cooldown -= 1;
    return [];
  }
  if (closes.length < 60) return [];

  const k = closes.length - 1;
  const window = closes.slice(Math.max(0, k - CONFIG.LOOKBACK_BARS + 1), k + 1);
  const ref = Math.max(...window);
  const dd = price / ref - 1;

  if (dd <= -CONFIG.DIP_FRAC && (lowPrice === null || price < lowPrice)) {
    lowPrice = price;
    lowAt = k;
  }

  // Price has recovered almost all of the dip: the setup is stale.
  if (lowPrice !== null && dd > -CONFIG.DIP_FRAC * 0.25) {
    lowPrice = null;
    return [];
  }

  if (!shouldEnter(k, price, dd, lowPrice, lowAt, trades)) return [];

  // spend in quote units: cash is a bigint, so round down with bigint arithmetic.
  const room = state.weightRoom(SYMBOL);
  const wanted = (state.cash * BigInt(Math.floor(CONFIG.POSITION_FRAC * 1e6))) / 1_000_000n;
  const spend = wanted < room ? wanted : room;
  if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return [];

  entryPrice = price;
  peakSinceEntry = price;
  barsHeld = 0;
  lowPrice = null;
  trades += 1;
  pendingBuy = true;
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: CONFIG.MAX_SLIPPAGE_BPS }];
}

await runBars({ onHello, onBatch });
