# Pixelpad — standalone (Vercel)

Pixelpad is a Zora coin launchpad on Base: a live feed of Zora coins
(the Oct+ creator circle, new drops, the workshop's own coins), coin
pages with live stats, an on-site buy panel where the visitor's own
wallet signs, a full wallet-connect flow (injected wallets +
WalletConnect), and a launch form that prepares deploy packs for the
team's Zora direct-deploy pipeline.

This folder is the complete standalone Next.js version of the app —
the same feed, coin pages, buy panel, wallet connect (including every
WalletConnect hand-off fix), launch form, and design as the live
Pixelpad — packaged to run on its own, with no Muse-space runtime,
no database, and no server secrets.

## Run it locally

```bash
npm install
cp .env.example .env.local   # then fill in NEXT_PUBLIC_REOWN_PROJECT_ID
npm run dev                  # http://localhost:3000
```

## Deploy to Vercel

1. Push this folder to a Git repo (or run `npx vercel` inside it).
2. Import the repo at vercel.com/new — Vercel detects Next.js
   automatically; no build settings to change.
3. Before the first deploy finishes, add the environment variable:
   - **Name:** `NEXT_PUBLIC_REOWN_PROJECT_ID`
   - **Value:** your project ID from https://cloud.reown.com
   - **Environments:** Production (and Preview, if you want wallet
     connect on preview deploys too)
4. Deploy. The feed, coin pages, buy panel, and launch form work with
   no other configuration — they read the public Zora, GeckoTerminal,
   Dexscreener, and Coinbase APIs keylessly.

The WalletConnect project ID is read from
`NEXT_PUBLIC_REOWN_PROJECT_ID` at build time (see
`components/Wallet.tsx`) — it is never hard-coded in the source. It is
a public site identifier, not a secret, but keeping it in the
environment means every deployment uses its own Reown project and the
ID can be rotated without a code change. If the variable is missing,
injected wallets (MetaMask, Coinbase Wallet, Rainbow in a desktop or
wallet-app browser) still connect; only the WalletConnect QR /
hand-off option shows its "setup needed" state.

## How it maps to the hosted version

| Hosted (Muse space)            | Standalone (this project)                     |
| ------------------------------ | --------------------------------------------- |
| Server actions + SQLite cache  | `app/api/*` route handlers + in-memory cache in front of Vercel Blob |
| Coin art copied into blobs     | `/api/art` — same-origin image proxy          |
| Launch records in the database | `/api/launches` — durable in Vercel Blob (`launches.json`) |
| Name-lab pick in the database  | `/api/setup` — durable in the same Blob record |
| Daily scheduled feed refresh   | Cache refreshes itself (10-minute TTL)        |

The feed cache, launch records, and name-lab pick live in memory in
front of a durable Vercel Blob store (`pixelpad-cache`): every
healthy feed refresh persists `feed-cache.json`, and every launch
mutation persists `launches.json`, so cold serverless instances load
the last good cache instead of serving an empty feed. A refresh only
overwrites the durable cache when it is healthy (150+ coins and a
non-empty NEW list); a crippled refresh keeps the last good cache
and records the error. The Blob store needs `BLOB_READ_WRITE_TOKEN`
set on the Vercel project (production, preview, and development);
without it — local dev — the app falls back to pure in-memory
behavior and nothing crashes.

## What's inside

- `app/page.tsx` — the app shell: header, ticker, Feed / Launch /
  Archive / Guide tabs.
- `app/coin/[address]/` — a real, shareable coin page per contract
  (the feed's in-app overlay links here too).
- `app/api/feed` — the feed lists (CIRCLE / NEW / HOUSE / PIXELPAD),
  served from the live cache with an honest as-of timestamp; the
  client background-refreshes when stale, exactly like the hosted app.
- `app/api/coin` — one coin's live detail (Zora + Dexscreener).
- `app/api/quote` — the buy quote: Zora's POST /quote with Pixelpad as
  trade referrer (0.04%), ETH/USD from Coinbase spot. The visitor's
  wallet signs and sends; nothing is ever broadcast server-side.
- `app/api/creators` — the 1,575-creator archive behind the feed.
- `app/api/art` — coin-art proxy so art is served from this origin.
- `components/Wallet.tsx` — the wallet provider: EIP-6963 injected
  discovery, the custom WalletConnect hand-off panel (QR + per-wallet
  app links), the false-offline-flag correction, the recorded
  deeplink choice that lets signature requests bring the wallet app
  forward, Base enforcement, silent restore.
- `components/BuyPanel.tsx` — the buy flow: direct-Base-RPC reads
  (never the WalletConnect relay), explicit gas planning, honest
  preparing/sending phases, the delayed wallet bring-forward, and the
  90-second signature timeout with a reconnect escape hatch.
- `components/LaunchGuide.tsx` — the launch form + Guide tab.
- `lib/data.ts` — the server data layer: Zora explore paging,
  GeckoTerminal 24h-volume verification, the Oct+ circle (101
  creators), Dexscreener enrichment, the quote flow.
- `lib/creators-data.ts` — the 1,575-creator list the circle and the
  archive are built from.
