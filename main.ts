// Plague Ledger: a risk-controlled momentum bot for the pump.fun replay.
//
// Idea in one breath: most bonding-curve coins die quietly, a few catch a
// crowd. We only buy coins that already show a crowd (several distinct
// buyers, buy volume dominating sell volume) and a rising but not vertical
// price, in a curve liquid enough that the 1%-of-reserve order cap still
// allows a meaningful ticket. Every position has a hard stop, a take
// profit, a trailing exit and a time stop, because with two slots of
// latency a thesis that needs babysitting is already stale.
//
// Guardrails shaping the design (from hello / competition.yaml):
//   capital 10 SOL, at most 5 open positions, one batch may carry at most
//   16 orders, a buy may spend at most 1% of the coin's real SOL reserve,
//   and a qualifying entry needs round trips of >= 0.01 SOL on >= 20 coins
//   with max drawdown <= 50%. So: prefer fresh mints until breadth is
//   banked, keep tickets small versus equity, and loosen the entry filter
//   as slot time passes if breadth is lagging.
//
// Deterministic: no clock, no environment, no Math.random. All decisions
// derive from the hello message and the batches that follow it.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL); // lamports per SOL, as a float for ratios

// ---- tuning constants (all in SOL / slots / plain ratios) ----------------
const MIN_TICKET_SOL = 0.02; // comfortably above the 0.01 round-trip bar
const BASE_TICKET_FRAC = 0.035; // of equity, before score scaling
const MAX_TICKET_SOL = 0.65;
const CASH_FLOOR_FRAC = 0.25; // never commit the last quarter of equity
const MAX_NEW_BUYS_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1200;
const TAKE_PROFIT = 1.28; // sell value / cost
const STOP_LOSS = 0.88;
const TRAIL_ARM = 1.15; // trailing exit only once up this much
const TRAIL_GIVEBACK = 0.9; // exit if value falls to 90% of peak ratio
const SOFT_TIME_STOP_SLOTS = 1400; // ~9-10 min: leave if not working
const HARD_TIME_STOP_SLOTS = 3600;
const RECENT_WINDOW_SLOTS = 900; // breadth / pressure lookback
const MAX_KEPT_TRADES = 220;

interface TradeTick {
  slot: number;
  isBuy: boolean;
  volSol: number;
  user: string;
  price: number; // virtual quote per virtual token, float ratio
}

interface MintStats {
  ticks: TradeTick[];
  lastPrice: number;
}

interface PositionMeta {
  firstHeldSlot: number;
  peakRatio: number;
}

interface FilterTier {
  minReserveSol: number;
  maxReserveSol: number;
  minTrades: number;
  minBuyers: number;
  minBuyShare: number;
  minMomentum: number;
  maxMomentum: number;
  minRecentVolSol: number;
}

// Strict first; later tiers trade selectivity for breadth so the
// 20-coin guardrail is met even in a quiet window.
const TIERS: FilterTier[] = [
  { minReserveSol: 2.0, maxReserveSol: 70, minTrades: 8, minBuyers: 4, minBuyShare: 0.62, minMomentum: 0.04, maxMomentum: 0.7, minRecentVolSol: 0.5 },
  { minReserveSol: 1.2, maxReserveSol: 75, minTrades: 5, minBuyers: 3, minBuyShare: 0.55, minMomentum: 0.01, maxMomentum: 0.9, minRecentVolSol: 0.25 },
  { minReserveSol: 0.8, maxReserveSol: 80, minTrades: 3, minBuyers: 2, minBuyShare: 0.5, minMomentum: -0.02, maxMomentum: 1.2, minRecentVolSol: 0.1 },
];

const stats = new Map<string, MintStats>();
const positionMeta = new Map<string, PositionMeta>();
const tradedMints = new Set<string>(); // filled buys: breadth banked
const activeMints = new Set<string>(); // traded recently: the candidate pool
const cooldownUntil = new Map<string, number>(); // mint -> slot, no rebuy before
let firstSlot = -1;
let lastBuySlot = -1;
let initialEquitySol = 0;
let batchCount = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function ingest(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') tradedMints.add(fill.mint);
  }
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    let s = stats.get(e.mint);
    if (!s) {
      s = { ticks: [], lastPrice: 0 };
      stats.set(e.mint, s);
    }
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    s.ticks.push({
      slot: e.slot,
      isBuy: e.is_buy,
      volSol: Number(BigInt(e.quote_amount)) / SOL,
      user: e.user,
      price,
    });
    if (price > 0) s.lastPrice = price;
    activeMints.add(e.mint);
    if (s.ticks.length > MAX_KEPT_TRADES) {
      s.ticks.splice(0, s.ticks.length - MAX_KEPT_TRADES);
    }
  }
}

/** Estimated SOL received for selling `tokens` into the curve, fees shaved. */
function estimateSellSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0 || t <= 0) return 0;
  // Constant-product output, then ~1.25% curve fees.
  return (vq * t) / (vt + t) * 0.9875;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    eq += estimateSellSol(state, mint, holding.token_amount);
  }
  return eq;
}

interface RecentFlow {
  buyers: number;
  buyShare: number;
  volSol: number;
  momentum: number;
  offPeak: number; // last price vs best price in window, <= 0
}

function recentFlow(s: MintStats, nowSlot: number): RecentFlow | null {
  const cutoff = nowSlot - RECENT_WINDOW_SLOTS;
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  let peak = 0;
  for (const t of s.ticks) {
    if (t.slot < cutoff) continue;
    if (t.isBuy) {
      buyVol += t.volSol;
      buyers.add(t.user);
    } else {
      sellVol += t.volSol;
    }
    if (t.price > peak) peak = t.price;
  }
  const vol = buyVol + sellVol;
  if (vol <= 0 || s.lastPrice <= 0) return null;
  // Momentum reference: the oldest tick at least ~150 slots back, so a
  // single slot's noise does not define the trend.
  let refPrice = 0;
  for (const t of s.ticks) {
    // Reference must be recent enough to describe this move, not a fossil.
    if (t.slot <= nowSlot - 150 && t.slot >= nowSlot - 2500 && t.price > 0) refPrice = t.price;
    if (t.slot > nowSlot - 150) break;
  }
  if (refPrice <= 0) {
    const first = s.ticks.find((t) => t.price > 0);
    refPrice = first ? first.price : s.lastPrice;
  }
  return {
    buyers: buyers.size,
    buyShare: buyVol / vol,
    volSol: vol,
    momentum: s.lastPrice / refPrice - 1,
    offPeak: peak > 0 ? s.lastPrice / peak - 1 : 0,
  };
}

function pickTier(nowSlot: number): FilterTier {
  const elapsed = firstSlot >= 0 ? nowSlot - firstSlot : 0;
  const sinceBuy = lastBuySlot >= 0 ? nowSlot - lastBuySlot : elapsed;
  const breadth = tradedMints.size;
  if ((elapsed > 80000 && breadth < 24) || (elapsed > 40000 && breadth < 10) || sinceBuy > 16000) {
    return TIERS[2];
  }
  if ((elapsed > 25000 && breadth < 16) || sinceBuy > 7000) return TIERS[1];
  return TIERS[0];
}

function exitOrders(state: BotState, nowSlot: number, pendingSells: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    let meta = positionMeta.get(mint);
    if (!meta) {
      meta = { firstHeldSlot: nowSlot, peakRatio: 1 };
      positionMeta.set(mint, meta);
    }
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0 || pendingSells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue; // harness closes these itself
    const ratio = estimateSellSol(state, mint, holding.token_amount) / costSol;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const heldSlots = nowSlot - meta.firstHeldSlot;
    const reserveSol = curve ? Number(curve.real_quote_reserves) / SOL : 0;

    let sell = false;
    if (ratio >= TAKE_PROFIT) sell = true;
    else if (ratio <= STOP_LOSS) sell = true;
    else if (meta.peakRatio >= TRAIL_ARM && ratio <= meta.peakRatio * TRAIL_GIVEBACK) sell = true;
    else if (heldSlots >= HARD_TIME_STOP_SLOTS) sell = true;
    else if (heldSlots >= SOFT_TIME_STOP_SLOTS && ratio < 1.04) sell = true;
    else if (reserveSol > 0 && reserveSol < 0.7 && ratio < 1.1) sell = true;
    else {
      // Crowd leaving: recent flow flipped to mostly sells while we are
      // not meaningfully in profit.
      const s = stats.get(mint);
      const flow = s ? recentFlow(s, nowSlot) : null;
      if (flow && flow.volSol >= 0.3 && flow.buyShare <= 0.25 && ratio < 1.05 && heldSlots > 200) {
        sell = true;
      }
    }
    if (sell) {
      // No instant rebuy of a coin we just left: that only pays fees twice.
      cooldownUntil.set(mint, nowSlot + 900);
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  // Forget meta for positions that are gone.
  for (const mint of [...positionMeta.keys()]) {
    if (!state.positions.has(mint)) positionMeta.delete(mint);
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  ticketSol: number;
}

function entryCandidates(state: BotState, nowSlot: number, tier: FilterTier, equity: number): Candidate[] {
  const out: Candidate[] = [];
  const breadthHungry = tradedMints.size < 28;
  for (const mint of activeMints) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || state.positions.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > nowSlot) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < tier.minReserveSol || reserveSol > tier.maxReserveSol) continue;
    if (curve.trades < tier.minTrades) continue;
    // Skip coins whose last trade is ancient: reserves may be a fossil.
    if (nowSlot - curve.reserves_slot > 1200) continue;
    // Brand-new curves are rug bait; give the crowd a moment to form.
    if (curve.created_slot !== null && nowSlot - curve.created_slot < 40) continue;
    const s = stats.get(mint);
    if (!s) continue;
    const flow = recentFlow(s, nowSlot);
    if (!flow) continue;
    if (flow.buyers < tier.minBuyers) continue;
    if (flow.buyShare < tier.minBuyShare) continue;
    if (flow.volSol < tier.minRecentVolSol) continue;
    if (flow.momentum < tier.minMomentum || flow.momentum > tier.maxMomentum) continue;
    if (flow.offPeak < -0.18) continue; // already rolling over

    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    if (capSol < MIN_TICKET_SOL) continue;

    const score =
      Math.min(flow.momentum, 0.6) * 1.6 +
      (flow.buyShare - 0.5) * 1.2 +
      Math.min(flow.buyers, 12) * 0.03 +
      Math.min(Math.log10(reserveSol + 1), 1.8) * 0.12 +
      Math.min(flow.volSol, 4) * 0.04 +
      (breadthHungry && !tradedMints.has(mint) ? 0.18 : 0);

    const scale = 0.7 + Math.max(0, Math.min(score, 1.4)) * 0.5;
    let ticket = Math.min(equity * BASE_TICKET_FRAC * scale, MAX_TICKET_SOL, capSol * 0.98);
    if (initialEquitySol > 0 && equity < initialEquitySol * 0.93) ticket *= 0.5; // drawdown brake
    if (ticket < MIN_TICKET_SOL) continue;
    out.push({ mint, score, ticketSol: ticket });
  }
  // Deterministic order: score desc, mint asc as tie-break.
  out.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
  return out;
}

await runBot({
  onHello(state) {
    initialEquitySol = Number(state.hello.capital.lamports) / SOL;
  },
  onBatch(state, batch) {
    const nowSlot = batch.slot;
    if (firstSlot < 0) firstSlot = nowSlot;
    ingest(batch);
    batchCount += 1;
    if (batchCount % 200 === 0) {
      // Drop fossils so a 24h window does not slow every later batch.
      for (const mint of [...activeMints]) {
        const s = stats.get(mint);
        const lastTick = s && s.ticks.length > 0 ? s.ticks[s.ticks.length - 1].slot : 0;
        if (nowSlot - lastTick > 4000 && !state.positions.has(mint)) {
          activeMints.delete(mint);
          stats.delete(mint);
        }
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }

    const orders: OrderInput[] = exitOrders(state, nowSlot, pendingSells);

    const equity = equitySol(state);
    // Deep-drawdown halt: only keep buying (at minimum size, via the
    // brake above) while breadth is still unbanked.
    const halted = initialEquitySol > 0 && equity < initialEquitySol * 0.85 && tradedMints.size >= 20;
    const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (!halted && openSlots > 0 && orders.length < maxOrders) {
      const freeSol = Number(state.freeCashLamports()) / SOL;
      let spendable = freeSol - equity * CASH_FLOOR_FRAC;
      // Cash already earmarked by sell orders in this batch is not ours yet.
      const tier = pickTier(nowSlot);
      let buys = 0;
      for (const c of entryCandidates(state, nowSlot, tier, equity)) {
        if (buys >= Math.min(MAX_NEW_BUYS_PER_BATCH, openSlots)) break;
        if (orders.length >= maxOrders) break;
        if (pendingBuys.has(c.mint)) continue;
        const ticketSol = Math.min(c.ticketSol, spendable);
        if (ticketSol < MIN_TICKET_SOL) continue;
        const lamports = BigInt(Math.floor(ticketSol * SOL));
        if (lamports <= 0n) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        spendable -= ticketSol;
        buys += 1;
        lastBuySlot = nowSlot;
      }
    }
    return orders.slice(0, maxOrders);
  },
});
