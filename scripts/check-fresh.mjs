// Fail the daily run when the data has stopped moving, so GitHub's failure notification goes out even though the
// fetch itself reported no errors (for example TradingView answering with old bars only).
// Stale: the canary ticker (CRYPTO:BTCUSD), or more than STALE_SHARE of the tickers in the tickers file, has no bar
// for the last STALE_DAYS UTC days. A coin that stopped trading stays stale for good, which the share allows for.
// The US stock page's tickers (data/stocks.json, closes in data/daily-us) are checked the same way: Binance trades the
// perpetuals and the bStocks every day, weekends included.
//
// Usage: node scripts/check-fresh.mjs [--daily-dir data/daily] [--tickers data/tickers.json] [--canary CRYPTO:BTCUSD]
//        node scripts/check-fresh.mjs --daily-dir data/daily-us --tickers data/stocks.json --canary BINANCE:NVDAUSDT.P
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const DAILY_DIR = opt('--daily-dir', path.join('data', 'daily'));
const TICKERS = opt('--tickers', path.join('data', 'tickers.json'));
const STALE_DAYS = 2, STALE_SHARE = 0.1;

const tickers = JSON.parse(await readFile(TICKERS, 'utf8'));
const ids = [...new Set(tickers.coins.flatMap((c) => [c.cap, c.usd, c.perp, c.spot]).filter(Boolean))];
// a canary that left the list (a delisted stock, say) is not checked on its own
const CANARY = [opt('--canary', 'CRYPTO:BTCUSD')].find((id) => ids.includes(id)) ?? null;
const today = Math.floor(Date.now() / 86400000);
const stale = [];
for (const id of ids) {
  let last = -Infinity;
  try {
    const f = JSON.parse(await readFile(path.join(DAILY_DIR, id.replace(/[^A-Za-z0-9.]+/g, '_') + '.json'), 'utf8'));
    let k = f.c.length - 1; while (k >= 0 && f.c[k] == null) k--;
    if (k >= 0) last = f.d0 + k;
  } catch {}
  if (today - last >= STALE_DAYS) stale.push({ id, days: Number.isFinite(last) ? today - last : null });
}
const canary = stale.find((s) => s.id === CANARY);
const tooMany = stale.length > ids.length * STALE_SHARE;
const sample = stale.slice(0, 10).map((s) => `${s.id} (${s.days ?? 'no file'}${s.days != null ? 'd' : ''})`).join(', ');
console.log(`${stale.length} of ${ids.length} tickers have no bar for ${STALE_DAYS}+ days${stale.length ? `: ${sample}${stale.length > 10 ? ', ...' : ''}` : ''}`);
if (canary || tooMany) {
  console.log(`::error::Daily data is stale: ${canary ? `${CANARY} has no bar for ${canary.days ?? '?'} days` : ''}${canary && tooMany ? '; ' : ''}` +
    `${tooMany ? `${stale.length} of ${ids.length} tickers have no bar for ${STALE_DAYS}+ days` : ''}.`);
  process.exit(1);
}
