// Record listings, delistings and warning flags on Upbit, Bithumb and Binance in data/listings.json, for the page's
// 상장 tab. Run daily by .github/workflows/fetch-daily.yml before the site is built.
//
// Sources (public, no keys):
// - Upbit: every market (KRW, BTC, USDT) from /v1/market/all?isDetails=true; market_event.warning is 유의 종목.
// - Bithumb: every market (KRW, BTC) from /v1/market/all?isDetails=true; market_warning "CAUTION" is 투자 유의.
// - Binance spot: data-api.binance.vision exchangeInfo, per base asset: a coin counts as listed while any of its
//   pairs trades. Binance Alpha tokens are not in it.
// - Binance USDⓈ-M perpetuals: the kline folders of Binance's public data archive (data.binance.vision) name every
//   contract, and a contract's first daily file is its first trading day. The archive is published a day late and
//   keeps delisted contracts, so futures listings show up about a day late and futures delistings are not recorded.
// Each run compares the lists with the previous run's (data/listings-state.json) and adds what changed to
// data/listings.json. A listing is dated by the exchange's first daily candle (x: 1); when there is none yet, or it
// is more than a week before the day the listing was seen (a market that came back), by the day it was seen (x: 0).
// Delistings and warning changes carry the day they were seen (x: 0). Dates are the exchanges' own days: KST for
// Upbit and Bithumb, UTC for Binance.
// Safety: an exchange whose list fails or comes back empty is skipped, keeps its state and is named in "missed" (the
// page says so). When more than 20% (and at least 4) of an exchange's entries are missing at once, no delistings are
// recorded for it, and the missing entries stay in the state to be judged again on the next run.
//
// Usage: node scripts/listings.mjs                  (in the sandbox: NODE_USE_ENV_PROXY=1)
//        node scripts/listings.mjs --backfill 180   for an exchange with no state yet, also record the listings of
//                                                   the last 180 days from the first daily candles (without it, a
//                                                   first run only records the state)
import { readFile, writeFile } from 'node:fs/promises';

const args = process.argv.slice(2);
const BACKFILL = args.includes('--backfill') ? Number(args[args.indexOf('--backfill') + 1]) || 180 : 0;
const STATE_FILE = 'data/listings-state.json', LOG_FILE = 'data/listings.json';
const DAY = 864e5, NOW = Date.now();
const kstDay = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const warn = (msg) => console.log(`::warning::listings: ${msg}`);

async function get(url, text = false) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (r.ok) return text ? await r.text() : await r.json();
      const err = new Error(`HTTP ${r.status} for ${url}`);
      if (r.status !== 429 && r.status < 500) { err.final = true; throw err; }
      throw err;
    } catch (e) {
      if (e.final || i >= 5) throw e;
      await sleep(1500 * i);
    }
  }
}
// fn over items, n requests at a time, each worker pausing gap ms between its requests
async function pool(items, n, gap, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); if (gap) await sleep(gap); }
  }));
  return out;
}

// Each exchange: list() -> Map(key -> info); first(key, info) -> its first trading day ('YYYY-MM-DD'), 'old' when it
// is too far back to tell, or null when there is no candle yet; before(key, info, day) -> whether it already traded
// before that day (a cheap test for the backfill). toState/fromState convert the map for data/listings-state.json.
function korean(host, warned) {
  const base = `https://${host}/v1`;
  return {
    days: kstDay, pool: [2, 150],
    async list() {
      const m = new Map();
      for (const x of await get(`${base}/market/all?isDetails=true`)) m.set(x.market, { w: warned(x) ? 1 : 0, ko: x.korean_name || '', en: x.english_name || '' });
      return m;
    },
    async first(market) {
      const a = await get(`${base}/candles/days?market=${encodeURIComponent(market)}&count=200`);
      return !a.length ? null : a.length >= 200 ? 'old' : a.at(-1).candle_date_time_kst.slice(0, 10);
    },
    async before(market, info, day) { return (await get(`${base}/candles/days?market=${encodeURIComponent(market)}&count=1&to=${day}T00:00:00`)).length > 0; },
    toState: (m) => Object.fromEntries([...m].map(([k, v]) => [k, [v.w, v.ko, v.en]])),
    fromState: (o) => new Map(Object.entries(o).map(([k, [w, ko, en]]) => [k, { w, ko, en }])),
  };
}
// quote assets in the order a coin's main pair is picked
const QUOTE_ORDER = ['USDT', 'USDC', 'FDUSD', 'BTC', 'BNB', 'ETH', 'USD1', 'U', 'TRY', 'EUR'];
const byQuote = (a, b) => ((QUOTE_ORDER.indexOf(a) + 1 || 99) - (QUOTE_ORDER.indexOf(b) + 1 || 99)) || a.localeCompare(b);
const BN = 'https://data-api.binance.vision/api/v3';
const firstKline = async (symbol, query = 'startTime=0') => (await get(`${BN}/klines?symbol=${symbol}&interval=1d&limit=1&${query}`))[0]?.[0] ?? null;
const binanceSpot = {
  days: utcDay, pool: [4, 60],
  async list() {
    const m = new Map();
    for (const s of (await get(`${BN}/exchangeInfo?showPermissionSets=false`)).symbols) {
      if (s.status !== 'TRADING') continue;
      if (!m.has(s.baseAsset)) m.set(s.baseAsset, { q: [] });
      m.get(s.baseAsset).q.push(s.quoteAsset);
    }
    for (const v of m.values()) v.q.sort(byQuote);
    return m;
  },
  // the earliest first daily kline among the coin's pairs
  async first(base, info) {
    const t = (await pool(info.q, 2, 50, (q) => firstKline(base + q))).filter((x) => x != null);
    return t.length ? utcDay(Math.min(...t)) : null;
  },
  async before(base, info, day) { return (await firstKline(base + info.q[0], `endTime=${Date.parse(day) - 1}`)) != null; },
  toState: (m) => Object.fromEntries([...m].map(([k, v]) => [k, v.q])),
  fromState: (o) => new Map(Object.entries(o).map(([k, q]) => [k, { q }])),
};
const ARCHIVE = 'https://s3-ap-northeast-1.amazonaws.com/data.binance.vision';
const KLINES = 'data/futures/um/daily/klines/';
// perpetual contracts: no delivery date (BTCUSDT_251226) and not a settled old contract (XYZUSDTSETTLED)
const PERP_QUOTES = ['USDT', 'USDC', 'FDUSD', 'BUSD', 'USD1', 'U'];
function perp(sym) {
  if (sym.includes('_') || sym.endsWith('SETTLED')) return null;
  const q = PERP_QUOTES.find((x) => sym.endsWith(x) && sym.length > x.length);
  return q ? { b: sym.slice(0, -q.length), q } : null;
}
const binanceFutures = {
  days: utcDay, pool: [8, 0], keepGone: true,
  async list() {
    const m = new Map(); let marker = '';
    for (let page = 0; page < 30; page++) {
      const xml = await get(`${ARCHIVE}?delimiter=/&prefix=${KLINES}${marker ? `&marker=${encodeURIComponent(marker)}` : ''}`, true);
      const syms = [...xml.matchAll(/<Prefix>data\/futures\/um\/daily\/klines\/([^<\/]+)\/<\/Prefix>/g)].map((x) => x[1]);
      for (const s of syms) { const p = perp(s); if (p) m.set(s, p); }
      if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || !syms.length) break;
      marker = xml.match(/<NextMarker>([^<]+)<\/NextMarker>/)?.[1] || `${KLINES}${syms.at(-1)}/`;
    }
    return m;
  },
  async first(sym) { return (await get(`${ARCHIVE}?prefix=${KLINES}${sym}/1d/&max-keys=1`, true)).match(/-1d-(\d{4}-\d{2}-\d{2})\.zip</)?.[1] || null; },
  toState: (m) => [...m.keys()],
  fromState: (a) => new Map(a.map((s) => [s, perp(s) || { b: s, q: '' }])),
};
const EXCHANGES = {
  up: korean('api.upbit.com', (x) => !!x.market_event?.warning),
  bt: korean('api.bithumb.com', (x) => x.market_warning === 'CAUTION'),
  bn: binanceSpot,
  bf: binanceFutures,
};
const V_ORDER = Object.keys(EXCHANGES), E_ORDER = ['add', 'del', 'warn', 'unwarn'];

// one record: d day, v exchange, e add|del|warn|unwarn, s symbol (base asset), m market (Upbit/Bithumb: KRW, BTC,
// USDT; Binance spot: the coin's quotes; futures: the margin asset), c futures contract, ko/en names, x 1 when d is
// the exchange's first daily candle
function record(v, e, key, info, d, x) {
  const o = { d, v, e };
  if (v === 'up' || v === 'bt') { const i = key.indexOf('-'); o.s = key.slice(i + 1); o.m = key.slice(0, i); if (info?.ko) o.ko = info.ko; if (info?.en) o.en = info.en; }
  else if (v === 'bn') { o.s = key; o.m = (info?.q || []).join('·'); }
  else { o.s = info.b; o.m = info.q; o.c = key; }
  o.x = x;
  return o;
}

let state = {}, log = { events: [] };
try { state = JSON.parse(await readFile(STATE_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
try { log = JSON.parse(await readFile(LOG_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const found = [], missed = [];
for (const [v, ex] of Object.entries(EXCHANGES)) {
  const seen = ex.days(NOW);
  let cur;
  try { cur = await ex.list(); } catch (e) { warn(`${v}: the list failed (${e.message}); the previous state is kept`); missed.push(v); continue; }
  if (!cur.size) { warn(`${v}: the list is empty; the previous state is kept`); missed.push(v); continue; }
  if (!state[v]) {
    // first run for this exchange: record the state, and with --backfill the listings of the last BACKFILL days
    if (BACKFILL) {
      const start = ex.days(NOW - BACKFILL * DAY), keys = [...cur.keys()];
      const days = await pool(keys, ex.pool[0], ex.pool[1], async (k) => {
        try { if (ex.before && await ex.before(k, cur.get(k), start)) return null; return await ex.first(k, cur.get(k)); }
        catch (e) { warn(`${v} ${k}: ${e.message}`); return null; }
      });
      keys.forEach((k, i) => { const d = days[i]; if (d && d !== 'old' && d >= start) found.push(record(v, 'add', k, cur.get(k), d, 1)); });
      console.log(`${v}: backfill from ${start}: ${found.filter((r) => r.v === v).length} listings`);
    }
    state[v] = ex.toState(cur);
    console.log(`${v}: ${cur.size} entries recorded as the starting state`);
    continue;
  }
  const prev = ex.fromState(state[v]), before = found.length;
  for (const [k, info] of cur) {
    if (prev.has(k)) continue;
    let d = seen, x = 0;
    try { const fd = await ex.first(k, info); if (fd && fd !== 'old' && daysBetween(fd, seen) <= 7) { d = fd; x = 1; } } catch (e) { warn(`${v} ${k}: no first candle (${e.message})`); }
    found.push(record(v, 'add', k, info, d, x));
  }
  for (const [k, info] of cur) { const p = prev.get(k); if (p && 'w' in info && p.w !== info.w) found.push(record(v, info.w ? 'warn' : 'unwarn', k, info, seen, 0)); }
  const gone = [...prev.keys()].filter((k) => !cur.has(k)), keep = new Map();
  if (ex.keepGone) for (const k of gone) keep.set(k, prev.get(k));
  else if (gone.length > prev.size * 0.2 && gone.length >= 4) {
    warn(`${v}: ${gone.length} of ${prev.size} entries are missing at once; no delistings recorded, they stay in the state`);
    for (const k of gone) keep.set(k, prev.get(k));
  } else for (const k of gone) found.push(record(v, 'del', k, prev.get(k), seen, 0));
  state[v] = ex.toState(new Map([...cur, ...keep]));
  console.log(`${v}: ${cur.size} entries, ${found.length - before} changes`);
}

// newest first; within a day by exchange, kind and symbol. A record already in the log (a rerun) is not added twice.
const have = new Set(log.events.map((r) => JSON.stringify(r)));
const events = [...found.filter((r) => !have.has(JSON.stringify(r))), ...log.events].sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : 0)
  || V_ORDER.indexOf(a.v) - V_ORDER.indexOf(b.v) || E_ORDER.indexOf(a.e) - E_ORDER.indexOf(b.e) || a.s.localeCompare(b.s) || (a.m || '').localeCompare(b.m || ''));
// updated: when this run checked the lists; missed: exchanges whose list failed this time (their changes are recorded
// on the next run that gets the list)
const stamp = new Date(NOW).toISOString().slice(0, 19) + 'Z';
if (missed.length === V_ORDER.length) { warn('every list failed; nothing is written'); process.exit(0); }
const head = {
  about: 'Listings (add), delistings (del) and warning flags (warn, unwarn) on Upbit (up), Bithumb (bt), Binance spot (bn) and Binance USDⓈ-M perpetuals (bf), newest first; written by scripts/listings.mjs. x: 1 when d is the exchange\'s first daily candle, 0 when it is the day the change was seen.',
  started: log.started || kstDay(NOW),
  ...(log.backfill || BACKFILL ? { backfill: log.backfill || { days: BACKFILL, from: kstDay(NOW - BACKFILL * DAY) } } : {}),
  updated: stamp,
  ...(missed.length ? { missed } : {}),
};
const top = Object.entries(head).map(([k, val]) => ` ${JSON.stringify(k)}: ${JSON.stringify(val)},`).join('\n');
await writeFile(LOG_FILE, `{\n${top}\n "events": [\n${events.map((r) => JSON.stringify(r)).join(',\n')}\n ]\n}\n`);
// the state, one entry per line so a day's changes stay small in git
const parts = V_ORDER.filter((k) => state[k]).map((k) => {
  const s = state[k], arr = Array.isArray(s);
  const lines = arr ? [...s].sort().map((x) => `  ${JSON.stringify(x)}`) : Object.keys(s).sort().map((x) => `  ${JSON.stringify(x)}: ${JSON.stringify(s[x])}`);
  return ` ${JSON.stringify(k)}: ${arr ? '[' : '{'}\n${lines.join(',\n')}\n ${arr ? ']' : '}'}`;
});
await writeFile(STATE_FILE, `{\n "updated": ${JSON.stringify(stamp)},\n${parts.join(',\n')}\n}\n`);
console.log(`${found.length} new records, ${events.length} in the log${missed.length ? `; lists missed: ${missed.join(', ')}` : ''}`);
