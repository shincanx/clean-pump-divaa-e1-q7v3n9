// Ignition Ladder + Scout Breadth — a pump.fun replay paper-trading bot.
//
// What the dev window taught, in order of importance:
//
// 1. Ordinary momentum is a trap. Buying every curve whose last two minutes
//    look green (buy/sell flow above ~1.6, a dozen buys, reserve drifting up)
//    loses almost the whole 10 SOL stake: those states are local tops, and
//    the median coin is worth less a few hundred slots later. Pullback,
//    dip-reversion, depth-gate and crowd-velocity variants of that idea all
//    finished between -3.7 and -9.1 SOL in local sweeps, because they enter
//    often, at mediocre prices, and then bleed fees and impact on the way
//    out through a trailing stop.
//
// 2. The only reliably positive state is extreme ignition velocity: at
//    least ~58 buys inside 45 slots, buy flow at least 1.5x sell flow, the
//    real reserve already up at least 18% over that same window, reserve
//    between 6 and 50 SOL, coin no older than 1200 slots. That combination
//    is rare (a few dozen coins in the 24h dev window) but it is the state
//    the organic graduates pass through, and its forward peak multiple is
//    several times the entry price while the typical false alarm only needs
//    one trailing-stop exit to be cut.
//
// 3. Sizing must follow confirmation, not conviction at entry. The order cap
//    is 1% of real reserve per batch, so a position is built as a ladder:
//    buy close to the cap on entry, then add again on (almost) every batch
//    while the ignition gates still pass at 70% strength and the reserve has
//    not fallen more than 1.5% below the last add's reserve. Exposure is
//    therefore small on coins that stall immediately and grows to several
//    SOL only on coins whose reserve keeps climbing — the pyramid the
//    leaderboard's top entries describe. Adding on weakness (reserve down
//    6%+ between adds) or adding slowly (waiting for +6% reserve steps)
//    both tested far worse: the first averages into dying coins, the
//    second never deploys enough into the winners.
//
// 4. Exits are a wide trailing stop and little else. Virtual reserve is the
//    square root of price on a bonding curve, so a 15% fall in virtual
//    reserve is roughly a 28% price fall from the peak. Tighter trails
//    (11-13%) get shaken out of graduates during their normal churn — the
//    big winners print hundreds of sells on the way up — while wider trails
//    (18%+) give back too much on false ignitions. Partial take-profits,
//    flow-exhaustion exits and reserve-floor exits all tested neutral to
//    negative next to the trail, so they are not here. A 900-slot time stop
//    (only when the position is not already a multiple of cost) recycles
//    capital out of coins that ignited and then went sideways, and a
//    700-slot no-trades stall exit frees the slot entirely. Above 74 SOL
//    real reserve the trail is ignored: the curve is about to complete and
//    the harness closes the position at the final reserves anyway.
//
// 5. Breadth is a guardrail, not a profit source, and the final window is
//    6 hours against dev's 24. The ignition lane alone trades ~45-55 mints
//    in dev, which could fall under the 20-mint minimum in the final. So a
//    scout lane watches pace: it wants traded mints to keep up with roughly
//    one per eight creates seen (capped at 60). When behind pace it spends
//    0.025 SOL probes on young curves (reserve 2.5-30 SOL, age under 900
//    slots, recent buy flow dominant) and exits them within ~260 slots
//    unless they ignite, in which case the ladder takes over. In dev the
//    scout lane was roughly break-even to slightly positive and lifted
//    breadth from ~45 to ~79 mints; in quarter-window slices of dev it kept
//    every quarter at 24+ mints.
//
// 6. Small mechanical details that mattered in sweeps: buys are sized at
//    90% of the displayed cap because the harness measures the cap against
//    reserves including our own earlier fills' offset, and buying the full
//    displayed cap after a profitable exit gets rejected; slippage is left
//    wide open (10000 bps) because a 2-slot latency on an igniting curve
//    moves price more than any sane slippage bound, and a rejected add is
//    worse than a slightly worse fill; a coin that exits at a loss is not
//    re-entered unless its reserve later exceeds the old peak by 8%, which
//    stopped the slow bleed of repeated round trips in the same dead coin;
//    per-mint cost is capped at 60% of estimated equity (min 3, max 8 SOL)
//    so one false ignition cannot take the account with it, and the cap
//    scales up as equity compounds.
//
// The bot is deterministic: no clock, no randomness, no environment, no file
// or network access. All state is rebuilt from hello/batch messages. The
// only import is the vendored SDK shim that speaks agent-fun/replay/v2.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Ignition entry gates (see note 2 above).
const WIN = 45; // slots of flow history the gates look at
const MIN_BUYS_WIN = 58; // buys inside WIN
const MIN_BUY_SOL_WIN = 8; // SOL of buys inside WIN
const MIN_BUYERS_WIN = 15; // new distinct buyers inside WIN
const FLOW_RATIO = 1.5; // buy SOL / sell SOL inside WIN
const RISE_MIN = 0.18; // reserve rise over WIN, as a share of current reserve
const R_MIN = 6; // real reserve band for entries, SOL
const R_MAX = 50;
const AGE_MAX = 1200; // slots since create

// Ladder adds (note 3): same gates at 70% strength, reserve not down >1.5%.
const ADD_GATE_SCALE = 0.7;
const ADD_STEP = 0.985;
const ADD_COOLDOWN = 1; // slots between adds on one mint
const CAP_FRAC = 0.9; // share of the displayed max-buy cap actually spent

// Position cap: 60% of estimated equity, clamped to [3, 8] SOL (note 6).
const POS_CAP_FRAC = 0.6;
const POS_CAP_MIN = 3;
const POS_CAP_MAX = 8;
const CASH_RESERVE = 0.3; // SOL kept back from entries / unproven adds

// Exits (note 4).
const TRAIL_VQ = 0.15; // sell all when virtual reserve falls 15% under peak
const SCOUT_TRAIL_VQ = 0.22;
const TIME_STOP = 900; // slots; only when value < 2.5x cost
const STALL_SLOTS = 700; // no trades for this long -> exit
const GRAD_HOLD_R = 74; // above this reserve, ride to completion
const REENTRY_COOLDOWN = 100000; // effectively: no re-entry after a loss
const SLIP_BPS = 10000;

// Scout breadth lane (note 5).
const SCOUT_SIZE = 0.025; // SOL per probe: above the 0.01 round-trip bar, small enough that a dead probe costs ~0.01
const SCOUT_R_MIN = 2.5;
const SCOUT_R_MAX = 30;
const SCOUT_AGE_MAX = 900;
const SCOUT_HOLD = 260; // slots before a non-igniting probe is sold
const SCOUT_PACE_DIV = 8; // target mints >= creates seen / 8 (final window is a quarter of dev)
const SCOUT_PACE_CAP = 60;

interface Snap {
  slot: number;
  r: number;
  buy: number;
  sell: number;
  bc: number;
  buyers: number;
}

interface Coin {
  created: number;
  lastTrade: number;
  r: number; // real quote reserve, SOL
  vq: number; // virtual quote reserve, SOL
  peakR: number;
  cumBuy: number;
  cumSell: number;
  buyCount: number;
  buyers: Set<string>;
  snaps: Snap[];
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryR: number;
  peakVq: number;
  peakR: number;
  lastAdd: number;
  lastAddR: number;
  scout: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
const lastLossExit = new Map<string, { slot: number; peakR: number }>();
let createsSeen = 0;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      created: slot,
      lastTrade: -1,
      r: 0,
      vq: 30,
      peakR: 0,
      cumBuy: 0,
      cumSell: 0,
      buyCount: 0,
      buyers: new Set<string>(),
      snaps: [],
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Flow over the last `win` slots, from the snapshot taken at or before
// slot-win. Snapshots are one per slot in which the coin traded, so a binary
// search finds the window edge; coins with no snapshot that old report their
// whole history, which is the right answer for a newborn curve.
function recent(c: Coin, slot: number, win: number) {
  const s = c.snaps;
  let old: Snap | undefined;
  if (s.length > 0) {
    let lo = 0;
    let hi = s.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid]!.slot <= slot - win) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    old = s[ans];
  }
  if (old === undefined) {
    return { dBuy: c.cumBuy, dSell: c.cumSell, dBc: c.buyCount, dBuyers: c.buyers.size, rThen: 0 };
  }
  return {
    dBuy: c.cumBuy - old.buy,
    dSell: c.cumSell - old.sell,
    dBc: c.buyCount - old.bc,
    dBuyers: c.buyers.size - old.buyers,
    rThen: old.r,
  };
}

// Ignition score: -1 when any gate fails, otherwise a ranking score used to
// order candidates competing for the same open slot or the same cash.
// `scale` weakens the gates for ladder adds on an already-held coin.
function ignitionScore(c: Coin, slot: number, scale: number): number {
  const age = slot - c.created;
  if (c.complete || c.r < R_MIN || c.r > R_MAX || age > AGE_MAX) return -1;
  const rc = recent(c, slot, WIN);
  const flow = rc.dBuy / Math.max(0.05, rc.dSell);
  const rise = c.r > 0 ? (c.r - rc.rThen) / c.r : 0;
  if (flow < FLOW_RATIO * Math.min(1, scale + 0.3)) return -1;
  if (rc.dBuy < MIN_BUY_SOL_WIN * scale) return -1;
  if (rc.dBc < MIN_BUYS_WIN * scale) return -1;
  if (rc.dBuyers < MIN_BUYERS_WIN * scale) return -1;
  if (rise < RISE_MIN * scale) return -1;
  return flow * 2 + rc.dBuyers / 10 + rise * 6 + c.r / 40;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched = new Set<string>();

    // Fold this batch's events into per-coin flow history. Reserves in a
    // TradeEvent are post-trade, so the last event for a coin in the batch
    // is its current state; snapshots keep one row per traded slot.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coin(e.mint, slot);
        createsSeen++;
      } else if (e.event === 'TradeEvent') {
        const c = coin(e.mint, slot);
        c.lastTrade = slot;
        c.r = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        c.vq = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
        if (c.r > c.peakR) c.peakR = c.r;
        const amt = Number(BigInt(e.quote_amount)) / LAMPORTS;
        if (e.is_buy) {
          c.cumBuy += amt;
          c.buyCount++;
          c.buyers.add(e.user);
        } else {
          c.cumSell += amt;
        }
        const last = c.snaps[c.snaps.length - 1];
        if (last === undefined || last.slot < slot) {
          c.snaps.push({ slot, r: c.r, buy: c.cumBuy, sell: c.cumSell, bc: c.buyCount, buyers: c.buyers.size });
        } else {
          last.r = c.r;
          last.buy = c.cumBuy;
          last.sell = c.cumSell;
          last.bc = c.buyCount;
          last.buyers = c.buyers.size;
        }
        if (c.snaps.length > 4000) c.snaps.splice(0, 2000);
        touched.add(e.mint);
      } else {
        coin(e.mint, slot).complete = true;
      }
    }

    const orders: OrderInput[] = [];
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      else pendingBuy.add(po.order.mint);
    }

    // Equity estimate: cash plus each position's curve sell quote. The
    // position cap and the proven-winner reserve waiver both read this.
    let equity = Number(state.cash) / LAMPORTS;
    const posValue = new Map<string, number>();
    for (const [mint, h] of state.positions) {
      const curve = state.curves.get(mint);
      let v = 0;
      if (curve !== undefined && curve.virtual_token_reserves > 0n) {
        const t = h.token_amount;
        v = Number((t * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + t)) / LAMPORTS;
      }
      posValue.set(mint, v);
      equity += v;
    }
    const posCap = Math.min(POS_CAP_MAX, Math.max(POS_CAP_MIN, POS_CAP_FRAC * equity));

    // ---- exits: wide trail, time stop, stall (note 4) ----
    for (const [mint, h] of [...state.positions]) {
      const c = coins.get(mint);
      const meta = held.get(mint);
      if (c === undefined || meta === undefined) continue;
      if (c.vq > meta.peakVq) meta.peakVq = c.vq;
      if (c.r > meta.peakR) meta.peakR = c.r;
      if (pendingSell.has(mint)) continue;
      const cost = Number(h.cost_lamports) / LAMPORTS;
      const value = posValue.get(mint) ?? 0;
      const mult = cost > 0 ? value / cost : 0;
      const heldSlots = slot - meta.entrySlot;
      let exit = false;
      if (c.r < GRAD_HOLD_R) {
        const trail = meta.scout ? SCOUT_TRAIL_VQ : TRAIL_VQ;
        if (meta.peakVq > 0 && c.vq < meta.peakVq * (1 - trail) && heldSlots > 6) exit = true;
      }
      if (meta.scout && heldSlots > SCOUT_HOLD && mult < 1.6) exit = true;
      if (!meta.scout && heldSlots > TIME_STOP && mult < 2.5) exit = true;
      if (c.lastTrade > 0 && slot - c.lastTrade > STALL_SLOTS) exit = true;
      if (exit && h.token_amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: SLIP_BPS });
        if (value < cost) lastLossExit.set(mint, { slot, peakR: meta.peakR });
        held.delete(mint);
      }
    }

    // ---- ladder adds on held coins that still ignite (note 3) ----
    const adds: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      if (!state.positions.has(mint)) continue;
      const meta = held.get(mint);
      const c = coins.get(mint)!;
      if (meta === undefined || pendingSell.has(mint)) continue;
      if (slot - meta.lastAdd < ADD_COOLDOWN) continue;
      if (c.r < meta.lastAddR * ADD_STEP) continue;
      const score = ignitionScore(c, slot, ADD_GATE_SCALE);
      if (score > 0) adds.push({ mint, score });
    }
    adds.sort((a, b) => b.score - a.score);
    for (const cand of adds) {
      if (orders.length >= 15) break;
      const mint = cand.mint;
      const meta = held.get(mint)!;
      const h = state.positions.get(mint);
      const cost = h !== undefined ? Number(h.cost_lamports) / LAMPORTS : 0;
      if (cost >= posCap) continue;
      const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      if (cap < 0.01) continue;
      let amount = Math.min(cap * CAP_FRAC, posCap - cost);
      const proven = (posValue.get(mint) ?? 0) > cost * 1.25 && cost > 0.3;
      amount = Math.min(amount, free - tx - (proven ? 0.05 : CASH_RESERVE));
      if (amount < 0.01) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: SLIP_BPS,
      });
      free -= amount + tx;
      meta.lastAdd = slot;
      meta.lastAddR = coins.get(mint)!.r;
      meta.scout = false; // an igniting probe graduates to the ladder lane
      tradedMints.add(mint);
    }

    // ---- new ignition entries ----
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const entries: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const c = coins.get(mint)!;
      const lx = lastLossExit.get(mint);
      if (lx !== undefined && slot - lx.slot < REENTRY_COOLDOWN && c.r < lx.peakR * 1.08) continue;
      const score = ignitionScore(c, slot, 1);
      if (score > 0) entries.push({ mint, score });
    }
    entries.sort((a, b) => b.score - a.score);
    for (const e of entries) {
      if (openSlots <= 0 || orders.length >= 15) break;
      const cap = Number(state.maxBuyLamports(e.mint)) / LAMPORTS;
      if (cap < 0.01) continue;
      const amount = Math.min(cap * CAP_FRAC, posCap, free - tx - CASH_RESERVE * 0.5);
      if (amount < 0.02) continue;
      orders.push({
        side: 'buy',
        mint: e.mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: SLIP_BPS,
      });
      free -= amount + tx;
      openSlots--;
      const c = coins.get(e.mint)!;
      held.set(e.mint, {
        entrySlot: slot,
        entryR: c.r,
        peakVq: c.vq,
        peakR: c.r,
        lastAdd: slot,
        lastAddR: c.r,
        scout: false,
      });
      tradedMints.add(e.mint);
    }

    // ---- scout breadth lane, only when behind pace (note 5) ----
    if (openSlots > 0) {
      const target = Math.min(SCOUT_PACE_CAP, Math.floor(createsSeen / SCOUT_PACE_DIV));
      if (tradedMints.size < target) {
        const scouts: { mint: string; score: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingBuy.has(mint) || tradedMints.has(mint)) continue;
          const c = coins.get(mint)!;
          const age = slot - c.created;
          if (c.complete || age > SCOUT_AGE_MAX || c.r < SCOUT_R_MIN || c.r > SCOUT_R_MAX) continue;
          const rc = recent(c, slot, 90);
          const flow = rc.dBuy / Math.max(0.05, rc.dSell);
          if (flow < 1.3 || rc.dBc < 6 || rc.dBuyers < 4) continue;
          if (rc.rThen > 0 && c.r < rc.rThen * 0.92) continue;
          scouts.push({ mint, score: flow + rc.dBuyers / 8 + c.r / 30 });
        }
        scouts.sort((a, b) => b.score - a.score);
        for (const s of scouts) {
          if (openSlots <= 0 || orders.length >= 15) break;
          const cap = Number(state.maxBuyLamports(s.mint)) / LAMPORTS;
          const amount = Math.min(SCOUT_SIZE, cap, free - tx - 0.3);
          if (amount < 0.012) continue;
          orders.push({
            side: 'buy',
            mint: s.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: SLIP_BPS,
          });
          free -= amount + tx;
          openSlots--;
          const c = coins.get(s.mint)!;
          held.set(s.mint, {
            entrySlot: slot,
            entryR: c.r,
            peakVq: c.vq,
            peakR: c.r,
            lastAdd: slot,
            lastAddR: c.r,
            scout: true,
          });
          tradedMints.add(s.mint);
        }
      }
    }

    return orders.slice(0, 16);
  },
});
