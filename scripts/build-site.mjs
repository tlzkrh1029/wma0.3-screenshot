// Build the screener site from the daily closes in data/daily (written by fetch-tv.mjs with OUT_DIR).
//
// Every coin in data/universe.json is listed; its tickers come from data/tickers.json. The screener and the
// market signal board need only each ticker's summary, which is computed here with dashboard/engine.js (the
// same code the page runs) and put into the page. The coin page needs the daily closes, so they go into
// d/<n>.json files ({build, daily}) of --chunk coins each, which the page fetches when a coin is opened. A coin's
// file follows its position in data/universe.json, so it stays put from one daily build to the next; the page
// still compares each file's build id with its own and asks for a reload when they differ.
// The 상장 tab reads d/listings.json: the exchange listings of data/listings.json (scripts/listings.mjs), each with
// its place in the screener, and the warning flags in force (data/listings-state.json).
// The US stocks page (us.html, from the same template) lists data/stocks.json (scripts/stock-lists.mjs): Binance's
// perpetual (in the template's "cap" slot) and bStock ("usd" slot) of each US stock, from the daily closes in
// data/daily-us, with its own u/<n>.json files. It is left out when that list or those closes are missing.
//
// Output (default dist/site): index.html, d/0.json, d/1.json, ..., d/listings.json, us.html, u/0.json, ..., and the
// tab icon (icon.svg, icon-32.png, apple-touch-icon.png from dashboard/). With --fragment only index.html and d/.
// Usage: node scripts/build-site.mjs [outDir] [--daily-dir data/daily] [--tickers data/tickers.json] [--chunk 1] [--fragment]
//   --chunk     coins per daily-close file (default 1; the artifact viewer takes at most 511 files, so use 3 there)
//   --fragment  writes index.html without the document around it (for the artifact viewer, which adds its own)
import { readFile, writeFile, mkdir, rm, readdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createEngine } from '../dashboard/engine.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : def; };
const DAILY_DIR = opt('--daily-dir', path.join('data', 'daily'));
const US_DIR = opt('--us-daily-dir', path.join('data', 'daily-us'));
const TICKERS = opt('--tickers', path.join('data', 'tickers.json'));
const FRAGMENT = args.includes('--fragment');
const OUT = args.find((a) => !a.startsWith('--')) || path.join('dist', 'site');
const CHUNK = Number(opt('--chunk', 1));
if (!(CHUNK >= 1)) throw new Error('--chunk must be a positive number');
const SAMPLE_EVERY = 7;
const TFS = ['1D', '2D', '3D', '4D', '5D', '6D', '1W', '8D', '9D', '10D', '2W', '3W',
  '1M', '2M', '3M', '4M', '6M', '8M', '10M', '12M'];

const readJson = async (f) => { try { return JSON.parse(await readFile(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const universe = JSON.parse(await readFile(path.join('data', 'universe.json'), 'utf8'));
const tickers = JSON.parse(await readFile(TICKERS, 'utf8'));
const template = await readFile(path.join('dashboard', 'screener.html'), 'utf8');
const engineSrc = await readFile(path.join('dashboard', 'engine.js'), 'utf8');
// record of fixed coin matches, shown at the top of the page
const mapLog = await readJson(path.join('data', 'mapping-log.json'));
const exclusions = (await readJson(path.join('data', 'exclusions.json'))) || {};
const stocks = await readJson(path.join('data', 'stocks.json'));
// GitHub recommends at most 3,000 entries per directory; warn (in the Actions log and on the page) from 2,700
const DIR_LIMIT = 3000, DIR_WARN = 2700;
const countFiles = async (dir) => (await readdir(dir).catch(() => [])).filter((f) => f.endsWith('.json') && !f.startsWith('_')).length;
const dailyFiles = await countFiles(DAILY_DIR), usFiles = await countFiles(US_DIR);
for (const [dir, n] of [[DAILY_DIR, dailyFiles], [US_DIR, usFiles]]) {
  if (n >= DIR_WARN) console.log(`::warning::${dir} holds ${n} files; GitHub recommends at most ${DIR_LIMIT} per directory. Time to split it into subfolders.`);
}

// daily closes per ticker id, trimmed by usdFrom / capFrom (bars before that day belong to an older coin that
// TradingView kept under the same ticker, or are wrong, e.g. a CRYPTOCAP history with a wrong circulating supply)
const fileOf = (dir, id) => path.join(dir, id.replace(/[^A-Za-z0-9.]+/g, '_') + '.json');
const dayOf = (iso) => Date.parse(`${iso}T00:00:00Z`) / 86400000;
async function load(dir, id, from) {
  let f;
  try { f = JSON.parse(await readFile(fileOf(dir, id), 'utf8')); } catch { return null; }
  let k = 0;
  if (from) k = Math.max(0, dayOf(from) - f.d0);
  while (k < f.c.length && f.c[k] == null) k++;
  let end = f.c.length; while (end > k && f.c[end - 1] == null) end--;
  if (k >= end) return null;
  return { d0: f.d0 + k, c: f.c.slice(k, end) };
}

// One page: the summaries of its entries ({cap, capFrom, usd, usdFrom} ticker ids and the coin's own fields, made by
// coinOf once its closes are loaded), the daily-close files in OUT/<dir>, and the page itself. rank orders the rows
// (the r field); check: false skips the market-cap check, whose "cap" ticker is a price there; title replaces the
// template's <title>. Returns the page's build id.
async function buildPage({ file, dir, dailyDir, entries, coinOf, rank, extra, check = true, title = null }) {
  const status = await readJson(path.join(dailyDir, '_status.json'));
  const loaded = [], missing = [];
  for (const e of entries) {
    const cap = e.cap ? await load(dailyDir, e.cap, e.capFrom) : null, usd = e.usd ? await load(dailyDir, e.usd, e.usdFrom) : null;
    if (e.cap && !cap) missing.push(e.cap);
    if (e.usd && !usd) missing.push(e.usd);
    loaded.push({ e, cap: cap && { id: e.cap, ...cap }, usd: usd && { id: e.usd, ...usd } });
  }
  // one day axis from the earliest first bar to the latest bar of any ticker; weekly samples end on the last day
  let first = Infinity, last = -Infinity;
  for (const c of loaded) for (const s of [c.cap, c.usd]) if (s) { first = Math.min(first, s.d0); last = Math.max(last, s.d0 + s.c.length - 1); }
  if (!Number.isFinite(first)) throw new Error(`no daily closes found in ${dailyDir}`);
  const days = [];
  for (let d = last; d >= first; d -= SAMPLE_EVERY) days.push(d);
  days.reverse();
  const E = createEngine({ tfs: TFS, days, start: first, n: last - first + 1 });
  // week code: u + 3 o + 9 has, as 'a'..'r', run-length encoded (a count follows a run longer than one week)
  const weeks = (sum) => {
    let out = '';
    for (let k = 0; k < days.length;) {
      const v = sum.u[k] + 3 * sum.o[k] + 9 * sum.has[k];
      let j = k + 1; while (j < days.length && sum.u[j] + 3 * sum.o[j] + 9 * sum.has[j] === v) j++;
      out += String.fromCharCode(97 + v) + (j - k > 1 ? j - k : '');
      k = j;
    }
    return out;
  };
  const encode = (sum) => {
    const o = { c: Array.from(sum.cur, (m) => (Number.isNaN(m) ? null : Math.round(m * 1000))), w: weeks(sum) };
    const cs = sum.curSusp.reduce((a, x, j) => a | (x ? 1 << j : 0), 0); if (cs) o.cs = cs;
    if (sum.lastU2Day != null) { o.l2 = sum.lastU2Day; if (sum.lastU2Susp) o.l2s = 1; }
    if (sum.suspect.length) o.sp = sum.suspect;
    if (sum.listed != null) o.li = sum.listed;
    return o;
  };
  const rows = [], t0 = Date.now();
  for (const c of loaded) {
    const daily = {};
    for (const s of [c.cap, c.usd]) if (s) daily[s.id] = { s: s.d0 - first, c: s.c };
    const sr = E.seriesFrom(daily, c.cap?.id ?? null, c.usd?.id ?? null, { check });
    const sum = {};
    if (c.cap) sum.cap = encode(E.summarizeTicker(sr, 'cap'));
    if (c.usd) sum.usd = encode(E.summarizeTicker(sr, 'usd'));
    rows.push({ coin: { r: 0, ...coinOf(c), cap: c.cap?.id ?? null, usd: c.usd?.id ?? null, sum }, daily });
    const o = rows.at(-1).coin; for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  }
  // daily-close files follow the list order (rows are still in it here), not the day's rank
  rows.forEach((r, i) => { r.coin.ch = Math.floor(i / CHUNK); });
  const nChunks = Math.ceil(rows.length / CHUNK), byChunk = rows.slice();
  rows.sort(rank);
  rows.forEach((r, i) => { r.coin.r = i + 1; });
  console.log(`${file}: summaries for ${rows.length} entries in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  // tickers whose newest bar is 2+ UTC days old at build time (the page warns when they are many)
  const today = Math.floor(Date.now() / 86400000);
  let staleN = 0, total = 0;
  for (const c of loaded) for (const s of [c.cap, c.usd]) if (s) { total++; if (today - (s.d0 + s.c.length - 1) >= 2) staleN++; }

  // Build id: the fetch time plus a hash of the day axis and of which tickers sit in which file from which day (a
  // usdFrom / capFrom trim moves that day), so a page never reads a daily-close file laid out for another build
  // without noticing.
  const fetchedAt = status?.fetchedAt ?? new Date().toISOString();
  const layout = createHash('sha1').update(JSON.stringify([first, last, CHUNK,
    byChunk.map((r) => [r.coin.ch, r.coin.cap, r.coin.usd, r.coin.cap && r.daily[r.coin.cap].s, r.coin.usd && r.daily[r.coin.usd].s])])).digest('hex');
  const build = `${fetchedAt.replace(/\D/g, '').slice(0, 14)}-${layout.slice(0, 8)}`;
  await mkdir(path.join(OUT, dir), { recursive: true });
  for (let ch = 0; ch < nChunks; ch++) {
    const daily = Object.assign({}, ...byChunk.slice(ch * CHUNK, (ch + 1) * CHUNK).map((r) => r.daily));
    await writeFile(path.join(OUT, dir, `${ch}.json`), JSON.stringify({ build, daily }));
  }
  const data = JSON.stringify({ fetchedAt, build, chunkDir: dir, failed: status?.failed?.length ?? 0, missing: missing.length,
    repo: process.env.GITHUB_REPOSITORY || null, stale: { n: staleN, total }, ...extra(build),
    days, tfs: TFS, axis: { start: first, n: last - first + 1 }, coins: rows.map((r) => r.coin) });

  for (const marker of ['/*__DATA__*/null', '/*__ENGINE__*/']) if (!template.includes(marker)) throw new Error(`template is missing ${marker}`);
  // '<' escaped so no name in the data can close the inline script
  let body = template.replace('/*__ENGINE__*/', () => engineSrc.replace(/^export /gm, '')).replace('/*__DATA__*/null', () => data.replace(/</g, '\\u003c'));
  if (title) body = body.replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`);
  // The template is a page fragment (the artifact viewer adds the document around it); GitHub Pages needs a full
  // document, so the title, fonts and styles before <header> go into its head.
  const cut = body.indexOf('<header');
  if (cut < 0) throw new Error('template has no <header>');
  // tab icon: the PNG first with sizes, so browsers that take SVG icons pick icon.svg
  const iconLinks = '<link rel="icon" href="icon-32.png" sizes="32x32" type="image/png">\n' +
    '<link rel="icon" href="icon.svg" type="image/svg+xml">\n<link rel="apple-touch-icon" href="apple-touch-icon.png">\n';
  const page = `<!doctype html>\n<html lang="ko">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<meta name="robots" content="noindex, nofollow">\n${iconLinks}${body.slice(0, cut)}</head>\n<body>\n${body.slice(cut)}\n</body>\n</html>\n`;
  await writeFile(path.join(OUT, file), FRAGMENT ? body : page);
  console.log(`wrote ${OUT}/${file} (${Math.round(page.length / 1024)} KB) and ${nChunks} chunk files in ${dir}/; ` +
    `${rows.filter((r) => !r.coin.cap && !r.coin.usd).length} entries without TradingView data, ${missing.length} ticker files missing`);
  return build;
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const usOn = !FRAGMENT && !!stocks?.coins?.length && usFiles > 0;

// the 상장 tab: exchange listings with each coin's place in the screener (a link, or why it is not there)
const listings = await readJson(path.join('data', 'listings.json'));
const lstate = await readJson(path.join('data', 'listings-state.json'));
function listingsFile(build) {
  const bySym = new Map(universe.coins.map((c) => [c.sym, c]));
  const alias = new Map(Object.entries(exclusions.ids || {}).flatMap(([sym, o]) => (o.also || []).map((a) => [a, sym])));
  const excl = new Map((universe.excluded || []).map((c) => [c.sym, c]));
  const unmatched = new Set(universe.unmatched || []);
  const held = new Map((mapLog?.pending?.items || []).filter((p) => p.kind === 'held').map((p) => [p.sym, p]));
  const refreshed = (universe.fetchedAt || '').slice(0, 10);
  // Binance stock instruments (from the RRG lists), the US page's entry for each, and why stock-lists.mjs left a US
  // instrument out ("NVDAUSDT (PENDING_TRADING)", "SQQQUSDT (leveraged/inverse)")
  const tags = stocks?.tags || { bf: {}, bn: {} }, usOf = new Map();
  for (const s of usOn ? stocks.coins : []) {
    if (s.perp) usOf.set('bf:' + s.perp.replace(/^BINANCE:/, '').replace(/\.P$/, ''), s);
    if (s.spot) usOf.set('bn:' + s.spot.replace(/^BINANCE:/, '').replace(/USDT$/, ''), s);
  }
  const skipped = new Map((stocks?.skipped || []).map((x) => x.match(/^(\S+) \((.+)\)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
  const usWhy = (r) => {
    const why = r.v === 'bf' ? skipped.get(r.c) : r.m.split('·').map((q) => skipped.get(r.s + q)).find(Boolean);
    return !usOn ? '미국 주식' : why === 'leveraged/inverse' ? '미국 주식 (레버리지·인버스 ETF라 미국 주식 탭에서 뺌)'
      : why === 'PENDING_TRADING' ? '미국 주식 (거래 시작 전이라 미국 주식 탭에 없음)' : why ? `미국 주식 (거래 상태 ${why}, 미국 주식 탭에 없음)` : '미국 주식 (미국 주식 탭에 없음)';
  };
  const inScreener = (s) => (bySym.has(s) ? s : alias.has(s) && bySym.has(alias.get(s)) ? alias.get(s) : null);
  // futures bases carry a multiplier (1000PEPE, 1MBABYDOGE); the spot symbol is tried first, then without it
  const symsOf = (r) => (r.v === 'bf' ? [...new Set([r.s, r.s.replace(/^(?:1000000|100000|10000|1000|100|1M)(?=[A-Z])/, '')])] : [r.s]);
  const BN_QUOTES = new Set(['USDT', 'FDUSD', 'USDC', 'BTC', 'TRY', 'EUR']); // the quotes build-universe.mjs counts
  function place(r) {
    const stock = r.v === 'bf' ? tags.bf[r.c] : r.v === 'bn' ? tags.bn[r.s] : null;
    if (stock) {
      const us = usOf.get(`${r.v}:${r.v === 'bf' ? r.c : r.s}`);
      return us ? { us: us.sym, n: us.name } : { stock, ...(stock === 'US' ? { why: usWhy(r) } : {}) };
    }
    for (const s of symsOf(r)) { const sym = inScreener(s); if (sym) return { in: sym }; }
    if (r.e !== 'add') return {};
    for (const s of symsOf(r)) {
      if (excl.has(s)) return { why: excl.get(s).kind === 'stablecoin' ? '스테이블코인이라 종목 목록에서 뺌' : '증권형 토큰이라 종목 목록에서 뺌' };
      if (held.has(s)) return { why: `주간 갱신에서 보류: ${held.get(s).why}` };
    }
    if (r.v === 'bf') return { why: '선물에만 상장 (종목 목록은 세 거래소의 현물 상장 코인)' };
    if (r.v === 'bt' && r.m !== 'KRW') return { why: '빗썸은 KRW 마켓만 종목 목록 기준' };
    if (r.v === 'bn' && !r.m.split('·').some((q) => BN_QUOTES.has(q))) return { why: '바이낸스 주요 마켓(USDT·FDUSD·USDC·BTC·TRY·EUR)에 없음' };
    if (r.d >= refreshed) return { why: '주간 갱신 전 상장 (다음 월요일 갱신에서 반영 여부가 정해짐)' };
    if (symsOf(r).some((s) => unmatched.has(s))) return { why: 'CoinGecko 3,000위 밖이거나 매칭되는 코인이 없음' };
    return { why: '종목 목록에 없음' };
  }
  const warned = (v) => Object.entries(lstate?.[v] || {}).filter(([, a]) => a[0]).map(([k, [, ko, en]]) => {
    const s = k.slice(k.indexOf('-') + 1);
    return { s, m: k.slice(0, k.indexOf('-')), ko, en, ...(inScreener(s) ? { in: inScreener(s) } : {}) };
  });
  const ev = (listings?.events || []).map((r) => ({ ...r, ...place(r) }));
  return { build, started: listings?.started ?? null, backfill: listings?.backfill ?? null, updated: listings?.updated ?? null,
    missed: listings?.missed ?? [], refreshed, warn: { up: warned('up'), bt: warned('bt') }, events: ev };
}

// the crypto page
const byTicker = new Map(tickers.coins.map((t) => [t.sym, t]));
const excluded = universe.excluded ? Object.fromEntries(['stablecoin', 'security'].map((k) => [k, universe.excluded.filter((e) => e.kind === k).length])) : null;
const cryptoBuild = await buildPage({
  file: 'index.html', dir: 'd', dailyDir: DAILY_DIR,
  entries: universe.coins.map((u) => { const t = byTicker.get(u.sym) || {}; return { u, t, cap: t.cap || null, capFrom: t.capFrom, usd: t.usd || null, usdFrom: t.usdFrom }; }),
  coinOf: ({ e: { u, t }, cap, usd }) => {
    // market cap: the latest TradingView CRYPTOCAP close; CoinGecko's where the coin has no CRYPTOCAP ticker.
    // mcx: TradingView's cap is more than 3x off CoinGecko's (they count the circulating supply differently)
    const mc = cap ? cap.c.at(-1) : u.mcap, x = cap && u.mcap > 0 ? mc / u.mcap : 1;
    return { s: u.sym, n: u.name, k: u.ko || null, x: u.ex, mc: Math.round(mc), ...(cap ? {} : { mcs: 'cg' }),
      ...(x > 3 || x < 1 / 3 ? { mcx: Number(x.toPrecision(2)) } : {}), tv: t.tvName ?? null,
      ...(cap && t.capFrom ? { cf: t.capFrom } : {}), ...(usd && t.usdFrom ? { uf: t.usdFrom } : {}) };
  },
  rank: (a, b) => b.coin.mc - a.coin.mc,
  extra: () => ({ universeAt: universe.fetchedAt, excluded,
    mapLog: mapLog && { checkedAt: mapLog.checkedAt, entries: mapLog.entries, pending: mapLog.pending }, dir: { name: DAILY_DIR, files: dailyFiles, limit: DIR_LIMIT, warnAt: DIR_WARN },
    listings: listings && !FRAGMENT ? { n: listings.events.length, updated: listings.updated } : null, pages: usOn ? { us: 'us.html' } : null }),
});
if (listings && !FRAGMENT) await writeFile(path.join(OUT, 'd', 'listings.json'), JSON.stringify(listingsFile(cryptoBuild)));

// the US stocks page: rows in alphabetical order; "cap" is the perpetual, "usd" the bStock
if (usOn) {
  await buildPage({
    file: 'us.html', dir: 'u', dailyDir: US_DIR, check: false, title: 'WMA 미국 주식 스크리너',
    entries: stocks.coins.map((s) => ({ s, cap: s.perp || null, usd: s.spot || null })),
    // nd: the instruments Binance trades but TradingView gave no daily bars for ('c' perpetual, 'u' bStock), so the
    // page does not say Binance lacks them
    coinOf: ({ e, cap, usd }) => {
      const s = e.s, nd = (e.cap && !cap ? 'c' : '') + (e.usd && !usd ? 'u' : '');
      return { s: s.sym, n: s.name, k: null, x: '', mc: 0, cls: s.cls, ...(s.hl ? { hl: 1 } : {}), ...(s.margin ? { mg: s.margin } : {}), ...(nd ? { nd } : {}) };
    },
    rank: (a, b) => a.coin.s.localeCompare(b.coin.s),
    extra: () => ({ kind: 'us', listsAt: stocks.listsAt, source: stocks.source, skipped: stocks.skipped?.length ?? 0,
      dir: { name: US_DIR, files: usFiles, limit: DIR_LIMIT, warnAt: DIR_WARN }, pages: { crypto: './' } }),
  });
} else if (!FRAGMENT) console.log(`no US stocks page: ${stocks?.coins?.length ? `no daily closes in ${US_DIR}` : 'data/stocks.json is missing'}`);
if (!FRAGMENT) for (const f of ['icon.svg', 'icon-32.png', 'apple-touch-icon.png']) await copyFile(path.join('dashboard', f), path.join(OUT, f));
