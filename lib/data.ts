// Pixelpad standalone data layer — the server half of the app, ported
// from the hosted version's actions. Same sources, same rules:
//
//   · Feed = a cache of the Zora public REST API
//     (api-sdk.zora.engineering, keyless, browser User-Agent), paged
//     across ten explore lists into one Base-only universe.
//   · Zora's 24h volume freezes on dormant coins, so every refresh
//     cross-checks it against GeckoTerminal's true trailing-24h
//     volume; a verified zero also zeroes the 24h delta.
//   · The CIRCLE list is the Oct+ creator circle: coins from the 54
//     creators (Neal-reviewed 2026-12-14) whose last trade with the 8bitkid + 8bitbase wallets
//     was on or after 2026-10-01 (lib/creators-data.ts).
//   · Coin detail merges Zora stats with Dexscreener liquidity and
//     buy/sell counts.
//   · The buy quote is Zora's POST /quote with Pixelpad as trade
//     referrer; ETH/USD from Coinbase spot (GeckoTerminal fallback).
//
// Where the hosted version keeps the cache in SQLite + blob storage,
// the standalone keeps a fast in-memory cache in front of a durable
// Vercel Blob store (pixelpad-cache): every healthy refresh persists
// the feed to feed-cache.json, and every launch mutation persists the
// launches store (plus the name-lab pick) to launches.json, so cold
// serverless instances load the last good cache from Blob instead of
// serving an empty feed. Without BLOB_READ_WRITE_TOKEN (local dev)
// every Blob call is a silent no-op and behavior is exactly the old
// in-memory behavior. getFeed never blocks on a refresh — it serves
// the cache with an honest as-of timestamp and a `stale` flag, and
// the client refreshes in the background, exactly like the hosted
// app. Coin art is served through /api/art (a same-origin proxy
// over the coin's Zora preview image).

import { CREATOR_SEED } from "./creators-data";
import { list, put } from "@vercel/blob";
import { poolIdOf, type PoolKey } from "./sell";

const ZORA_API = "https://api-sdk.zora.engineering";
const DEX_API = "https://api.dexscreener.com";
const GT_API = "https://api.geckoterminal.com/api/v2";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const STALE_MS = 10 * 60 * 1000;
const ART_BUDGET_NOTE = "art is proxied, not stored — no per-refresh budget needed";

const EXPLORE_LISTS: Array<{ listType: string; pages: number }> = [
  { listType: "NEW", pages: 5 },
  { listType: "LAST_TRADED", pages: 5 },
  { listType: "LAST_TRADED_UNIQUE", pages: 3 },
  { listType: "TRENDING_ALL", pages: 3 },
  { listType: "TRENDING_TRENDS", pages: 2 },
  { listType: "NEW_TRENDS", pages: 2 },
  { listType: "MOST_VALUABLE", pages: 3 },
  { listType: "TOP_GAINERS", pages: 3 },
  { listType: "TOP_VOLUME_24H", pages: 3 },
  { listType: "TOP_VOLUME_ALL_24H", pages: 3 },
];

// Real coins launched with this same deploy pipeline by the crew
// behind Pixelpad — the "From the workshop" strip.
export const HOUSE_COINS: Array<{ address: string; note: string }> = [
  {
    address: "0x624905890049be779890a9c2ecee8581dd4f1c43",
    note: "Pixelpad (PAD) — the pad's own promo coin, ZORA-paired with the pad as referrer, launched Dec 2026",
  },
  {
    address: "0x4e98960aef8303acbc4354cfa036bc9db6393d8f",
    note: "FUNNY MONEY (BAGS) — WETH-backed Zora coin, launched Nov 27, 2026",
  },
  {
    address: "0x389e6b5863ff5980c7e8bc79f541ab26993a1ec1",
    note: "8BITKID content coin — paired to the $8bitkid creator coin, launched Dec 4, 2026",
  },
  {
    address: "0x76230ae5625b54f00c93e803ea8d8a987b5a7dc9",
    note: "$8bitkid — the creator coin the workshop runs on",
  },
];

export const POOL_CURRENCIES = {
  ZORA: { symbol: "ZORA", address: "0x1111111111166b7fe7bd91427724b487980afc69" },
  WETH: { symbol: "WETH", address: "0x4200000000000000000000000000000000000006" },
  CC_8BITKID: {
    symbol: "8bitkid",
    address: "0x76230ae5625b54f00c93e803ea8d8a987b5a7dc9",
  },
} as const;

// ---------------------------------------------------------------------------
// Upstream shapes (all fields optional; the API omits freely)
// ---------------------------------------------------------------------------

export interface ZoraNode {
  name?: string;
  symbol?: string;
  address?: string;
  chainId?: number;
  coinType?: string;
  description?: string;
  createdAt?: string;
  creatorAddress?: string;
  marketCap?: string;
  marketCapDelta24h?: string;
  volume24h?: string;
  totalVolume?: string;
  uniqueHolders?: number;
  tokenPrice?: { priceInUsdc?: string } | null;
  poolCurrencyToken?: { symbol?: string; name?: string } | null;
  creatorProfile?: { handle?: string } | null;
  uniswapV4PoolKey?: {
    token0Address?: string;
    token1Address?: string;
    fee?: number;
    tickSpacing?: number;
    hookAddress?: string;
  } | null;
  mediaContent?: {
    mimeType?: string;
    previewImage?: { medium?: string; small?: string } | null;
  } | null;
}

interface GtToken {
  attributes?: {
    address?: string;
    price_usd?: string | number | null;
    volume_usd?: { h24?: string | number | null } | null;
  } | null;
}

interface DexPair {
  chainId?: string;
  pairAddress?: string;
  url?: string;
  priceUsd?: string;
  liquidity?: { usd?: number } | null;
  txns?: { h24?: { buys?: number; sells?: number } } | null;
  priceChange?: { h1?: number; h6?: number; h24?: number } | null;
}

export interface Membership {
  list: string;
  rank: number;
}

export interface CoinRow {
  // Zora's own classification: "CREATOR" (creator coin), "CONTENT"
  // (post/content coin), "TREND" (trend coin), or null when the
  // upstream node / an older cached row doesn't carry it.
  coinType: string | null;
  address: string;
  name: string;
  symbol: string;
  description: string;
  creatorAddress: string;
  creatorHandle: string | null;
  marketCap: number;
  marketCapDelta24h: number;
  volume24h: number;
  totalVolume: number;
  uniqueHolders: number;
  priceUsd: number | null;
  poolCurrencySymbol: string | null;
  coinCreatedAt: string | null;
  artUrl: string | null;
  memberships: Membership[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export async function fetchJson(
  url: string,
  timeoutMs = 20000,
): Promise<unknown> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

const responseCache = new Map<string, { at: number; data: unknown }>();

export async function fetchJsonCached(
  url: string,
  ttlMs: number,
  timeoutMs = 20000,
): Promise<unknown> {
  const hit = responseCache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  const data = await fetchJson(url, timeoutMs);
  responseCache.set(url, { at: Date.now(), data });
  return data;
}

export function num(v: string | number | null | undefined): number {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

export function numOrNull(
  v: string | number | null | undefined,
): number | null {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Creators: the 1,575-creator list (bundled data, no database)
// ---------------------------------------------------------------------------

export interface Creator {
  handle: string;
  address: string;
  creatorCoinAddress: string | null;
  creatorCoinSymbol: string | null;
  trades: number;
  buys: number;
  sells: number;
  volumeUsd: number;
  lastTrade: string | null;
  stillHoldsCreatorCoin: boolean;
  stillHoldsAnyCoin: boolean;
  heldCoinCount: number;
  contentCoinCount: number;
  inFeed: boolean;
}

export const CREATORS: Creator[] = CREATOR_SEED.map((t) => ({
  handle: t[0],
  address: t[1],
  creatorCoinAddress: t[2] === "" ? null : t[2],
  creatorCoinSymbol: t[3] === "" ? null : t[3],
  trades: t[4],
  buys: t[5],
  sells: t[6],
  volumeUsd: t[7],
  lastTrade: t[8] === "" ? null : t[8],
  stillHoldsCreatorCoin: t[9] === 1,
  stillHoldsAnyCoin: t[10] === 1,
  heldCoinCount: t[11],
  contentCoinCount: t[12],
  inFeed: t[13] === 1,
}));

// The Oct+ circle in feed order: last trade, newest first.
export function feedCreators(): Creator[] {
  return CREATORS.filter((c) => c.inFeed).sort((a, b) =>
    (b.lastTrade ?? "").localeCompare(a.lastTrade ?? ""),
  );
}

// ---------------------------------------------------------------------------
// Feed cache (in-memory)
// ---------------------------------------------------------------------------

interface FeedCache {
  coins: Map<string, CoinRow>;
  refreshedAt: string | null;
  error: string | null;
}

const cache: FeedCache = { coins: new Map(), refreshedAt: null, error: null };

// ---------------------------------------------------------------------------
// Durable cache: Vercel Blob (pixelpad-cache store), private blobs.
// The in-memory cache above stays the fast path; Blob is the cold-start
// fallback and the launch-record store. Without BLOB_READ_WRITE_TOKEN
// (local dev) every Blob call is a silent no-op. Blob failures never
// throw into a request — a failed persist just means the next cold
// start rebuilds, and a failed load just means the refresh runs inline.
// ---------------------------------------------------------------------------

const FEED_BLOB = "feed-cache.json";
const LAUNCHES_BLOB = "launches.json";
// A refresh only counts as healthy — and only overwrites the durable
// cache — when it fetched a real universe AND the NEW explore list
// actually returned data. A crippled refresh keeps the last good
// durable cache and records the error instead.
const HEALTH_MIN_COINS = 150;

const blobEnabled = (): boolean =>
  typeof process.env.BLOB_READ_WRITE_TOKEN === "string" &&
  process.env.BLOB_READ_WRITE_TOKEN.length > 0;

async function readBlobJson(pathname: string): Promise<unknown | null> {
  if (!blobEnabled()) return null;
  try {
    const { blobs } = await list({ prefix: pathname });
    const blob = blobs.find((b) => b.pathname === pathname);
    if (!blob) return null;
    const res = await fetch(blob.downloadUrl, {
      signal: AbortSignal.timeout(15_000),
      // The store is private, so the bare download URL 403s — the read
      // token must ride along (verified live: bare fetch 403, authed 200).
      headers: { Authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}` },
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

async function writeBlobJson(pathname: string, data: unknown): Promise<void> {
  if (!blobEnabled()) return;
  await put(pathname, JSON.stringify(data), {
    access: "private",
    addRandomSuffix: false,
    contentType: "application/json",
    allowOverwrite: true,
  });
}

interface FeedCacheBlob {
  coins: CoinRow[];
  refreshedAt: string | null;
  error: string | null;
}

function isFeedCacheBlob(v: unknown): v is FeedCacheBlob {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Array.isArray(o.coins) &&
    (o.refreshedAt === null || typeof o.refreshedAt === "string") &&
    (o.error === null || typeof o.error === "string")
  );
}

let feedLoadPromise: Promise<boolean> | null = null;

// Load the durable feed cache into memory once per instance. Returns
// true when a non-empty cache was loaded. Concurrent cold-start
// requests share the one load.
function loadFeedCacheFromBlob(): Promise<boolean> {
  if (!feedLoadPromise) {
    feedLoadPromise = (async () => {
      const raw = await readBlobJson(FEED_BLOB);
      if (!isFeedCacheBlob(raw) || raw.coins.length === 0) return false;
      cache.coins = new Map(raw.coins.map((row) => [row.address, row]));
      cache.refreshedAt = raw.refreshedAt;
      cache.error = raw.error;
      return true;
    })().catch(() => false);
  }
  return feedLoadPromise;
}

async function saveFeedCacheToBlob(): Promise<void> {
  try {
    await writeBlobJson(FEED_BLOB, {
      coins: [...cache.coins.values()],
      refreshedAt: cache.refreshedAt,
      error: cache.error,
    } satisfies FeedCacheBlob);
  } catch {
    // A failed persist never fails the refresh; the next cold start
    // just rebuilds from the APIs.
  }
}

function artProxyUrl(node: ZoraNode): string | null {
  const u =
    node.mediaContent?.previewImage?.medium ??
    node.mediaContent?.previewImage?.small;
  if (typeof u !== "string" || u.length === 0) return null;
  return `/api/art?u=${encodeURIComponent(u)}`;
}

function nodeToRow(node: ZoraNode, memberships: Membership[]): CoinRow {
  return {
    coinType:
      typeof node.coinType === "string" && node.coinType.length > 0
        ? node.coinType.toUpperCase()
        : null,
    address: (node.address ?? "").toLowerCase(),
    name: node.name ?? "Untitled coin",
    symbol: node.symbol ?? "???",
    description: node.description ?? "",
    creatorAddress: node.creatorAddress ?? "",
    creatorHandle: node.creatorProfile?.handle ?? null,
    marketCap: num(node.marketCap),
    marketCapDelta24h: num(node.marketCapDelta24h),
    volume24h: num(node.volume24h),
    totalVolume: num(node.totalVolume),
    uniqueHolders:
      typeof node.uniqueHolders === "number" ? node.uniqueHolders : 0,
    priceUsd: numOrNull(node.tokenPrice?.priceInUsdc),
    poolCurrencySymbol:
      node.poolCurrencyToken?.symbol ?? node.poolCurrencyToken?.name ?? null,
    coinCreatedAt: node.createdAt ?? null,
    artUrl: artProxyUrl(node),
    memberships,
  };
}

// Zora's volume24h freezes on dormant coins; GeckoTerminal computes
// true trailing-24h volume. Returns address → true 24h volume for
// every token it reports a figure for (0 included).
async function fetchVerifiedVolumes(
  addresses: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const chunks: string[][] = [];
  for (let i = 0; i < addresses.length; i += 30) {
    chunks.push(addresses.slice(i, i + 30));
  }
  for (let i = 0; i < chunks.length; i += 4) {
    const group = chunks.slice(i, i + 4);
    await Promise.all(
      group.map(async (chunk) => {
        try {
          const d = (await fetchJsonCached(
            `${GT_API}/networks/base/tokens/multi/${chunk.join(",")}`,
            60_000,
            12000,
          )) as { data?: GtToken[] };
          for (const t of d.data ?? []) {
            const addr = (t.attributes?.address ?? "").toLowerCase();
            const v = numOrNull(t.attributes?.volume_usd?.h24);
            if (addr && v !== null) out.set(addr, v);
          }
        } catch {
          // Best-effort: on failure the chunk keeps Zora's numbers.
        }
      }),
    );
  }
  return out;
}

// Base-only gate: Zora trending spans chains (Solana trend originals
// included); a node belongs only with a 0x address and, when Zora
// reports a chain, chainId 8453.
function isBaseNode(node: ZoraNode): boolean {
  const addr = node.address ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) return false;
  if (typeof node.chainId === "number" && node.chainId !== 8453) return false;
  return true;
}

async function fetchExploreList(
  listType: string,
  pages: number,
  deadline: number,
): Promise<{ nodes: ZoraNode[]; truncated: boolean }> {
  const out: ZoraNode[] = [];
  let after: string | null = null;
  for (let p = 0; p < pages; p++) {
    if (Date.now() > deadline) return { nodes: out, truncated: true };
    const url =
      `${ZORA_API}/explore?listType=${listType}&count=20` +
      (after ? `&after=${encodeURIComponent(after)}` : "");
    const data = (await fetchJson(url)) as {
      exploreList?: {
        edges?: Array<{ node?: ZoraNode }>;
        pageInfo?: { endCursor?: string; hasNextPage?: boolean };
      };
    };
    const edges = data.exploreList?.edges ?? [];
    if (edges.length === 0) break;
    for (const e of edges) {
      if (e.node && isBaseNode(e.node)) out.push(e.node);
    }
    const info = data.exploreList?.pageInfo;
    if (!info?.hasNextPage || !info.endCursor) break;
    after = info.endCursor;
  }
  return { nodes: out, truncated: false };
}

export interface RefreshResult {
  ok: boolean;
  coinCount: number;
  refreshedAt: string;
  error: string | null;
}

async function runRefresh(): Promise<RefreshResult> {
  const at = new Date();
  const deadline = Date.now() + 90_000;
  try {
    // Cold instances need the durable launches store before the
    // PIXELPAD membership pass below.
    await ensureLaunchesLoaded();
    const merged = new Map<
      string,
      { node: ZoraNode; memberships: Membership[] }
    >();
    const addNode = (node: ZoraNode, list: string, rank: number) => {
      const addr = (node.address ?? "").toLowerCase();
      if (!addr) return;
      const cur = merged.get(addr);
      if (cur) {
        const m = cur.memberships.find((x) => x.list === list);
        if (m) m.rank = rank;
        else cur.memberships.push({ list, rank });
      } else {
        merged.set(addr, { node, memberships: [{ list, rank }] });
      }
    };

    // House coins first, then launched coins (from the launches store).
    for (let i = 0; i < HOUSE_COINS.length; i++) {
      const hc = HOUSE_COINS[i];
      if (!hc) continue;
      try {
        const d = (await fetchJson(
          `${ZORA_API}/coin?address=${hc.address}&chain=8453`,
        )) as { zora20Token?: ZoraNode };
        if (d.zora20Token) addNode(d.zora20Token, "HOUSE", i);
      } catch {
        // Keep whatever is cached.
      }
    }
    for (const l of listLaunchedCoins()) {
      try {
        const d = (await fetchJson(
          `${ZORA_API}/coin?address=${l.address}&chain=8453`,
        )) as { zora20Token?: ZoraNode };
        if (d.zora20Token) addNode(d.zora20Token, "PIXELPAD", l.id);
      } catch {
        // Keep the cached row.
      }
    }

    // The circle's own coins: every Oct+ creator's creator coin,
    // fetched directly, four at a time, deadline-aware.
    const circle = feedCreators();
    const circleRank = new Map<string, number>();
    circle.forEach((c, i) => circleRank.set(c.address, i));
    const circleCoins = circle.filter((c) => c.creatorCoinAddress);
    for (let i = 0; i < circleCoins.length; i += 4) {
      if (Date.now() > deadline) break;
      const chunk = circleCoins.slice(i, i + 4);
      await Promise.all(
        chunk.map(async (c) => {
          const addr = c.creatorCoinAddress;
          if (!addr) return;
          try {
            const d = (await fetchJson(
              `${ZORA_API}/coin?address=${addr}&chain=8453`,
            )) as { zora20Token?: ZoraNode };
            if (d.zora20Token) {
              addNode(d.zora20Token, "CIRCLE", circleRank.get(c.address) ?? 0);
            }
          } catch {
            // Keep the cached row.
          }
        }),
      );
    }

    // Page every explore list in parallel and merge into one universe.
    const listResults = await Promise.all(
      EXPLORE_LISTS.map(async ({ listType, pages }) => {
        try {
          const r = await fetchExploreList(listType, pages, deadline);
          return { listType, nodes: r.nodes };
        } catch {
          return { listType, nodes: [] as ZoraNode[] };
        }
      }),
    );
    for (const { listType, nodes } of listResults) {
      nodes.forEach((node, i) => addNode(node, listType, i));
    }

    // Explore-list coins whose creator is one of the 54 join CIRCLE
    // too, ranked just behind that creator's own coin.
    for (const entry of merged.values()) {
      const rank = circleRank.get(
        (entry.node.creatorAddress ?? "").toLowerCase(),
      );
      if (rank === undefined) continue;
      if (!entry.memberships.some((m) => m.list === "CIRCLE")) {
        entry.memberships.push({ list: "CIRCLE", rank: rank + 0.5 });
      }
    }

    // Health guard: only a refresh that fetched a real universe AND
    // saw the NEW explore list return data may overwrite the cache.
    // A crippled refresh keeps the last good cache (memory + Blob)
    // and records the error instead of serving an empty feed.
    const freshCount = merged.size;
    const hasNew = [...merged.values()].some((e) =>
      e.memberships.some((m) => m.list === "NEW"),
    );
    if (freshCount < HEALTH_MIN_COINS || !hasNew) {
      const msg =
        `Refresh unhealthy — ${freshCount} coins` +
        `, NEW list ${hasNew ? "ok" : "empty"}; kept the last good cache.`;
      cache.error = msg;
      return {
        ok: false,
        coinCount: freshCount,
        refreshedAt: at.toISOString(),
        error: msg,
      };
    }

    const verifiedVols = await fetchVerifiedVolumes([...merged.keys()]);

    const next = new Map<string, CoinRow>();
    for (const [addr, { node, memberships }] of merged) {
      const verified = verifiedVols.get(addr);
      const adjusted: ZoraNode =
        verified === undefined
          ? node
          : {
              ...node,
              volume24h: String(verified),
              marketCapDelta24h:
                verified === 0 ? "0" : node.marketCapDelta24h,
            };
      next.set(addr, nodeToRow(adjusted, memberships));
    }
    // Keep previously cached rows a truncated refresh never saw.
    for (const [addr, row] of cache.coins) {
      if (!next.has(addr)) next.set(addr, row);
    }
    cache.coins = next;
    cache.refreshedAt = at.toISOString();
    cache.error = null;
    // Healthy: persist the new cache durably (best-effort; a Blob
    // failure never fails the refresh).
    await saveFeedCacheToBlob();
    return {
      ok: true,
      coinCount: merged.size,
      refreshedAt: at.toISOString(),
      error: null,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    cache.error = msg;
    return { ok: false, coinCount: 0, refreshedAt: at.toISOString(), error: msg };
  }
}

let refreshInFlight: Promise<RefreshResult> | null = null;

export function refreshOnce(): Promise<RefreshResult> {
  if (!refreshInFlight) {
    refreshInFlight = runRefresh().finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

// ---------------------------------------------------------------------------
// Feed reads
// ---------------------------------------------------------------------------

export interface CoinOut {
  coinType: string | null;
  address: string;
  name: string;
  symbol: string;
  description: string;
  creatorAddress: string;
  creatorHandle: string | null;
  marketCap: number;
  marketCapDelta24h: number;
  volume24h: number;
  totalVolume: number;
  uniqueHolders: number;
  priceUsd: number | null;
  poolCurrencySymbol: string | null;
  createdAt: string | null;
  imageUrl: string | null;
  rank: number;
}

function toCoinOut(row: CoinRow, rank: number): CoinOut {
  return {
    coinType: row.coinType ?? null,
    address: row.address,
    name: row.name,
    symbol: row.symbol,
    description: row.description,
    creatorAddress: row.creatorAddress,
    creatorHandle: row.creatorHandle,
    marketCap: row.marketCap,
    marketCapDelta24h: row.marketCapDelta24h,
    volume24h: row.volume24h,
    totalVolume: row.totalVolume,
    uniqueHolders: row.uniqueHolders,
    priceUsd: row.priceUsd,
    poolCurrencySymbol: row.poolCurrencySymbol,
    createdAt: row.coinCreatedAt,
    imageUrl: row.artUrl,
    rank,
  };
}

export type FeedListName =
  | "CIRCLE"
  | "CREATORS"
  | "POSTS"
  | "NEW"
  | "TOP_GAINERS"
  | "TOP_VOLUME_24H"
  | "HOUSE"
  | "PIXELPAD";

export async function getFeed(args: {
  list: FeedListName;
  force: boolean;
}): Promise<{
  coins: CoinOut[];
  asOf: string | null;
  error: string | null;
  stale: boolean;
}> {
  // Cold cache (first request on a fresh instance): load the durable
  // cache from Blob first and serve it immediately — never an empty
  // feed while a good durable cache exists. Only when there is no
  // durable cache at all does the refresh run inline.
  let loadedFromBlob = false;
  if (cache.coins.size === 0) {
    loadedFromBlob = await loadFeedCacheFromBlob();
    if (cache.coins.size === 0) {
      await refreshOnce();
    }
  }
  const stale =
    args.force ||
    !cache.refreshedAt ||
    Date.now() - new Date(cache.refreshedAt).getTime() > STALE_MS;
  // A durable cache that loaded stale serves immediately and refreshes
  // in the background, like any warm-but-stale cache.
  if (loadedFromBlob && stale) {
    void refreshOnce();
  }
  const rows = [...cache.coins.values()];
  const gainPctOf = (r: CoinRow): number | null => {
    const before = r.marketCap - r.marketCapDelta24h;
    if (before <= 0) return null;
    return (r.marketCapDelta24h / before) * 100;
  };
  let picked: Array<{ row: CoinRow; rank: number }> = [];
  if (args.list === "TOP_VOLUME_24H" || args.list === "TOP_GAINERS") {
    const all = rows.map((row, i) => ({ row, rank: i }));
    if (args.list === "TOP_VOLUME_24H") {
      const cands = all.filter(
        (p) =>
          p.row.volume24h > 0 && p.row.volume24h <= 5000 && p.row.marketCap > 0,
      );
      cands.sort((a, b) => b.row.volume24h - a.row.volume24h);
      picked = cands.slice(0, 60);
    } else {
      const cands = all.filter((p) => {
        const g = gainPctOf(p.row);
        return p.row.volume24h > 0 && p.row.volume24h <= 5000 && g !== null && g > 0;
      });
      cands.sort((a, b) => (gainPctOf(b.row) ?? 0) - (gainPctOf(a.row) ?? 0));
      picked = cands.slice(0, 60);
    }
    // Read-time verification for the ranked charts (their ordering IS
    // the figures): re-check the candidates live and heal the cache.
    if (picked.length > 0) {
      const verified = await fetchVerifiedVolumes(
        picked.map((p) => p.row.address),
      );
      for (const p of picked) {
        const v = verified.get(p.row.address);
        if (v === undefined) continue;
        const delta = v === 0 ? 0 : p.row.marketCapDelta24h;
        if (v !== p.row.volume24h || delta !== p.row.marketCapDelta24h) {
          p.row = { ...p.row, volume24h: v, marketCapDelta24h: delta };
          const cachedRow = cache.coins.get(p.row.address);
          if (cachedRow) {
            cachedRow.volume24h = v;
            cachedRow.marketCapDelta24h = delta;
          }
        }
      }
      if (args.list === "TOP_VOLUME_24H") {
        picked = picked.filter(
          (p) => p.row.volume24h > 0 && p.row.volume24h <= 5000 && p.row.marketCap > 0,
        );
        picked.sort((a, b) => b.row.volume24h - a.row.volume24h);
      } else {
        picked = picked.filter((p) => {
          const g = gainPctOf(p.row);
          return p.row.volume24h > 0 && g !== null && g > 0;
        });
        picked.sort((a, b) => (gainPctOf(b.row) ?? 0) - (gainPctOf(a.row) ?? 0));
      }
    }
  } else if (args.list === "CREATORS" || args.list === "POSTS") {
    // Classification is Zora's coinType: CREATOR = creator coin,
    // CONTENT = post/content coin. TREND coins and unclassified
    // rows belong to neither tab.
    const want = args.list === "CREATORS" ? "CREATOR" : "CONTENT";
    const cands = rows
      .filter((row) => (row.coinType ?? null) === want)
      .map((row, i) => ({ row, rank: i }));
    // Both tabs rank by market cap: newest-first Posts would lead
    // with just-launched $0-cap spam, which helps nobody. Absurd
    // caps (>= $10B, Zora garbage on legacy coins) rank as zero.
    const saneMc = (r: CoinRow): number =>
      r.marketCap > 0 && r.marketCap < 10_000_000_000 ? r.marketCap : 0;
    cands.sort((a, b) => saneMc(b.row) - saneMc(a.row));
    picked = cands.slice(0, 60);
  } else {
    for (const row of rows) {
      const m = row.memberships.find((x) => x.list === args.list);
      if (m) picked.push({ row, rank: m.rank });
    }
    if (args.list === "CIRCLE") {
      // Serve-time membership guard: a durable cache written before a
      // circle edit (e.g. Neal's 2026-12-14 review, 99 -> 54) must
      // not resurrect cut creators while refresh is unhealthy.
      const circleAddrs = new Set(
        feedCreators().map((c) => c.address.toLowerCase()),
      );
      picked = picked.filter((p) =>
        circleAddrs.has((p.row.creatorAddress ?? "").toLowerCase()),
      );
      picked.sort((a, b) =>
        a.rank !== b.rank ? a.rank - b.rank : b.row.marketCap - a.row.marketCap,
      );
    } else if (args.list === "NEW") {
      const ts = (r: CoinRow): number => {
        const t = r.coinCreatedAt ? new Date(r.coinCreatedAt).getTime() : NaN;
        return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY;
      };
      picked.sort((a, b) => {
        const ta = ts(a.row);
        const tb = ts(b.row);
        if (tb !== ta) return tb > ta ? 1 : -1;
        return a.rank - b.rank;
      });
    } else {
      picked.sort((a, b) => a.rank - b.rank);
    }
  }
  picked.forEach((p, i) => {
    p.rank = i;
  });
  // A cache written before coinType existed can't fill the
  // Creators/Posts tabs — report stale so the client refreshes
  // (and kick one here too for API-only callers).
  const unclassified =
    (args.list === "CREATORS" || args.list === "POSTS") &&
    rows.length > 0 &&
    rows.every((r) => !r.coinType);
  if (unclassified) void refreshOnce();
  return {
    coins: picked.map((p) => toCoinOut(p.row, p.rank)),
    asOf: cache.refreshedAt,
    error: cache.error,
    stale: stale || unclassified,
  };
}

// ---------------------------------------------------------------------------
// Coin detail
// ---------------------------------------------------------------------------

export interface CoinDetail extends CoinOut {
  liquidityUsd: number | null;
  buys24h: number | null;
  sells24h: number | null;
  priceChange1h: number | null;
  priceChange6h: number | null;
  priceChange24h: number | null;
  zoraUrl: string;
  dexUrl: string | null;
  basescanUrl: string;
  liveError: string | null;
  // Chart: the V4 pool id (keccak256 of the Zora poolKey) and the
  // embed URLs that actually resolve for this coin — GeckoTerminal
  // by default (it indexes small pools), Dexscreener when it has a
  // pair. Null on either side means that provider has no chart for
  // this pool; both null means the graceful "not indexed yet" state.
  poolId: string | null;
  chartGeckoterminalUrl: string | null;
  chartDexscreenerUrl: string | null;
}

export async function getCoinDetail(addressRaw: string): Promise<CoinDetail> {
  const address = addressRaw.toLowerCase();
  let node: ZoraNode | null = null;
  let liveError: string | null = null;
  try {
    const d = (await fetchJson(
      `${ZORA_API}/coin?address=${address}&chain=8453`,
    )) as { zora20Token?: ZoraNode };
    node = d.zora20Token ?? null;
  } catch (e) {
    liveError = e instanceof Error ? e.message : String(e);
  }
  const cachedRow = cache.coins.get(address);
  let row: CoinRow;
  if (node) {
    // Cross-check the live node's volume the same way the feed does.
    const verified = await fetchVerifiedVolumes([address]);
    const v = verified.get(address);
    const adjusted: ZoraNode =
      v === undefined
        ? node
        : {
            ...node,
            volume24h: String(v),
            marketCapDelta24h: v === 0 ? "0" : node.marketCapDelta24h,
          };
    row = nodeToRow(adjusted, cachedRow?.memberships ?? []);
  } else if (cachedRow) {
    row = cachedRow;
  } else {
    throw new Error("Coin not found on Zora.");
  }

  let liquidityUsd: number | null = null;
  let buys24h: number | null = null;
  let sells24h: number | null = null;
  let priceChange1h: number | null = null;
  let priceChange6h: number | null = null;
  let priceChange24h: number | null = null;
  let dexUrl: string | null = null;
  let chartDexscreenerUrl: string | null = null;
  try {
    const d = (await fetchJsonCached(
      `${DEX_API}/latest/dex/tokens/${address}`,
      60_000,
      12000,
    )) as { pairs?: DexPair[] };
    const pairs = (d.pairs ?? []).filter((p) => p.chainId === "base");
    pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
    const pair = pairs[0];
    if (pair) {
      liquidityUsd = pair.liquidity?.usd ?? null;
      buys24h = pair.txns?.h24?.buys ?? null;
      sells24h = pair.txns?.h24?.sells ?? null;
      priceChange1h = pair.priceChange?.h1 ?? null;
      priceChange6h = pair.priceChange?.h6 ?? null;
      priceChange24h = pair.priceChange?.h24 ?? null;
      dexUrl = pair.url ?? null;
      // Dexscreener's pair page is the chart: the embed URL is the
      // pair page with embed params. A pair here means Dexscreener
      // actually has the pool — the embed HTTP status alone would
      // not prove that (it serves its app shell for unknown pairs).
      if (pair.pairAddress) {
        chartDexscreenerUrl = `https://dexscreener.com/base/${pair.pairAddress}?embed=1&theme=dark&trades=0&info=0`;
      }
    }
  } catch {
    // Dexscreener enrichment is best-effort.
  }

  // Chart: the V4 pool id is keccak256(abi.encode(poolKey)) — the
  // same poolIdOf() the sell path uses (verified against the PRAY
  // and PAD poolIds). GeckoTerminal indexes V4 pools by that id
  // even for small coins, so it is the default; Dexscreener is the
  // alternate when it has a pair (see above). A failed GT lookup
  // just means no GT chart — never a thrown detail.
  let poolId: string | null = null;
  let chartGeckoterminalUrl: string | null = null;
  const pk = node?.uniswapV4PoolKey;
  if (
    pk &&
    typeof pk.token0Address === "string" &&
    typeof pk.token1Address === "string" &&
    typeof pk.fee === "number"
  ) {
    const poolKey: PoolKey = {
      token0Address: pk.token0Address,
      token1Address: pk.token1Address,
      fee: pk.fee,
      tickSpacing: typeof pk.tickSpacing === "number" ? pk.tickSpacing : 0,
      hookAddress: typeof pk.hookAddress === "string" ? pk.hookAddress : "",
    };
    try {
      poolId = poolIdOf(poolKey);
    } catch {
      poolId = null;
    }
  }
  if (poolId) {
    try {
      const g = (await fetchJsonCached(
        `${GT_API}/networks/base/pools/${poolId}`,
        60_000,
        12_000,
      )) as { data?: { id?: string } };
      if (g.data?.id) {
        // Official GeckoTerminal embed params (about.geckoterminal.
        // com/embed-charts): embed=1, info/swaps panels, light
        // chart off, price candles, 15m default, site background
        // #0b0a10. swaps=1 keeps the recent-trades rail under the
        // candles — the pump.fun feel.
        chartGeckoterminalUrl = `https://www.geckoterminal.com/base/pools/${poolId}?embed=1&info=0&swaps=1&light_chart=0&chart_type=price&resolution=15m&bg_color=0b0a10`;
      }
    } catch {
      // Best-effort: no GeckoTerminal chart for this pool.
    }
  }

  return {
    ...toCoinOut(row, 0),
    liquidityUsd,
    buys24h,
    sells24h,
    priceChange1h,
    priceChange6h,
    priceChange24h,
    zoraUrl: `https://zora.co/coin/base:${address}`,
    dexUrl,
    basescanUrl: `https://basescan.org/token/${address}`,
    liveError,
    poolId,
    chartGeckoterminalUrl,
    chartDexscreenerUrl,
  };
}

// ---------------------------------------------------------------------------
// Buy quote: Zora POST /quote, Pixelpad as trade referrer (0.04%)
// ---------------------------------------------------------------------------

export const TRADE_REFERRER = "0xcc8f42fc616a08467216d26b74f66ace700f6684";
export const BUY_SLIPPAGE = 0.05;

interface ZoraQuoteResponse {
  success?: boolean | string;
  error?: string;
  errorType?: string;
  call?: { data?: string; value?: string; target?: string };
  quote?: { amountOut?: string; slippage?: number };
}

export async function fetchEthUsd(): Promise<number> {
  try {
    const d = (await fetchJsonCached(
      "https://api.coinbase.com/v2/prices/ETH-USD/spot",
      60_000,
      10_000,
    )) as { data?: { amount?: string } };
    const p = numOrNull(d.data?.amount);
    if (p !== null && p > 0) return p;
  } catch {
    // Fall through to GeckoTerminal.
  }
  const g = (await fetchJsonCached(
    `${GT_API}/networks/base/tokens/${POOL_CURRENCIES.WETH.address}`,
    60_000,
    12_000,
  )) as { data?: GtToken };
  const p = numOrNull(g.data?.attributes?.price_usd);
  if (p !== null && p > 0) return p;
  throw new Error("Couldn't get a live ETH price — try again in a moment.");
}

export interface BuyQuote {
  usdAmount: number;
  ethUsd: number;
  ethAmount: number;
  amountInWei: string;
  expectedOut: number;
  minOut: number;
  slippage: number;
  callTarget: string;
  callData: string;
  callValueWei: string;
  referrer: string;
}

function rawToTokens(raw: string): number {
  try {
    return Number(BigInt(raw)) / 1e18;
  } catch {
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n / 1e18 : 0;
  }
}

export async function getBuyQuote(args: {
  address: string;
  usdAmount: number;
  sender: string;
}): Promise<BuyQuote> {
  const ethUsd = await fetchEthUsd();
  const ethAmount = args.usdAmount / ethUsd;
  const amountInWei = BigInt(Math.floor(ethAmount * 1e18));
  if (amountInWei <= 0n) throw new Error("That amount is too small to quote.");
  const res = await fetch(`${ZORA_API}/quote`, {
    method: "POST",
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      tokenIn: { type: "eth" },
      tokenOut: { type: "erc20", address: args.address.toLowerCase() },
      amountIn: amountInWei.toString(),
      sender: args.sender,
      recipient: args.sender,
      referrer: TRADE_REFERRER,
      chainId: 8453,
      slippage: BUY_SLIPPAGE,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res
    .json()
    .catch(() => null)) as ZoraQuoteResponse | null;
  if (!data) {
    throw new Error(`Zora's quote endpoint answered HTTP ${res.status}.`);
  }
  const ok = data.success === true || data.success === "true";
  if (!ok || !data.call?.data || !data.call?.target) {
    throw new Error(
      data.error ??
        (data.errorType === "LIQUIDITY"
          ? "Not enough liquidity to quote this buy right now."
          : "Zora couldn't quote this buy right now."),
    );
  }
  const expectedOut = rawToTokens(data.quote?.amountOut ?? "0");
  const slippage =
    typeof data.quote?.slippage === "number"
      ? data.quote.slippage
      : BUY_SLIPPAGE;
  return {
    usdAmount: args.usdAmount,
    ethUsd,
    ethAmount,
    amountInWei: amountInWei.toString(),
    expectedOut,
    minOut: expectedOut * (1 - slippage),
    slippage,
    callTarget: data.call.target,
    callData: data.call.data,
    callValueWei: data.call.value ?? amountInWei.toString(),
    referrer: TRADE_REFERRER,
  };
}

// ---------------------------------------------------------------------------
// Launches + setup: in-memory stores backed by the durable Blob store
// (launches.json holds the launches array, nextLaunchId, and the
// name-lab pick). Shapes don't change — the Blob layer only makes the
// same records survive a cold start.
// ---------------------------------------------------------------------------

export interface Launch {
  id: number;
  name: string;
  ticker: string;
  description: string;
  imageDataUrl: string | null;
  backingCurrency: "ZORA" | "WETH" | "CC_8BITKID";
  targetMcapUsd: number | null;
  firstBuyUsd: number | null;
  creatorWallet: string;
  referrerWallet: string;
  status: "draft" | "ready" | "launched";
  contractAddress: string | null;
  txHash: string | null;
  createdAt: string;
  updatedAt: string;
}

let launchesStore: Launch[] = [];
let nextLaunchId = 1;
let namePick: string | null = null;

interface LaunchesBlob {
  launches: Launch[];
  nextLaunchId: number;
  namePick: string | null;
}

function isLaunchesBlob(v: unknown): v is LaunchesBlob {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Array.isArray(o.launches) &&
    typeof o.nextLaunchId === "number" &&
    (o.namePick === null || typeof o.namePick === "string")
  );
}

let launchesLoadPromise: Promise<void> | null = null;

// Load the durable launches store once per instance. Callers must
// await this before reading or mutating the store, or a cold
// instance would persist over the saved records with an empty store.
export function ensureLaunchesLoaded(): Promise<void> {
  if (!launchesLoadPromise) {
    launchesLoadPromise = (async () => {
      const raw = await readBlobJson(LAUNCHES_BLOB);
      if (!isLaunchesBlob(raw)) return;
      launchesStore = raw.launches;
      nextLaunchId = raw.nextLaunchId;
      namePick = raw.namePick;
    })().catch(() => undefined);
  }
  return launchesLoadPromise;
}

let persistChain: Promise<void> = Promise.resolve();

// Persist the launches store fire-and-forget: the response never
// waits on Blob, and a failed persist never fails the mutation.
// Writes run in order (last write wins, always the latest state).
function persistLaunches(): void {
  persistChain = persistChain.then(async () => {
    try {
      await writeBlobJson(LAUNCHES_BLOB, {
        launches: launchesStore,
        nextLaunchId,
        namePick,
      } satisfies LaunchesBlob);
    } catch {
      // A failed persist never fails the mutation.
    }
  });
}

export function listLaunches(): Launch[] {
  return [...launchesStore].sort((a, b) => b.id - a.id);
}

export function createLaunch(args: {
  name: string;
  ticker: string;
  description: string;
  backingCurrency: Launch["backingCurrency"];
  targetMcapUsd: number | null;
  firstBuyUsd: number | null;
  creatorWallet: string;
  referrerWallet: string;
  image: { dataBase64: string; mimeType: string } | null;
}): Launch {
  const now = new Date().toISOString();
  const launch: Launch = {
    id: nextLaunchId++,
    name: args.name,
    ticker: args.ticker.toUpperCase(),
    description: args.description,
    imageDataUrl: args.image
      ? `data:${args.image.mimeType};base64,${args.image.dataBase64}`
      : null,
    backingCurrency: args.backingCurrency,
    targetMcapUsd: args.targetMcapUsd,
    firstBuyUsd: args.firstBuyUsd,
    creatorWallet: args.creatorWallet,
    referrerWallet: args.referrerWallet,
    status: "draft",
    contractAddress: null,
    txHash: null,
    createdAt: now,
    updatedAt: now,
  };
  launchesStore.push(launch);
  persistLaunches();
  return launch;
}

export function getLaunch(id: number): Launch | null {
  return launchesStore.find((l) => l.id === id) ?? null;
}

export function updateLaunch(
  id: number,
  patch: Partial<
    Pick<Launch, "status" | "contractAddress" | "txHash">
  >,
): Launch | null {
  const launch = getLaunch(id);
  if (!launch) return null;
  Object.assign(launch, patch, { updatedAt: new Date().toISOString() });
  persistLaunches();
  return launch;
}

export function deleteLaunch(id: number): boolean {
  const i = launchesStore.findIndex((l) => l.id === id);
  if (i < 0) return false;
  launchesStore.splice(i, 1);
  persistLaunches();
  return true;
}

export function listLaunchedCoins(): Array<{ address: string; id: number }> {
  return launchesStore
    .filter((l) => l.status === "launched" && l.contractAddress)
    .map((l) => ({ address: (l.contractAddress as string).toLowerCase(), id: l.id }));
}

export function launchPack(launch: Launch): Record<string, unknown> {
  const pool = POOL_CURRENCIES[launch.backingCurrency];
  return {
    launchpad: "Pixelpad",
    pipeline: "zora-direct-deploy (CoinFactory)",
    chain: "base",
    chainId: 8453,
    coin: {
      name: launch.name,
      symbol: launch.ticker.toUpperCase(),
      description: launch.description,
      totalSupply: 1_000_000_000,
      creatorCutTokens: 10_000_000,
    },
    poolCurrency: { symbol: pool.symbol, address: pool.address },
    targetMarketCapUsd: launch.targetMcapUsd,
    firstBuyUsd: launch.firstBuyUsd,
    creatorWallet: launch.creatorWallet,
    payoutRecipient: launch.creatorWallet,
    platformReferrer: launch.referrerWallet,
    launchFee: {
      amountUsd: 0.5,
      asset: "ETH",
      recipient: launch.referrerWallet,
      note: "Flat launch fee collected in ETH as part of the launch flow to the Pixelpad platform wallet, plus normal Base gas paid by the creator wallet.",
    },
    economics: {
      tradeFeeTotal: "1% of every trade, split fixed by the Zora protocol",
      creatorReward: "0.50% of volume to the creator",
      platformReferrerReward:
        "0.20% of volume to the platform referrer, forever, set at creation",
      tradeReferralReward:
        "0.04% of volume to Pixelpad on trades made through the Pixelpad site",
    },
    status: launch.status,
    contractAddress: launch.contractAddress,
    txHash: launch.txHash,
  };
}

export function getNamePick(): string | null {
  return namePick;
}

export function setNamePick(name: string): void {
  namePick = name;
  persistLaunches();
}

// Kept referenced so the art-serving design note stays attached to
// the data layer it describes.
void ART_BUDGET_NOTE;

// ---------------------------------------------------------------------------
// Activity: recent swaps across the circle's coins.
//
// Source: Zora's own /coinSwaps endpoint (api-sdk.zora.engineering),
// found 2026-12-11 — the only keyless per-trade source that actually
// works for these coins. What did NOT work (verified live, same day):
//   · Zora REST has no /trades, /coinTrades or /coinActivity (all 404).
//   · GeckoTerminal /pools/{pool}/transactions 404s for V4 poolIds AND
//     for a plain V3 pool address — the sub-resource is not served on
//     the public API.
//   · Dexscreener has no per-trade endpoint (txns counts only).
//   · Blockscout token transfers are Cloudflare-challenged from the
//     VM (403 + "Just a moment..."), so they can't back the seed.
// /coinSwaps returns the latest 10 swaps per coin (the `count`
// param is ignored — always 10), newest first, with cursor
// pagination (only the first page is used: 10 per coin is enough
// once merged across the pool set). Each node carries activityType
// BUY/SELL, coinAmount (raw wei), the pool-currency amount and its
// USD price, sender address + handle when known, tx hash, and
// block timestamp — everything a row needs, no second lookup.
//
// Shape: a cached snapshot, exactly like the feed. The 30-minute
// seed (scripts/seed-feed-cache.ts) refreshes it after the feed;
// the route serves the snapshot and the client polls it every 60s.
// No new cron. A refresh that hits a Zora 429/502/504 stops that
// phase cold and keeps the last good snapshot — never a retry loop,
// never a crippled overwrite (health guard: >= 10 events).
// ---------------------------------------------------------------------------

export interface ActivityEvent {
  id: string;
  coinAddress: string;
  coinSymbol: string;
  coinName: string;
  imageUrl: string | null;
  traderAddress: string;
  traderHandle: string | null;
  side: "BUY" | "SELL";
  coinAmount: number;
  usdAmount: number | null;
  poolCurrencySymbol: string | null;
  txHash: string;
  timestamp: string;
}

export interface ActivitySnapshot {
  events: ActivityEvent[];
  // Dust floor applied to events (ACTIVITY_MIN_USD).
  minUsd: number;
  asOf: string | null;
  oldestEventAt: string | null;
  coinsChecked: number;
  coinsWithSwaps: number;
  warnings: string[];
  partial: boolean;
  stale: boolean;
}

export interface ActivityRefreshResult {
  ok: boolean;
  eventCount: number;
  coinCount: number;
  coinsWithSwaps: number;
  refreshedAt: string;
  error: string | null;
}

const ACTIVITY_BLOB = "activity-cache.json";
// The pool set is the top 30 circle coins by 24h volume plus the
// house coins — 30–34 /coinSwaps calls per refresh, batched 4.
// 107 coins x 1 call each would be proportionate too, but the top
// 30 carry essentially all of the circle's recent trading, and a
// smaller call set is kinder to Zora's rate limit.
const ACTIVITY_POOL_COINS = 30;
// Dust floor: sub-$0.30 swaps are fee/cost legs of a trade, not
// real trades — never shown, buys or sells. Unknown USD (null)
// can't prove it clears the floor, so it's excluded too.
export const ACTIVITY_MIN_USD = 0.3;
const ACTIVITY_MAX_EVENTS = 100;
const ACTIVITY_MIN_EVENTS = 10;
const ACTIVITY_SWAP_BATCH = 4;
// Refreshed every 10 minutes by the pixelpad-activity-seed cron;
// stale at 15 gives one missed run of slack before the page says so.
const ACTIVITY_STALE_MS = 15 * 60 * 1000;

interface ActivityCacheBlob {
  events: ActivityEvent[];
  refreshedAt: string | null;
  coinsChecked: number;
  coinsWithSwaps: number;
  warnings: string[];
}

function isActivityCacheBlob(v: unknown): v is ActivityCacheBlob {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Array.isArray(o.events) &&
    (o.refreshedAt === null || typeof o.refreshedAt === "string") &&
    typeof o.coinsChecked === "number" &&
    typeof o.coinsWithSwaps === "number" &&
    Array.isArray(o.warnings)
  );
}

let activityCache: {
  events: ActivityEvent[];
  refreshedAt: string | null;
  coinsChecked: number;
  coinsWithSwaps: number;
  warnings: string[];
} = {
  events: [],
  refreshedAt: null,
  coinsChecked: 0,
  coinsWithSwaps: 0,
  warnings: [],
};

let activityLoadPromise: Promise<boolean> | null = null;

function loadActivityCacheFromBlob(): Promise<boolean> {
  if (!activityLoadPromise) {
    activityLoadPromise = (async () => {
      const raw = await readBlobJson(ACTIVITY_BLOB);
      if (!isActivityCacheBlob(raw) || raw.events.length === 0) return false;
      activityCache = {
        events: raw.events,
        refreshedAt: raw.refreshedAt,
        coinsChecked: raw.coinsChecked,
        coinsWithSwaps: raw.coinsWithSwaps,
        warnings: raw.warnings,
      };
      return true;
    })().catch(() => false);
  }
  return activityLoadPromise;
}

async function saveActivityCacheToBlob(): Promise<void> {
  try {
    await writeBlobJson(ACTIVITY_BLOB, {
      events: activityCache.events,
      refreshedAt: activityCache.refreshedAt,
      coinsChecked: activityCache.coinsChecked,
      coinsWithSwaps: activityCache.coinsWithSwaps,
      warnings: activityCache.warnings,
    } satisfies ActivityCacheBlob);
  } catch {
    // A failed persist never fails the refresh.
  }
}

interface SwapNode {
  id?: string;
  activityType?: string;
  coinAmount?: string;
  blockTimestamp?: string;
  transactionHash?: string;
  senderAddress?: string;
  senderProfile?: { handle?: string | null } | null;
  currencyAmountWithPrice?: {
    priceUsdc?: string | null;
    currencyAmount?: { amountDecimal?: number | string | null } | null;
  } | null;
}

// One page (10 swaps, newest first) for one coin. Throws an error
// carrying .status on HTTP failure so the caller can stop cold on
// a rate limit (429/502/504) instead of retrying into it.
async function fetchCoinSwaps(address: string): Promise<SwapNode[]> {
  const res = await fetch(
    `${ZORA_API}/coinSwaps?address=${address}&chainId=8453`,
    {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    },
  );
  if (!res.ok) {
    const err = new Error(
      `HTTP ${res.status} from api-sdk.zora.engineering`,
    ) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  const data = (await res.json()) as {
    zora20Token?: {
      swapActivities?: { edges?: Array<{ node?: SwapNode }> };
    };
  };
  return (data.zora20Token?.swapActivities?.edges ?? [])
    .map((e) => e.node)
    .filter((n): n is SwapNode => !!n);
}

async function runActivityRefresh(): Promise<ActivityRefreshResult> {
  const at = new Date();
  // The pool set comes from the feed cache (warmed by the seed's
  // feed refresh first): top 30 circle coins by 24h volume, plus
  // the house coins, deduped. Coin metadata (symbol, art, price)
  // rides along from the same cache rows — no extra lookups.
  const circle = await getFeed({ list: "CIRCLE", force: false });
  const house = await getFeed({ list: "HOUSE", force: false });
  const poolMap = new Map<string, CoinOut>();
  for (const c of [...circle.coins]
    .sort((a, b) => b.volume24h - a.volume24h)
    .slice(0, ACTIVITY_POOL_COINS)) {
    poolMap.set(c.address, c);
  }
  for (const c of house.coins) poolMap.set(c.address, c);
  const pool = [...poolMap.values()];

  let stoppedCold = false;
  let rateLimitHit = false;
  const perCoin: Array<{ coin: CoinOut; swaps: SwapNode[] }> = [];
  for (let i = 0; i < pool.length; i += ACTIVITY_SWAP_BATCH) {
    if (stoppedCold) break;
    const chunk = pool.slice(i, i + ACTIVITY_SWAP_BATCH);
    await Promise.all(
      chunk.map(async (coin) => {
        if (stoppedCold) return;
        try {
          const swaps = await fetchCoinSwaps(coin.address);
          perCoin.push({ coin, swaps });
        } catch (e) {
          const status = (e as { status?: number } | null)?.status;
          if (status === 429 || status === 502 || status === 504) {
            stoppedCold = true;
            rateLimitHit = true;
          }
          // Any other per-coin failure: that coin contributes
          // nothing, and the refresh carries on with the rest.
        }
      }),
    );
  }

  const seen = new Set<string>();
  const events: ActivityEvent[] = [];
  let coinsWithSwaps = 0;
  for (const { coin, swaps } of perCoin) {
    if (swaps.length > 0) coinsWithSwaps++;
    for (const n of swaps) {
      if (!n.blockTimestamp || !n.transactionHash) continue;
      const id =
        typeof n.id === "string" && n.id
          ? n.id
          : `${coin.address}:${n.transactionHash}:${n.blockTimestamp}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const coinAmount = rawToTokens(n.coinAmount ?? "0");
      const curAmount = numOrNull(
        n.currencyAmountWithPrice?.currencyAmount?.amountDecimal,
      );
      const curPrice = numOrNull(n.currencyAmountWithPrice?.priceUsdc);
      // USD is the pool-currency leg priced in USDC — verified
      // live: a DISCO buy of 101,258 tokens = 16,417.59 CC x
      // $0.00003024 = $0.50. Fallback is the coin leg priced from
      // the feed cache; neither available means null, never a
      // guessed number.
      let usdAmount: number | null = null;
      if (curAmount !== null && curPrice !== null) {
        usdAmount = curAmount * curPrice;
      } else if (coin.priceUsd !== null && coinAmount > 0) {
        usdAmount = coinAmount * coin.priceUsd;
      }
      events.push({
        id,
        coinAddress: coin.address,
        coinSymbol: coin.symbol,
        coinName: coin.name,
        imageUrl: coin.imageUrl,
        traderAddress: (n.senderAddress ?? "").toLowerCase(),
        traderHandle: n.senderProfile?.handle ?? null,
        side: n.activityType === "SELL" ? "SELL" : "BUY",
        coinAmount,
        usdAmount,
        poolCurrencySymbol: coin.poolCurrencySymbol,
        txHash: n.transactionHash,
        timestamp: n.blockTimestamp,
      });
    }
  }
  events.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  const kept = events
    .filter((e) => e.usdAmount !== null && e.usdAmount >= ACTIVITY_MIN_USD)
    .slice(0, ACTIVITY_MAX_EVENTS);

  // Health guard: a rate-limited refresh keeps the last good
  // snapshot, and so does a suspiciously thin one (a healthy run
  // across 30+ coins returns well over 10 swaps — DISCO alone has
  // 1,682 lifetime swaps). Either way the error is recorded, not
  // served as an empty feed.
  if (rateLimitHit) {
    const msg =
      "Zora rate-limited the swaps lookup — kept the last good activity snapshot.";
    activityCache.warnings = [msg];
    return {
      ok: false,
      eventCount: activityCache.events.length,
      coinCount: pool.length,
      coinsWithSwaps,
      refreshedAt: at.toISOString(),
      error: msg,
    };
  }
  if (events.length < ACTIVITY_MIN_EVENTS || kept.length === 0) {
    const msg =
      `Activity refresh thin — ${kept.length} trades at $${ACTIVITY_MIN_USD.toFixed(2)}+ (${events.length} raw) across ${pool.length} coins; kept the last good snapshot.`;
    activityCache.warnings = [msg];
    return {
      ok: false,
      eventCount: activityCache.events.length,
      coinCount: pool.length,
      coinsWithSwaps,
      refreshedAt: at.toISOString(),
      error: msg,
    };
  }

  activityCache = {
    events: kept,
    refreshedAt: at.toISOString(),
    coinsChecked: pool.length,
    coinsWithSwaps,
    warnings: [],
  };
  await saveActivityCacheToBlob();
  return {
    ok: true,
    eventCount: kept.length,
    coinCount: pool.length,
    coinsWithSwaps,
    refreshedAt: at.toISOString(),
    error: null,
  };
}

let activityRefreshInFlight: Promise<ActivityRefreshResult> | null = null;

export function refreshActivityOnce(): Promise<ActivityRefreshResult> {
  if (!activityRefreshInFlight) {
    activityRefreshInFlight = runActivityRefresh().finally(() => {
      activityRefreshInFlight = null;
    });
  }
  return activityRefreshInFlight;
}

// Serve the cached snapshot immediately with an honest as-of
// timestamp. Cold instances load the durable Blob cache first;
// only with no durable cache at all does the refresh run inline.
export async function getActivity(): Promise<ActivitySnapshot> {
  if (activityCache.events.length === 0) {
    const loaded = await loadActivityCacheFromBlob();
    if (!loaded) {
      await refreshActivityOnce();
    }
  }
  const stale =
    !activityCache.refreshedAt ||
    Date.now() - new Date(activityCache.refreshedAt).getTime() >
      ACTIVITY_STALE_MS;
  // Filter on serve too, so a snapshot cached before the dust
  // floor existed is cleaned immediately, not at next refresh.
  const events = activityCache.events.filter(
    (e) => e.usdAmount !== null && e.usdAmount >= ACTIVITY_MIN_USD,
  );
  return {
    events,
    minUsd: ACTIVITY_MIN_USD,
    asOf: activityCache.refreshedAt,
    oldestEventAt:
      events.length > 0 ? events[events.length - 1].timestamp : null,
    coinsChecked: activityCache.coinsChecked,
    coinsWithSwaps: activityCache.coinsWithSwaps,
    warnings: activityCache.warnings,
    partial: activityCache.warnings.length > 0,
    stale,
  };
}
