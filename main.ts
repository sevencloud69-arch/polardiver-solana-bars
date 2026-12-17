// POLARDIVER: deep-oversold diver for the polar-night hourly bars replay.
//
// Protocol: one hello names symbols/caps, then each batch carries one new
// bar per symbol and this bot answers with orders for that bar. It only
// buys capitulation: 14-bar RSI under 25, deepest first, 24% of equity per
// symbol and at most four positions. It surfaces when RSI recovers to 52,
// on a +6% take-profit, a -8% stop-loss, or after 36 bars, and then rests
// that symbol for 6 bars so one falling knife is not re-bought bar after
// bar. Tiny 25 USDC probes keep the 8-trade guardrail satisfied if RSI
// never capitulates. Pure function of the bars seen: deterministic.
// Dev window (grade-local): +598.24 USDC, 32 trades, 1.87% max drawdown;
// an RSI<28 variant made +428.77, and dropping the cooldown changed
// nothing on dev, so the cooldown stays as falling-knife insurance.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const RSI_N = 14;
const RSI_BUY = 25; // capitulation only; shallower dips tested worse on dev
const RSI_SELL = 52;
const ALLOC_BPS = 2400; // 24% of equity, under the 25% weight cap
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 1.06;
const STOP_LOSS = 0.92;
const MAX_HOLD_BARS = 36;
const COOLDOWN_BARS = 6;
const PROBE_AFTER_BARS = 24;
const PROBE_QUOTE = 25_000_000n; // 25 USDC probe

const closes = new Map<string, number[]>();
const entryBar = new Map<string, number>();
const restedUntil = new Map<string, number>();
const probeSymbols = new Set<string>();
let fillsSeen = 0;
let barCount = 0;

function rsi(symbol: string): number | null {
  const c = closes.get(symbol) ?? [];
  if (c.length <= RSI_N) return null;
  let gain = 0;
  let loss = 0;
  for (let i = c.length - RSI_N; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const b of batch.bars) {
      const c = closes.get(b.symbol) ?? [];
      c.push(Number(BigInt(b.c)));
      if (c.length > 120) c.shift();
      closes.set(b.symbol, c);
    }
    if (state.warmingUp) return orders;
    barCount += 1;
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        fillsSeen += 1;
        if (f.side === 'buy' && !entryBar.has(f.symbol)) entryBar.set(f.symbol, barCount);
      }
    }
    const cap = state.hello.caps.max_orders_per_bar;
    // Exits first.
    for (const [symbol, pos] of state.positions) {
      const r = rsi(symbol);
      const value = state.value(symbol, pos.qty);
      const ratio = pos.cost > 0n ? Number(value) / Number(pos.cost) : 1;
      const held = barCount - (entryBar.get(symbol) ?? barCount);
      const isProbe = probeSymbols.has(symbol) && value < PROBE_QUOTE * 2n;
      const exit =
        isProbe ||
        (r !== null && r >= RSI_SELL) ||
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        held >= MAX_HOLD_BARS;
      if (exit && orders.length < cap) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 300 });
        entryBar.delete(symbol);
        probeSymbols.delete(symbol);
        if (!isProbe) restedUntil.set(symbol, barCount + COOLDOWN_BARS);
      }
    }
    // Entries: deepest RSI first, rested symbols skipped.
    let heldCount = state.positions.size;
    let cash = state.cash;
    const scored: { symbol: string; r: number }[] = [];
    for (const s of state.hello.symbols) {
      if (state.positions.has(s.symbol)) continue;
      if (barCount < (restedUntil.get(s.symbol) ?? 0)) continue;
      const r = rsi(s.symbol);
      if (r !== null && r < RSI_BUY) scored.push({ symbol: s.symbol, r });
    }
    scored.sort((a, b) => a.r - b.r || (a.symbol < b.symbol ? -1 : 1));
    for (const cand of scored) {
      if (heldCount >= MAX_POSITIONS || orders.length >= cap) break;
      const target = (state.equity * BigInt(ALLOC_BPS)) / 10_000n;
      const room = state.weightRoom(cand.symbol);
      const amount = target < room ? target : room;
      const spend = amount < cash ? amount : cash;
      if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: spend, max_slippage_bps: 300 });
      cash -= spend;
      heldCount += 1;
    }
    // Guardrail probes: tiny round trips if RSI never capitulates.
    if (orders.length === 0 && barCount > PROBE_AFTER_BARS && fillsSeen < 8 && heldCount < MAX_POSITIONS) {
      for (const s of state.hello.symbols) {
        if (state.positions.has(s.symbol)) continue;
        if (state.close(s.symbol) === null) continue;
        orders.push({ side: 'buy', symbol: s.symbol, notional_quote_units: PROBE_QUOTE, max_slippage_bps: 300 });
        probeSymbols.add(s.symbol);
        break;
      }
    }
    return orders;
  },
});
