#!/usr/bin/env node
// predicted-bot-week02 — single-tick paper-trading bot for the make.fun
// "predicted-crypto-week-02" race on predicted.gg.
//
// How it runs
// -----------
// One invocation = one tick, then exit. Schedule it with cron every
// 10 minutes, e.g.:
//   */10 * * * * cd /path/to/predicted-bot-week02 && CT_API_KEY=... \
//     RACE_COMMIT8=abcd1234 node node/bot.mjs >> bot.log 2>&1
// Price history and the order counter persist in state.json between ticks.
//
// Strategy (long/flat spot, built for MPPM with gamma = 10)
// ----------------------------------------------------------
// The race score is annualized MPPM(gamma=10) with a max-drawdown penalty.
// Gamma = 10 punishes variance hard ((gamma/2) * sigma^2), so this bot is
// deliberately boring: no leverage, no shorts, no perps, small positions.
//
//   Universe: BTC, ETH, SOL spot (BTC-USD / ETH-USD / SOL-USD).
//   Signal:   EMA(5) vs EMA(20, shortened to the available history) plus
//             momentum (price now vs 6 ticks ago), on 10-minute ticks.
//             Trend up   (fast > slow and momentum > 0) -> target 15% equity.
//             Trend down (otherwise)                    -> target 0 (flat).
//             Fewer than 6 price points of history      -> target 10% equity,
//             so the bot establishes positions (and race fills) right away
//             instead of sitting out the first hour.
//   Caps:     <= 15% equity per coin, <= 45% equity total, <= 20% per order.
//   Deadband: only rebalance when the gap to target exceeds 2% of equity,
//             which keeps turnover (and variance from churn) low.
//   Bad ticks: a >20% jump from the last accepted price skips that coin
//             for the tick and is not recorded in history (one bad print
//             must not poison the EMAs or trigger a trade at a fake price).
//             The suspect price is remembered: if the next tick prints near
//             the same level, the move is a genuine rebase and trading
//             resumes; if price returns near the old level, it is discarded.
//
// Every race order is tagged client_order_id = "mf1.<commit8>.<n>" where
// commit8 is the first 8 hex chars of the submitted commit (RACE_COMMIT8)
// and n is a persisted, monotonically increasing counter.
//
// Environment
// -----------
//   CT_API_KEY        (required) predicted.gg agent API key. Never commit it.
//   RACE_COMMIT8      (required to trade) 8 hex chars of the submitted commit.
//   PREDICTED_API_URL (optional) API base, default https://api.predicted.gg
//   BOT_STATE_FILE    (optional) state path, default ../state.json (repo root)
//   BOT_DRY_RUN=1     (optional) print the plan, place no orders. If the
//                     account lookup fails in dry-run (e.g. a fake key), the
//                     bot assumes equity = 100000 and no positions so the
//                     plan is still printable.
//
// Prices come from Kraken's public ticker (predicted.gg serves no quotes).
// If prices cannot be fetched, the tick aborts without ordering.
// Hard stop: no orders at/after 2027-01-04T21:54:00Z (race deadline buffer).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- constants

const COINS = ['BTC', 'ETH', 'SOL'];
const KRAKEN_PAIRS = 'XBTUSD,ETHUSD,SOLUSD';
// Kraken answers under its legacy asset names; match result keys by fragment.
const KRAKEN_KEY_HINT = { BTC: ['XBT', 'BTC'], ETH: ['ETH'], SOL: ['SOL'] };

const DEADLINE_MS = Date.parse('2027-01-04T21:54:00Z');
const MAX_PER_COIN = 0.15; // fraction of equity
const MAX_TOTAL = 0.45; // fraction of equity across all coins
const MAX_ORDER = 0.2; // fraction of equity per single order
const WARMUP_TARGET = 0.1; // target while history < MIN_HISTORY points
const DEADBAND = 0.02; // ignore target gaps within 2% of equity
const MIN_HISTORY = 6; // points needed before the trend signal is trusted
const MOMENTUM_LAG = 6; // compare price now vs this many ticks ago
const EMA_FAST = 5;
const EMA_SLOW = 20;
const HISTORY_CAP = 240; // keep at most ~40h of 10-minute points per coin
const MAX_TICK_JUMP = 0.2; // >20% vs last accepted price = suspect bad tick
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

const here = dirname(fileURLToPath(import.meta.url));
const API_URL = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = (process.env.CT_API_KEY || '').trim();
const DRY_RUN = process.env.BOT_DRY_RUN === '1';
const STATE_FILE = process.env.BOT_STATE_FILE
  ? resolve(process.env.BOT_STATE_FILE)
  : join(here, '..', 'state.json');

// ---------------------------------------------------------------- state I/O

function freshState() {
  // Seed the counter from the clock so a lost state file can never cause a
  // client_order_id to be reused (the API rejects duplicates).
  return {
    counter: Math.floor(Date.now() / 1000),
    prices: { BTC: [], ETH: [], SOL: [] },
    suspect: { BTC: null, ETH: null, SOL: null },
    lastTick: null,
  };
}

function loadState() {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    const state = freshState();
    if (Number.isFinite(parsed?.counter)) state.counter = parsed.counter;
    for (const coin of COINS) {
      const points = parsed?.prices?.[coin];
      if (Array.isArray(points)) {
        state.prices[coin] = points.filter(
          (pt) => pt && Number.isFinite(pt.t) && Number.isFinite(pt.p) && pt.p > 0,
        );
      }
    }
    for (const coin of COINS) {
      const suspect = parsed?.suspect?.[coin];
      if (suspect && Number.isFinite(suspect.p) && suspect.p > 0) {
        state.suspect[coin] = {
          t: Number.isFinite(suspect.t) ? suspect.t : 0,
          p: suspect.p,
        };
      }
    }
    if (typeof parsed?.lastTick === 'string') state.lastTick = parsed.lastTick;
    return state;
  } catch {
    return freshState(); // missing/corrupt state is not fatal
  }
}

function saveState(state) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error(`warning: could not write state file ${STATE_FILE}: ${err.message}`);
  }
}

// ---------------------------------------------------------------- http help

async function getJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

function apiGet(path) {
  return getJson(`${API_URL}${path}`, { authorization: `Bearer ${API_KEY}` });
}

async function apiPost(path, body) {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* keep raw text for the log */ }
  if (!res.ok) {
    throw new Error(`POST ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return parsed;
}

// ---------------------------------------------------------------- market data

/** Last-trade prices from Kraken's public ticker: { BTC: n, ETH: n, SOL: n }. */
async function fetchPrices() {
  const doc = await getJson(`https://api.kraken.com/0/public/Ticker?pair=${KRAKEN_PAIRS}`);
  const result = doc?.result;
  if (!result || typeof result !== 'object') {
    throw new Error(`Kraken ticker failed: ${(doc?.error || []).join(', ') || 'empty result'}`);
  }
  const prices = {};
  for (const coin of COINS) {
    const key = Object.keys(result).find((k) =>
      KRAKEN_KEY_HINT[coin].some((hint) => k.toUpperCase().includes(hint)),
    );
    const last = Number(result[key]?.c?.[0]); // c = [last price, lot volume]
    if (!Number.isFinite(last) || last <= 0) {
      throw new Error(`Kraken ticker has no usable last price for ${coin}`);
    }
    prices[coin] = last;
  }
  return prices;
}

// ---------------------------------------------------------------- account

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Equity from whatever shape /v1/account returns; null if unparseable. */
function parseEquity(account) {
  const a = account?.account ?? account?.data ?? account ?? {};
  const direct = toNumber(a.equity ?? a.total_equity ?? a.net_liquidation ?? a.portfolio_value);
  if (direct !== null && direct > 0) return direct;
  const cash = toNumber(a.cash ?? a.cash_balance ?? a.buying_power);
  const marketValue = toNumber(a.net_market_value ?? a.market_value ?? a.positions_value) ?? 0;
  if (cash !== null && cash + marketValue > 0) return cash + marketValue;
  return null;
}

/** Positions as { BTC: qty, ETH: qty, SOL: qty } from any plausible shape. */
function parsePositions(doc) {
  const list = Array.isArray(doc)
    ? doc
    : doc?.positions ?? doc?.items ?? doc?.data ?? [];
  const held = { BTC: 0, ETH: 0, SOL: 0 };
  if (!Array.isArray(list)) return held;
  for (const pos of list) {
    const symbol = String(pos?.symbol ?? pos?.asset ?? '').toUpperCase();
    const coin = COINS.find((c) => symbol === c || symbol.startsWith(`${c}-`) || symbol.startsWith(`${c}/`));
    if (!coin) continue;
    const qty = toNumber(pos?.qty ?? pos?.quantity ?? pos?.position_qty ?? pos?.amount);
    if (qty !== null) held[coin] += qty;
  }
  return held;
}

// ---------------------------------------------------------------- strategy

/** Exponential moving average of `values` with the given period. */
function ema(values, period) {
  const k = 2 / (Math.min(period, values.length) + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i += 1) {
    acc = values[i] * k + acc * (1 - k);
  }
  return acc;
}

/**
 * Target weight (fraction of equity) for one coin.
 * Warm-up (< MIN_HISTORY points): small starter position so fills happen.
 * Afterwards: full size only while EMA trend and momentum agree upward.
 */
function targetWeight(history) {
  if (history.length < MIN_HISTORY) return WARMUP_TARGET;
  const fast = ema(history, EMA_FAST);
  const slow = ema(history, EMA_SLOW);
  const reference = history[Math.max(0, history.length - 1 - MOMENTUM_LAG)];
  const momentum = history[history.length - 1] / reference - 1;
  return fast > slow && momentum > 0 ? MAX_PER_COIN : 0;
}

/** Floor a quantity to 6 decimals and format it as the API expects. */
function formatQty(qty) {
  const floored = Math.floor(qty * 1e6) / 1e6;
  return floored > 0 ? floored.toFixed(6) : null;
}

// ---------------------------------------------------------------- main tick

async function tick() {
  const now = new Date();
  const log = {
    time: now.toISOString(),
    dryRun: DRY_RUN,
    prices: null,
    equity: null,
    targets: {},
    positionValues: {},
    skipped: {},
    rebased: [],
    orders: [],
  };

  // Deadline guard first: never trade into/after the race cutoff.
  if (now.getTime() >= DEADLINE_MS) {
    log.note = 'past deadline 2027-01-04T21:54:00Z; no orders';
    console.log(JSON.stringify(log));
    return;
  }
  if (!API_KEY) throw new Error('CT_API_KEY is required');

  // Tagging guard: without a valid commit8 every order would be untagged
  // and worthless for attribution, so refuse to trade at all. Dry-run may
  // proceed with a placeholder so the plan can still be inspected.
  const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  const commit8Valid = COMMIT8_RE.test(commit8);
  if (!commit8Valid && !DRY_RUN) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex chars (first 8 of the submitted commit SHA); refusing to place untagged orders');
  }
  const tagPrefix = commit8Valid ? commit8 : '00000000';
  if (!commit8Valid) log.note = 'RACE_COMMIT8 missing/invalid; dry-run plan uses placeholder tag';

  const state = loadState();

  // Prices first: if the feed is down we skip the tick entirely rather
  // than trade blind.
  const prices = await fetchPrices();
  log.prices = prices;
  const skippedCoins = new Set();
  for (const coin of COINS) {
    const price = prices[coin];
    const history = state.prices[coin];
    const last = history.length ? history[history.length - 1].p : null;
    const suspect = state.suspect[coin];
    const jumpedFrom = (ref) =>
      ref !== null && Math.abs(price / ref - 1) > MAX_TICK_JUMP;
    if (suspect && !jumpedFrom(suspect.p)) {
      // A second consecutive print near the suspect level confirms the
      // move is genuine (crash/rally), not a bad tick: accept and resume.
      state.suspect[coin] = null;
      log.rebased.push(coin);
    } else if (jumpedFrom(last)) {
      // Suspect bad print: do not record it in history, do not trade this
      // coin this tick; remember it so the next tick can confirm/deny.
      state.suspect[coin] = { t: now.getTime(), p: price };
      skippedCoins.add(coin);
      log.skipped[coin] =
        `price ${price} jumped >${MAX_TICK_JUMP * 100}% from last accepted ${last}; ` +
        'skipping coin this tick pending confirmation';
      continue;
    } else {
      state.suspect[coin] = null;
    }
    history.push({ t: now.getTime(), p: price });
    if (history.length > HISTORY_CAP) {
      state.prices[coin] = history.slice(-HISTORY_CAP);
    }
  }

  // Account + positions. In dry-run, fall back to a paper assumption so a
  // fake key still yields a printable plan; live, any failure aborts.
  let equity;
  let held;
  try {
    const [account, positions] = await Promise.all([
      apiGet('/v1/account'),
      apiGet('/v1/positions'),
    ]);
    equity = parseEquity(account);
    if (equity === null) throw new Error('could not parse equity from /v1/account');
    held = parsePositions(positions);
  } catch (err) {
    if (!DRY_RUN) throw err;
    equity = 100_000;
    held = { BTC: 0, ETH: 0, SOL: 0 };
    log.accountFallback = `dry-run assumed equity=100000, no positions (${err.message})`;
  }
  log.equity = equity;
  for (const coin of COINS) {
    log.positionValues[coin] =
      Math.round(Math.max(0, held[coin]) * prices[coin] * 100) / 100;
  }

  // Targets, with the portfolio-level cap applied proportionally (the
  // per-coin caps already sum to MAX_TOTAL, so this is just a safety net).
  const weights = {};
  let totalWeight = 0;
  for (const coin of COINS) {
    if (skippedCoins.has(coin)) {
      weights[coin] = null; // suspect price: no target, no trade this tick
      continue;
    }
    weights[coin] = Math.min(targetWeight(state.prices[coin].map((pt) => pt.p)), MAX_PER_COIN);
    totalWeight += weights[coin];
  }
  if (totalWeight > MAX_TOTAL) {
    for (const coin of COINS) {
      if (weights[coin] !== null) weights[coin] *= MAX_TOTAL / totalWeight;
    }
  }
  log.targets = weights;

  // Rebalance each coin toward its target, respecting the deadband,
  // per-order cap, and never selling more than is held.
  for (const coin of COINS) {
    if (skippedCoins.has(coin)) continue;
    const price = prices[coin];
    const currentValue = Math.max(0, held[coin]) * price;
    const targetValue = weights[coin] * equity;
    let delta = targetValue - currentValue;
    if (Math.abs(delta) <= DEADBAND * equity) continue;
    delta = Math.sign(delta) * Math.min(Math.abs(delta), MAX_ORDER * equity);

    const side = delta > 0 ? 'buy' : 'sell';
    let qty = Math.abs(delta) / price;
    if (side === 'sell') qty = Math.min(qty, Math.max(0, held[coin]));
    const qtyText = formatQty(qty);
    if (!qtyText) continue;

    state.counter += 1;
    const order = {
      client_order_id: `mf1.${tagPrefix}.${state.counter}`,
      symbol: `${coin}-USD`,
      asset_class: 'crypto',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'gtc',
    };

    if (DRY_RUN) {
      log.orders.push({ ...order, result: 'dry-run (not sent)' });
      continue;
    }
    try {
      const accepted = await apiPost('/v1/orders', order);
      log.orders.push({
        ...order,
        result: accepted?.order?.status ?? 'accepted',
        orderId: accepted?.receipt?.order_id ?? accepted?.order?.id ?? null,
      });
    } catch (err) {
      // One refused order should not block the other coins this tick.
      log.orders.push({ ...order, result: `error: ${err.message}` });
    }
  }

  state.lastTick = now.toISOString();
  saveState(state);
  console.log(JSON.stringify(log));
}

tick().catch((err) => {
  console.error(JSON.stringify({ time: new Date().toISOString(), error: err.message }));
  process.exit(1);
});
