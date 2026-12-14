// GET /api/vested — vested balance claimable, read-only.
//
// For every creator in the circle (lib/creators-data.ts, inFeed)
// with a creator coin: creator name, pic, the coin's current
// market cap, and the claimable amount. Nothing else.
//
// Claimable is the creator coin's unclaimed vesting, read on-chain
// with eth_call getClaimableAmount() FROM the creator's wallet
// (read-only, no signature, nothing broadcast). Selector
// 0xc354bd6e. A failed read leaves claimable null ("not
// available"), never 0 by invention. Market cap + pic come from
// the CIRCLE feed cache; a creator coin missing from the feed is
// fetched directly from Zora /coin. A Zora 429/502/504 stops that
// phase cold — partial rows stand, the UI says so. Cached in
// memory for 10 minutes.

import { NextResponse } from "next/server";
import { feedCreators, getFeed } from "@/lib/data";
import { rpcCall, UA, ZORA_API } from "@/lib/sell";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const CACHE_TTL_MS = 10 * 60 * 1000;
const CLAIMABLE_SELECTOR = "0xc354bd6e"; // getClaimableAmount()
const COIN_TIMEOUT_MS = 12_000;
const BATCH = 4;

interface VestedCreator {
  handle: string;
  creatorAddress: string;
  creatorCoinAddress: string;
  imageUrl: string | null;
  marketCapUsd: number | null;
  claimableTokens: number | null;
  claimableUsd: number | null;
}

interface VestedResponse {
  asOf: string;
  creators: VestedCreator[];
  partial: boolean;
  warnings: string[];
}

let cached: { at: number; body: VestedResponse } | null = null;

function isRateLimit(e: unknown): boolean {
  const status = (e as { status?: number } | null)?.status;
  return status === 429 || status === 502 || status === 504;
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(
      `HTTP ${res.status} from ${new URL(url).host}`,
    ) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function numOrNull(v: string | number | null | undefined): number | null {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

async function mapBatched<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    out.push(...(await Promise.all(chunk.map((item, j) => fn(item, i + j)))));
  }
  return out;
}

interface ZoraCoinNode {
  marketCap?: string;
  tokenPrice?: { priceInUsdc?: string } | null;
  mediaContent?: {
    previewImage?: { medium?: string; small?: string } | null;
  } | null;
}

async function fetchCoinMeta(address: string): Promise<{
  marketCapUsd: number | null;
  priceUsd: number | null;
  imageUrl: string | null;
} | null> {
  const data = (await fetchJson(
    `${ZORA_API}/coin?address=${address}&chainId=8453`,
    COIN_TIMEOUT_MS,
  )) as { zora20Token?: ZoraCoinNode };
  const node = data.zora20Token;
  if (!node) return null;
  return {
    marketCapUsd: numOrNull(node.marketCap),
    priceUsd: numOrNull(node.tokenPrice?.priceInUsdc),
    imageUrl:
      node.mediaContent?.previewImage?.medium ??
      node.mediaContent?.previewImage?.small ??
      null,
  };
}

// Read-only vesting claimable for one creator coin, called FROM the
// creator's wallet. A revert (or any RPC failure) returns null.
async function readClaimable(
  coinAddress: string,
  creatorAddress: string,
): Promise<number | null> {
  try {
    const res = (await rpcCall("eth_call", [
      {
        from: creatorAddress.toLowerCase(),
        to: coinAddress.toLowerCase(),
        data: CLAIMABLE_SELECTOR,
      },
      "latest",
    ])) as string | null;
    if (typeof res !== "string" || !res.startsWith("0x")) return null;
    return Number(BigInt(res)) / 1e18;
  } catch {
    return null;
  }
}

export async function GET() {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return NextResponse.json(cached.body);
  }

  const warnings: string[] = [];
  let partial = false;

  const circle = feedCreators().filter((c) => c.creatorCoinAddress);
  const byCoin = new Map(
    circle.map((c) => [
      (c.creatorCoinAddress as string).toLowerCase(),
      c,
    ]),
  );

  // Current market cap, pic, and price per creator coin from the
  // CIRCLE feed cache.
  const feed = await getFeed({ list: "CIRCLE", force: false });
  const metaByCoin = new Map<
    string,
    { marketCapUsd: number | null; priceUsd: number | null; imageUrl: string | null }
  >();
  for (const row of feed.coins) {
    const addr = row.address.toLowerCase();
    if (!byCoin.has(addr) || metaByCoin.has(addr)) continue;
    metaByCoin.set(addr, {
      marketCapUsd: row.marketCap,
      priceUsd: row.priceUsd,
      imageUrl: row.imageUrl ?? null,
    });
  }

  // Creator coins missing from the feed: fetch from Zora /coin.
  // Stop cold on a rate limit.
  const missing = circle.filter(
    (c) => !metaByCoin.has((c.creatorCoinAddress as string).toLowerCase()),
  );
  let stoppedCold = false;
  await mapBatched(missing, BATCH, async (c) => {
    if (stoppedCold) return;
    const addr = (c.creatorCoinAddress as string).toLowerCase();
    try {
      const meta = await fetchCoinMeta(addr);
      if (meta) metaByCoin.set(addr, meta);
    } catch (e) {
      if (isRateLimit(e)) {
        stoppedCold = true;
        partial = true;
        warnings.push(
          "Zora's API rate-limited the creator-coin lookup — some market caps are missing below. Reload to try again.",
        );
      }
    }
  });

  // Claimable, read on-chain per creator coin. Failures stay null.
  const claimableByCreator = new Map<string, number | null>();
  await mapBatched(circle, BATCH, async (c) => {
    const claimable = await readClaimable(
      c.creatorCoinAddress as string,
      c.address,
    );
    claimableByCreator.set(c.address.toLowerCase(), claimable);
  });
  const claimableUnknown = [...claimableByCreator.values()].filter(
    (v) => v === null,
  ).length;
  if (claimableUnknown > 0) {
    warnings.push(
      `Claimable could not be read on-chain for ${claimableUnknown} creator coin${claimableUnknown === 1 ? "" : "s"} — shown as not available, never as zero.`,
    );
  }

  const creators: VestedCreator[] = circle.map((c) => {
    const coinAddr = (c.creatorCoinAddress as string).toLowerCase();
    const meta = metaByCoin.get(coinAddr) ?? null;
    const claimableTokens = claimableByCreator.get(c.address.toLowerCase()) ?? null;
    const claimableUsd =
      claimableTokens !== null && meta?.priceUsd != null
        ? claimableTokens * meta.priceUsd
        : null;
    return {
      handle: c.handle,
      creatorAddress: c.address,
      creatorCoinAddress: c.creatorCoinAddress as string,
      imageUrl: meta?.imageUrl ?? null,
      marketCapUsd: meta?.marketCapUsd ?? null,
      claimableTokens,
      claimableUsd,
    };
  });
  creators.sort((a, b) => (b.claimableUsd ?? -1) - (a.claimableUsd ?? -1));

  const body: VestedResponse = {
    asOf: new Date().toISOString(),
    creators,
    partial,
    warnings,
  };
  cached = { at: Date.now(), body };
  return NextResponse.json(body);
}
