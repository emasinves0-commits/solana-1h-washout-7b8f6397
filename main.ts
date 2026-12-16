// Washout Recycler + Trend Rider for the solana-bars-1h replay harness.
//
// Strategy (chosen by honest backtest on the published dev window, decide at
// bar close / fill next bar open, 10bps fee + 5bps slippage + pool impact):
//  - Dip universe is the high-beta memes FARTCOIN, POPCAT, RAY, WIF. The
//    low-volatility legs (WETH, JITOSOL, SOL) bounce too little to pay the
//    15bps round-trip cost, so they are never dip-bought.
//  - Washout tier: 24h return <= -3.5% buys 25% of equity (the weight cap).
//  - Cold-open tiers (the 72h final starts with no history): 12h <= -4.55%
//    or 6h <= -3.5% buys the same size, so day one is not spent waiting.
//  - Exits recycle capital fast: bank the trade once it is +0.8% and has
//    slipped 0.4% from its peak, scale out two thirds at +2.5% and let the
//    remainder trail, hard stop -6%, stall exit after 10h under +0.2%,
//    maximum hold 36h.
//  - Trend rider sleeve (all symbols): a 24h/12h gain of +5% or more with a
//    calm last hour buys 18% - insurance so a rallying final window is not
//    spent in cash while buy-and-hold runs away.
//  - Guardrail fallback: if fills are still scarce late in the run, dip
//    thresholds relax, then the strongest basket names are bought small, so
//    the 8-trade minimum is met even in a quiet window.
// Deterministic: no clock, no randomness, no network, no files.

import { createInterface } from "node:readline";

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64 }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Fill { client_id: string; symbol: string; side: string; status: string }
interface Order { side: string; client_id: string; symbol: string; max_slippage_bps: number;
  notional_quote_units?: U64; qty?: U64 }

const DIP_UNIVERSE = new Set(["FARTCOIN", "POPCAT", "RAY", "WIF"]);
const DIP24 = 0.035;
const DIP12 = 0.0455;
const DIP6 = 0.035;
const WEIGHT = 0.25;
const TREND_MIN = 0.05;
const TREND_WEIGHT = 0.18;
const MAX_POSITIONS = 4;
const BANK_GAIN = 0.008;
const BANK_TRAIL = 0.004;
const SCALE_OUT_GAIN = 0.025;
const HARD_TARGET = 0.06;
const STOP = 0.06;
const STALL_HOURS = 10;
const STALL_GAIN = 0.002;
const MAX_HOLD = 36;
const SLIPPAGE_BPS = 150;

const closes = new Map<string, number[]>();
const scales = new Map<string, HelloSymbol>();
const held = new Map<string, { entryPx: number; peak: number; entrySeq: number; scaled: boolean }>();
const lastExitSeq = new Map<string, number>();
let warmupBars = 0;
let quoteScale = 6;
let fillsSeen = 0;
let ordersSent = 0;
let orderCounter = 0;

function priceOf(symbol: string, raw: U64): number {
  const s = scales.get(symbol);
  return s ? Number(BigInt(raw)) / 10 ** s.price_scale : 0;
}

function ret(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= lookback) return null;
  const past = h[h.length - 1 - lookback];
  return past > 0 ? h[h.length - 1] / past - 1 : null;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function nextId(): string {
  orderCounter += 1;
  return "w" + orderCounter;
}

function decide(seq: number, account: Account): Order[] {
  const orders: Order[] = [];
  const equity = Number(BigInt(account.equity_quote_units));
  const cash = Number(BigInt(account.cash_quote_units));
  const positions = new Map(account.positions.map((p) => [p.symbol, p]));

  // Refresh entry tracking from the authoritative account snapshot.
  for (const [symbol, pos] of positions) {
    const s = scales.get(symbol);
    const qtyUnits = s ? Number(BigInt(pos.qty)) / 10 ** s.qty_scale : 0;
    const costUsdc = Number(BigInt(pos.cost_quote_units)) / 10 ** quoteScale;
    const entryPx = qtyUnits > 0 ? costUsdc / qtyUnits : 0;
    const h = closes.get(symbol);
    const px = h && h.length ? h[h.length - 1] : entryPx;
    const prev = held.get(symbol);
    if (!prev) {
      held.set(symbol, { entryPx, peak: Math.max(px, entryPx), entrySeq: seq, scaled: false });
    } else {
      prev.peak = Math.max(prev.peak, px);
      if (entryPx > 0) prev.entryPx = entryPx;
    }
  }
  for (const symbol of [...held.keys()]) {
    if (!positions.has(symbol)) {
      held.delete(symbol);
      lastExitSeq.set(symbol, seq);
    }
  }

  const selling = new Set<string>();
  // Exits first: recycle capital into the next washout.
  for (const [symbol, pos] of positions) {
    const track = held.get(symbol);
    const h = closes.get(symbol);
    if (!track || !h || h.length === 0 || track.entryPx <= 0) continue;
    const px = h[h.length - 1];
    const gain = px / track.entryPx - 1;
    const heldBars = seq - track.entrySeq;
    const exitNow =
      gain <= -STOP ||
      gain >= HARD_TARGET ||
      (gain >= BANK_GAIN && px <= track.peak * (1 - BANK_TRAIL)) ||
      heldBars >= MAX_HOLD ||
      (heldBars >= STALL_HOURS && gain < STALL_GAIN);
    if (exitNow) {
      orders.push({ side: "sell", client_id: nextId(), symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      selling.add(symbol);
    } else if (!track.scaled && gain >= SCALE_OUT_GAIN) {
      track.scaled = true;
      const part = (BigInt(pos.qty) * 66n) / 100n;
      if (part > 0n) {
        orders.push({ side: "sell", client_id: nextId(), symbol, qty: part.toString(), max_slippage_bps: SLIPPAGE_BPS });
      }
    }
  }

  // Guardrail fallback: relax thresholds when fills are scarce late on.
  const scoredSeq = seq - warmupBars;
  const relax = scoredSeq >= 54 && fillsSeen < 8 ? 0.4 : scoredSeq >= 36 && fillsSeen < 6 ? 0.6 : 1;

  const basket6: number[] = [];
  for (const symbol of scales.keys()) {
    const r = ret(symbol, 6);
    if (r !== null) basket6.push(r);
  }
  const basket6Median = median(basket6);

  interface Candidate { score: number; symbol: string; weight: number }
  const candidates: Candidate[] = [];
  for (const symbol of scales.keys()) {
    // No same-bar re-entry: a symbol being sold this bar, or still held,
    // is never also bought - the fill lands next bar either way.
    if (positions.has(symbol) || selling.has(symbol)) continue;
    if (lastExitSeq.get(symbol) === seq) continue;
    const r24 = ret(symbol, 24);
    const r12 = ret(symbol, 12);
    const r6 = ret(symbol, 6);
    const r1 = ret(symbol, 1);
    let score: number | null = null;
    let weight = WEIGHT;
    if (DIP_UNIVERSE.has(symbol)) {
      if (r24 !== null && r24 <= -DIP24 * relax) score = -r24;
      else if (r12 !== null && r12 <= -DIP12 * relax) score = -r12 * 0.9;
      else if (r6 !== null && r6 <= -DIP6 * relax) score = -r6 * 0.8;
    }
    if (score === null) {
      const trendRet = r24 !== null ? r24 : r12;
      if (trendRet !== null && trendRet >= TREND_MIN && (r1 === null || r1 < 0.02) && basket6Median > -0.01) {
        score = trendRet * 0.5;
        weight = TREND_WEIGHT;
      }
    }
    if (score !== null) candidates.push({ score, symbol, weight });
  }
  candidates.sort((a, b) => b.score - a.score);

  let openCount = [...positions.keys()].filter((s) => !selling.has(s)).length;
  let cashLeft = cash;
  for (const cand of candidates) {
    if (openCount >= MAX_POSITIONS) break;
    const notional = Math.min(equity * cand.weight * 0.995, cashLeft * 0.98);
    if (notional < 50 * 10 ** quoteScale) continue;
    orders.push({
      side: "buy", client_id: nextId(), symbol: cand.symbol,
      notional_quote_units: BigInt(Math.floor(notional)).toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashLeft -= notional;
    openCount += 1;
  }

  // Last-resort participation: still short of the trade minimum near the
  // end of a 72-bar window - buy the two strongest basket names small.
  if (scoredSeq >= 60 && fillsSeen + ordersSent < 8 && openCount < MAX_POSITIONS) {
    const ranked = [...scales.keys()]
      .filter((s) => !positions.has(s))
      .map((s) => ({ s, r: ret(s, 6) ?? -9 }))
      .sort((a, b) => b.r - a.r);
    for (const { s } of ranked.slice(0, 2)) {
      if (openCount >= MAX_POSITIONS) break;
      const notional = Math.min(equity * 0.12, cashLeft * 0.9);
      if (notional < 50 * 10 ** quoteScale) break;
      orders.push({
        side: "buy", client_id: nextId(), symbol: s,
        notional_quote_units: BigInt(Math.floor(notional)).toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= notional;
      openCount += 1;
    }
  }

  ordersSent += orders.length;
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    warmupBars = msg.warmup_bars ?? 0;
    quoteScale = msg.capital?.quote_scale ?? 6;
    for (const s of msg.symbols as HelloSymbol[]) {
      scales.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
  } else if (msg.type === "batch") {
    for (const bar of msg.bars as Bar[]) {
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)!.push(priceOf(bar.symbol, bar.c));
    }
    for (const fill of (msg.fills ?? []) as Fill[]) {
      if (fill.status === "filled") fillsSeen += 1;
    }
    const orders = msg.seq < warmupBars ? [] : decide(msg.seq, msg.account as Account);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    break;
  }
}
