// Build data/stocks.json: the US stocks and ETFs that Binance trades as USDⓈ-M perpetuals (BINANCE:NVDAUSDT.P) and
// as bStocks spot tokens (BINANCE:NVDABUSDT), from the lists the RRG project collects every day
// (github.com/tlzkrh1029/rrg, data/lists, public). The page's 미국 주식 screener uses both instruments' own
// TradingView daily bars, computed like the coins'; nothing is converted.
//
// - One entry per US ticker (the "underlying" column, so BBXUSDT is BB and BRKBUSDT is BRK.B): "perp" is its
//   USDT perpetual, "spot" its bStock. A second perpetual with another margin asset (SPCXUSD1) gets its own entry.
// - Left out: stocks listed outside the US (HK, KR, TW, CN), contracts not trading yet, and leveraged or inverse
//   ETFs (by name: 2x, 3X, Ultra, Bull, Bear, Daily Target, Inverse, Short ...), except TQQQ and SOXL, which the
//   owner chose to keep on 2026-12-17.
// - "hl": 1 when Hyperliquid's HIP-3 markets also trade it, with a US exchange named as its reference listing.
// - "tags" lists every Binance stock instrument in the lists (left-out ones too), for the 상장 tab: futures by
//   contract, bStocks by base asset, each with its market (US, HK, KR, TW, CN).
// A list that fails to download or parse leaves data/stocks.json as it was (exit 1).
//
// Usage: node scripts/stock-lists.mjs   (in the sandbox: NODE_USE_ENV_PROXY=1)
import { readFile, writeFile } from 'node:fs/promises';

const SRC = process.env.STOCK_LISTS_URL || 'https://raw.githubusercontent.com/tlzkrh1029/rrg/main/data/lists/';
const OUT = 'data/stocks.json';
const KEEP_LEVERAGED = new Set(['TQQQ', 'SOXL']);
const LEVERAGED = /\b\d+(?:\.\d+)?x\b|\bultra|\bbull\b|\bbear\b|leverag|daily target|\binverse\b|\bshort\b(?! term| duration| treasury| maturity)/i;
const US_EXCHANGES = new Set(['US', 'NASDAQ', 'NYSE', 'NYSE ARCA', 'NYSE AMERICAN', 'NYSE MKT', 'AMEX', 'CBOE BZX', 'CBOE']);

async function get(url) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return await r.text();
    } catch (e) { if (i >= 4) throw e; await new Promise((res) => setTimeout(res, 2000 * i)); }
  }
}
// RFC 4180 CSV (quoted fields with commas, doubled quotes), first row as the header; a byte-order mark is dropped
function parseCsv(text) {
  const rows = []; let row = [], f = '', q = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some((x) => x !== '')) rows.push(row); row = []; }
    else f += ch;
  }
  if (f !== '' || row.length) { row.push(f); if (row.some((x) => x !== '')) rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}
// "NVIDIA Corporation - Common Stock" -> "NVIDIA Corporation"; "Apple (bStocks)" -> "Apple"
const SEC_TAIL = /\s*(?:[-–,]\s*)?(?:\((?:NEW|DE)\)\s*)*(?:(?:Class|Series)\s+[A-Z0-9]+\s+)?(?:Common\s+Stock|Common\s+Shares|Ordinary\s+Shares?|American\s+Deposit[ao]ry\s+Shares?|Deposit[ao]ry\s+Shares?|Registered\s+Shares?|(?:New\s+York\s+)?Registry\s+Shares?|(?:Subordinate\s+)?Voting\s+Shares?|Sponsored\s+ADR|ADRs?|ADSs?)\b.*$/i;
const cleanName = (n) => (n || '').replace(/\s*[(（]\s*bStocks\s*[)）]\s*$/i, '').replace(SEC_TAIL, '').replace(/\s*\((?:NEW|DE)\)\s*$/i, '').replace(/[\s,–-]+$/, '').trim();

let lists;
try {
  const [summary, fut, spot, hip3] = await Promise.all(['summary.json', 'binance_futures_tradfi.csv', 'binance_spot_bstocks.csv', 'hyperliquid_hip3_stocks.csv'].map((f) => get(SRC + f)));
  lists = { summary: JSON.parse(summary), fut: parseCsv(fut), spot: parseCsv(spot), hip3: parseCsv(hip3) };
  for (const [k, need] of [['fut', ['symbol', 'quote_asset', 'market', 'underlying', 'asset_class', 'security_name', 'status']], ['spot', ['symbol', 'base_asset', 'underlying', 'binance_name', 'asset_class', 'us_listing', 'status']], ['hip3', ['reference_listing', 'delisted']]]) {
    if (!lists[k].length || need.some((c) => !(c in lists[k][0]))) throw new Error(`${k}: empty or missing columns`);
  }
} catch (e) {
  console.log(`::warning::stock lists: ${e.message}; ${OUT} is left as it was`);
  process.exit(1);
}
const { summary, fut, spot, hip3 } = lists;

const tags = { bf: {}, bn: {} };
for (const r of fut) tags.bf[r.symbol] = r.market || '?';
for (const r of spot) tags.bn[r.base_asset] = r.us_listing ? 'US' : /- HK \d+$/.test(r.binance_name) || /^\d{4,5}$/.test(r.underlying) ? 'HK' : '?';
const hl = new Set(hip3.filter((r) => r.delisted !== 'True').map((r) => r.reference_listing.match(/^([^:]+):\s*(\S+)$/)).filter((m) => m && US_EXCHANGES.has(m[1].trim().toUpperCase())).map((m) => m[2]));
const leveraged = (t, name) => !KEEP_LEVERAGED.has(t) && LEVERAGED.test(name || '');

const by = new Map(), extra = [], skipped = [];
const entry = (t) => { if (!by.has(t)) by.set(t, { sym: t }); return by.get(t); };
for (const r of fut) {
  const t = r.underlying;
  if (r.market !== 'US') continue;
  if (r.status !== 'TRADING') { skipped.push(`${r.symbol} (${r.status})`); continue; }
  if (leveraged(t, r.security_name)) { skipped.push(`${r.symbol} (leveraged/inverse)`); continue; }
  const id = `BINANCE:${r.symbol}.P`, name = cleanName(r.security_name), cls = r.asset_class === 'etf' ? 'etf' : 'stock';
  if (r.quote_asset !== 'USDT') { extra.push({ sym: `${t}.${r.quote_asset}`, u: t, name, cls, perp: id, perpFrom: r.onboard_date || null, margin: r.quote_asset }); continue; }
  Object.assign(entry(t), { perp: id, perpFrom: r.onboard_date || null, name, cls });
}
for (const r of spot) {
  const t = r.underlying;
  if (!r.us_listing) continue;
  if (r.status !== 'TRADING') { skipped.push(`${r.symbol} (${r.status})`); continue; }
  if (leveraged(t, r.us_security_name || r.binance_name)) { skipped.push(`${r.symbol} (leveraged/inverse)`); continue; }
  const e = entry(t);
  e.spot = `BINANCE:${r.symbol}`;
  // Binance's short name (Apple), unless it is only the ticker (SPY); then the security name
  const bn = cleanName(r.binance_name);
  if (bn && bn.toUpperCase() !== t.toUpperCase()) e.name = bn;
  else if (!e.name) e.name = cleanName(r.us_security_name) || bn;
  if (!e.cls) e.cls = r.asset_class === 'etf' ? 'etf' : 'stock';
}
for (const e of extra) by.set(e.sym, e);
const coins = [...by.values()].map((e) => ({ sym: e.sym, name: e.name || e.sym, cls: e.cls || 'stock', ...(e.perp ? { perp: e.perp } : {}), ...(e.spot ? { spot: e.spot } : {}),
  ...(e.margin ? { margin: e.margin } : {}), ...(hl.has(e.u || e.sym) ? { hl: 1 } : {}), ...(e.perpFrom ? { perpFrom: e.perpFrom } : {}) }))
  .sort((a, b) => a.sym.localeCompare(b.sym));
if (coins.length < 50) { console.log(`::warning::stock lists: only ${coins.length} US stocks; ${OUT} is left as it was`); process.exit(1); }

const out = {
  about: 'US stocks and ETFs traded on Binance as USDⓈ-M perpetuals (perp) and bStocks (spot), one entry per US ticker; written by scripts/stock-lists.mjs from the RRG lists. hl: 1 when Hyperliquid HIP-3 also trades it. tags: every Binance stock instrument in the lists with its market, for the 상장 tab.',
  source: 'https://github.com/tlzkrh1029/rrg/tree/main/data/lists',
  listsAt: summary.generated_at || null,
  skipped: skipped.sort(),
  coins,
  tags,
};
let prev = null; try { prev = await readFile(OUT, 'utf8'); } catch {}
const text = `{\n${Object.entries(out).map(([k, v]) => k === 'coins' ? ` "coins": [\n${v.map((c) => '  ' + JSON.stringify(c)).join(',\n')}\n ]` : ` ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n')}\n}\n`;
if (text !== prev) await writeFile(OUT, text);
console.log(`${coins.length} US stocks (${coins.filter((c) => c.perp).length} perpetuals, ${coins.filter((c) => c.spot).length} bStocks, ${coins.filter((c) => c.hl).length} also on Hyperliquid); skipped ${skipped.length}`);
