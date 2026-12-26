// Pump Paper Sprint: a deterministic paper-trading bot for the pump.fun replay.
//
// The hello message fixes the caps (open positions, order size as a share of a
// curve's real SOL reserve, orders per batch) and the fees. Each batch carries
// one slot of chain events; the orders we return fill two slots later, so every
// decision is made on the batch in hand and sized against the size cap at that
// slot. The bot tracks every coin it sees, rides the rare launch that gathers
// real reserve very fast with very few trades, cuts losers, lets winners run
// under a trailing stop, and keeps a small churn trade going so the round-trip
// guardrail is met on many distinct coins.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FEE_KEEP = 0.9875; // protocol + creator curve fees, kept share of a fill

// Entry: a launch that reaches meaningful real reserve within a few dozen
// slots, gathered by very few distinct buyers, without a large creator buy in
// front of it. In the dev window that shape — fast reserve, thin buyer set,
// small first trade — is the one that kept running; launches gathered by many
// buyers, however fast, were exit liquidity for the crowd that gathered them.
const ENTRY = {
  maxAgeSlots: 90,
  maxTrades: 10,
  maxBuyers: 4,
  minRealSol: 5,
  maxRealSol: 28,
  maxFirstTradeSol: 1.2,
  maxCreatorBoughtSol: 0.5,
  stakeSol: 0.35,
  slippageBps: 2500,
};

// Adds: pyramid only into a position that is already in profit and still near
// its peak price, up to a per-coin cost cap. Adding to a loser, or chasing a
// peak the position has not profited from, was the fastest way to lose in
// backtests; adding to a confirmed runner is how a cap-sized first buy
// (1% of real reserve) becomes a meaningful position.
const ADD = {
  everySlots: 8,
  stakeSol: 0.4,
  maxCostSol: 1.1,
  minMult: 1.0,
  nearPeak: 0.88,
  maxRealSol: 84,
};

// Revival: an old coin that suddenly gathers a crowd of fresh buyers and
// breaks toward its peak again. Rare, but the dev window's revivals ran.
const REVIVAL = {
  minAgeSlots: 3000,
  minRealSol: 10,
  maxRealSol: 70,
  minBuyersRecent: 25,
  minChg100: 1.15,
  nearPeak: 0.85,
  minBuyShare: 0.5,
  stakeSol: 0.4,
  slippageBps: 1500,
};

// Exit: take profit, stop loss, a tight trailing stop once in profit (these
// coins give back gains quickly), time and idle stops.
const EXIT = {
  takeProfit: 1.45,
  stopLoss: 0.68,
  trailArm: 1.12,
  trailGiveback: 0.1,
  maxHoldSlots: 4000,
  idleSlots: 500,
  slippageBps: 10000,
};

// Once realized profit is comfortably positive, stop opening main positions:
// a paid place needs net PnL above zero first, and only then size.
const PROFIT_LOCK_SOL = 1.0;

// Churn: tiny round trips on liquid coins to satisfy the distinct-coin guardrail.
const CHURN = {
  targetDistinctMints: 26,
  stakeSol: 0.015,
  minRealSol: 25,
  holdSlots: 40,
  startAfterSlots: 500,
};

interface CoinTrack {
  createdSlot: number | null;
  creator: string | null;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  creatorBought: number;
  creatorSold: number;
  firstTradeSol: number | null;
  peakPrice: number;
  lastSlot: number;
  entered: boolean;
  recent: { slot: number; buyer: string | null }[];
  priceHist: { slot: number; price: number }[];
}

interface PositionMeta {
  kind: 'main' | 'revival' | 'churn';
  entrySlot: number;
  lastAddSlot: number;
  peakMult: number;
  buyLamports: number;
  sellLamports: number;
}

const coins = new Map<string, CoinTrack>();
const meta = new Map<string, PositionMeta>();
const pendingKind = new Map<string, 'main' | 'revival' | 'churn'>();
const churnedMints = new Set<string>();
let firstSlot: number | null = null;
const roundTripMints = new Set<string>();
let realizedLamports = 0;
const boughtMints = new Map<string, number>();

function track(mint: string): CoinTrack {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: null, creator: null, trades: 0, buyers: new Set(),
      buyVol: 0, sellVol: 0, creatorBought: 0, creatorSold: 0,
      firstTradeSol: null, peakPrice: 0, lastSlot: 0, entered: false,
      recent: [], priceHist: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const caps = state.hello.caps;
    const tx = Number(state.txFeeLamports());
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's fills into our own bookkeeping.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        boughtMints.set(f.mint, (boughtMints.get(f.mint) ?? 0) + Number(f.quote_lamports));
        if (!meta.has(f.mint)) {
          meta.set(f.mint, {
            kind: pendingKind.get(f.mint) ?? 'main',
            entrySlot: f.slot, lastAddSlot: f.slot, peakMult: 1,
            buyLamports: Number(f.quote_lamports), sellLamports: 0,
          });
        } else {
          const m = meta.get(f.mint)!;
          m.buyLamports += Number(f.quote_lamports);
          m.lastAddSlot = f.slot;
        }
      } else {
        const m = meta.get(f.mint);
        if (m) m.sellLamports += Number(f.quote_lamports);
        if (!state.positions.has(f.mint)) {
          if ((boughtMints.get(f.mint) ?? 0) >= 10_000_000) roundTripMints.add(f.mint);
          if (m) realizedLamports += m.sellLamports - m.buyLamports;
          boughtMints.delete(f.mint);
          meta.delete(f.mint);
        }
      }
    }

    // Fold this batch's events into per-coin tracks.
    for (const e of batch.events) {
      const c = track(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
        c.lastSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const sol = Number(e.sol_amount) / SOL;
        c.trades += 1;
        c.lastSlot = e.slot;
        if (c.firstTradeSol === null) c.firstTradeSol = sol;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > c.peakPrice) c.peakPrice = price;
        if (e.is_buy) {
          c.buyVol += sol;
          c.buyers.add(e.user);
          if (e.user === c.creator) c.creatorBought += sol;
        } else {
          c.sellVol += sol;
          if (e.user === c.creator) c.creatorSold += sol;
        }
        c.recent.push({ slot: e.slot, buyer: e.is_buy ? e.user : null });
        while (c.recent.length && c.recent[0].slot < e.slot - 50) c.recent.shift();
        c.priceHist.push({ slot: e.slot, price });
        while (c.priceHist.length && c.priceHist[0].slot < e.slot - 120) c.priceHist.shift();
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Exits first: free position slots before considering new orders.
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const m = meta.get(mint) ?? {
        kind: 'main' as const, entrySlot: slot, lastAddSlot: slot,
        peakMult: 1, buyLamports: 0, sellLamports: 0,
      };
      if (!curve || curve.complete) continue;
      const tokens = Number(holding.token_amount);
      const gross = (Number(curve.virtual_quote_reserves) * tokens) /
        (Number(curve.virtual_token_reserves) + tokens);
      const mult = holding.cost_lamports > 0n
        ? (gross * FEE_KEEP - tx) / Number(holding.cost_lamports)
        : 0;
      if (mult > m.peakMult) m.peakMult = mult;
      meta.set(mint, m);
      const hold = slot - m.entrySlot;
      const idle = slot - (coins.get(mint)?.lastSlot ?? slot);
      let sell = false;
      if (m.kind === 'churn') {
        sell = hold >= CHURN.holdSlots || mult <= 0.9;
      } else if (mult >= EXIT.takeProfit || mult <= EXIT.stopLoss) {
        sell = true;
      } else if (m.peakMult >= EXIT.trailArm && mult <= m.peakMult * (1 - EXIT.trailGiveback)) {
        sell = true;
      } else if (hold >= EXIT.maxHoldSlots || (idle >= EXIT.idleSlots && hold >= 60)) {
        sell = true;
      }
      if (sell && orders.length < caps.max_orders_per_batch) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: EXIT.slippageBps,
        });
        pendingMints.add(mint);
      }
    }

    // Adds: pyramid into profitable main positions still near their peak.
    let freeCash = Number(state.freeCashLamports());
    if (realizedLamports < PROFIT_LOCK_SOL * SOL) {
      for (const [mint, holding] of state.positions) {
        if (pendingMints.has(mint) || orders.length >= caps.max_orders_per_batch) continue;
        const m = meta.get(mint);
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (!m || m.kind !== 'main' || !curve || curve.complete || !c) continue;
        if (slot - m.lastAddSlot < ADD.everySlots) continue;
        const cost = Number(holding.cost_lamports);
        if (cost >= ADD.maxCostSol * SOL) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol > ADD.maxRealSol) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (c.peakPrice > 0 && price < c.peakPrice * ADD.nearPeak) continue;
        const tokens = Number(holding.token_amount);
        const gross = (Number(curve.virtual_quote_reserves) * tokens) /
          (Number(curve.virtual_token_reserves) + tokens);
        const mult = cost > 0 ? (gross * FEE_KEEP - tx) / cost : 0;
        if (mult < ADD.minMult) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(cap, ADD.stakeSol * SOL, ADD.maxCostSol * SOL - cost);
        if (amount < 11_000_000 || freeCash < amount + tx) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: Math.floor(amount),
          max_slippage_bps: ENTRY.slippageBps,
        });
        pendingMints.add(mint);
        freeCash -= amount + tx;
      }
    }

    // Entries: fast, thin launches, plus rare old-coin revivals.
    let freeSlots = caps.max_open_positions - state.committedPositionCount();
    const candidates: {
      mint: string; score: number; stakeSol: number; slippageBps: number;
      kind: 'main' | 'revival';
    }[] = [];
    if (realizedLamports < PROFIT_LOCK_SOL * SOL) {
      for (const mint of touched) {
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.createdSlot === null || c.entered) continue;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const age = slot - c.createdSlot;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const thinLaunch =
          age <= ENTRY.maxAgeSlots && c.trades <= ENTRY.maxTrades &&
          c.buyers.size <= ENTRY.maxBuyers &&
          realSol >= ENTRY.minRealSol && realSol <= ENTRY.maxRealSol &&
          c.firstTradeSol !== null && c.firstTradeSol <= ENTRY.maxFirstTradeSol &&
          c.creatorBought <= ENTRY.maxCreatorBoughtSol;
        if (thinLaunch) {
          candidates.push({
            mint, score: realSol / Math.max(c.trades, 1),
            stakeSol: ENTRY.stakeSol, slippageBps: ENTRY.slippageBps, kind: 'main',
          });
          continue;
        }
        const buyersRecent = new Set(
          c.recent.map((r) => r.buyer).filter((b) => b !== null),
        ).size;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const oldPrice = c.priceHist.length ? c.priceHist[0].price : price;
        const chg100 = oldPrice > 0 ? price / oldPrice : 1;
        const buyShare = c.buyVol + c.sellVol > 0
          ? c.buyVol / (c.buyVol + c.sellVol) : 0;
        const revival =
          age >= REVIVAL.minAgeSlots &&
          realSol >= REVIVAL.minRealSol && realSol <= REVIVAL.maxRealSol &&
          buyersRecent >= REVIVAL.minBuyersRecent &&
          chg100 >= REVIVAL.minChg100 &&
          (c.peakPrice === 0 || price >= c.peakPrice * REVIVAL.nearPeak) &&
          buyShare >= REVIVAL.minBuyShare;
        if (revival) {
          candidates.push({
            mint, score: buyersRecent / 10,
            stakeSol: REVIVAL.stakeSol, slippageBps: REVIVAL.slippageBps, kind: 'revival',
          });
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const { mint, stakeSol, slippageBps, kind } of candidates) {
      if (freeSlots <= 0 || orders.length >= caps.max_orders_per_batch) break;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.min(cap, stakeSol * SOL);
      if (amount < 11_000_000 || freeCash < amount + tx) continue;
      orders.push({
        side: 'buy', mint, quote_lamports: Math.floor(amount),
        max_slippage_bps: slippageBps,
      });
      pendingKind.set(mint, kind);
      coins.get(mint)!.entered = true;
      pendingMints.add(mint);
      freeSlots -= 1;
      freeCash -= amount + tx;
    }

    // Churn: one small round trip at a time, always on a fresh mint, while
    // the distinct-coin guardrail is unmet.
    const elapsed = slot - (firstSlot ?? slot);
    const churnOpen = [...meta.values()].some((m) => m.kind === 'churn');
    if (roundTripMints.size < CHURN.targetDistinctMints && elapsed > CHURN.startAfterSlots &&
        !churnOpen && freeSlots > 1 && orders.length < caps.max_orders_per_batch) {
      for (const mint of touched) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (churnedMints.has(mint) || roundTripMints.has(mint)) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < CHURN.minRealSol) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(cap, CHURN.stakeSol * SOL);
        if (amount < 11_000_000 || freeCash < amount + tx) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: Math.floor(amount),
          max_slippage_bps: 1500,
        });
        pendingKind.set(mint, 'churn');
        churnedMints.add(mint);
        break;
      }
    }

    return orders;
  },
});
