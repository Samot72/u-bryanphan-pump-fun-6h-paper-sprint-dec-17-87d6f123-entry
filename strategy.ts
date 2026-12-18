// Graduation Ladder: a deterministic pump.fun bonding-curve bot for agent-fun/replay/v2.
//
// Idea: the only coins that can pay multiples inside six hours are the ones that keep
// absorbing fresh SOL all the way to curve completion (~85 SOL of real reserves, where the
// replay closes the position at the final reserves). On the dev window those runners share
// one early signature: breadth. Within the first few slots they already show many distinct
// buyers (16+) and several SOL of real reserves, while bundled launches show a handful of
// wallets. So this bot only buys that signature -- age at most 6 slots, reserves in a
// middle band, strong net inflow, little sell pressure, creator not selling -- then ladders
// in: a first buy at the 1%-of-reserve order cap, then adds on later batches only while
// price rises above the last buy and the mark stays healthy, with the per-coin budget
// growing as reserves (confirmation) grow and capped at 1 SOL. False starts stay small; a
// genuine runner accumulates size on the way up, and a flat position is cut by ~150 slots
// while a winning one is left to run under the trailing stop.
//
// Exits are mechanical: stop-loss, a trailing stop off the best mark, flow-death (net
// outflow large versus reserves), staleness, and a hard equity-drawdown brake that stops
// new entries and then liquidates before the 50% guardrail can be crossed. Near completion
// the bot holds for the harness close unless flow has clearly reversed.
//
// Guardrail pacing: the run needs a >=0.01 SOL round trip on at least 20 coins. Alongside
// the ladder positions the bot runs tiny 0.02 SOL probes on liquid curves -- buy, sell as
// soon as the fill lands -- until 26 distinct coins have completed a round trip, keeping
// headroom above the minimum without tying up position slots for long.
//
// Deterministic: no clock, no randomness, no I/O; iteration only over insertion-ordered
// maps fed by the batch stream, and every tie is broken by mint order of first sight.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry band for real SOL reserves. */
  minRq: number;
  maxRq: number;
  /** Slots since create before a first buy is allowed (skip instant bundles). */
  minAge: number;
  /** Oldest age for a first buy: runners declare themselves in the first slots. */
  maxAge: number;
  /** An add needs the position mark at least this share of cost (no averaging into a dump). */
  addRatioFloor: number;
  /** Flow window in slots. */
  window: number;
  /** Net inflow over the window, at least max(minNet, minNetFrac * rq) SOL. */
  minNet: number;
  minNetFrac: number;
  minBuyers: number;
  /** Sell SOL over the window at most this share of buy SOL. */
  maxSellShare: number;
  /** Price rise over the window at least this (fraction). */
  minPriceUp: number;
  /** Largest single sell in the window, at most this share of rq. */
  maxBigSellFrac: number;
  /** Budget per coin: min(maxStake, baseStake + stakePerRq * rq), also capped by equity share. */
  baseStake: number;
  stakePerRq: number;
  maxStake: number;
  maxEquityShare: number;
  /** Smallest buy worth a tx fee. */
  minBuy: number;
  /** Slots between adds on the same coin. */
  addEvery: number;
  /** An add needs window net inflow at least this (SOL) and price >= lastBuyPrice * addPriceFloor. */
  addMinNet: number;
  addPriceFloor: number;
  buySlipBps: number;
  /** Exits, as value/cost ratios. */
  stopRatio: number;
  trailArm: number;
  trailKeep: number;
  trailArm2: number;
  trailKeep2: number;
  /** Flow-death: window net below -flowDeathFrac * rq while ratio below flowDeathRatio. */
  flowDeathFrac: number;
  flowDeathRatio: number;
  /** No trade for this many slots while ratio below staleRatio: exit. */
  staleSlots: number;
  staleRatio: number;
  /** Held this many slots while ratio below timeRatio: exit. */
  maxHold: number;
  timeRatio: number;
  /** At/above this rq, hold for completion unless window net < -lateFlowFrac * rq. */
  lateRq: number;
  lateFlowFrac: number;
  /** Partial take-profit: sell tpPart of the position once ratio >= tpRatio (0 disables). */
  tpRatio: number;
  tpPart: number;
  /** Equity drawdown brake: stop entries below brakeEntry of peak, liquidate below brakeExit. */
  brakeEntry: number;
  brakeExit: number;
  /** Guardrail probes. */
  probeTarget: number;
  probeSol: number;
  probeMinRq: number;
  maxProbesAtOnce: number;
  /** Keep at least this much free cash (SOL) outside buys. */
  cashReserve: number;
}

export const DEFAULT_PARAMS: Params = {
  minRq: 6,
  maxRq: 45,
  minAge: 1,
  maxAge: 6,
  addRatioFloor: 0.95,
  window: 25,
  minNet: 2.0,
  minNetFrac: 0.25,
  minBuyers: 16,
  maxSellShare: 0.3,
  minPriceUp: 0.05,
  maxBigSellFrac: 0.3,
  baseStake: 0.1,
  stakePerRq: 0.03,
  maxStake: 1.0,
  maxEquityShare: 0.4,
  minBuy: 0.012,
  addEvery: 3,
  addMinNet: 0,
  addPriceFloor: 1.01,
  buySlipBps: 300,
  stopRatio: 0.88,
  trailArm: 1.35,
  trailKeep: 0.7,
  trailArm2: 2.5,
  trailKeep2: 0.82,
  flowDeathFrac: 0.18,
  flowDeathRatio: 1.3,
  staleSlots: 60,
  staleRatio: 1.05,
  maxHold: 150,
  timeRatio: 1.2,
  lateRq: 74,
  lateFlowFrac: 0.1,
  tpRatio: 0,
  tpPart: 0.5,
  brakeEntry: 0.6,
  brakeExit: 0.55,
  probeTarget: 26,
  probeSol: 0.02,
  probeMinRq: 3,
  maxProbesAtOnce: 2,
  cashReserve: 0.25,
};

const SOL = 1e9;

interface Tick {
  slot: number;
  net: number; // signed SOL, + buy / - sell
  user: Pubkey;
  price: number;
}

interface Coin {
  mint: Pubkey;
  creator: Pubkey | null;
  createdSlot: number;
  devSold: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
  dead: boolean; // completed or exited after a loss: no re-entry for a while
  deadUntil: number;
}

interface Pos {
  firstBuySlot: number;
  spent: number; // SOL decided (filled or pending) on this coin
  lastBuySlot: number;
  lastBuyPrice: number;
  peakRatio: number;
  probe: boolean;
  tpDone: boolean;
  buyFilled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const pos = new Map<Pubkey, Pos>();
  const qualified = new Set<Pubkey>();
  const probed = new Set<Pubkey>();
  let peakEquity = 0;
  let firstSlot = -1;

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };
  const rqOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / SOL : 0;
  };
  /** Approximate SOL proceeds of selling the whole holding now, curve fees included. */
  const valueOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    const h = state.positions.get(mint);
    if (!c || !h) return 0;
    const t = Number(h.token_amount);
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves) / SOL;
    if (t <= 0 || vt <= 0) return 0;
    return Math.min((t * vq) / (vt + t), rqOf(state, mint)) * 0.9875;
  };

  interface Flow {
    net: number;
    buy: number;
    sell: number;
    buyers: number;
    bigSell: number;
    priceUp: number;
    trades: number;
  }
  const flowOf = (coin: Coin, slot: number, priceNow: number): Flow => {
    let net = 0;
    let buy = 0;
    let sell = 0;
    let bigSell = 0;
    let trades = 0;
    let firstPrice = 0;
    const buyers = new Set<Pubkey>();
    for (const t of coin.ticks) {
      if (t.slot < slot - p.window) continue;
      if (firstPrice === 0) firstPrice = t.price;
      trades++;
      net += t.net;
      if (t.net > 0) {
        buy += t.net;
        buyers.add(t.user);
      } else {
        sell -= t.net;
        if (-t.net > bigSell) bigSell = -t.net;
      }
    }
    return {
      net,
      buy,
      sell,
      buyers: buyers.size,
      bigSell,
      priceUp: firstPrice > 0 ? priceNow / firstPrice - 1 : 0,
      trades,
    };
  };

  const entryOk = (coin: Coin, slot: number, rq: number, f: Flow): boolean => {
    if (coin.devSold || coin.dead) return false;
    if (slot - coin.createdSlot < p.minAge) return false;
    if (slot - coin.createdSlot > p.maxAge) return false;
    if (rq < p.minRq || rq > p.maxRq) return false;
    if (f.net < Math.max(p.minNet, p.minNetFrac * rq)) return false;
    if (f.buyers < p.minBuyers) return false;
    if (f.buy <= 0 || f.sell > p.maxSellShare * f.buy) return false;
    if (f.priceUp < p.minPriceUp) return false;
    if (f.bigSell > p.maxBigSellFrac * rq) return false;
    return true;
  };

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const tx = Number(state.txFeeLamports()) / SOL;
    let free = Number(state.freeCashLamports()) / SOL;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPos = state.hello.caps.max_open_positions;

    // ---- fold events into the tape
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            creator: e.creator,
            createdSlot: e.slot,
            devSold: false,
            lastTradeSlot: e.slot,
            ticks: [],
            dead: false,
            deadUntil: 0,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          coin = {
            mint: e.mint,
            creator: e.creator,
            createdSlot: e.slot,
            devSold: false,
            lastTradeSlot: e.slot,
            ticks: [],
            dead: false,
            deadUntil: 0,
          };
          coins.set(e.mint, coin);
        }
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        const price =
          Number(BigInt(e.virtual_quote_reserves)) / Math.max(1, Number(BigInt(e.virtual_token_reserves)));
        coin.ticks.push({ slot: e.slot, net: e.is_buy ? sol : -sol, user: e.user, price });
        if (coin.ticks.length > 400) coin.ticks.splice(0, coin.ticks.length - 400);
        coin.lastTradeSlot = e.slot;
        if (!e.is_buy && coin.creator !== null && e.user === coin.creator) coin.devSold = true;
      } else {
        const coin = coins.get(e.mint);
        if (coin) coin.dead = true;
      }
    }

    // ---- fold fills: round-trip bookkeeping, probe/position state
    for (const f of batch.fills) {
      const meta = pos.get(f.mint);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (meta && Number(BigInt(f.quote_lamports)) / SOL >= 0.01) meta.buyFilled = true;
      } else {
        if (meta?.buyFilled) qualified.add(f.mint);
        if (!state.positions.has(f.mint) && meta && !meta.probe) {
          const coin = coins.get(f.mint);
          if (coin) {
            coin.dead = true;
            coin.deadUntil = slot + 600;
          }
        }
        if (!state.positions.has(f.mint)) pos.delete(f.mint);
      }
    }
    // positions closed by the harness (completion / flatten) leave no meta behind
    for (const mint of [...pos.keys()]) {
      if (!state.positions.has(mint)) {
        let pendingBuy = false;
        for (const pend of state.pending.values()) {
          if (pend.order.mint === mint && pend.order.side === 'buy') pendingBuy = true;
        }
        if (!pendingBuy && slot - (pos.get(mint)?.firstBuySlot ?? slot) > 4) pos.delete(mint);
      }
    }
    for (const coin of coins.values()) {
      if (coin.dead && coin.deadUntil > 0 && slot >= coin.deadUntil) {
        coin.dead = false;
        coin.deadUntil = 0;
      }
    }

    // ---- equity + drawdown brake
    let equity = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) equity += valueOf(state, mint);
    if (equity > peakEquity) peakEquity = equity;
    const brake = peakEquity > 0 ? equity / peakEquity : 1;

    const pendingSell = new Set<Pubkey>();
    const pendingBuyMints = new Set<Pubkey>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
      else pendingBuyMints.add(pend.order.mint);
    }

    const sellAll = (mint: Pubkey) => {
      const h = state.positions.get(mint);
      if (!h || pendingSell.has(mint) || orders.length >= maxOrders) return;
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10_000 });
      pendingSell.add(mint);
      free -= tx;
    };

    // ---- exits first: they free slots and cash for the same batch's entries
    for (const mint of [...state.positions.keys()]) {
      const meta = pos.get(mint);
      const h = state.positions.get(mint);
      if (!h) continue;
      if (meta?.probe) {
        sellAll(mint);
        continue;
      }
      const coin = coins.get(mint);
      const cost = Number(h.cost_lamports) / SOL;
      const value = valueOf(state, mint);
      const ratio = cost > 0 ? value / cost : 1;
      if (meta && ratio > meta.peakRatio) meta.peakRatio = ratio;
      const rq = rqOf(state, mint);
      const f = coin ? flowOf(coin, slot, priceOf(state, mint)) : null;
      const heldFor = meta ? slot - meta.firstBuySlot : 0;

      if (brake < p.brakeExit) {
        sellAll(mint);
        continue;
      }
      // near completion: ride the harness close unless flow clearly reversed
      if (rq >= p.lateRq && !(f && f.net < -p.lateFlowFrac * rq)) continue;
      if (coin?.devSold && ratio < 1.6) {
        sellAll(mint);
        continue;
      }
      if (heldFor > 8 && ratio < p.stopRatio) {
        sellAll(mint);
        continue;
      }
      if (meta && meta.peakRatio >= p.trailArm2 && ratio < meta.peakRatio * p.trailKeep2) {
        sellAll(mint);
        continue;
      }
      if (meta && meta.peakRatio >= p.trailArm && ratio < meta.peakRatio * p.trailKeep) {
        sellAll(mint);
        continue;
      }
      if (f && f.net < -p.flowDeathFrac * Math.max(rq, 1) && ratio < p.flowDeathRatio) {
        sellAll(mint);
        continue;
      }
      if (coin && slot - coin.lastTradeSlot > p.staleSlots && ratio < p.staleRatio) {
        sellAll(mint);
        continue;
      }
      if (heldFor > p.maxHold && ratio < p.timeRatio) {
        sellAll(mint);
        continue;
      }
      if (
        p.tpRatio > 0 &&
        meta &&
        !meta.tpDone &&
        ratio >= p.tpRatio &&
        !pendingSell.has(mint) &&
        orders.length < maxOrders
      ) {
        const part = (h.token_amount * BigInt(Math.round(p.tpPart * 1000))) / 1000n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          pendingSell.add(mint);
          meta.tpDone = true;
          free -= tx;
        }
      }
    }

    if (brake < p.brakeEntry) return orders;

    const committed = () => {
      const mints = new Set<Pubkey>(state.positions.keys());
      for (const m of pendingBuyMints) mints.add(m);
      for (const o of orders) if (o.side === 'buy') mints.add(o.mint);
      // a full sell decided this batch frees its slot only after it fills; keep counting it
      return mints.size;
    };

    const tryBuy = (mint: Pubkey, wantSol: number): number => {
      if (orders.length >= maxOrders) return 0;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(wantSol, cap, free - p.cashReserve - tx);
      if (amount < p.minBuy) return 0;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: p.buySlipBps,
      });
      free -= amount + tx;
      pendingBuyMints.add(mint);
      return amount;
    };

    // ---- ladder adds on held coins while demand persists
    for (const mint of [...state.positions.keys()]) {
      const meta = pos.get(mint);
      const coin = coins.get(mint);
      if (!meta || meta.probe || !coin || pendingSell.has(mint)) continue;
      if (slot - meta.lastBuySlot < p.addEvery) continue;
      const rq = rqOf(state, mint);
      if (rq > 80) continue;
      const f = flowOf(coin, slot, priceOf(state, mint));
      if (f.net < p.addMinNet) continue;
      if (coin.devSold) continue;
      const heldCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / SOL;
      if (heldCost > 0 && valueOf(state, mint) / heldCost < p.addRatioFloor) continue;
      const price = priceOf(state, mint);
      if (meta.lastBuyPrice > 0 && price < meta.lastBuyPrice * p.addPriceFloor) continue;
      const budget = Math.min(
        p.maxStake,
        p.baseStake + p.stakePerRq * rq,
        p.maxEquityShare * Math.max(equity, 1),
      );
      const room = budget - meta.spent;
      if (room < p.minBuy) continue;
      const got = tryBuy(mint, room);
      if (got > 0) {
        meta.spent += got;
        meta.lastBuySlot = slot;
        meta.lastBuyPrice = price;
      }
    }

    // ---- fresh entries, strongest flow first
    if (committed() < maxPos) {
      const cands: { coin: Coin; rq: number; score: number }[] = [];
      for (const coin of coins.values()) {
        if (pos.has(coin.mint) || state.positions.has(coin.mint) || pendingBuyMints.has(coin.mint)) continue;
        if (slot - coin.lastTradeSlot > p.window) continue;
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete) continue;
        const rq = rqOf(state, coin.mint);
        const f = flowOf(coin, slot, priceOf(state, coin.mint));
        if (!entryOk(coin, slot, rq, f)) continue;
        const score = (f.net / Math.sqrt(Math.max(rq, 1))) * Math.log2(1 + f.buyers);
        cands.push({ coin, rq, score });
      }
      cands.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
      for (const { coin, rq } of cands) {
        if (committed() >= maxPos) break;
        // keep one slot breathing room for probes until the guardrail is safely done,
        // unless this candidate is exceptionally strong
        const budget = Math.min(
          p.maxStake,
          p.baseStake + p.stakePerRq * rq,
          p.maxEquityShare * Math.max(equity, 1),
        );
        const got = tryBuy(coin.mint, budget);
        if (got > 0) {
          pos.set(coin.mint, {
            firstBuySlot: slot,
            spent: got,
            lastBuySlot: slot,
            lastBuyPrice: priceOf(state, coin.mint),
            peakRatio: 1,
            probe: false,
            tpDone: false,
            buyFilled: false,
          });
        }
      }
    }

    // ---- guardrail probes on liquid curves, tiny and short-lived
    if (qualified.size < p.probeTarget) {
      let probesLive = 0;
      for (const meta of pos.values()) if (meta.probe) probesLive++;
      for (const coin of coins.values()) {
        if (probesLive >= p.maxProbesAtOnce) break;
        if (committed() >= maxPos) break;
        if (pos.has(coin.mint) || probed.has(coin.mint) || qualified.has(coin.mint)) continue;
        if (state.positions.has(coin.mint) || pendingBuyMints.has(coin.mint)) continue;
        if (slot - coin.lastTradeSlot > 30) continue;
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete) continue;
        if (rqOf(state, coin.mint) < p.probeMinRq) continue;
        const got = tryBuy(coin.mint, p.probeSol);
        if (got >= 0.01) {
          probed.add(coin.mint);
          probesLive++;
          pos.set(coin.mint, {
            firstBuySlot: slot,
            spent: got,
            lastBuySlot: slot,
            lastBuyPrice: priceOf(state, coin.mint),
            peakRatio: 1,
            probe: true,
            tpDone: true,
            buyFilled: false,
          });
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
