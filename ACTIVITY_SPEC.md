# Activity feed — recent trades across the circle (built, staged locally)

**Status:** Built Fri 2026-12-11, live. Refresh cadence raised to
**every 10 minutes** Sat 2026-12-12 (Neal's call) via a dedicated
activity-only seed — see §4.
Live at `/activity` as a standalone route; the Shell tab is wired
("Activity", after Feed). Build green (Next 15.1.9) — see §6.

## 1. What it shows

One row per recent trade across the circle's coins, newest first:

| Column | Content |
|---|---|
| Coin | Symbol + name + thumbnail (tap opens the coin detail) |
| Side | Buy (green) / Sell (red) |
| Trader | @handle when Zora knows one, else short wallet address |
| Amount | USD amount + token amount (e.g. $0.50 · 101,258 DISCO) |
| When | Time ago |
| Receipt | Basescan tx link on every row |

Filters: All / Buys / Sells (client-side, with counts). Header
readout: trades shown, coins checked, coins with recent swaps,
snapshot age, oldest trade shown. The page says plainly that the
data is a snapshot refreshed every ten minutes — never a live wire.

## 2. The data source — and what didn't work

**Source: Zora's own `/coinSwaps` endpoint**
(`https://api-sdk.zora.engineering/coinSwaps?address={coin}&chainId=8453`,
keyless, browser User-Agent — same access pattern as the rest of
the app). One call per coin returns the latest 10 swaps, newest
first, with cursor pagination. Each swap node carries everything a
row needs: `activityType` (BUY/SELL), `coinAmount` (raw wei),
`currencyAmountWithPrice` (pool-currency amount + its USD price),
`senderAddress`, `senderProfile.handle` when known,
`transactionHash`, `blockTimestamp`.

**What did NOT work (verified live Fri 2026-12-11):**

| Candidate | Result |
|---|---|
| Zora `/trades`, `/coinTrades`, `/coinActivity` | All 404 — no such REST endpoints |
| GeckoTerminal `/pools/{pool}/transactions` | 404 for a V4 poolId AND for a plain V3 pool address — the sub-resource is not served on the public API |
| Dexscreener | No per-trade endpoint at all (txns counts only) |
| Blockscout token transfers | Cloudflare-challenged from the VM (403 + "Just a moment...") — can't back the seed |

The `count` param on `/coinSwaps` is ignored (always 10 edges);
only the first page is used — 10 per coin is enough once merged
across the pool set.

## 3. The math

```
USD amount = pool-currency amount × pool-currency USD price
           (currencyAmountWithPrice.currencyAmount.amountDecimal
            × currencyAmountWithPrice.priceUsdc)
```

Verified live: a DISCO buy of 101,258.46 tokens = 16,417.59 CC ×
$0.00003024 = **$0.50**; a DISCO sell of 318,418.31 tokens =
50,582.40 CC × $0.00003048 = **$1.54**. The same formula covers
buys (pool currency paid in) and sells (pool currency received).
Fallback when the pool-currency price is missing: coin amount ×
the coin's price from the feed cache. Neither available → USD
shown as "—", never a guessed number. Token amount is
`coinAmount / 1e18`.

## 4. Pool set, refresh, freshness

- **Pool set:** top 30 circle coins by 24h volume (from the feed
  cache) plus the house coins (PAD, BAGS, 8BITKID CC, $8bitkid),
  deduped — 30–34 `/coinSwaps` calls per refresh, batched 4.
  107 coins × 1 call would also work, but the top 30 carry
  essentially all of the circle's recent trading, and a smaller
  call set is kinder to Zora's rate limit.
- **Merge:** all swaps pooled, deduped by node id, sorted newest
  first, capped at 100 events.
- **Refresh:** a dedicated activity-only seed
  (`scripts/seed-activity-cache.ts`, cron `pixelpad-activity-seed`,
  **every 10 minutes** since Sat 2026-12-12) runs
  `refreshActivityOnce()`; the pool set reads the durable feed
  cache from Blob, so it never runs the full feed refresh. The
  30-minute feed seed (`scripts/seed-feed-cache.ts`, cron
  `pixelpad-feed-seed`) also refreshes activity after the feed —
  harmless overlap, same guard. The route serves the cached
  snapshot; the client re-reads it every 60 seconds so a fresh
  seed lands without a reload. A manual Refresh button and a
  background refresh when the snapshot is stale (> 15 min) are
  the fallbacks when the seed is behind.
- **Freshness honesty:** the snapshot carries `asOf` (refresh
  time) and `oldestEventAt`; the page shows both. A snapshot is
  `stale` after 15 minutes. It is labelled a snapshot, never
  real-time.
- **Durable cache:** `activity-cache.json` in the same Vercel
  Blob store as the feed (`pixelpad-cache`), same in-memory +
  Blob pattern, same `allowOverwrite: true` persist. Without
  `BLOB_READ_WRITE_TOKEN` (local dev without .env.local) the
  Blob calls are silent no-ops and the in-memory cache is the
  whole story.
- **Health guard:** a refresh only overwrites the durable cache
  when it returns ≥ 10 events. A rate-limited refresh (Zora
  429/502/504) stops that phase cold, keeps the last good
  snapshot, and records a yellow warning — never a retry loop,
  never a crippled overwrite. A suspiciously thin refresh (< 10
  events across 30+ coins) is treated the same way.

## 5. Files

| File | What it is |
|---|---|
| `lib/data.ts` (extended) | Activity section at the end: `ActivityEvent`, `ActivitySnapshot`, `ActivityRefreshResult`, Blob cache (`activity-cache.json`), `fetchCoinSwaps`, `refreshActivityOnce`, `getActivity`. Reuses `readBlobJson`/`writeBlobJson`, `getFeed`, `fetchJsonCached`, `numOrNull`, `rawToTokens`. No existing function changed except `getCoinDetail` (chart fields — see CHART_SPEC.md). |
| `app/api/activity/route.ts` (new) | `GET` serves the snapshot; `POST` runs the refresh. `maxDuration` 120. |
| `components/ActivityFeed.tsx` (new) | Client component: header readout, warning banner, All/Buys/Sells filters, rows with `CoinArt`, `timeAgo`, `fmtUsd`, Basescan links. 60s silent poll + stale background refresh + manual Refresh. |
| `app/activity/page.tsx` (new) | Standalone route with the minimal header (same pattern as `app/earnings/page.tsx`). Coin tap navigates to `/coin/<address>`. |
| `components/Shell.tsx` (wired) | `import { ActivityFeed }`, tab union gains `"activity"`, nav entry after Feed, render `{tab === "activity" && <ActivityFeed onOpen={setOpenCoin} />}`. |
| `scripts/seed-feed-cache.ts` (extended) | Runs `refreshActivityOnce()` after the feed seed + verification and logs the result. An unhealthy activity refresh warns but never fails the seed (exit code stays tied to the feed). |
| `scripts/seed-activity-cache.ts` (new 2026-12-12) | Activity-only seed for the 10-minute cron `pixelpad-activity-seed`. Exit 2 on unhealthy refresh (last good snapshot kept), never retries into a rate limit. |
| `ACTIVITY_SPEC.md` (this file) | This spec. |
| `CHART_SPEC.md` | The coin-detail chart (separate feature, same push). |

## 6. Verification (dev, Fri 2026-12-11)

- `npm run build` — exit 0 (`/activity` and `/api/activity`
  registered).
- Dev-server smoke test, `GET /api/activity` (cold start ran the
  refresh inline, 17s): **100 events** (the cap), **33 coins
  checked, 33 with swaps**, 59 buys / 41 sells, time range
  2026-12-11T15:15:46Z → 20:39:24Z (~5.4 h), all 100 events with
  a trader handle and a USD amount (total $100.29), no warnings,
  no rate-limit hits.
- `GET /activity` — HTTP 200. `GET /coin/<DISCO>` — HTTP 200.
- Seed-script run (`npx tsx scripts/seed-feed-cache.ts`, 53s):
  feed healthy (453 coins) + activity ok (100 events, 33 coins,
  6.6s), `activity-cache.json` persisted.
- Blob persist proven by cold load: a fresh dev server served
  `asOf: 2026-12-11T20:42:18.546Z` — exactly the seed run's
  refresh timestamp — so the snapshot came from the durable Blob
  cache, not a re-fetch.
- Pixel-level rendering of the tab was NOT verified in a live
  browser in this pass (subagent has no live-browser access) —
  the parent should eyeball the Activity tab on the phone before
  calling it done.

## 7. Open / known limits (for Neal's tap)

- **Refresh cadence is 10 minutes** (dedicated activity seed,
  added Sat 2026-12-12 on Neal's call). The 60s client poll only
  re-reads the snapshot; the cron is what makes it fresher.
- **Pool cap is 30 coins by 24h volume.** A coin outside the top
  30 has no trades in the feed, even if it traded an hour ago.
  Raising the cap to all 107 costs ~107 `/coinSwaps` calls per
  refresh (still fine for a 30-min seed, batched 4) — a product
  call, not a code change.
- **10 swaps per coin per refresh.** A coin that trades 50 times
  in 30 minutes shows only its latest 10 in that window; older
  ones in the window are never seen. The feed is a "latest
  activity" view, not a complete trade history.
- **Handles are Zora's.** A trader with no Zora profile shows as
  a short address. Handles can be wrong the same way any Zora
  profile data can be — the tx hash is the receipt.
- **USD is the pool-currency leg.** For a buy it is what the
  buyer paid; for a sell what the seller received. It is not an
  independent price check — it trusts Zora's per-swap USD price.
