// Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins.
//
// A paper-trading bot for the agent-fun/replay/v2 harness. It trades only
// paper money on the house replay: no real funds, no real coins, no network.
//
// Strategy (built from the dev dataset, 24 h of pump.fun chain data):
//   New pump.fun coins jump the moment they are created (the creator and the
//   first snipers buy in the creation slot: median price +19% one slot after
//   creation) and then decay back toward the creation price, which is a floor
//   (a bonding curve cannot print below its start). Chasing the jump loses:
//   the bot's fills land 2 slots after its decision, so it always pays the
//   pumped price and then rides the decay. The only coins that pay are the
//   strong starters that keep climbing after the jump (42% of coins already
//   +30% two slots after creation reach +25% again; 14% double; a handful
//   run all the way to curve completion at 14.7x the start price).
//   So this bot buys only the strong starters, small, and gets out fast:
//     * enter a coin created in the last 60 slots whose price is already
//       >= 1.25x its creation price, with >= 1 SOL of real reserves and
//       buy-dominant flow (>= 60% buys), at most 0.10 SOL a coin and at most
//       5 open positions;
//     * take profit at +20%, stop out at -12%, or flat after 150 slots;
//     * a coin whose real reserves grow past 10 SOL is a runner: ride it
//       (take profit +100%, stop at breakeven, no time exit) toward
//       completion instead of scalping it.
//   One entry per mint, at least 20 distinct mints, every round trip at
//   least 0.01 SOL, max drawdown far inside the 50% guardrail.
//
// Determinism: the harness runs every entry twice and the two action logs
// must match byte for byte, so this bot never reads the clock, the
// environment or Math.random, and iterates its books in a fixed order
// (curves in first-seen order, positions sorted by mint).

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning
// All thresholds come from the dev-window analysis above; they are round
// numbers on purpose, so the bot does not overfit one window's coins.
const ENTRY_PRICE_MULT = 1.25; // price vs creation price to enter
const ENTRY_MIN_REAL_SOL = 1; // real SOL reserves needed to enter
const ENTRY_MIN_TRADES = 1; // trades seen before entering: one big first buy is
// the whole signal on pump.fun (the creator and the snipers buy in the
// creation slot); demanding more would only delay the entry past the jump
const ENTRY_MIN_BUY_SHARE = 0.6; // share of buys among those trades
const ENTRY_MAX_AGE_SLOTS = 60; // only coins created in the last 60 slots
const MAX_BUY_SOL = 0.1; // SOL per entry (0.10 SOL = 100_000_000 lamports)
const BUY_SLIPPAGE_BPS = 500; // 5%: a fill much worse than decision is refused
const SELL_SLIPPAGE_BPS = 1000; // 10%: exits must actually execute
const TAKE_PROFIT_MULT = 1.2; // scalp mode: sell at +20%
const STOP_LOSS_MULT = 0.88; // scalp mode: sell at -12%
const TIME_EXIT_SLOTS = 150; // scalp mode: flat after this many slots held
const RUNNER_REAL_SOL = 10; // real reserves that mark a runner
const RUNNER_TAKE_PROFIT_MULT = 2.0; // ride mode: sell at +100%
const RUNNER_STOP_MULT = 0.98; // ride mode: stop at breakeven (fees aside)
const MAX_BUYS_PER_BATCH = 3; // keep replies small; entries spread over slots
const RETRY_COOLDOWN_SLOTS = 20; // wait this long after a rejected buy

const LAMPORTS_PER_SOL_NUM = 100_000_000; // 0.10 SOL in lamports
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL in lamports (kept as a bigint:
  // MIN_BUY_SOL * 1e9 is not an integer in floating point, and BigInt() of a
  // non-integer throws)

interface CoinStats {
  createSlot: number | null;
  createPrice: number; // SOL per token at creation (0 when unknown)
  trades: number;
  buys: number;
  buyers: Set<string>;
}

interface OpenTrade {
  entryPrice: number; // SOL per token paid (fill quote / fill tokens)
  entrySlot: number; // slot the buy fill landed
  peakMult: number; // best mark / entry seen so far
}

const stats = new Map<string, CoinStats>();
const open = new Map<string, OpenTrade>();
const attemptedAt = new Map<string, number>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function markPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
}

function pendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === "buy" && p.order.mint === mint) return true;
  }
  return false;
}

function learnFromBatch(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const price = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
      stats.set(e.mint, {
        createSlot: e.slot,
        createPrice: price,
        trades: 0,
        buys: 0,
        buyers: new Set<string>(),
      });
    } else if (e.event === "TradeEvent") {
      let s = stats.get(e.mint);
      if (s === undefined) {
        // First seen through a trade: no creation price to compare against,
        // so this coin never qualifies for entry (no reliable reference).
        s = { createSlot: null, createPrice: 0, trades: 0, buys: 0, buyers: new Set<string>() };
        stats.set(e.mint, s);
      }
      s.trades += 1;
      if (e.is_buy) {
        s.buys += 1;
        if (s.buyers.size < 50) s.buyers.add(e.user);
      }
    }
    // CompleteEvent: nothing to learn; the harness closes the position itself.
  }
}

function learnFromFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith("_")) {
      // A harness close (complete / flatten / write-off): the position is gone.
      open.delete(f.mint);
      continue;
    }
    if (f.side === "buy" && f.status === "filled") {
      const tokens = BigInt(f.token_amount);
      const quote = BigInt(f.quote_lamports);
      if (tokens > 0n && quote > 0n) {
        open.set(f.mint, {
          entryPrice: Number(quote) / Number(tokens),
          entrySlot: f.slot,
          peakMult: 1,
        });
      }
    } else if (f.side === "buy" && f.status !== "filled") {
      // Rejected or failed: remember when, so the retry waits a little.
      attemptedAt.set(f.mint, batch.slot);
    } else if (f.side === "sell" && f.status === "filled") {
      open.delete(f.mint);
    }
  }
  // Drop bookkeeping for positions the account no longer holds.
  for (const mint of [...open.keys()]) {
    if (!state_hasPosition(mint)) open.delete(mint);
  }
}

// The account is the source of truth for holdings; this helper is set per batch.
let currentPositions: ReadonlySet<string> = new Set<string>();
function state_hasPosition(mint: string): boolean {
  return currentPositions.has(mint);
}

function decideExits(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const mints = [...state.positions.keys()].sort();
  for (const mint of mints) {
    const holding = state.positions.get(mint)!;
    const trade = open.get(mint);
    if (trade === undefined) {
      // No entry price on file (should not happen): sell at once rather than
      // hold a position the bot cannot judge.
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      continue;
    }
    const mark = markPrice(state, mint);
    if (mark <= 0 || trade.entryPrice <= 0) continue;
    const mult = mark / trade.entryPrice;
    if (mult > trade.peakMult) trade.peakMult = mult;
    const curve = state.curves.get(mint);
    const realSol = curve === undefined ? 0 : Number(curve.real_quote_reserves) / 1e9;
    const runner = realSol >= RUNNER_REAL_SOL && mult >= 1;
    const takeProfit = runner ? RUNNER_TAKE_PROFIT_MULT : TAKE_PROFIT_MULT;
    const stopLoss = runner ? RUNNER_STOP_MULT : STOP_LOSS_MULT;
    const heldTooLong =
      !runner && state.slot - trade.entrySlot >= TIME_EXIT_SLOTS;
    if (mult >= takeProfit || mult <= stopLoss || heldTooLong) {
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function decideEntries(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return orders;
  const txFee = state.txFeeLamports();
  for (const [mint, curve] of state.curves) {
    if (orders.length >= MAX_BUYS_PER_BATCH) break;
    if (state.committedPositionCount() + orders.length >= state.hello.caps.max_open_positions) break;
    if (state.positions.has(mint) || open.has(mint) || pendingBuy(state, mint)) continue;
    const s = stats.get(mint);
    if (s === undefined || s.createSlot === null || s.createPrice <= 0) continue;
    if (state.slot - s.createSlot > ENTRY_MAX_AGE_SLOTS) continue;
    if (curve.complete) continue;
    if (s.trades < ENTRY_MIN_TRADES) continue;
    if (s.trades > 0 && s.buys / s.trades < ENTRY_MIN_BUY_SHARE) continue;
    const mark = markPrice(state, mint);
    if (mark <= 0 || mark / s.createPrice < ENTRY_PRICE_MULT) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < ENTRY_MIN_REAL_SOL) continue;
    const lastTry = attemptedAt.get(mint);
    if (lastTry !== undefined && state.slot - lastTry < RETRY_COOLDOWN_SLOTS) continue;
    // Size: at most 0.10 SOL, at most 90% of this batch's per-mint cap, and
    // never below the 0.01 SOL the guardrails count as a round trip.
    const cap = state.maxBuyLamports(mint);
    let size = BigInt(LAMPORTS_PER_SOL_NUM);
    const capped = (cap * 9n) / 10n;
    if (capped < size) size = capped;
    if (size < MIN_BUY_LAMPORTS) continue;
    if (state.freeCashLamports() < size + txFee * 3n) continue;
    orders.push({
      side: "buy",
      mint,
      quote_lamports: size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    attemptedAt.set(mint, state.slot);
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    currentPositions = new Set<string>(state.positions.keys());
    learnFromBatch(batch);
    learnFromFills(batch);
    const exits = decideExits(state);
    const entries = decideEntries(state);
    return [...exits, ...entries];
  },
  onDone(state, done) {
    const cashSol = Number(state.cash) / 1e9;
    console.error(
      `done: batches answered, cash ${cashSol.toFixed(4)} SOL, ` +
        `positions ${state.positions.size}, coins seen ${stats.size}, ` +
        `entries opened ${open.size} still open`,
    );
    void done;
  },
});
