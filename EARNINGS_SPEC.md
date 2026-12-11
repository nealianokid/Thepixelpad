# Earnings dashboard — creator earnings (built, staged locally)

**Status:** Built Fri 2026-12-11, staged locally, **not pushed**.
Live at `/earnings` as a standalone route; the Shell tab is not
wired yet (see §4). Build green (`npm run build`, Next 15.1.9).

## 1. What it shows

One row per creator in the circle (99 creators, `inFeed` in
`lib/creators-data.ts`), ranked by estimated creator earnings:

| Column | Content |
|---|---|
| Creator | Handle, creator-coin symbol, coin art (or pixel identicon) |
| Coins | How many of their coins are counted; top coin by volume |
| Lifetime volume | Sum of lifetime trading volume across their counted coins |
| Est. earnings | 0.50% × lifetime volume — the creator's cut |
| Claimable | Unclaimed vesting on their creator coin, tokens + USD, or "not available" |

Tap a row to expand the per-coin breakdown: every counted coin
with its own lifetime volume and its own 0.50% earnings, creator
coin marked. Header stats: total est. earnings, total lifetime
volume, total claimable (USD), creators ranked. Sort buttons:
Earnings / Volume / Claimable / Name. A "How the numbers work"
box states the math, the volume source, and the freeze caveat in
plain words. No wallet connection needed — the whole dashboard is
public, read-only data.

## 2. The math, and what data it uses

```
estimated creator earnings = 0.50% × Σ lifetime volume of the
creator's counted coins (creator coin + content coins in the feed)
```

- **Lifetime volume:** Zora's reported `totalVolume` per coin —
  the same field the feed cache already carries (`CoinRow` /
  `CoinOut`). GeckoTerminal's OHLCV endpoint, the agent's usual
  lifetime-volume source, answers **401 without an API key**
  (verified live 2026-12-11), so Zora is the only keyless
  lifetime source. Zora's `totalVolume` is known to freeze on
  quiet coins — the page says so plainly and the numbers are a
  **floor, not a ceiling**, never a payout promise. Sanity spot
  checks 2026-12-11: DISCO $9,203.58, CC $67,994.48, PAD $4.11,
  BAGS $66.13 — plausible lifetime figures.
- **Coin set:** the CIRCLE feed (`getFeed({ list: "CIRCLE" })`)
  — each circle creator's creator coin plus their content coins
  in the feed universe, grouped by creator wallet address. A
  creator coin missing from the feed is fetched directly from
  Zora `/coin` so the row stays complete.
- **Claimable:** the creator coin's unclaimed vesting, read
  on-chain with the thepixelpad claim-checker pattern: `eth_call`
  `getClaimableAmount()` FROM the creator's wallet (selector
  `0xc354bd6e`, verified via viem keccak256). Read-only, no
  signature, nothing broadcast. Calibrated live 2026-12-11:
  thepixelpad from the agent smart wallet read 187,178.37 tokens
  — exactly ~16h of vesting accrual after the Dec 10 claim
  (~274k/day on the 500M/5y schedule). Priced in USD with the
  creator coin's live Zora price. A failed read shows "not
  available", never 0 by invention. Content coins have no
  vesting, so claimable is creator-coin only.
- **Payout note:** creator rewards are paid in ZORA by Zora;
  the dashboard shows USD estimates, never a ZORA amount it
  cannot price honestly.

## 3. Files (all new — nothing existing modified)

| File | What it is |
|---|---|
| `app/api/earnings/route.ts` (new) | `GET /api/earnings`. Reads `feedCreators()` + CIRCLE feed from `lib/data.ts` (import only, never modified), fills missing creator coins from Zora `/coin`, reads claimable per creator coin via `rpcCall` from `lib/sell.ts`, aggregates + ranks. 10-min in-memory cache. `maxDuration` 120. |
| `components/EarningsDashboard.tsx` (new) | Client component: header stats, method box, sort buttons, ranked expandable rows. Uses `ui.tsx` (`Stat`, `CoinArt`, `fmtUsd`, `fmtInt`, `shortAddr`, `timeAgo`). |
| `app/earnings/page.tsx` (new) | Standalone route with the minimal header (same pattern as `app/portfolio/page.tsx`). |
| `EARNINGS_SPEC.md` (this file) | This spec. |

Rate-limit discipline, same as the rest of the app: a Zora
429/502/504 stops that phase cold (partial rows stand, yellow
warning, no retry loop); the visitor's Refresh button is the
only retry. Claimable RPC failures stay null per creator.

## 4. Shell wiring (for the parent/integration — NOT done here)

Mirror the Portfolio wiring in `components/Shell.tsx`:

1. `import { EarningsDashboard } from "./EarningsDashboard"`
2. Tab union gains `"earnings"`.
3. Nav entry `{ value: "earnings", label: "Earnings" }` — after
   Portfolio is the natural spot (Feed, Portfolio, Earnings…).
4. Render `{tab === "earnings" && <EarningsDashboard />}`.

No other Shell change is needed: the component is
self-contained and wallet-independent.

## 5. Open / known limits

- **Volume is a floor:** Zora `totalVolume` freezes on quiet
  coins. If a Zora/GeckoTerminal API key ever becomes available,
  the route's volume step should switch to GeckoTerminal OHLCV
  day-sums (the agent's archive method) — the per-coin
  `volumeUsd` shape already supports swapping the source.
- **Coverage is the feed universe:** a creator's coins outside
  the CIRCLE feed aren't counted. Verified live 2026-12-11: PRAY
  (0xf57d32…, created by 8bitkid Dec 9) is **not in the CIRCLE
  feed** (105 coins), so 8bitkid's row counts only CC ($67,994
  vol → $339.97 est.). That is a pre-existing feed-cache gap,
  not a route bug — the route consumed the feed faithfully (105
  coins in, 105 counted). Worth a feed-side look, not a change
  here (`lib/data.ts` is another workstream's).
- **Attribution follows Zora's on-chain creator:** the 8BITKID
  content coin ($650,369 lifetime vol) is attributed to
  `the8bitagent` because Zora lists the agent smart wallet as
  its creator (the agent deployed it). Its earnings therefore sit
  on the agent's row, not 8bitkid's. Data-true; whether Neal
  wants that re-attributed is a product call, not a data fix.
- **Top-of-board sanity (live smoke test 2026-12-11):**
  balajis $23.52M vol → $117,597 est.; visualizevalue $16.58M →
  $82,892; totals $62.44M lifetime volume → $312,194 est.
  earnings, $41,761 claimable (98 of 99 read on-chain). The
  thepixelpad row's claimable (187,809) matched the independent
  calibration to within the accrual since.
- **Claimable needs the right wallet:** `getClaimableAmount()`
  is caller-dependent. It is called FROM the seed's
  `creatorAddress` per creator; if a seed address isn't the
  vesting recipient, that creator reads 0 or null. Spot-check
  a couple of known creators against Zora's own rewards view
  before presenting claimable as fact to a creator.
- **First load is slowish:** the first uncached load makes
  ~99 on-chain claimable reads (batched 4) plus the feed read —
  a few seconds. Repeat loads inside 10 minutes serve the
  in-memory cache instantly.
