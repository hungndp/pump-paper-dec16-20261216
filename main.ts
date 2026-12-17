// Pump.fun 6H paper sprint bot (agent-fun/replay/v2, stdin/stdout NDJSON).
//
// Design: proven-runner pullback core with a pyramid add on winners, plus a
// small pacer tier that keeps the >=20-coin round-trip guardrail filled on a
// fresh 6h final window. No scout tier: small exploratory positions occupied
// the five position slots and, under one-buy-per-coin, blocked later core
// entries on the same coins (measured on the Dec 15 sibling: removing the
// scout tier and pacing faster was worth roughly +0.60 SOL on dev and won
// 7/8 paired stress copies).
//
// Deterministic: no clock, environment, or randomness. All decisions derive
// from the event stream and the harness account snapshot.

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

const LAMPORTS = 1_000_000_000;
const MAX_OPEN = 5;
const MAX_NEW_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 2500;
const FEE_MARK = 0.0125; // protocol+creator curve fees, for marking only

// Core tier: a coin that already ran hard, pulled back, and still has flow.
// Wider stop / later take-profit / lower reserve floor than v1: pullback
// entries routinely dip past -7% before running, and the 1%-of-reserve cap
// already bounds stake size on smaller coins (own-sim dev, 2026-12-18:
// +0.74 vs +0.37 SOL, plateau across stop 0.88-0.90 and floor 10-14).
const CORE_STAKE_SOL = 0.5;
const CORE_MIN_AGE = 40;
const CORE_MAX_AGE = 1800;
const CORE_MIN_REAL_SOL = 12;
const CORE_MAX_REAL_SOL = 120;
const CORE_PEAK_MULT = 2.5;
const CORE_NOW_MULT = 1.8;
const CORE_PULLBACK_MIN = 0.12;
const CORE_PULLBACK_MAX = 0.35;
const CORE_TP_RATIO = 1.15;
const CORE_STOP_RATIO = 0.89;
const CORE_HOLD_CAP = 450;
const CORE_STALL_SLOTS = 60;
const CORE_STALL_RATIO = 1.02;

// Pyramid add: scale into a core position that is already winning.
const ADD_TRIGGER_RATIO = 1.18;
const ADD_FRACTION = 0.5;
const ADD_TRAIL = 0.92;
const ADD_HOLD_CAP = 700;

// Pacer tier: guardrail insurance, sized so a 6h final still clears 20 coins.
const PACER_STAKE_SOL = 0.011;
const PACER_START_SLOT = 2000;
const PACER_INTERVAL = 1200;
const PACER_TARGET = 32;
const PACER_TP_RATIO = 1.03;
const PACER_STOP_RATIO = 0.97;
const PACER_HOLD_CAP = 25;
const PACER_MIN_REAL_SOL = 4;
const PACER_MIN_AGE = 100;
const PACER_NOW_MULT = 1.5;

const EQUITY_FLOOR_SOL = 9.2;
const PEAK_LOOKBACK_SLOTS = 240;
const PEAK_MAX_AGE_SLOTS = 40;
const FLOW_TRADES = 12;

interface TradeTick { buy: boolean; sol: number }
interface Coin {
  mint: string;
  creator: string;
  createSlot: number;
  createPrice: number;
  price: number;
  realSol: number;
  creatorSold: boolean;
  completed: boolean;
  ticks: TradeTick[];
  priceTrail: { slot: number; price: number }[];
  lastTradeSlot: number;
  knownCreate: boolean;
}
interface Position {
  mint: string;
  tier: "core" | "pacer";
  entrySlot: number;
  tokens: number;
  costSol: number;
  initialStakeSol: number;
  tpDone: boolean;
  added: boolean;
  bestRatio: number;
  pendingSell: boolean;
  pendingBuy: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const everBought = new Set<string>();
const pendingByClient = new Map<string, { mint: string; tier: "core" | "pacer" | "add"; stakeSol: number }>();
let firstSlot = -1;
let orderSeq = 0;
let cashSol = 10;
let committedTrips = 0;

function priceOf(virtualSol: string, virtualToken: string): number {
  const t = Number(virtualToken);
  return t > 0 ? Number(virtualSol) / t : 0;
}

function flowStats(coin: Coin): { buys: number; netSol: number; bigSell: boolean } {
  let buys = 0;
  let netSol = 0;
  let bigSell = false;
  for (const tick of coin.ticks) {
    if (tick.buy) { buys += 1; netSol += tick.sol; }
    else { netSol -= tick.sol; if (tick.sol >= 2) bigSell = true; }
  }
  return { buys, netSol, bigSell };
}

function recentPeak(coin: Coin, slot: number): { mult: number; age: number; pullback: number } {
  let peak = 0;
  let peakSlot = -1;
  for (const point of coin.priceTrail) {
    if (point.price > peak) { peak = point.price; peakSlot = point.slot; }
  }
  if (peak <= 0 || coin.createPrice <= 0) return { mult: 0, age: 1e9, pullback: 0 };
  return {
    mult: peak / coin.createPrice,
    age: slot - peakSlot,
    pullback: 1 - coin.price / peak,
  };
}

function cappedStakeSol(wantSol: number, realSol: number): number {
  // Harness cap: one order may not exceed 1% of the coin's real SOL reserve.
  return Math.min(wantSol, realSol * 0.01);
}

function markRatio(pos: Position, coin: Coin): number {
  if (pos.costSol <= 0 || pos.tokens <= 0) return 1;
  return (pos.tokens * coin.price * (1 - FEE_MARK)) / LAMPORTS / pos.costSol;
}

function openCount(): number {
  let n = 0;
  for (const pos of positions.values()) if (pos.tokens > 0 || pos.pendingBuy) n += 1;
  return n;
}

function markedEquitySol(): number {
  let equity = cashSol;
  for (const pos of positions.values()) {
    const coin = coins.get(pos.mint);
    if (coin && pos.tokens > 0) equity += (pos.tokens * coin.price * (1 - FEE_MARK)) / LAMPORTS;
  }
  return equity;
}

function coreCandidate(coin: Coin, slot: number): boolean {
  if (!coin.knownCreate) return false;
  const age = slot - coin.createSlot;
  if (age < CORE_MIN_AGE || age > CORE_MAX_AGE) return false;
  if (coin.realSol < CORE_MIN_REAL_SOL || coin.realSol > CORE_MAX_REAL_SOL) return false;
  if (coin.creatorSold || coin.completed || coin.createPrice <= 0) return false;
  if (coin.price / coin.createPrice < CORE_NOW_MULT) return false;
  const peak = recentPeak(coin, slot);
  if (peak.mult < CORE_PEAK_MULT || peak.age > PEAK_MAX_AGE_SLOTS) return false;
  if (peak.pullback < CORE_PULLBACK_MIN || peak.pullback > CORE_PULLBACK_MAX) return false;
  const flow = flowStats(coin);
  return flow.buys >= 7 && flow.netSol >= 0.3 && !flow.bigSell;
}

function pacerCandidate(coin: Coin, slot: number, urgent: boolean): boolean {
  const age = slot - coin.createSlot;
  if (age < 20 || coin.completed || coin.creatorSold) return false;
  if (coin.createPrice <= 0) return false;
  const flow = flowStats(coin);
  if (urgent) {
    // Behind the guardrail schedule: widen the net rather than finish a
    // 6h final under the 20-coin floor, which ranks below every qualifier.
    // The sampled universe is thin: strict pacer filters see only ~9-19
    // distinct coins in a 54k-slot window of the dev data, wide filters
    // see 31-63. A 0.011 SOL ticket losing a few percent is cheap
    // insurance against a guardrail miss.
    if (age < 20 || coin.realSol < 1.5 || coin.price / coin.createPrice < 0.8) return false;
    // Never let a pacer ticket burn a coin the core tier may want: one buy
    // per coin ever means a pacer grab can delete a future core runner.
    const peak = recentPeak(coin, slot);
    if (peak.mult >= CORE_PEAK_MULT && coin.price / coin.createPrice >= CORE_NOW_MULT) return false;
    return flow.buys >= 5 && !flow.bigSell;
  }
  if (age < PACER_MIN_AGE || coin.realSol < PACER_MIN_REAL_SOL) return false;
  if (coin.price / coin.createPrice < PACER_NOW_MULT) return false;
  return flow.buys >= 7 && flow.netSol >= 0.2 && !flow.bigSell;
}

function pacerBehindBy(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = slot - firstSlot;
  if (elapsed < PACER_START_SLOT) return 0;
  const target = Math.min(PACER_TARGET, 1 + Math.floor((elapsed - PACER_START_SLOT) / PACER_INTERVAL));
  return target - committedTrips;
}

function pacerDue(slot: number): boolean {
  if (firstSlot < 0) return false;
  const elapsed = slot - firstSlot;
  if (elapsed < PACER_START_SLOT) return false;
  const target = Math.min(PACER_TARGET, 1 + Math.floor((elapsed - PACER_START_SLOT) / PACER_INTERVAL));
  return committedTrips < target;
}

function handleEvent(ev: any): void {
  if (ev.event === "CreateEvent") {
    const price = priceOf(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves, ev.virtual_token_reserves);
    coins.set(ev.mint, {
      mint: ev.mint,
      creator: ev.creator ?? ev.user ?? "",
      createSlot: ev.slot ?? 0,
      createPrice: price,
      price,
      realSol: 0,
      creatorSold: false,
      completed: false,
      ticks: [],
      priceTrail: price > 0 ? [{ slot: ev.slot ?? 0, price }] : [],
      lastTradeSlot: ev.slot ?? 0,
      knownCreate: true,
    });
    return;
  }
  if (ev.event === "CompleteEvent") {
    const coin = coins.get(ev.mint);
    if (coin) coin.completed = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  let coin = coins.get(ev.mint);
  if (!coin) {
    // A coin created before the window has no CreateEvent in the stream.
    // The core tier still refuses it (no true create price or age), but the
    // pacer may use first-seen price/slot as a pseudo-create: in a fresh
    // 6h final, pre-existing coins are much of the liquid universe and the
    // guardrail needs them.
    coin = {
      mint: ev.mint, creator: ev.creator ?? "", createSlot: ev.slot ?? 0,
      createPrice: 0, price: 0, realSol: 0, creatorSold: false,
      completed: false, ticks: [], priceTrail: [], lastTradeSlot: ev.slot ?? 0,
      knownCreate: false,
    };
    coins.set(ev.mint, coin);
  }
  const slot = ev.slot ?? 0;
  coin.lastTradeSlot = slot;
  coin.price = priceOf(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves, ev.virtual_token_reserves);
  if (!coin.knownCreate && coin.createPrice <= 0 && coin.price > 0) coin.createPrice = coin.price;
  coin.realSol = Number(ev.real_quote_reserves ?? ev.real_sol_reserves ?? 0) / LAMPORTS;
  if (!ev.is_buy && coin.creator && ev.user === coin.creator) coin.creatorSold = true;
  coin.ticks.push({ buy: !!ev.is_buy, sol: Number(ev.sol_amount ?? ev.quote_amount ?? 0) / LAMPORTS });
  if (coin.ticks.length > FLOW_TRADES) coin.ticks.splice(0, coin.ticks.length - FLOW_TRADES);
  if (coin.price > 0) {
    coin.priceTrail.push({ slot, price: coin.price });
    while (coin.priceTrail.length && coin.priceTrail[0].slot < slot - PEAK_LOOKBACK_SLOTS) {
      coin.priceTrail.shift();
    }
  }
}

function handleFill(fill: any): void {
  const pending = pendingByClient.get(fill.client_id);
  pendingByClient.delete(fill.client_id);
  const mint = fill.mint;
  if (fill.status !== "filled") {
    // A refused buy never happened: the coin may be tried again later and
    // does not count toward the pacer guardrail target.
    if (pending && fill.side === "buy") {
      everBought.delete(mint);
      committedTrips = Math.max(0, committedTrips - 1);
      const pos = positions.get(mint);
      if (pos && pos.tokens <= 0) positions.delete(mint);
      else if (pos) pos.pendingBuy = false;
    }
    const pos = positions.get(mint);
    if (pos && fill.side === "sell") pos.pendingSell = false;
    return;
  }
  if (fill.side === "buy") {
    const tokens = Number(fill.token_amount ?? 0);
    const cost = (Number(fill.quote_lamports ?? 0) + Number(fill.fee_lamports ?? 0) + Number(fill.tx_fee_lamports ?? 0)) / LAMPORTS;
    const existing = positions.get(mint);
    if (existing && pending?.tier === "add") {
      existing.tokens += tokens;
      existing.costSol += cost;
      existing.added = true;
      existing.pendingBuy = false;
    } else {
      positions.set(mint, {
        mint,
        tier: pending?.tier === "pacer" ? "pacer" : "core",
        entrySlot: fill.slot ?? 0,
        tokens,
        costSol: cost,
        initialStakeSol: pending?.stakeSol ?? cost,
        tpDone: false,
        added: false,
        bestRatio: 1,
        pendingSell: false,
        pendingBuy: false,
      });
    }
  } else {
    const pos = positions.get(mint);
    if (!pos) return;
    pos.pendingSell = false;
    const sold = Number(fill.token_amount ?? 0);
    const fraction = pos.tokens > 0 ? Math.min(1, sold / pos.tokens) : 1;
    pos.tokens -= sold;
    pos.costSol *= 1 - fraction;
    if (pos.tokens <= 0 || fraction >= 0.999) positions.delete(mint);
    else pos.tpDone = true;
  }
}

function syncAccount(account: any): void {
  if (!account) return;
  cashSol = Number(account.cash_lamports ?? cashSol * LAMPORTS) / LAMPORTS;
  const seen = new Set<string>();
  for (const held of account.positions ?? []) {
    seen.add(held.mint);
    const pos = positions.get(held.mint);
    if (pos && !pos.pendingBuy) pos.tokens = Number(held.token_amount ?? pos.tokens);
  }
  for (const [mint, pos] of positions) {
    if (!seen.has(mint) && !pos.pendingBuy && !pos.pendingSell) positions.delete(mint);
  }
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];
  const equity = markedEquitySol();
  const riskOn = equity >= EQUITY_FLOOR_SOL;

  // Exits first: they free position slots for entries in the same batch.
  for (const pos of [...positions.values()]) {
    if (pos.tokens <= 0 || pos.pendingSell) continue;
    const coin = coins.get(pos.mint);
    if (!coin || coin.price <= 0) continue;
    const ratio = markRatio(pos, coin);
    pos.bestRatio = Math.max(pos.bestRatio, ratio);
    const held = slot - pos.entrySlot;
    let sellFraction = 0;
    if (coin.creatorSold || coin.completed) sellFraction = 1;
    else if (pos.tier === "pacer") {
      if (ratio >= PACER_TP_RATIO || ratio <= PACER_STOP_RATIO || held >= PACER_HOLD_CAP) sellFraction = 1;
    } else if (pos.added) {
      if (ratio <= pos.bestRatio * ADD_TRAIL || held >= ADD_HOLD_CAP) sellFraction = 1;
    // A jump straight through the add trigger pyramids instead of taking
    // profit: the add block below runs in this same batch. A slow grind
    // into the take-profit band still banks half.
    } else if (!pos.tpDone && ratio >= CORE_TP_RATIO && ratio < ADD_TRIGGER_RATIO) sellFraction = 0.5;
    else if (ratio <= CORE_STOP_RATIO || held >= CORE_HOLD_CAP) sellFraction = 1;
    else if (!pos.tpDone && held >= CORE_STALL_SLOTS && ratio < CORE_STALL_RATIO) sellFraction = 1;
    if (sellFraction > 0) {
      const amount = Math.floor(pos.tokens * sellFraction);
      if (amount > 0) {
        pos.pendingSell = true;
        orders.push({
          side: "sell", client_id: `s${++orderSeq}`, mint: pos.mint,
          token_amount: String(amount), max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
  }

  // Pyramid adds ride winners instead of raising the initial stake.
  if (riskOn) {
    for (const pos of positions.values()) {
      if (pos.tier !== "core" || pos.added || pos.tpDone || pos.pendingBuy || pos.pendingSell) continue;
      if (pos.tokens <= 0) continue;
      const coin = coins.get(pos.mint);
      if (!coin || coin.creatorSold || coin.completed) continue;
      if (markRatio(pos, coin) < ADD_TRIGGER_RATIO) continue;
      const flow = flowStats(coin);
      if (flow.buys < 7 || flow.bigSell) continue;
      const stake = cappedStakeSol(pos.initialStakeSol * ADD_FRACTION, coin.realSol);
      if (stake < 0.01 || stake > cashSol) continue;
      pos.pendingBuy = true;
      const clientId = `a${++orderSeq}`;
      pendingByClient.set(clientId, { mint: pos.mint, tier: "add", stakeSol: stake });
      orders.push({
        side: "buy", client_id: clientId, mint: pos.mint,
        quote_lamports: String(Math.floor(stake * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  // New entries only on coins that traded very recently: a stale quote is
  // not a signal, and scanning the whole universe every batch is wasteful
  // when batches arrive per slot. Freshest trade first.
  let newEntries = 0;
  const candidates = [...coins.values()]
    .filter((coin) => slot - coin.lastTradeSlot <= 40)
    .sort((a, b) => a.lastTradeSlot - b.lastTradeSlot);
  if (riskOn) {
    for (const coin of candidates) {
      if (newEntries >= MAX_NEW_PER_BATCH || openCount() >= MAX_OPEN) break;
      if (everBought.has(coin.mint) || positions.has(coin.mint)) continue;
      if (!coreCandidate(coin, slot)) continue;
      const stake = cappedStakeSol(CORE_STAKE_SOL, coin.realSol);
      if (stake < 0.01 || stake > cashSol) continue;
      everBought.add(coin.mint);
      committedTrips += 1;
      positions.set(coin.mint, {
        mint: coin.mint, tier: "core", entrySlot: slot, tokens: 0, costSol: 0,
        initialStakeSol: stake, tpDone: false, added: false, bestRatio: 1,
        pendingSell: false, pendingBuy: true,
      });
      const clientId = `b${++orderSeq}`;
      pendingByClient.set(clientId, { mint: coin.mint, tier: "core", stakeSol: stake });
      orders.push({
        side: "buy", client_id: clientId, mint: coin.mint,
        quote_lamports: String(Math.floor(stake * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      newEntries += 1;
    }
  }

  // Pacer: at most one open, only while behind the guardrail schedule.
  const pacerOpen = [...positions.values()].some((p) => p.tier === "pacer");
  if (!pacerOpen && newEntries < MAX_NEW_PER_BATCH && openCount() < MAX_OPEN && pacerDue(slot)) {
    for (const coin of candidates) {
      if (everBought.has(coin.mint) || positions.has(coin.mint)) continue;
      if (!pacerCandidate(coin, slot, pacerBehindBy(slot) >= 3)) continue;
      const stake = cappedStakeSol(PACER_STAKE_SOL, coin.realSol);
      if (stake < 0.0105 || stake > cashSol) continue;
      everBought.add(coin.mint);
      committedTrips += 1;
      positions.set(coin.mint, {
        mint: coin.mint, tier: "pacer", entrySlot: slot, tokens: 0, costSol: 0,
        initialStakeSol: stake, tpDone: false, added: false, bestRatio: 1,
        pendingSell: false, pendingBuy: true,
      });
      const clientId = `p${++orderSeq}`;
      pendingByClient.set(clientId, { mint: coin.mint, tier: "pacer", stakeSol: stake });
      orders.push({
        side: "buy", client_id: clientId, mint: coin.mint,
        quote_lamports: String(Math.floor(stake * LAMPORTS)), max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      break;
    }
  }
  return orders.slice(0, 16);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "hello") {
      cashSol = Number(msg.capital?.lamports ?? 10 * LAMPORTS) / LAMPORTS;
    } else if (msg.type === "batch") {
      if (firstSlot < 0) firstSlot = msg.slot ?? 0;
      for (const ev of msg.events ?? []) handleEvent(ev);
      for (const mark of msg.marks ?? []) {
        const coin = coins.get(mark.mint);
        if (coin) {
          coin.price = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
          coin.realSol = Number(mark.real_quote_reserves ?? 0) / LAMPORTS;
        }
      }
      for (const fill of msg.fills ?? []) handleFill(fill);
      syncAccount(msg.account);
      const orders = decide(msg.slot ?? firstSlot);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
