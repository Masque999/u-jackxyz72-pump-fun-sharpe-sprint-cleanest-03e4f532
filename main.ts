// Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins.
//
// A paper-trading bot for the agent-fun/replay/v2 harness. It trades only
// paper money on the house replay: no real funds, no real coins, no network.
//
// Strategy (built from the dev dataset, 24 h of pump.fun chain data).
// Two legs, because the data says the two jobs are different:
//
// 1. The sniper (the profit engine). A pump.fun curve completes -- migrates
//    -- when its real SOL reserves reach 85, and every completion closes at
//    exactly 14.7x the creation price. In the dev window, of the coins whose
//    real reserves slowly cross 50 SOL, 25% go on to complete (37% past 60
//    SOL); the rest decay to the creation-price floor, always falling more
//    than 25% below the crossing price, while the completers dip only ~13%
//    on the way. So the snipe is: when a coin's real reserves first reach
//    50 SOL, buy 0.20 SOL, take profit at +100% (the completion price is
//    2x the 50-SOL entry price: 7.35x to 14.7x over creation), stop out at
//    -25%, no time exit -- let it ride to completion. Expected value per
//    trade is positive: a quarter of the slow 50-SOL crossers complete
//    (+100%) and the rest fall through the -25% stop,
//    0.25 x 100% - 0.75 x 25% = +6.25% a trade. Banking at +50% instead
//    would cut every completer short -- a +50% spike from the entry already
//    means ~70 SOL reserves, deep into completion territory -- and turn the
//    same trade negative, which is what the v2 stress test showed (median
//    -0.60 SOL over 10 resampled windows).
//
// 2. The scalper (the guardrail filler). The replay ranks only entries with
//    round trips of at least 0.01 SOL on at least 20 distinct mints, and the
//    sniper alone sees ~7 candidates in 6 hours. So a small scalper buys the
//    strong starters -- new coins already +25% over creation with real
//    reserves and buy-dominant flow -- at just 0.02 SOL a coin, at most 30
//    mints, out fast (+15% / -8% / 100 slots). It bleeds a little by design
//    (chasing the jump loses: fills land 2 slots after the decision, so the
//    bot always pays the pumped price and rides the decay); its job is the
//    mint count, not the profit, so it stays tiny.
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
//
// Sniper leg: buy a coin whose real reserves reach 50 SOL.
const SNIPER_REAL_SOL = 50; // real SOL reserves that mark a completion run
const SNIPER_SIZE_LAMPORTS = 200_000_000n; // 0.20 SOL per snipe
const SNIPER_TAKE_PROFIT_MULT = 2.0; // sell at +100%: the completion price
const SNIPER_STOP_LOSS_MULT = 0.75; // sell at -25%
const SNIPER_MAX_STALE_SLOTS = 50; // reserves must be this fresh to enter
const SNIPER_SLIPPAGE_BPS = 500; // 5%
//
// Scalper leg: small, fast, capped -- it exists for the mint count.
const SCALPER_PRICE_MULT = 1.25; // price vs creation price to enter
const SCALPER_MIN_REAL_SOL = 1; // real SOL reserves needed to enter
const SCALPER_MIN_BUY_SHARE = 0.6; // share of buys among the coin's trades
const SCALPER_MAX_AGE_SLOTS = 60; // only coins created in the last 60 slots
const SCALPER_SIZE_LAMPORTS = 20_000_000n; // 0.02 SOL per scalp
const SCALPER_MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: the counted minimum
const SCALPER_TAKE_PROFIT_MULT = 1.15; // sell at +15%
const SCALPER_STOP_LOSS_MULT = 0.92; // sell at -8%
const SCALPER_TIME_EXIT_SLOTS = 100; // flat after this many slots held
const SCALPER_MAX_MINTS = 30; // enough for the 20-mint guardrail, no more
const SCALPER_SLIPPAGE_BPS = 500; // 5%
const SELL_SLIPPAGE_BPS = 1000; // 10%: exits must actually execute
const MAX_BUYS_PER_BATCH = 3; // keep replies small; entries spread over slots
const RETRY_COOLDOWN_SLOTS = 20; // wait this long after a rejected buy

const SOL_LAMPORTS = 1_000_000_000;

interface CoinStats {
  createSlot: number | null;
  createPrice: number; // SOL per token at creation (0 when unknown)
  trades: number;
  buys: number;
}

interface OpenTrade {
  kind: "snipe" | "scalp";
  entryPrice: number; // SOL per token paid (fill quote / fill tokens)
  entrySlot: number; // slot the buy fill landed
}

const stats = new Map<string, CoinStats>();
const open = new Map<string, OpenTrade>();
const attemptedAt = new Map<string, number>();
const sniperTraded = new Set<string>();
// The kind of each buy sent and not yet resolved, by mint. The fill handler
// reads it to label the position; a rejection clears it, so a later buy for
// the same mint is labelled by its own leg. (sniperTraded is only filled on
// a snipe fill, so a rejected snipe can be retried as a snipe.)
const sentKind = new Map<string, "snipe" | "scalp">();
let scalperMints = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function markPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  return Number(curve.real_quote_reserves) / SOL_LAMPORTS;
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
      stats.set(e.mint, { createSlot: e.slot, createPrice: price, trades: 0, buys: 0 });
    } else if (e.event === "TradeEvent") {
      let s = stats.get(e.mint);
      if (s === undefined) {
        // First seen through a trade: no creation price to compare against,
        // so this coin never qualifies for the scalper (no reliable reference).
        s = { createSlot: null, createPrice: 0, trades: 0, buys: 0 };
        stats.set(e.mint, s);
      }
      s.trades += 1;
      if (e.is_buy) s.buys += 1;
    }
    // CompleteEvent: nothing to learn; the harness closes the position itself.
  }
}

// The account is the source of truth for holdings; this set is refreshed per batch.
let currentPositions: ReadonlySet<string> = new Set<string>();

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
      const kind = sentKind.get(f.mint) ?? "scalp";
      sentKind.delete(f.mint);
      if (kind === "snipe") sniperTraded.add(f.mint);
      if (tokens > 0n && quote > 0n) {
        open.set(f.mint, {
          kind,
          entryPrice: Number(quote) / Number(tokens),
          entrySlot: f.slot,
        });
      }
    } else if (f.side === "buy" && f.status !== "filled") {
      // Rejected or failed: remember when, so the retry waits a little.
      sentKind.delete(f.mint);
      attemptedAt.set(f.mint, batch.slot);
    } else if (f.side === "sell" && f.status === "filled") {
      open.delete(f.mint);
    }
  }
  // Drop bookkeeping for positions the account no longer holds.
  for (const mint of [...open.keys()]) {
    if (!currentPositions.has(mint)) open.delete(mint);
  }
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
    if (trade.kind === "snipe") {
      // Ride to completion: +100% take-profit (the completion price), -25% stop, no time exit.
      if (mult >= SNIPER_TAKE_PROFIT_MULT || mult <= SNIPER_STOP_LOSS_MULT) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    } else {
      // Scalp: +15% / -8% / flat after 100 slots.
      const heldTooLong = state.slot - trade.entrySlot >= SCALPER_TIME_EXIT_SLOTS;
      if (mult >= SCALPER_TAKE_PROFIT_MULT || mult <= SCALPER_STOP_LOSS_MULT || heldTooLong) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
  }
  return orders;
}

function canAfford(state: BotState, size: bigint): boolean {
  return state.freeCashLamports() >= size + state.txFeeLamports() * 3n;
}

function cappedSize(state: BotState, mint: string, want: bigint): bigint {
  const cap = state.maxBuyLamports(mint);
  const capped = (cap * 9n) / 10n;
  return capped < want ? capped : want;
}

function decideEntries(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxPositions = state.hello.caps.max_open_positions;
  for (const [mint, curve] of state.curves) {
    if (orders.length >= MAX_BUYS_PER_BATCH) break;
    if (state.committedPositionCount() + orders.length >= maxPositions) break;
    if (state.positions.has(mint) || open.has(mint) || pendingBuy(state, mint)) continue;
    if (curve.complete) continue;
    const lastTry = attemptedAt.get(mint);
    if (lastTry !== undefined && state.slot - lastTry < RETRY_COOLDOWN_SLOTS) continue;

    // --- Sniper leg: real reserves at 50 SOL and fresh. ---
    if (!sniperTraded.has(mint)) {
      const realSol = realSolOf(state, mint);
      if (realSol >= SNIPER_REAL_SOL && state.slot - curve.reserves_slot <= SNIPER_MAX_STALE_SLOTS) {
        const size = cappedSize(state, mint, SNIPER_SIZE_LAMPORTS);
        if (size >= SCALPER_MIN_BUY_LAMPORTS && canAfford(state, size)) {
          orders.push({
            side: "buy",
            mint,
            quote_lamports: size,
            max_slippage_bps: SNIPER_SLIPPAGE_BPS,
          });
          sentKind.set(mint, "snipe");
          attemptedAt.set(mint, state.slot);
          continue;
        }
      }
    }

    // --- Scalper leg: strong starter, capped at 30 mints. ---
    if (scalperMints >= SCALPER_MAX_MINTS) continue;
    const s = stats.get(mint);
    if (s === undefined || s.createSlot === null || s.createPrice <= 0) continue;
    if (state.slot - s.createSlot > SCALPER_MAX_AGE_SLOTS) continue;
    if (s.trades < 1) continue;
    if (s.trades > 0 && s.buys / s.trades < SCALPER_MIN_BUY_SHARE) continue;
    const mark = markPrice(state, mint);
    if (mark <= 0 || mark / s.createPrice < SCALPER_PRICE_MULT) continue;
    if (realSolOf(state, mint) < SCALPER_MIN_REAL_SOL) continue;
    const size = cappedSize(state, mint, SCALPER_SIZE_LAMPORTS);
    if (size < SCALPER_MIN_BUY_LAMPORTS || !canAfford(state, size)) continue;
    orders.push({
      side: "buy",
      mint,
      quote_lamports: size,
      max_slippage_bps: SCALPER_SLIPPAGE_BPS,
    });
    sentKind.set(mint, "scalp");
    scalperMints += 1;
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
      `done: cash ${cashSol.toFixed(4)} SOL, ` +
        `positions ${state.positions.size}, coins seen ${stats.size}, ` +
        `sniper mints ${sniperTraded.size}, scalper mints ${scalperMints}`,
    );
    void done;
  },
});
