// Sundara Calm Forex — live paper forex bot for predicted-forex-week-01.
//
// Race scoring is annualised MPPM (gamma = 10) over five forex
// trading-day splits. Major-pair daily volatility is only ~0.4%, so a
// diversified long/short book can run near 100% gross notional and still
// be calmer than a small crypto book — but leverage is not free under
// gamma = 10, so gross is capped and every pair is trend-gated:
//
//   * Universe: EUR-USD, GBP-USD, USD-JPY, AUD-USD, USD-CAD, USD-CHF and
//     USD-MXN on the MASSIVE_FX venue. Forex only; the single crypto
//     order on the account is the resting $1 bind receipt, which never
//     fills and is excluded from the class gate.
//   * Signal: volatility-normalised trend from Yahoo daily closes —
//     20-day and 5-day log returns divided by realised daily
//     volatility, blended 65/35, clipped, and soft-shrunk so a pair
//     with no real trend stays flat. Long and short are both allowed.
//   * Sizing: inverse-vol weights, gross capped at 110% of equity and
//     scaled by mean signal conviction, one pair capped at 28% of
//     equity, one order capped at 12% (6% while seeding, so the book
//     is built in tranches and the >=10 fills gate is met by ordinary
//     execution rather than churn).
//   * Orders are sized in base-currency units (qty = USD notional /
//     spot, integer units). After the first live order of a cycle the
//     bot re-reads the position and stops the cycle if the venue's
//     market value is wildly larger than intended — a unit-convention
//     guard, so a convention surprise can never lever the book.
//   * Rebalance band: a pair trades only when it is at least 1.5% of
//     equity away from target.
//   * Flatten: from 2027-01-04T20:30Z (deadline 22:00Z) every target
//     goes to zero in the same per-order slices.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
// The API key comes from CT_API_KEY only and is never committed.
//
// Usage:
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> node bot.mjs          one cycle
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> SEED=1 node bot.mjs   seeding tranche
//   CT_API_KEY=... DRY_RUN=1 node bot.mjs                     plan only
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> LOOP_MIN=720 node bot.mjs

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
// [predicted symbol, Yahoo ticker]
const PAIRS = [
  ['EUR-USD.MASSIVE_FX', 'EURUSD=X'],
  ['GBP-USD.MASSIVE_FX', 'GBPUSD=X'],
  ['USD-JPY.MASSIVE_FX', 'USDJPY=X'],
  ['AUD-USD.MASSIVE_FX', 'AUDUSD=X'],
  ['USD-CAD.MASSIVE_FX', 'USDCAD=X'],
  ['USD-CHF.MASSIVE_FX', 'USDCHF=X'],
  ['USD-MXN.MASSIVE_FX', 'USDMXN=X'],
];
const GROSS_CAP = 1.1;
const PAIR_CAP = 0.28;
const ORDER_CAP = process.env.SEED === '1' ? 0.06 : 0.12;
const BAND = 0.015;
const SHRINK = 0.08;
const FLATTEN_FROM = Date.parse('2027-01-04T20:30:00Z');
const DRY_RUN = process.env.DRY_RUN === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function apiKey() {
  const key = (process.env.CT_API_KEY || '').trim();
  if (!key) throw new Error('CT_API_KEY is required (never commit it)');
  return key;
}

async function predicted(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey()}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`predicted ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function yahooCloses(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=3mo&interval=1d`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'user-agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`yahoo ${ticker} HTTP ${res.status}`);
  const body = await res.json();
  const result = body?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((v) => v > 0);
  if (closes.length < 25) throw new Error(`${ticker}: only ${closes.length} closes`);
  return closes;
}

async function signalFor(symbol, ticker) {
  const closes = await yahooCloses(ticker);
  const daily = closes.slice(1).map((v, i) => Math.log(v / closes[i]));
  const tail = daily.slice(-20);
  const m = mean(tail);
  const dailyVol = Math.max(0.0015, Math.sqrt(mean(tail.map((r) => (r - m) ** 2))));
  const mom20 = Math.log(closes.at(-1) / closes.at(-21));
  const mom5 = Math.log(closes.at(-1) / closes.at(-6));
  let score = 0.65 * (mom20 / (dailyVol * Math.sqrt(20))) + 0.35 * (mom5 / (dailyVol * Math.sqrt(5)));
  score = clamp(score, -1.5, 1.5);
  score = Math.sign(score) * Math.max(0, Math.abs(score) - SHRINK);
  return { symbol, ticker, price: closes.at(-1), dailyVol, mom20, mom5, score };
}

function targetWeights(signals, flatten) {
  const weights = new Map(signals.map((s) => [s.symbol, 0]));
  if (flatten) return weights;
  const active = signals.filter((s) => s.score !== 0);
  if (!active.length) return weights;
  const conviction = clamp(mean(active.map((s) => Math.abs(s.score))) / 0.4, 0.35, 1);
  let remaining = GROSS_CAP * conviction;
  const raw = new Map(signals.map((s) => [s.symbol, s.score / s.dailyVol]));
  for (let round = 0; round < 10 && remaining > 1e-9; round++) {
    const open = [...raw.entries()].filter(
      ([c, r]) => r !== 0 && Math.abs(weights.get(c)) < PAIR_CAP - 1e-12,
    );
    const totalRaw = open.reduce((a, [, r]) => a + Math.abs(r), 0);
    if (!open.length || totalRaw === 0) break;
    let spent = 0;
    for (const [symbol, r] of open) {
      const give = Math.min((remaining * Math.abs(r)) / totalRaw, PAIR_CAP - Math.abs(weights.get(symbol)));
      weights.set(symbol, weights.get(symbol) + Math.sign(r) * give);
      spent += give;
    }
    remaining -= spent;
    if (spent < 1e-12) break;
  }
  return weights;
}

async function cycle(seq) {
  const commit8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
  if (!DRY_RUN && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const flatten = Date.now() >= FLATTEN_FROM;
  const [account, posList] = await Promise.all([
    predicted('/v1/account'),
    predicted('/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');

  const signals = [];
  for (const [symbol, ticker] of PAIRS) {
    try {
      signals.push(await signalFor(symbol, ticker));
    } catch (err) {
      console.error(`${symbol} signal failed, skipped: ${err.message}`);
    }
    await sleep(300);
  }
  const weights = targetWeights(signals, flatten);
  const held = new Map();
  for (const p of posList.items || []) {
    held.set(String(p.symbol), Number(p.market_value ?? 0));
  }

  console.log(
    `equity $${equity.toFixed(2)} gross cap ${(GROSS_CAP * 100).toFixed(0)}% ` +
    `order cap ${(ORDER_CAP * 100).toFixed(0)}%${flatten ? ' FLATTEN' : ''}${DRY_RUN ? ' DRY RUN' : ''}`,
  );
  let orders = 0;
  let guarded = false;
  for (const s of signals) {
    const target = (weights.get(s.symbol) || 0) * equity;
    const current = held.get(s.symbol) || 0;
    let delta = target - current;
    console.log(
      `${s.symbol.padEnd(20)} px ${s.price} mom20 ${(s.mom20 * 100).toFixed(2)}% ` +
      `mom5 ${(s.mom5 * 100).toFixed(2)}% volD ${(s.dailyVol * 100).toFixed(3)}% ` +
      `score ${s.score.toFixed(3)} target $${target.toFixed(0)} held $${current.toFixed(0)} delta $${delta.toFixed(0)}`,
    );
    if (Math.abs(delta) < BAND * equity) continue;
    delta = clamp(delta, -ORDER_CAP * equity, ORDER_CAP * equity);
    if (Math.abs(delta) < 100) continue;
    // USD notional -> base-currency units. For USD-base pairs (USD-JPY
    // etc.) one unit is one USD, so qty is the notional itself; for
    // EUR-USD style pairs qty = notional / spot.
    const usdBase = s.symbol.startsWith('USD-');
    const qty = Math.max(1, Math.round(usdBase ? Math.abs(delta) : Math.abs(delta) / s.price));
    seq.n += 1;
    const order = {
      client_order_id: `mf1.${commit8 || 'dryrun00'}.${seq.n}`,
      symbol: s.symbol,
      asset_class: 'fx',
      side: delta > 0 ? 'buy' : 'sell',
      type: 'market',
      qty: String(qty),
      time_in_force: 'gtc',
    };
    if (DRY_RUN) {
      console.log(`  would ${order.side} qty ${qty} ${s.symbol} (~$${Math.abs(delta).toFixed(0)}) id=${order.client_order_id}`);
      orders += 1;
      continue;
    }
    try {
      const accepted = await predicted('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      const o = accepted.order || {};
      console.log(`  ${order.side} qty ${qty} ${s.symbol} id=${order.client_order_id} status=${o.status} filled_qty=${o.filled_qty} fees=${o.fees}`);
      orders += 1;
      if (!guarded) {
        // Unit-convention guard: verify the venue booked roughly the
        // notional we intended before sending anything else.
        guarded = true;
        await sleep(1500);
        const after = await predicted('/v1/positions');
        const pos = (after.items || []).find((p) => String(p.symbol) === s.symbol);
        const mv = Math.abs(Number(pos?.market_value ?? 0));
        console.log(`  guard: ${s.symbol} market_value $${mv.toFixed(0)} vs intended ~$${Math.abs(delta).toFixed(0)}`);
        if (mv > Math.abs(delta) * 3 + 1000) {
          throw new Error(`unit guard tripped on ${s.symbol}: market_value $${mv.toFixed(0)} >> intended $${Math.abs(delta).toFixed(0)}; stopping cycle`);
        }
      }
    } catch (err) {
      console.error(`  ${s.symbol} order refused/stopped: ${err.message}`);
      if (err.message.includes('unit guard')) throw err;
    }
  }
  console.log(`cycle done: ${orders} order(s) ${DRY_RUN ? 'planned' : 'sent'}`);
  return orders;
}

async function main() {
  const seq = { n: Math.floor(Date.now() / 1000) };
  const loopMin = Number(process.env.LOOP_MIN || 0);
  for (;;) {
    try {
      await cycle(seq);
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
      if (!loopMin) process.exitCode = 1;
    }
    if (!loopMin) break;
    await sleep(loopMin * 60_000);
  }
}

main();
