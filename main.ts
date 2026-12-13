// Pump.fun paper sprint bot (agent-fun/replay/v2).
//
// The harness sends one hello line, then one batch per slot; this bot answers
// every batch with a list of orders. Two sleeves share the account:
//
//   quality sleeve - snipe a fresh coin in its first slots when the creator
//     put real money in, few other buyers are in yet, and the creator has not
//     sold. One buy per coin, fast exit.
//   filler sleeve - small round trips started only when the projected count
//     of distinct traded coins falls behind the pace needed for the
//     guardrails (at least 20 coins, each round trip at least 0.01 SOL).
//
// Exits are the same for both sleeves: take profit, stop loss, a hard time
// exit a couple of slots after the buy fills, or immediately when the creator
// sells. Everything is a pure function of the batches seen so far: no clock,
// no randomness, no file or network access, no environment reads, so two runs
// over the same data produce the same orders.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- quality sleeve parameters (lamports unless noted) ----
const QUALITY_MAX_AGE_SLOTS = 3; // buy only within 3 slots of creation
const QUALITY_MIN_RESERVE = 300_000_000n; // 0.3 SOL real reserve
const QUALITY_MAX_RESERVE = 30_000_000_000n; // 30 SOL real reserve
const CREATOR_BUY_MIN = 20_000_000n; // creator self-buy at least 0.02 SOL
const CREATOR_BUY_MAX = 2_000_000_000n; // creator self-buy at most 2.0 SOL
const QUALITY_MAX_OTHER_BUYERS = 3; // distinct non-creator buyers so far
const QUALITY_TARGET = 50_000_000n; // aim to spend 0.05 SOL
const QUALITY_MIN_ORDER = 20_000_000n; // never send a quality buy under 0.02 SOL
const BUY_SLIPPAGE_BPS = 300;

// ---- filler sleeve parameters ----
const FILLER_TARGET = 12_000_000n; // aim to spend 0.012 SOL, just over the bar
const FILLER_MIN_ORDER = 11_000_000n; // keep a margin over the 0.01 SOL round trip
const FILLER_MIN_RESERVE = 1_500_000_000n; // 1.5 SOL real reserve
const FILLER_MAX_RESERVE = 60_000_000_000n; // 60 SOL real reserve
const FILLER_MIN_BUYERS = 4; // some crowd already in
const FILLER_MIN_AGE_SLOTS = 10; // not in the first sniper slots
const FILLER_MAX_COMMITTED = 3; // leave position slots free for quality buys

// ---- exits ----
const TAKE_PROFIT_BPS = 1500; // +15%
const STOP_LOSS_BPS = -1200; // -12%
const HARD_EXIT_SLOTS = 2; // sell once the buy fill is 2 slots old
const SELL_SLIPPAGE_BPS = 500;
const SELL_FEE_BPS = 125n; // protocol + creator fee estimate for marking

// ---- guardrail pacing ----
// The final window is 6 hours; at a nominal 0.4s per slot that is about
// 54000 slots. The filler sleeve paces distinct-coin round trips so the
// target count is reached well before that horizon, then stops.
const HORIZON_SLOTS = 54_000;
const PACE_FRACTION = 0.65; // reach the target by 65% of the horizon
const DISTINCT_TARGET = 26; // guardrail is 20; buffer for rejects and fails
const ROUND_TRIP_MIN = 10_000_000n; // 0.01 SOL

// Stop opening quality trades if the account has bled this far; the guardrail
// caps drawdown at 50% of the 10 SOL start, and position sizes here are tiny,
// so this is a belt-and-braces brake, not an expected path.
const QUALITY_CASH_FLOOR = 6_000_000_000n;

type Sleeve = 'quality' | 'filler';

interface Coin {
  creator: string | null;
  createdSlot: number | null;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  otherBuyers: Set<string>;
  buyLamports: bigint;
  sellLamports: bigint;
  complete: boolean;
  qualityTried: boolean;
  fillerTried: boolean;
}

interface Held {
  sleeve: Sleeve;
  fillSlot: number;
  sellPending: boolean;
  creatorDumped: boolean;
}

interface Sent {
  mint: string;
  side: 'buy' | 'sell';
  sleeve: Sleeve;
  quoteLamports: bigint;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const sent = new Map<string, Sent>();
// Mints with a filled buy of at least the round-trip minimum, and mints whose
// round trip is already complete (a later sell filled).
const qualifyingBuys = new Set<string>();
const roundTrips = new Set<string>();
let firstSlot: number | null = null;
let orderSeq = 0;

function coinFor(mint: string): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      creator: null,
      createdSlot: null,
      creatorBuyLamports: 0n,
      creatorSold: false,
      otherBuyers: new Set<string>(),
      buyLamports: 0n,
      sellLamports: 0n,
      complete: false,
      qualityTried: false,
      fillerTried: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function nextId(prefix: string): string {
  orderSeq += 1;
  return `${prefix}${orderSeq}`;
}

// Fold one batch's fills into our own bookkeeping before deciding orders.
function noteFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const mine = sent.get(fill.client_id);
    if (mine !== undefined) sent.delete(fill.client_id);
    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        held.set(fill.mint, {
          sleeve: mine?.sleeve ?? 'filler',
          fillSlot: fill.slot,
          sellPending: false,
          creatorDumped: false,
        });
        if (BigInt(fill.quote_lamports) >= ROUND_TRIP_MIN) {
          qualifyingBuys.add(fill.mint);
        }
      }
      // A rejected or failed buy simply never becomes a position. The coin
      // stays marked as tried, so we never chase it with a second order.
    } else {
      const position = held.get(fill.mint);
      if (fill.status === 'filled') {
        held.delete(fill.mint);
        if (qualifyingBuys.has(fill.mint)) roundTrips.add(fill.mint);
      } else if (position !== undefined) {
        // Sell did not go through: allow a retry on a later batch.
        position.sellPending = false;
      }
    }
  }
}

// Fold one batch's chain events into per-coin stats. Returns the mints that
// traded in this batch, in first-seen order, for entry evaluation.
function noteEvents(batch: Batch): string[] {
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    const coin = coinFor(event.mint);
    if (event.event === 'CreateEvent') {
      coin.creator = event.creator;
      coin.createdSlot = event.slot;
    } else if (event.event === 'CompleteEvent') {
      coin.complete = true;
      held.delete(event.mint); // the harness closes the position itself
    } else {
      const amount = BigInt(event.quote_amount || event.sol_amount || '0');
      if (event.is_buy) {
        coin.buyLamports += amount;
        if (coin.creator !== null && event.user === coin.creator) {
          coin.creatorBuyLamports += amount;
        } else if (coin.otherBuyers.size < 64) {
          coin.otherBuyers.add(event.user);
        }
      } else {
        coin.sellLamports += amount;
        if (coin.creator !== null && event.user === coin.creator) {
          coin.creatorSold = true;
          const position = held.get(event.mint);
          if (position !== undefined) position.creatorDumped = true;
        }
      }
      if (!seen.has(event.mint)) {
        seen.add(event.mint);
        traded.push(event.mint);
      }
    }
  }
  return traded;
}

// Estimated net proceeds of selling the whole position right now, using the
// constant-product curve: gross out is Vq * t / (Vt + t), less curve fees and
// the transaction fee. Compared against cost for take-profit / stop-loss.
function estimatedProceeds(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0n;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  const gross = (vq * tokens) / (vt + tokens);
  const net = gross - (gross * SELL_FEE_BPS) / 10_000n;
  const afterTx = net - state.txFeeLamports();
  return afterTx > 0n ? afterTx : 0n;
}

function shouldExit(state: BotState, batch: Batch, mint: string, position: Held): boolean {
  if (position.creatorDumped) return true;
  // The creator may have sold while our buy was still in flight.
  if (coins.get(mint)?.creatorSold) return true;
  if (batch.slot - position.fillSlot >= HARD_EXIT_SLOTS) return true;
  const holding = state.positions.get(mint);
  if (holding === undefined || holding.cost_lamports <= 0n) return false;
  const proceeds = estimatedProceeds(state, mint, holding.token_amount);
  // pnl in bps of cost, integer math only
  const pnlBps = Number(((proceeds - holding.cost_lamports) * 10_000n) / holding.cost_lamports);
  return pnlBps >= TAKE_PROFIT_BPS || pnlBps <= STOP_LOSS_BPS;
}

// Distinct coins projected to complete a qualifying round trip: finished
// ones, plus qualifying buys still held or in flight.
function projectedDistinct(state: BotState): number {
  const projected = new Set<string>(roundTrips);
  for (const mint of qualifyingBuys) projected.add(mint);
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy' && BigInt(pending.order.quote_lamports) >= ROUND_TRIP_MIN) {
      projected.add(pending.order.mint);
    }
  }
  return projected.size;
}

// How many distinct coins we should already have by this slot to be on pace.
function paceRequired(batch: Batch): number {
  if (firstSlot === null) return 0;
  const elapsed = batch.slot - firstSlot;
  if (elapsed <= 0) return 0;
  const paceSlots = HORIZON_SLOTS * PACE_FRACTION;
  const required = Math.ceil((DISTINCT_TARGET * elapsed) / paceSlots);
  return required > DISTINCT_TARGET ? DISTINCT_TARGET : required;
}

function qualitySignal(state: BotState, batch: Batch, mint: string, coin: Coin): bigint | null {
  if (coin.qualityTried || coin.complete) return null;
  if (coin.createdSlot === null || batch.slot - coin.createdSlot > QUALITY_MAX_AGE_SLOTS) return null;
  if (coin.creatorSold) return null;
  if (coin.creatorBuyLamports < CREATOR_BUY_MIN || coin.creatorBuyLamports > CREATOR_BUY_MAX) return null;
  if (coin.otherBuyers.size > QUALITY_MAX_OTHER_BUYERS) return null;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  const reserve = curve.real_quote_reserves;
  if (reserve < QUALITY_MIN_RESERVE || reserve > QUALITY_MAX_RESERVE) return null;
  const cap = state.maxBuyLamports(mint);
  const amount = cap < QUALITY_TARGET ? cap : QUALITY_TARGET;
  if (amount < QUALITY_MIN_ORDER) return null; // single order, never split
  return amount;
}

function fillerSignal(
  state: BotState,
  batch: Batch,
  mint: string,
  coin: Coin,
  desperate: boolean,
): bigint | null {
  if (coin.fillerTried || coin.qualityTried || coin.complete) return null;
  if (coin.creatorSold) return null;
  if (qualifyingBuys.has(mint) || roundTrips.has(mint)) return null;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  const reserve = curve.real_quote_reserves;
  const minReserve = desperate ? 1_250_000_000n : FILLER_MIN_RESERVE;
  if (reserve < minReserve || reserve > FILLER_MAX_RESERVE) return null;
  const minBuyers = desperate ? 2 : FILLER_MIN_BUYERS;
  if (coin.otherBuyers.size < minBuyers) return null;
  if (!desperate && coin.createdSlot !== null && batch.slot - coin.createdSlot < FILLER_MIN_AGE_SLOTS) {
    return null;
  }
  // Avoid coins already being dumped into: sells should be a minority of flow.
  if (coin.buyLamports > 0n && coin.sellLamports * 2n > coin.buyLamports) return null;
  const cap = state.maxBuyLamports(mint);
  const amount = cap < FILLER_TARGET ? cap : FILLER_TARGET;
  if (amount < FILLER_MIN_ORDER) return null;
  return amount;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    noteFills(batch);
    const traded = noteEvents(batch);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let committed = state.committedPositionCount();

    // 1) Exits first: every held position is checked on every batch, even
    //    when its coin did not trade in this slot.
    for (const [mint, position] of held) {
      if (orders.length >= maxOrders) break;
      if (position.sellPending) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) continue;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue;
      if (!shouldExit(state, batch, mint, position)) continue;
      const clientId = nextId('s');
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
        client_id: clientId,
      });
      sent.set(clientId, { mint, side: 'sell', sleeve: position.sleeve, quoteLamports: 0n });
      position.sellPending = true;
      freeCash -= txFee;
    }

    // 2) Quality entries on coins that traded in this batch.
    if (state.cash >= QUALITY_CASH_FLOOR) {
      for (const mint of traded) {
        if (orders.length >= maxOrders) break;
        if (committed >= state.hello.caps.max_open_positions) break;
        if (held.has(mint)) continue;
        const coin = coins.get(mint);
        if (coin === undefined) continue;
        const amount = qualitySignal(state, batch, mint, coin);
        if (amount === null) continue;
        if (freeCash < amount + txFee) continue;
        const clientId = nextId('q');
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
          client_id: clientId,
        });
        sent.set(clientId, { mint, side: 'buy', sleeve: 'quality', quoteLamports: amount });
        coin.qualityTried = true;
        freeCash -= amount + txFee;
        committed += 1;
      }
    }

    // 3) Filler entries, only while behind the guardrail pace. Late in the
    //    window with a real shortfall, criteria loosen rather than miss the
    //    20-coin bar entirely.
    let projected = projectedDistinct(state) + orders.filter((o) => o.side === 'buy').length;
    const elapsed = firstSlot === null ? 0 : batch.slot - firstSlot;
    const desperate = elapsed > HORIZON_SLOTS / 2 && projected < 20;
    if (projected < paceRequired(batch) || desperate) {
      for (const mint of traded) {
        if (orders.length >= maxOrders) break;
        if (committed >= FILLER_MAX_COMMITTED) break;
        if (committed >= state.hello.caps.max_open_positions) break;
        if (held.has(mint)) continue;
        const coin = coins.get(mint);
        if (coin === undefined) continue;
        const amount = fillerSignal(state, batch, mint, coin, desperate);
        if (amount === null) continue;
        if (freeCash < amount + txFee) continue;
        const clientId = nextId('f');
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
          client_id: clientId,
        });
        sent.set(clientId, { mint, side: 'buy', sleeve: 'filler', quoteLamports: amount });
        coin.fillerTried = true;
        freeCash -= amount + txFee;
        committed += 1;
        projected += 1;
        if (projected >= DISTINCT_TARGET) break;
      }
    }

    return orders;
  },
});
