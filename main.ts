// Sundara Calm Forex — entrypoint and live paper bot.
//
// One file, two jobs, decided by the environment:
//
//   1. Sandbox job (the default, and the only thing the make.fun
//      grader ever runs): copy the signed bind receipt PREDICTED.json
//      from the repository directory to the output directory, after
//      checking it parses and carries the three fields the scorer
//      expects. No network, no key, no orders.
//
//   2. Live job (only when LIVE=1, CT_API_KEY and RACE_COMMIT8 are
//      all set, which happens on the entrant's own machine): run the
//      paper-trading strategy against predicted.gg for the
//      predicted-forex-week-01 race.
//
// The race is scored on annualised MPPM with gamma = 10 over daily
// splits, so a wild week is punished far more than a steady week is
// rewarded. The strategy therefore trades like a calm carry book:
//
//   * Seven spot majors on the MASSIVE_FX venue. Forex moves a few
//     tenths of a percent a day, so a diversified book can carry
//     meaningful gross exposure while each daily split stays small.
//   * Direction comes from trend, measured two ways that disagree
//     often enough to keep the book honest: the gap between a fast
//     and a slow exponential average of daily closes, and the
//     ten-day log return. Both are divided by realised volatility,
//     so a quiet pair and a jumpy pair speak at the same volume.
//   * A fourteen-day RSI damps the score when a pair is stretched
//     (above 72 or below 28): trend-following into exhaustion is
//     where gamma = 10 accounts go to die.
//   * Weights are inverse-volatility, capped per pair, and the
//     whole book is scaled by breadth — how many pairs actually
//     have a signal worth holding. Few signals, small book.
//   * Execution is sliced. One order moves at most TRANCHE_PCT of
//     equity (default 0.85%, under a thousand dollars on this
//     account), and a run makes several passes,
//     re-reading positions between passes, until the book sits
//     inside its rebalance band. Slicing keeps any single fill from
//     dominating a daily split and spreads entry prices over the
//     run instead of betting on one print.
//   * A unit guard re-reads the first traded pair after its first
//     fill and aborts the run if the venue booked a market value
//     wildly larger than intended, so a quantity-convention
//     surprise can never lever the book by accident.
//   * From FLATTEN_FROM (ninety minutes before the deadline) every
//     target is zero and the same slicing unwinds the book, so the
//     final split is cash, not a coin flip.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>"
// with a monotonically increasing counter, tying the tape to the
// submitted commit. The API key is read from the environment only
// and is never written anywhere. Paper trading only: no deposits,
// no wallet, no real funds anywhere in this file.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

interface PairSpec {
  symbol: string; // predicted.gg symbol, e.g. EUR-USD.MASSIVE_FX
  ticker: string; // Yahoo Finance ticker for daily closes
}

interface Reading {
  pair: PairSpec;
  spot: number;
  dailyVol: number;
  emaGap: number;
  drift10: number;
  rsi: number;
  score: number;
}

interface HeldLine {
  symbol: string;
  marketValue: number;
  quantity: number;
}

interface PlannedOrder {
  symbol: string;
  side: 'buy' | 'sell';
  quantity: number;
  intendedUsd: number;
  tag: string;
}

interface Settings {
  apiBase: string;
  commit8: string;
  tranchePct: number;
  bandPct: number;
  grossCap: number;
  pairCap: number;
  passes: number;
  dryRun: boolean;
}

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

const PAIRS: PairSpec[] = [
  { symbol: 'EUR-USD.MASSIVE_FX', ticker: 'EURUSD=X' },
  { symbol: 'GBP-USD.MASSIVE_FX', ticker: 'GBPUSD=X' },
  { symbol: 'USD-JPY.MASSIVE_FX', ticker: 'USDJPY=X' },
  { symbol: 'AUD-USD.MASSIVE_FX', ticker: 'AUDUSD=X' },
  { symbol: 'USD-CAD.MASSIVE_FX', ticker: 'USDCAD=X' },
  { symbol: 'USD-CHF.MASSIVE_FX', ticker: 'USDCHF=X' },
  { symbol: 'USD-MXN.MASSIVE_FX', ticker: 'USDMXN=X' },
];

const FLATTEN_FROM_MS = Date.parse('2027-01-04T20:30:00Z');
const MIN_ORDER_USD = 120;
const SIGNAL_FLOOR = 0.06;
const RSI_HOT = 72;
const RSI_COLD = 28;

// ------------------------------------------------------------------
// Small numeric helpers
// ------------------------------------------------------------------

function clampTo(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

function average(values: number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return values.length === 0 ? 0 : total / values.length;
}

function dispersion(values: number[]): number {
  if (values.length < 2) return 0;
  const centre = average(values);
  let squares = 0;
  for (const value of values) squares += (value - centre) * (value - centre);
  return Math.sqrt(squares / values.length);
}

function logReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    out.push(Math.log(closes[i] / closes[i - 1]));
  }
  return out;
}

// Exponentially weighted volatility: yesterday counts more than last
// month, which suits a one-week race.
function ewmaVolatility(returns: number[], decay: number): number {
  let variance = 0;
  let weight = 0;
  let factor = 1;
  for (let i = returns.length - 1; i >= 0; i -= 1) {
    variance += factor * returns[i] * returns[i];
    weight += factor;
    factor *= decay;
  }
  return weight === 0 ? 0 : Math.sqrt(variance / weight);
}

function emaSeries(closes: number[], span: number): number[] {
  const alpha = 2 / (span + 1);
  const out: number[] = [];
  let current = closes[0];
  for (const close of closes) {
    current = alpha * close + (1 - alpha) * current;
    out.push(current);
  }
  return out;
}

// Wilder-style RSI over the last `span` changes, kept deliberately
// simple: it is a dampener here, not a signal of its own.
function relativeStrength(closes: number[], span: number): number {
  const changes: number[] = [];
  for (let i = 1; i < closes.length; i += 1) changes.push(closes[i] - closes[i - 1]);
  const window = changes.slice(-span);
  let gains = 0;
  let losses = 0;
  for (const change of window) {
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  const ratio = gains / span / (losses / span);
  return 100 - 100 / (1 + ratio);
}

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function money(value: number): string {
  const sign = value < 0 ? '-' : '';
  return `${sign}$${Math.abs(value).toFixed(0)}`;
}

function pct(value: number, digits: number): string {
  return `${(value * 100).toFixed(digits)}%`;
}

// ------------------------------------------------------------------
// Settings from the environment
// ------------------------------------------------------------------

function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number, got "${raw}"`);
  return parsed;
}

function readSettings(): Settings {
  const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex characters of the submitted commit');
  }
  const settings: Settings = {
    apiBase: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    commit8,
    tranchePct: clampTo(numberFromEnv('TRANCHE_PCT', 0.0085), 0.002, 0.2),
    bandPct: clampTo(numberFromEnv('BAND_PCT', 0.006), 0.001, 0.05),
    grossCap: clampTo(numberFromEnv('GROSS_CAP', 0.95), 0.1, 1.5),
    pairCap: clampTo(numberFromEnv('PAIR_CAP', 0.24), 0.05, 0.5),
    passes: Math.round(clampTo(numberFromEnv('PASSES', 1), 1, 40)),
    dryRun: process.env.DRY_RUN === '1',
  };
  return settings;
}

function apiKey(): string {
  const key = (process.env.CT_API_KEY || '').trim();
  if (key === '') throw new Error('CT_API_KEY is required for live mode (never commit it)');
  return key;
}

// ------------------------------------------------------------------
// predicted.gg client (paper account)
// ------------------------------------------------------------------

async function venueCall(
  settings: Settings,
  path: string,
  init: { method?: string; body?: string } = {},
): Promise<Record<string, unknown>> {
  let lastProblem = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(`${settings.apiBase}${path}`, {
      method: init.method || 'GET',
      body: init.body,
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey()}`,
      },
    });
    const text = await response.text();
    if (response.ok) return JSON.parse(text) as Record<string, unknown>;
    lastProblem = `HTTP ${response.status}: ${text.slice(0, 240)}`;
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || init.method === 'POST') break;
    await pause(800 * (attempt + 1));
  }
  throw new Error(`predicted.gg ${path} failed (${lastProblem})`);
}

async function readEquity(settings: Settings): Promise<number> {
  const account = await venueCall(settings, '/v1/account');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('account equity is missing or not positive');
  }
  return equity;
}

async function readPositions(settings: Settings): Promise<Map<string, HeldLine>> {
  const payload = await venueCall(settings, '/v1/positions');
  const items = Array.isArray(payload.items) ? payload.items : [];
  const held = new Map<string, HeldLine>();
  for (const raw of items) {
    const row = raw as Record<string, unknown>;
    const symbol = String(row.symbol || '');
    if (symbol === '') continue;
    held.set(symbol, {
      symbol,
      marketValue: Number(row.market_value ?? 0),
      quantity: Number(row.qty ?? 0),
    });
  }
  return held;
}

// ------------------------------------------------------------------
// Market data and signals
// ------------------------------------------------------------------

async function fetchDailyCloses(ticker: string): Promise<number[]> {
  const address =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}` +
    '?range=4mo&interval=1d';
  const response = await fetch(address, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'user-agent': 'Mozilla/5.0' },
  });
  if (!response.ok) throw new Error(`Yahoo ${ticker} answered HTTP ${response.status}`);
  const payload = (await response.json()) as Record<string, unknown>;
  const chart = payload.chart as Record<string, unknown> | undefined;
  const results = (chart?.result as unknown[] | undefined) || [];
  const first = (results[0] || {}) as Record<string, unknown>;
  const indicators = (first.indicators || {}) as Record<string, unknown>;
  const quotes = (indicators.quote as unknown[] | undefined) || [];
  const quote = (quotes[0] || {}) as Record<string, unknown>;
  const rawCloses = Array.isArray(quote.close) ? quote.close : [];
  const closes = rawCloses
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0);
  if (closes.length < 30) {
    throw new Error(`${ticker} returned only ${closes.length} usable closes`);
  }
  return closes;
}

function scorePair(pair: PairSpec, closes: number[]): Reading {
  const spot = closes[closes.length - 1];
  const returns = logReturns(closes);
  const vol = Math.max(0.0012, ewmaVolatility(returns.slice(-30), 0.94));
  const fast = emaSeries(closes, 8);
  const slow = emaSeries(closes, 21);
  const emaGap = Math.log(fast[fast.length - 1] / slow[slow.length - 1]);
  const drift10 = Math.log(spot / closes[closes.length - 11]);
  const rsi = relativeStrength(closes, 14);

  // Both trend readings are expressed in daily-vol units so pairs
  // are comparable; tanh keeps one screaming pair from owning the
  // whole book.
  const gapUnits = emaGap / (vol * Math.sqrt(8));
  const driftUnits = drift10 / (vol * Math.sqrt(10));
  let blended = 0.55 * gapUnits + 0.45 * driftUnits;

  // Exhaustion dampener: fade the score, never flip it.
  if (rsi > RSI_HOT && blended > 0) blended *= 0.45;
  if (rsi < RSI_COLD && blended < 0) blended *= 0.45;

  let score = Math.tanh(blended);
  if (Math.abs(score) < SIGNAL_FLOOR) score = 0;
  return { pair, spot, dailyVol: vol, emaGap, drift10, rsi, score };
}

async function gatherReadings(): Promise<Reading[]> {
  const readings: Reading[] = [];
  for (const pair of PAIRS) {
    try {
      const closes = await fetchDailyCloses(pair.ticker);
      readings.push(scorePair(pair, closes));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`signal skipped for ${pair.symbol}: ${message}`);
    }
    await pause(250);
  }
  if (readings.length === 0) throw new Error('no pair produced a signal');
  return readings;
}

// ------------------------------------------------------------------
// Allocation: inverse-vol weights under per-pair and gross caps,
// scaled by how many pairs are actually signalling.
// ------------------------------------------------------------------

function allocate(readings: Reading[], settings: Settings, flatten: boolean): Map<string, number> {
  const weights = new Map<string, number>();
  for (const reading of readings) weights.set(reading.pair.symbol, 0);
  if (flatten) return weights;

  const live = readings.filter((reading) => reading.score !== 0);
  if (live.length === 0) return weights;

  const breadth = live.length / readings.length;
  const conviction = average(live.map((reading) => Math.abs(reading.score)));
  const deployment = settings.grossCap * clampTo(0.35 + 0.65 * breadth, 0, 1) *
    clampTo(conviction / 0.45, 0.4, 1);

  // Water-filling: hand out the deployment budget in proportion to
  // score-per-unit-vol, respecting the per-pair cap, and repeat
  // with whatever budget a capped pair could not take.
  const appetite = new Map<string, number>();
  for (const reading of live) {
    appetite.set(reading.pair.symbol, reading.score / reading.dailyVol);
  }
  let budget = deployment;
  for (let round = 0; round < 12 && budget > 1e-9; round += 1) {
    const open = [...appetite.entries()].filter(
      ([symbol]) => Math.abs(weights.get(symbol) || 0) < settings.pairCap - 1e-12,
    );
    const totalAppetite = open.reduce((sum, [, value]) => sum + Math.abs(value), 0);
    if (open.length === 0 || totalAppetite === 0) break;
    let handedOut = 0;
    for (const [symbol, value] of open) {
      const room = settings.pairCap - Math.abs(weights.get(symbol) || 0);
      const share = Math.min((budget * Math.abs(value)) / totalAppetite, room);
      weights.set(symbol, (weights.get(symbol) || 0) + Math.sign(value) * share);
      handedOut += share;
    }
    budget -= handedOut;
    if (handedOut < 1e-12) break;
  }
  return weights;
}

// ------------------------------------------------------------------
// Order planning and execution
// ------------------------------------------------------------------

// Quantity convention on this venue: orders are sized in units of
// the base currency. For USD-base pairs (USD-JPY and friends) one
// unit is one dollar of notional; for EUR-USD style pairs the unit
// count is the dollar notional divided by spot. The unit guard in
// executePass verifies the first booking against this reading.
function unitsFor(symbol: string, spot: number, usdNotional: number): number {
  const magnitude = Math.abs(usdNotional);
  const units = symbol.startsWith('USD-') ? magnitude : magnitude / spot;
  return Math.max(1, Math.round(units));
}

function planPass(
  readings: Reading[],
  weights: Map<string, number>,
  held: Map<string, HeldLine>,
  equity: number,
  settings: Settings,
  counter: { next: number },
): PlannedOrder[] {
  const plan: PlannedOrder[] = [];
  const bandUsd = settings.bandPct * equity;
  const trancheUsd = settings.tranchePct * equity;
  for (const reading of readings) {
    const symbol = reading.pair.symbol;
    const targetUsd = (weights.get(symbol) || 0) * equity;
    const currentUsd = held.get(symbol)?.marketValue || 0;
    const gap = targetUsd - currentUsd;
    console.log(
      `${symbol.padEnd(20)} spot ${reading.spot} vol ${pct(reading.dailyVol, 3)} ` +
        `emaGap ${pct(reading.emaGap, 2)} drift10 ${pct(reading.drift10, 2)} ` +
        `rsi ${reading.rsi.toFixed(0)} score ${reading.score.toFixed(3)} ` +
        `target ${money(targetUsd)} held ${money(currentUsd)} gap ${money(gap)}`,
    );
    if (Math.abs(gap) < bandUsd) continue;
    const slice = clampTo(gap, -trancheUsd, trancheUsd);
    if (Math.abs(slice) < MIN_ORDER_USD) continue;
    counter.next += 1;
    plan.push({
      symbol,
      side: slice > 0 ? 'buy' : 'sell',
      quantity: unitsFor(symbol, reading.spot, slice),
      intendedUsd: slice,
      tag: `mf1.${settings.commit8}.${counter.next}`,
    });
  }
  return plan;
}

async function executePass(
  settings: Settings,
  plan: PlannedOrder[],
  heldBefore: Map<string, HeldLine>,
): Promise<number> {
  let sent = 0;
  let guardArmed = true;
  for (const order of plan) {
    if (settings.dryRun) {
      console.log(
        `  plan ${order.side} ${order.quantity} ${order.symbol} ` +
          `(~${money(order.intendedUsd)}) tag=${order.tag}`,
      );
      sent += 1;
      continue;
    }
    const payload = await venueCall(settings, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify({
        client_order_id: order.tag,
        symbol: order.symbol,
        asset_class: 'fx',
        side: order.side,
        type: 'market',
        qty: String(order.quantity),
        time_in_force: 'gtc',
      }),
    });
    const booked = (payload.order || {}) as Record<string, unknown>;
    console.log(
      `  ${order.side} ${order.quantity} ${order.symbol} tag=${order.tag} ` +
        `status=${String(booked.status)} filled=${String(booked.filled_qty)} ` +
        `fees=${String(booked.fees)}`,
    );
    sent += 1;

    if (guardArmed) {
      guardArmed = false;
      await pause(1_500);
      const after = await readPositions(settings);
      const beforeValue = heldBefore.get(order.symbol)?.marketValue || 0;
      const afterValue = after.get(order.symbol)?.marketValue || 0;
      const bookedDelta = Math.abs(afterValue - beforeValue);
      console.log(
        `  unit guard: ${order.symbol} moved ${money(bookedDelta)} ` +
          `against intended ${money(Math.abs(order.intendedUsd))}`,
      );
      if (bookedDelta > Math.abs(order.intendedUsd) * 2.5 + 1_000) {
        throw new Error(
          `unit guard tripped on ${order.symbol}: booked ${money(bookedDelta)} ` +
            `versus intended ${money(Math.abs(order.intendedUsd))}; stopping the run`,
        );
      }
    }
    await pause(350);
  }
  return sent;
}

async function runLive(): Promise<void> {
  const settings = readSettings();
  apiKey(); // fail fast before any market-data work
  const flatten = Date.now() >= FLATTEN_FROM_MS;
  const counter = { next: Math.floor(Date.now() / 1000) };
  const readings = await gatherReadings();
  const weights = allocate(readings, settings, flatten);

  let totalSent = 0;
  for (let pass = 1; pass <= settings.passes; pass += 1) {
    const equity = await readEquity(settings);
    const held = await readPositions(settings);
    const grossHeld = [...held.values()].reduce(
      (sum, line) => sum + Math.abs(line.marketValue),
      0,
    );
    console.log(
      `pass ${pass}/${settings.passes} equity ${money(equity)} ` +
        `gross held ${money(grossHeld)} (${pct(grossHeld / equity, 1)}) ` +
        `tranche ${pct(settings.tranchePct, 2)} band ${pct(settings.bandPct, 2)}` +
        `${flatten ? ' FLATTEN' : ''}${settings.dryRun ? ' DRY RUN' : ''}`,
    );
    const plan = planPass(readings, weights, held, equity, settings, counter);
    if (plan.length === 0) {
      console.log('book is inside its band; nothing to trade');
      break;
    }
    totalSent += await executePass(settings, plan, held);
    if (pass < settings.passes) await pause(2_000);
  }
  if (!settings.dryRun && totalSent > 0) {
    const closingEquity = await readEquity(settings);
    const closingHeld = await readPositions(settings);
    let closingGross = 0;
    let closingNet = 0;
    for (const line of closingHeld.values()) {
      closingGross += Math.abs(line.marketValue);
      closingNet += line.marketValue;
      console.log(`  closing ${line.symbol.padEnd(20)} ${money(line.marketValue)}`);
    }
    console.log(
      `closing equity ${money(closingEquity)} gross ${money(closingGross)} ` +
        `(${pct(closingGross / closingEquity, 1)}) net ${money(closingNet)}`,
    );
  }
  console.log(`run complete: ${totalSent} order(s) ${settings.dryRun ? 'planned' : 'sent'}`);
}

// ------------------------------------------------------------------
// Sandbox job: hand the bind receipt to the scorer, byte for byte.
// ------------------------------------------------------------------

function deliverReceipt(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR || '/bot';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const source = join(botDir, 'PREDICTED.json');
  if (!existsSync(source)) {
    throw new Error(`bind receipt not found at ${source}`);
  }
  const parsed = JSON.parse(readFileSync(source, 'utf8')) as Record<string, unknown>;
  for (const field of ['handle', 'order', 'receipt']) {
    if (!(field in parsed)) throw new Error(`PREDICTED.json is missing "${field}"`);
  }
  mkdirSync(outputDir, { recursive: true });
  const destination = join(outputDir, 'PREDICTED.json');
  copyFileSync(source, destination);
  const bytes = statSync(destination).size;
  console.log(`PREDICTED.json delivered (${bytes} bytes, handle ${String(parsed.handle)})`);
}

// ------------------------------------------------------------------
// Dispatch: live trading needs three explicit switches, so the
// grading sandbox can never wander into the market by accident.
// ------------------------------------------------------------------

async function main(): Promise<void> {
  const liveArmed =
    process.env.LIVE === '1' &&
    (process.env.CT_API_KEY || '').trim() !== '' &&
    (process.env.RACE_COMMIT8 || '').trim() !== '';
  if (liveArmed) {
    await runLive();
  } else {
    deliverReceipt();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
