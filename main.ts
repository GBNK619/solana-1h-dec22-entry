/**
 * solana-1h-dec22-entry — "Patient Dips, Fast Exits"
 *
 * Deterministic paper-trading bot for the make.fun bars-replay harness
 * (agent-fun/bars-replay/v1). Paper only: it places no real orders and
 * touches no network, clock, environment, or randomness, so two runs over
 * the same bars produce byte-identical replies.
 *
 * Idea: only buy shallow dips inside an established uptrend, and leave
 * fast. Per symbol we keep the close history, EMA8/EMA21, the 18- and
 * 60-close means, and an RSI-like gain/loss ratio over the last
 * 14 closes. Entries need >= 60 closes, EMA8 > EMA21, a close at or
 * below 99.4% of the 18-mean but above 96% of the 60-mean, and RSI in
 * [32, 58]. Exits (checked first, full quantity) fire at +5% / -6% versus
 * cost, after EMA8 < EMA21 for 2 consecutive bars, or after holding more
 * than 72 bars, followed by a 3-bar entry cooldown. See STRATEGY.md.
 */
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 70;
const MIN_CLOSES = 60;
const HISTORY_CAP = 240;
const COOLDOWN_BARS = 3;
const MAX_HOLD_BARS = 72;

interface SymbolState {
  closes: bigint[]; // raw close units, oldest first
  ema8: number;
  ema21: number;
  bearishStreak: number; // consecutive bars with EMA8 < EMA21
  heldSince: number | null; // seq where the position was first observed
  cooldownUntil: number; // entries blocked while seq <= this
  pendingSeq: number; // seq of the last queued order; blocks the next bar
}

const symbols = new Map<string, SymbolState>();

function stateFor(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema8: 0, ema21: 0, bearishStreak: 0, heldSince: null, cooldownUntil: -1, pendingSeq: -2 };
    symbols.set(symbol, s);
  }
  return s;
}

/** Parse a u64 decimal string defensively; null on anything malformed. */
function parseU64(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function isScale(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 30;
}

/** Sum of the last n closes; 0n if n is not a usable window size. */
function tailSum(closes: bigint[], n: number): bigint {
  if (!Number.isInteger(n) || n <= 0 || n > closes.length) return 0n;
  let sum = 0n;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i]!;
  return sum;
}

/** RSI-like value from gains/losses between the last 14 closes. */
function rsi14(closes: bigint[]): number {
  const start = closes.length - 14;
  let gains = 0;
  let losses = 0;
  for (let i = start + 1; i < closes.length; i++) {
    const prev = Number(closes[i - 1]);
    const cur = Number(closes[i]);
    if (!Number.isFinite(prev) || !Number.isFinite(cur) || prev <= 0) continue;
    const change = (cur - prev) / prev;
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  if (gains === 0) return 0;
  return 100 - 100 / (1 + gains / losses);
}

/** Current value of a position in quote units, or null if scales are unusable. */
function positionValue(state: BarsState, symbol: string, qty: bigint, close: bigint): bigint | null {
  const meta = state.hello.symbols.find((s) => s.symbol === symbol);
  const quoteScale = state.hello.capital?.quote_scale;
  if (meta === undefined || !isScale(meta.price_scale) || !isScale(meta.qty_scale) || !isScale(quoteScale)) return null;
  return (qty * close * 10n ** BigInt(quoteScale)) / 10n ** BigInt(meta.qty_scale + meta.price_scale);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;
  if (!Number.isSafeInteger(seq) || seq < 0 || !Array.isArray(batch?.bars)) return [];

  const known = new Set<string>();
  for (const s of state.hello.symbols ?? []) {
    if (typeof s?.symbol === 'string') known.add(s.symbol);
  }

  // Ingest this batch: dedupe per symbol, skip malformed bars, update history.
  const seen = new Set<string>();
  const fresh = new Map<string, bigint>(); // symbol -> close, bars present this batch
  for (const bar of batch.bars) {
    const symbol = (bar as { symbol?: unknown })?.symbol;
    if (typeof symbol !== 'string' || !known.has(symbol) || seen.has(symbol)) continue;
    const close = parseU64((bar as { c?: unknown }).c);
    if (close === null || close <= 0n) continue;
    seen.add(symbol);
    fresh.set(symbol, close);

    const s = stateFor(symbol);
    const meta = state.hello.symbols.find((x) => x.symbol === symbol);
    const scale = meta !== undefined && isScale(meta.price_scale) ? meta.price_scale : 0;
    const price = Number(close) / 10 ** scale;
    if (Number.isFinite(price) && price > 0) {
      if (s.closes.length === 0) {
        s.ema8 = price;
        s.ema21 = price;
      } else {
        s.ema8 += (2 / 9) * (price - s.ema8);
        s.ema21 += (2 / 22) * (price - s.ema21);
      }
    }
    s.closes.push(close);
    if (s.closes.length > HISTORY_CAP) s.closes.splice(0, s.closes.length - HISTORY_CAP);
    s.bearishStreak = s.ema8 < s.ema21 ? s.bearishStreak + 1 : 0;
  }

  // Track holding age from observed positions (fills land the bar after deciding).
  for (const [symbol, s] of symbols) {
    const pos = state.positions.get(symbol);
    if (pos !== undefined && pos.qty > 0n) {
      if (s.heldSince === null) s.heldSince = seq;
    } else {
      s.heldSince = null;
    }
  }

  // Warm-up: build history only, never order.
  const warmupBars = Number.isSafeInteger(state.warmupBars) ? state.warmupBars : 0;
  if (seq < warmupBars) return [];

  const caps = state.hello.caps;
  const maxOrders = Number.isSafeInteger(caps?.max_orders_per_bar) ? Math.max(0, caps.max_orders_per_bar) : 0;
  const maxPositions = Number.isSafeInteger(caps?.max_open_positions) ? Math.max(0, caps.max_open_positions) : 0;
  const maxWeightBps = Number.isSafeInteger(caps?.max_weight_bps) ? Math.max(0, caps.max_weight_bps) : 0;
  const minNotional = parseU64(state.hello.fees?.min_notional_quote_units) ?? 0n;
  if (maxOrders === 0) return [];

  const orders: OrderInput[] = [];
  const ordered = new Set<string>(); // one order per symbol per bar
  const pendingBlocked = (s: SymbolState): boolean => seq === s.pendingSeq + 1;
  const sortedFresh = [...fresh.keys()].sort();

  // ---- Exits first, full quantity, symbols in sorted order. ----
  for (const symbol of sortedFresh) {
    if (orders.length >= maxOrders) break;
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty <= 0n) continue;
    const s = stateFor(symbol);
    if (pendingBlocked(s)) continue;

    let exit = false;
    if (pos.cost > 0n) {
      const value = positionValue(state, symbol, pos.qty, fresh.get(symbol)!);
      if (value !== null) {
        if (value * 100n >= 105n * pos.cost) exit = true; // take profit +5%
        else if (value * 100n <= 94n * pos.cost) exit = true; // stop loss -6%
      }
    }
    if (!exit && s.bearishStreak >= 2) exit = true; // trend break, 2 bars
    if (!exit && s.heldSince !== null && seq - s.heldSince > MAX_HOLD_BARS) exit = true; // time stop

    if (exit) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      ordered.add(symbol);
      s.pendingSeq = seq;
      s.cooldownUntil = seq + COOLDOWN_BARS;
    }
  }

  // ---- Entries: shallow dips in an uptrend only. ----
  let remainingCash = state.cash > 0n ? state.cash : 0n;
  const equity = state.equity > 0n ? state.equity : 0n;
  let openCount = 0;
  for (const pos of state.positions.values()) if (pos.qty > 0n) openCount++;

  for (const symbol of sortedFresh) {
    if (orders.length >= maxOrders) break;
    if (ordered.has(symbol)) continue;
    if (openCount >= maxPositions) break;
    const pos = state.positions.get(symbol);
    if (pos !== undefined && pos.qty > 0n) continue; // already held
    const s = stateFor(symbol);
    if (pendingBlocked(s)) continue;
    if (seq <= s.cooldownUntil) continue;
    if (s.closes.length < MIN_CLOSES) continue;
    if (!(s.ema8 > s.ema21)) continue;

    const close = fresh.get(symbol)!;
    // close <= 99.4% of mean18  <=>  close * 1000 * 18 <= 994 * sum18
    if (close * 18_000n > 994n * tailSum(s.closes, 18)) continue;
    // close > 96% of mean60  <=>  close * 100 * 60 > 96 * sum60
    if (close * 6_000n <= 96n * tailSum(s.closes, 60)) continue;
    const rsi = rsi14(s.closes);
    if (rsi < 32 || rsi > 58) continue;

    // Size: min(12% of equity, 30% of remaining cash), capped by max weight.
    let size = (equity * 12n) / 100n;
    const cashCap = (remainingCash * 30n) / 100n;
    if (cashCap < size) size = cashCap;
    const weightCap = (equity * BigInt(maxWeightBps)) / 10_000n;
    if (weightCap < size) size = weightCap;
    if (size <= 0n || size < minNotional) continue;

    orders.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
    ordered.add(symbol);
    s.pendingSeq = seq;
    remainingCash -= size; // queued buys consume cash for later symbols
    openCount++;
  }

  return orders;
}

await runBars({ onBatch });
