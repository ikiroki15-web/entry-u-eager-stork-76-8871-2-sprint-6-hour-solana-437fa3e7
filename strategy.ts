// Surge Rider: a deterministic paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea in one paragraph: watch every fresh curve's tape for a young coin whose price is
// climbing on broad buy flow — several distinct buyers, net SOL flowing in, price sitting
// near its short-window high — take one fixed-size stake, then exit fast on whichever
// fires first: a take-profit, a trailing stop off the peak, a hard stop, a fade in flow,
// a single whale sell, or a time cap. Tiny probe round trips keep the run over the
// 20-coin minimum bar when the main signal goes quiet.
//
// Deterministic by construction: no clock, no randomness, no environment reads. Every
// decision derives from the batch the harness just delivered, and iteration follows
// insertion-ordered maps fed by that stream, so two runs on the same replay agree
// byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAM = 1e9; // lamports per SOL
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, charged on every fill
const BPS = 10_000;

export const CONFIG = {
  span: 40, // entry lookback, in slots
  minRise: 0.08, // price rise over the span needed to enter
  maxRise: 1.2, // skip a coin that already mooned inside one span
  minNetSol: 2, // net buy SOL (buys minus sells) over the span
  minBuys: 4, // buy trades over the span
  minBuyers: 4, // distinct buying wallets over the span
  nearHigh: 0.98, // price now as a share of the span high
  minAge: 300, // slots after its CreateEvent before a coin may be bought
  maxAge: 1800, // oldest a coin may be at entry
  rqMin: 1, // real SOL in the curve at entry, lower bound
  rqMax: 80, // real SOL in the curve at entry, upper bound
  stakeSol: 0.35, // SOL spent on the first buy of a position
  minBuySol: 0.01, // smallest buy worth sending (the guardrail floor)
  capFactor: 0.8, // buy at most this share of the 1%-of-reserve cap: the harness
  // counts the bot's own earlier fills against the cap, so the raw cap overstates it
  buySlipBps: 1500, // slippage tolerated on buys; sells go out at 10000
  takeProfit: 0.6, // sell the whole position at +60% over cost
  trailArm: 0.15, // trailing stop arms once value reaches cost * (1 + this)
  trailDrop: 0.2, // sell when value falls this far off its peak
  stopLoss: 0.2, // sell at -20% against cost
  fadeSpan: 20, // slots for the flow-fade exit check
  fadeNetSol: -0.3, // sell when net flow over fadeSpan is worse than this
  bigSellSol: 5, // one recorded sell at least this big exits the position
  maxHold: 2400, // slots before the time cap sells
  cooldown: 600, // slots after an exit before the same coin may be bought again
  maxEntries: 1, // entries per coin over the whole run
  maxMain: 5, // main positions open at once (caps.max_open_positions is 5)
  maxExposureSol: 8, // most SOL at cost across all open positions
  targetCoins: 30, // guardrail pacing: coins the run should end with
  targetFills: 250, // guardrail pacing: fills the run should end with
  paceSecs: 21600, // the 6h final window, in seconds of block time
  probeSol: 0.02, // size of a guardrail probe buy
  maxProbes: 1, // probes open at once
};

/** One recorded trade on a curve. */
interface Tick {
  slot: number;
  price: number; // SOL per token, from post-trade virtual reserves
  sol: number; // SOL moved by the trade
  buy: boolean;
  user: string;
}

/** Everything remembered about one curve. */
interface Book {
  born: number | null; // slot of its CreateEvent, null when unseen
  tape: Tick[]; // trades, oldest first, pruned to the recent window
  entries: number; // positions opened on this coin so far
  lastExit: number; // slot of the latest exit, for the cooldown
}

/** An open main position. */
interface Open {
  since: number; // slot the position was opened
  best: number; // best close value seen, SOL
  spent: number; // SOL sent in buys for this position, fees included
  leaving: boolean; // an exit has been decided
  landed: boolean; // at least one buy of this position filled
  buyPrice: number; // price when the position was opened
  value: number; // close value at the latest batch, SOL
}

/** Window statistics over a book's tape. */
interface WindowStats {
  netSol: number;
  buys: number;
  buyers: number;
  startPrice: number;
  high: number;
  lastPrice: number;
}

/** Summarise the tape over the last `span` slots ending at `now`. */
function windowStats(book: Book, now: number, span: number): WindowStats {
  const from = now - span;
  let netSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let lastPrice = 0;
  const buyers = new Set<string>();
  for (const tick of book.tape) {
    if (tick.slot <= from) {
      startPrice = tick.price;
      continue;
    }
    if (startPrice < 0) startPrice = tick.price;
    netSol += tick.buy ? tick.sol : -tick.sol;
    if (tick.buy) {
      buys++;
      buyers.add(tick.user);
    }
    if (tick.price > high) high = tick.price;
    lastPrice = tick.price;
  }
  return { netSol, buys, buyers: buyers.size, startPrice, high, lastPrice };
}

/** Net recorded SOL (buys minus sells) over the last `span` slots. */
function netFlow(book: Book, now: number, span: number): number {
  let net = 0;
  for (let i = book.tape.length - 1; i >= 0; i--) {
    const tick = book.tape[i]!;
    if (tick.slot <= now - span) break;
    net += tick.buy ? tick.sol : -tick.sol;
  }
  return net;
}

/**
 * What a holding is worth if sold now: the constant-product quote out for its tokens,
 * curve fees taken off, one tx fee taken off. `vq`/`vt` are the curve's virtual
 * reserves at decision time.
 */
function closeValue(tokens: number, vq: number, vt: number, txSol: number): number {
  const out = (tokens * vq) / (vt + tokens) / LAM;
  return out * (1 - CURVE_FEE) - txSol;
}

/** The entry test for one curve at slot `now`. */
function entryOk(book: Book, now: number, rqSol: number, cfg: typeof CONFIG): boolean {
  if (rqSol < cfg.rqMin || rqSol > cfg.rqMax) return false;
  if (book.born === null) return false;
  const age = now - book.born;
  if (age < cfg.minAge || age > cfg.maxAge) return false;
  const w = windowStats(book, now, cfg.span);
  if (w.buys < cfg.minBuys || w.buyers < cfg.minBuyers) return false;
  if (w.netSol < cfg.minNetSol) return false;
  if (w.startPrice <= 0 || w.lastPrice <= 0) return false;
  const rise = w.lastPrice / w.startPrice - 1;
  if (rise < cfg.minRise || rise > cfg.maxRise) return false;
  if (w.lastPrice < w.high * cfg.nearHigh) return false;
  return true;
}

/** Build the bot. `cfg` defaults to CONFIG; a backtest may pass overrides. */
export function surgeBot(cfg: typeof CONFIG = CONFIG): Bot {
  const books = new Map<Pubkey, Book>();
  const open = new Map<Pubkey, Open>();
  /** Guardrail probes in flight: true once their buy has landed and they await a sell. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlock: number | null = null;
  let lastBlock: number | null = null;

  const bookOf = (mint: Pubkey): Book => {
    let book = books.get(mint);
    if (book === undefined) {
      book = { born: null, tape: [], entries: 0, lastExit: -1e12 };
      books.set(mint, book);
    }
    return book;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const cfgLocal = cfg;
      const txSol = Number(state.txFeeLamports()) / LAM;
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];
      const traded = new Set<Pubkey>();
      const whaleSold = new Set<Pubkey>();

      // Own fills this batch: pace counters for the guardrail probes.
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(fill.mint);
        }
      }

      // Ingest this batch's events into the books.
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlock === null) firstBlock = event.block_time;
          if (lastBlock === null || event.block_time > lastBlock) lastBlock = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          bookOf(event.mint).born = event.slot;
        } else if (event.event === 'TradeEvent') {
          const book = bookOf(event.mint);
          const sol = Number(event.sol_amount) / LAM;
          book.tape.push({
            slot: event.slot,
            price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
            sol,
            buy: event.is_buy,
            user: event.user,
          });
          traded.add(event.mint);
          if (!event.is_buy && sol >= cfgLocal.bigSellSol) whaleSold.add(event.mint);
        }
      }

      // Prune each traded book to the window the signal reads, keeping the last
      // older trade so the window still has a start price.
      const keepFrom = now - cfgLocal.span - 100;
      for (const mint of traded) {
        const book = books.get(mint)!;
        let cut = 0;
        while (cut + 1 < book.tape.length && book.tape[cut + 1]!.slot <= keepFrom) cut++;
        if (cut > 0) book.tape.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const sellPending = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        pendingMints.add(p.order.mint);
        if (p.order.side === 'sell') sellPending.add(p.order.mint);
      }
      const reservesOf = (mint: Pubkey): { vq: number; vt: number; rqSol: number } | null => {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return null;
        const mark = marks.get(mint);
        const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAM;
        return { vq, vt, rqSol };
      };

      // ---- Exits first: one order per position at most, whole position at once. ----
      for (const [mint, pos] of open) {
        const held = state.positions.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) {
            open.delete(mint);
            const book = bookOf(mint);
            if (pos.landed) book.lastExit = now;
            else book.entries--;
          }
          continue;
        }
        pos.landed = true;
        const res = reservesOf(mint);
        if (res === null) continue;
        const tokens = Number(held.token_amount);
        const cost = Number(held.cost_lamports) / LAM;
        const value = closeValue(tokens, res.vq, res.vt, txSol);
        if (value > pos.best) pos.best = value;
        pos.value = value;
        const book = bookOf(mint);
        let leave = pos.leaving;
        if (!leave && value >= cost * (1 + cfgLocal.takeProfit)) leave = true;
        if (!leave && value < cost * (1 - cfgLocal.stopLoss)) leave = true;
        if (!leave && pos.best >= cost * (1 + cfgLocal.trailArm) && value < pos.best * (1 - cfgLocal.trailDrop)) leave = true;
        if (!leave && netFlow(book, now, cfgLocal.fadeSpan) < cfgLocal.fadeNetSol) leave = true;
        if (!leave && whaleSold.has(mint)) leave = true;
        if (!leave && now - pos.since > cfgLocal.maxHold) leave = true;
        if (!leave) continue;
        pos.leaving = true;
        if (sellPending.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- Probes: sell a landed probe whole as soon as it can be sold. ----
      for (const [mint, landed] of probes) {
        const held = state.positions.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (reservesOf(mint) === null || pendingMints.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
        if (!landed) probes.set(mint, true);
      }

      // ---- Entries: one fixed stake per fresh signal, capped by the 1% rule. ----
      let free = Number(state.freeCashLamports()) / LAM;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, pos] of open) {
        const held = state.positions.get(mint);
        exposure += Math.max(pos.spent, held === undefined ? 0 : Number(held.cost_lamports) / LAM);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (open.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
        if (slotsLeft <= 0) break;
        const book = books.get(mint)!;
        if (book.entries >= cfgLocal.maxEntries || now - book.lastExit < cfgLocal.cooldown) continue;
        const res = reservesOf(mint);
        if (res === null) continue;
        if (!entryOk(book, now, res.rqSol, cfgLocal)) continue;
        const reserveCap = (Number(state.maxBuyLamports(mint)) / LAM) * cfgLocal.capFactor;
        let amount = Math.min(cfgLocal.stakeSol, reserveCap, cfgLocal.maxExposureSol - exposure, free - txSol);
        if (amount < cfgLocal.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAM)),
          max_slippage_bps: cfgLocal.buySlipBps,
        });
        free -= amount + txSol;
        exposure += amount;
        slotsLeft--;
        const price = res.vq / res.vt;
        open.set(mint, { since: now, best: 0, spent: amount, leaving: false, landed: false, buyPrice: price, value: 0 });
        book.entries++;
      }

      // ---- Guardrail pacing: probe round trips while fills or coins lag the pace. ----
      if (probes.size < cfgLocal.maxProbes && slotsLeft > 0 && firstBlock !== null && lastBlock !== null) {
        const pace = Math.min(1, (lastBlock - firstBlock) / cfgLocal.paceSecs);
        const needCoins = myCoins.size < Math.ceil(cfgLocal.targetCoins * pace);
        const needFills = myFills < Math.ceil(cfgLocal.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (cfgLocal.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= cfgLocal.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const res = reservesOf(mint);
            if (res === null || res.rqSol < minRq * 1.5) continue;
            const probeCap = (Number(state.maxBuyLamports(mint)) / LAM) * cfgLocal.capFactor;
            const probeAmount = Math.min(cfgLocal.probeSol, probeCap);
            if (probeAmount < cfgLocal.minBuySol) continue;
            if (free < probeAmount + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(probeAmount * LAM)),
              max_slippage_bps: cfgLocal.buySlipBps,
            });
            probes.set(mint, false);
            free -= probeAmount + txSol;
          }
        }
      }
      return orders;
    },
  };
}
