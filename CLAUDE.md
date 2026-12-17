# Operating rules for this repository

The WMA screener (`dashboard/`, `scripts/`, `.github/workflows/fetch-daily.yml`) collects TradingView daily bars every
day and deploys a GitHub Pages site. The owner set these rules; keep to them.

- **TradingView without a login.** Fetch anonymously. Do not add TradingView login cookies (`TV_SESSIONID`,
  `TV_SESSIONID_SIGN`) to any workflow; the owner deleted those secrets on 2026-10-05. Anonymous daily bars were
  checked to be the same as logged-in ones, and a login ties the automated requests to the owner's account.
- **No workarounds for GitHub's 60-day schedule rule.** Never add dummy or keepalive commits, and never call the
  "enable workflow" API automatically. GitHub took down keepalive-workflow for circumventing that policy. The daily
  data commit is the only activity the repo relies on; if the schedule is ever disabled, the owner re-enables it by
  hand in the Actions tab (or with a commit that changes the cron line).
- **Record every fixed coin match.** When a TradingView ticker (`manual` entry in `data/tickers.json`) or a CoinGecko
  match (`ids` pin in `data/exclusions.json`) is corrected, or wrong history is dropped (`usdFrom` / `capFrom` on a
  manual entry, kind `history`), add an entry to `data/mapping-log.json` and update its `checkedAt`. The page shows
  this record at the top.
- **Weekly universe refresh** (`.github/workflows/refresh-universe.yml`, Mondays 01:37 UTC, CoinGecko Demo key in
  the `COINGECKO_DEMO_KEY` secret). Coins are matched through CoinGecko's exchange tickers first. A new, re-matched or
  re-tickered coin is applied only when its TradingView price was checked and matches the exchange price (CoinGecko's
  for a coin on no exchange); any other is held back (a new coin stays out, a changed coin keeps its previous match
  and tickers) and tried again the next week. Held coins and other things that need a person go to `pending` in
  `data/mapping-log.json`, which the page shows at the top. Unchanged coins and matches are committed directly; added,
  removed, re-matched or re-tickered coins go to a pull request that the workflow merges right away (the owner chose
  automatic merging on 2026-12-17; the pull request stays as the week's record). Without the permission to open pull
  requests the commit is pushed directly; a merge that fails leaves the pull request open and fails the run. Applied
  re-matches and ticker changes are logged in `data/mapping-log.json` automatically. Each run closes earlier open
  refresh pull requests and issues and deletes their branches. Manual ticker fixes follow their CoinGecko coin (kept
  in `retired` in `data/tickers.json` while the coin is out of the universe); to give a held coin the right ticker by
  hand, put a `"manual": true` entry for it under its CoinGecko id in `retired`.
- **Coins added by hand.** A coin that none of the three exchanges lists (XMR and KAS, added at the owner's request on
  2026-10-19) goes in `add` of `data/exclusions.json` with its CoinGecko id. It is looked up like a pin, stays through
  every weekly refresh, and shows on the page as on none of the three exchanges; its TradingView price is checked
  against CoinGecko's. Log each addition in `data/mapping-log.json` (kind `added`). Korean names come from the `ko`
  map in `data/exclusions.json` first, then Upbit, then Bithumb, then the previous list's name for the same CoinGecko
  coin, and for a coin still without one, CoinGecko's Korean name when it is in Hangul (the owner chose this source on
  2026-10-19).
- **Credit CoinGecko.** The coin page uses CoinGecko data (coin list, ranks, some market caps), so keep the linked
  "Data provided by CoinGecko" credit on it. The US stocks page uses none and does not show it.
- **US stocks page** (`us.html`, built from the same template; the owner set its scope on 2026-12-17).
  `scripts/stock-lists.mjs` rebuilds `data/stocks.json` in every daily run from the RRG project's public lists
  (`tlzkrh1029/rrg`, `data/lists`): stocks and ETFs listed in the US only (HK, KR, TW and CN ones are left out), plain
  ETFs in, leveraged and inverse ETFs out except TQQQ and SOXL. Each stock's two Binance instruments,
  `BINANCE:<T>USDT.P` (USDⓈ-M perpetual) and `BINANCE:<T>BUSDT` (bStock), are fetched anonymously like the coins'
  tickers into `data/daily-us` and computed as they are, with no conversion between them. `hl` marks stocks that
  Hyperliquid's HIP-3 markets also trade; the page says 하이퍼리퀴드에서도 거래됨.
- **Listing tab (상장).** `scripts/listings.mjs`, in the daily run, records listings, delistings and the warning flags
  (Upbit 유의 종목, Bithumb CAUTION) of Upbit and Bithumb (every market) and Binance spot (per coin; Binance Alpha is
  not included) in `data/listings.json`, comparing each list with the previous run's (`data/listings-state.json`).
  Binance USDⓈ-M perpetuals come from Binance's public data archive (the S3 bucket behind data.binance.vision), a day
  late, and futures delistings are not recorded because the archive keeps delisted contracts. fapi.binance.com and
  api.binance.com answer HTTP 451 (restricted location) to US hosts such as GitHub's runners: use
  data-api.binance.vision and the archive, and never work around the block through other Binance hosts or proxies. A list that fails is skipped and named in `missed`; when more than
  20% (and at least 4) of an exchange's entries vanish at once, no delistings are recorded. Listings from before the
  first run (2026-12-17) were filled for 180 days from the first daily candles.
- **Custom timeframes need a login.** Anonymous requests get only standard resolutions (1D, 1W, 1M, 3M, 6M, 12M);
  2D, 3W, 2M and the like fail with `custom_resolution`. The screener needs 1D only. `data/tv-history.json` (native
  bars in all 20 timeframes for six reference tickers) stays at its last logged-in fetch of 2026-10-05, and the
  manual-only `fetch-tv-data.yml` workflow fails without a login.
- **On-demand bars stay anonymous too.** For analysis outside the screener (intraday timeframes of one ticker, say),
  run `.github/workflows/tv-fetch-anon.yml` (`scripts/fetch-tv-ohlcv.mjs`: up to 5 tickers and 8 standard
  resolutions, OHLCV). It force-pushes the result as one commit to the `tv-fetch-results` branch and commits nothing
  to the default branch. Never fetch TradingView data with the owner's login, including from a browser that is signed
  in (its cookies can go with the request even with the anonymous token; the owner set this on 2026-11-11), and never run
  the workflow just to keep the repository active. Anonymous intraday history is short (checked on 2026-11-11 for a
  Uniswap pair: 1h from 2026-01-01, 2h and 3h from 2025-01-01, 4h from 2024-01-01) and 6h, 8h and 12h are custom
  resolutions; build them from 3h (6h) and 4h (8h, 12h) bars counted from 00:00 UTC for crypto, which matched
  TradingView's own bars when checked (a ticker with a trading session counts from its session open; the result's
  `meta` has the session and time zone). Multi-day timeframes (2D, 2W, 2M, ...) come from 1D bars, whose anonymous
  history is complete, as the screener's engine already does.
- **Keep `data/daily` and `data/daily-us` under 3,000 files each.** `scripts/build-site.mjs` warns from 2,700; split
  a folder before 3,000.
- **Stale data must be loud.** `scripts/check-fresh.mjs` fails the daily run when the data stops moving (the coins'
  and the US stocks'; Binance trades both stock instruments every day), and each page warns when its last fetch is over
  36 hours old. Do not weaken these to make a run pass.
