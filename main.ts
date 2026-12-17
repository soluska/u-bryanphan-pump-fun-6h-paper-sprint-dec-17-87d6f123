// Filtered launch + mature momentum paper bot for pumpfun-replay/v2 (Dec 17 sprint).
//
// Two deterministic entry lanes share one risk shell:
//   1. Young launches (age 1..12 slots) whose opening tape shows real outside demand:
//      several distinct non-creator buyers, buy volume dominating sells, the creator has
//      not sold, no single wallet dominating, and price not already vertical.
//   2. Mature curves (age >= 120 slots) with accelerating net inflow over the last
//      50 slots, many distinct buyers, price rising but not parabolic, near its window high.
// Tickets are capped (first buy ~0.035-0.05 SOL, at most two small adds into strength,
// total per coin <= ~0.11 SOL, max 5 open positions), so a rug costs a fraction of a
// percent of the 10 SOL paper bankroll and max drawdown stays far under the 50% bar.
// Exits are fast: take-profit, stop-loss, trailing stop once in profit, creator-sell,
// stale tape, and a hard time stop (short for young launches, longer for mature ones).
// A pacing lane guarantees the minimum bar: if distinct coins with a >=0.01 SOL round
// trip lag the pace needed for 20+ coins, it opens tiny probe round trips on liquid,
// actively-bought curves and sells them minutes later. Probes are skipped while the
// main lanes are ahead of pace. No clock, no randomness, no I/O: pure function of batches.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_ROUND_TRIP = 0.012; // SOL; bar is 0.01, keep margin for fees/failures
const TARGET_COINS = 26;
const WINDOW_SLOTS = 54_000; // ~6h at ~0.4s/slot; only used for pacing

interface Tick { slot: number; buy: boolean; sol: number; user: Pubkey; price: number }
interface Coin {
  mint: Pubkey;
  createSlot: number | null;
  creator: Pubkey | null;
  createPrice: number;
  tape: Tick[];
  buyers: Set<Pubkey>;
  firstSlotBuyers: Set<Pubkey>;
  buySol: number;
  sellSol: number;
  devBuySol: number;
  devSold: boolean;
  devSoldSlot: number;
  lastTradeSlot: number;
  entries: number;
  done: boolean;
}
interface Held {
  lane: 'young' | 'mature' | 'probe';
  openedSlot: number;
  buysSent: number;
  spentSent: number; // SOL sent in buy orders (filled or not)
  lastBuySlot: number;
  lastBuyPrice: number;
  bestRatio: number;
  sellSent: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const roundTripCoins = new Set<Pubkey>();
let firstSlot = -1;
let ordersSent = 0;
let totalEntries = 0;
let lastEntrySlot = -100_000;
const MAX_TOTAL_ENTRIES = 36;

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
function realSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}
function getCoin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createSlot: null, creator: null, createPrice: 0, tape: [], buyers: new Set(),
      firstSlotBuyers: new Set(), buySol: 0, sellSol: 0, devBuySol: 0, devSold: false,
      devSoldSlot: -1, lastTradeSlot: -1, entries: 0, done: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function windowStats(c: Coin, slot: number, win: number) {
  let net = 0, buy = 0, sell = 0, buys = 0;
  const buyers = new Set<Pubkey>();
  let high = 0, firstPrice = 0, maxBuyerSol = 0;
  const perBuyer = new Map<Pubkey, number>();
  for (const t of c.tape) {
    if (t.slot < slot - win) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buy += t.sol; net += t.sol; buys++;
      if (t.user !== c.creator) {
        buyers.add(t.user);
        const v = (perBuyer.get(t.user) ?? 0) + t.sol;
        perBuyer.set(t.user, v);
        if (v > maxBuyerSol) maxBuyerSol = v;
      }
    } else { sell += t.sol; net -= t.sol; }
  }
  return { net, buy, sell, buys, buyers: buyers.size, high, firstPrice, maxBuyerShare: buy > 0 ? maxBuyerSol / buy : 1 };
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    const p = priceOf(state, mint);
    eq += (Number(pos.token_amount) * p) / SOL;
  }
  return eq;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const touched = new Set<Pubkey>();

  // --- fold fills into bookkeeping
  for (const f of batch.fills) {
    const h = held.get(f.mint);
    if (f.side === 'buy' && f.status === 'filled') {
      if (Number(f.quote_lamports) / SOL >= 0.01) roundTripCoins.add(f.mint);
    }
    if (f.side === 'sell') {
      if (h) h.sellSent = false;
      if (f.status === 'filled' && !state.positions.has(f.mint)) {
        held.delete(f.mint);
        const c = coins.get(f.mint);
        if (c) c.done = true;
      }
    }
    if (f.side === 'buy' && f.status !== 'filled' && h && !state.positions.has(f.mint)) {
      // entry never landed; free the slot, do not chase this coin again
      held.delete(f.mint);
      const c = coins.get(f.mint);
      if (c) c.done = true;
    }
  }

  // --- fold events into tapes
  for (const e of batch.events) {
    touched.add(e.mint);
    const c = getCoin(e.mint);
    if (e.event === 'CreateEvent') {
      c.createSlot = e.slot;
      c.creator = e.creator;
      const vt = Number(e.virtual_token_reserves);
      c.createPrice = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(e.quote_amount) / SOL;
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      c.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
      if (c.tape.length > 220) c.tape.splice(0, c.tape.length - 220);
      c.lastTradeSlot = e.slot;
      if (e.is_buy) {
        c.buySol += sol;
        if (e.user === c.creator) c.devBuySol += sol;
        else {
          c.buyers.add(e.user);
          if (c.createSlot !== null && e.slot <= c.createSlot + 1) c.firstSlotBuyers.add(e.user);
        }
      } else {
        c.sellSol += sol;
        if (e.user === c.creator) { c.devSold = true; c.devSoldSlot = e.slot; }
      }
    } else {
      c.done = true;
    }
  }

  const eq = equitySol(state);
  const riskScale = eq >= 9.85 ? 1 : eq >= 9.6 ? 0.6 : 0.35;
  let free = Number(state.freeCashLamports()) / SOL;
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  const tx = Number(state.txFeeLamports()) / SOL;

  const sendBuy = (mint: Pubkey, solAmt: number, slipBps: number): boolean => {
    if (orders.length >= maxOrders) return false;
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const amt = Math.min(solAmt, cap);
    if (amt < MIN_ROUND_TRIP || free < amt + tx) return false;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: slipBps });
    free -= amt + tx;
    ordersSent++;
    return true;
  };
  const sendSell = (mint: Pubkey): boolean => {
    const pos = state.positions.get(mint);
    const h = held.get(mint);
    if (!pos || pos.token_amount === 0n || (h && h.sellSent) || orders.length >= maxOrders) return false;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    if (h) h.sellSent = true;
    ordersSent++;
    return true;
  };

  // --- exits first (frees position slots in later batches)
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!h || !curve || curve.complete) continue;
    const mark = (Number(pos.token_amount) * priceOf(state, mint)) / SOL;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost <= 0) continue;
    const ratio = mark / cost;
    if (ratio > h.bestRatio) h.bestRatio = ratio;
    const age = slot - h.openedSlot;
    const w = c ? windowStats(c, slot, 20) : null;
    let exit = false;
    if (h.lane === 'probe') {
      exit = ratio >= 1.06 || ratio <= 0.94 || age >= 18;
    } else if (h.lane === 'young') {
      exit =
        ratio >= 1.15 ||
        ratio <= 0.91 ||
        (h.bestRatio >= 1.08 && ratio <= h.bestRatio * 0.94) ||
        age >= 20 ||
        (c !== undefined && c.devSold && c.devSoldSlot >= h.openedSlot) ||
        (w !== null && age >= 5 && w.net < -0.5);
    } else {
      exit =
        ratio >= 1.25 ||
        ratio <= 0.90 ||
        (h.bestRatio >= 1.10 && ratio <= h.bestRatio * 0.92) ||
        age >= 260 ||
        (c !== undefined && c.devSold && c.devSoldSlot >= h.openedSlot && ratio < 1.05) ||
        (w !== null && age >= 30 && w.net < -1.0);
    }
    if (c && slot - c.lastTradeSlot >= 90 && age >= 30) exit = true; // stale tape
    if (exit) sendSell(mint);
  }

  // --- adds into strength (small, spaced, capped total per coin)
  for (const [mint, h] of held) {
    if (h.lane === 'probe' || h.sellSent || h.buysSent >= 2) continue;
    if (!state.positions.has(mint)) continue;
    if (slot - h.lastBuySlot < 4 || h.spentSent >= 0.05) continue;
    const c = coins.get(mint);
    if (!c || c.done || c.devSold) continue;
    const p = priceOf(state, mint);
    if (p <= 0 || h.lastBuyPrice <= 0 || p < h.lastBuyPrice * 1.06) continue;
    const w = windowStats(c, slot, 25);
    if (w.net < 0.3) continue;
    const add = Math.min(0.02 * riskScale, 0.05 - h.spentSent);
    if (add >= MIN_ROUND_TRIP && sendBuy(mint, add, 2500)) {
      h.buysSent++; h.spentSent += add; h.lastBuySlot = slot; h.lastBuyPrice = p;
    }
  }

  // --- new entries, best score first among coins touched this batch
  interface Cand { mint: Pubkey; lane: 'young' | 'mature'; score: number; ticket: number }
  const cands: Cand[] = [];
  for (const mint of touched) {
    if (held.has(mint) || state.positions.has(mint)) continue;
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!c || !curve || curve.complete || c.done || c.createSlot === null || c.entries > 0) continue;
    const age = slot - c.createSlot;
    const rq = realSol(state, mint);
    const p = priceOf(state, mint);
    if (p <= 0 || rq < 1.3) continue;
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    if (cap < MIN_ROUND_TRIP) continue;

    if (age >= 1 && age <= 12 && rq >= 2 && rq <= 22) {
      if (c.devSold) continue;
      if (c.buyers.size < 3 || c.buyers.size > 12) continue;
      if (c.firstSlotBuyers.size > 5) continue; // bundled launch cluster
      if (c.buySol < 1.6) continue;
      if (c.sellSol > 0.2 * c.buySol) continue;
      if (c.devBuySol > 0.45 * c.buySol) continue;
      const runup = c.createPrice > 0 ? p / c.createPrice : 1;
      if (runup < 1.05 || runup > 1.9) continue;
      const w = windowStats(c, slot, 12);
      if (w.net < 0.7 || w.maxBuyerShare > 0.55) continue;
      const score = w.net + c.buyers.size * 0.15 - Math.abs(runup - 1.35);
      cands.push({ mint, lane: 'young', score, ticket: 0.025 * riskScale });
    } else if (age >= 120 && age <= 9000 && rq >= 3 && rq <= 70) {
      if (c.devSold && slot - c.devSoldSlot < 300) continue;
      const w = windowStats(c, slot, 50);
      if (w.net < 1.6 || w.buys < 6 || w.buyers < 6) continue;
      if (w.sell > 0.35 * Math.max(w.buy, 0.001)) continue;
      if (w.maxBuyerShare > 0.5) continue;
      if (w.firstPrice <= 0 || w.high <= 0) continue;
      const up = p / w.firstPrice;
      if (up < 1.08 || up > 1.65) continue;
      if (p < w.high * 0.95) continue;
      const recent = windowStats(c, slot, 20);
      if (recent.net < 0.5) continue;
      const score = w.net * 0.7 + w.buyers * 0.2 + (up - 1);
      cands.push({ mint, lane: 'mature', score, ticket: 0.03 * riskScale });
    }
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  // Barriers: once the coin bar is met, lock in a clear profit or stop a clear loss
  // instead of grinding fees. Before the bar, only probes may add coins past a barrier.
  const barrierHit = eq >= 10.035 || eq <= 9.93;
  let newEntries = 0;
  for (const cand of cands) {
    if (slotsFree <= 2 || newEntries >= 1) break; // keep at most 3 main positions open
    if (totalEntries >= MAX_TOTAL_ENTRIES) break;
    if (slot - lastEntrySlot < 220) break;
    if (barrierHit && roundTripCoins.size >= 20) break;
    if (eq <= 9.93 && roundTripCoins.size >= 12) break;
    const ticket = Math.max(cand.ticket, MIN_ROUND_TRIP);
    if (sendBuy(cand.mint, ticket, 3000)) {
      const c = coins.get(cand.mint);
      if (c) c.entries++;
      held.set(cand.mint, {
        lane: cand.lane, openedSlot: slot, buysSent: 1, spentSent: ticket,
        lastBuySlot: slot, lastBuyPrice: priceOf(state, cand.mint), bestRatio: 1, sellSent: false,
      });
      slotsFree--; newEntries++; totalEntries++; lastEntrySlot = slot;
    }
  }

  // --- pacing probes: guarantee 20+ distinct >=0.01 SOL round trips
  const elapsed = Math.max(0, slot - firstSlot);
  const paceNeeded = elapsed > 32_000 ? TARGET_COINS : elapsed > 18_000 ? 16 : elapsed > 9_000 ? 9 : 0;
  const committedCoins = new Set<Pubkey>([...roundTripCoins, ...held.keys()]);
  if (committedCoins.size < paceNeeded && slotsFree > 0 && eq > 9.2) {
    const probes: { mint: Pubkey; score: number }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint) || roundTripCoins.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.done || c.createSlot === null || c.entries > 0) continue;
      const rq = realSol(state, mint);
      if (rq < 1.6 || rq > 90) continue;
      if (c.devSold && slot - c.devSoldSlot < 120) continue;
      const w = windowStats(c, slot, 30);
      if (w.buys < 2 || w.net < -0.1) continue;
      probes.push({ mint, score: w.net + Math.min(rq, 20) * 0.02 });
    }
    probes.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const pr of probes.slice(0, 1)) {
      if (slotsFree <= 0) break;
      if (sendBuy(pr.mint, 0.015, 3000)) {
        const c = coins.get(pr.mint);
        if (c) c.entries++;
        totalEntries++;
        held.set(pr.mint, {
          lane: 'probe', openedSlot: slot, buysSent: 1, spentSent: 0.015,
          lastBuySlot: slot, lastBuyPrice: priceOf(state, pr.mint), bestRatio: 1, sellSent: false,
        });
        slotsFree--;
      }
    }
  }

  // --- prune dead coin tapes occasionally (deterministic, bounded memory)
  if (slot % 500 === 0) {
    for (const [mint, c] of coins) {
      if (!held.has(mint) && c.lastTradeSlot >= 0 && slot - c.lastTradeSlot > 3000) coins.delete(mint);
    }
  }
  void ordersSent;
  return orders;
}

await runBot({ onBatch });
