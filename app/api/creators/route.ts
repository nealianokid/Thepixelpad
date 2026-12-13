// GET /api/creators?query=&scope=all|feed&offset=0&limit=60 — the
// browsable creator archive: all 1,575 creators behind the feed.
//
// Public shape only: Neal's personal per-creator trade stats (trades,
// buys, sells, volumeUsd, lastTrade, still-holds flags, heldCoinCount)
// stay server-side — the archive UI doesn't read them, and the public
// site shouldn't carry them. Internal sorting (feedCreators) still
// uses lastTrade server-side.

import { NextResponse } from "next/server";
import { getCreators } from "@/lib/data";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const query = (sp.get("query") ?? "").slice(0, 60);
  const scope = sp.get("scope") === "feed" ? "feed" : "all";
  const offset = Math.min(
    100_000,
    Math.max(0, Number.parseInt(sp.get("offset") ?? "0", 10) || 0),
  );
  const limit = Math.min(
    200,
    Math.max(1, Number.parseInt(sp.get("limit") ?? "60", 10) || 60),
  );
  const { creators, total, feedCount } = getCreators({
    query,
    scope,
    offset,
    limit,
  });
  return NextResponse.json({
    creators: creators.map((c) => ({
      handle: c.handle,
      address: c.address,
      creatorCoinAddress: c.creatorCoinAddress,
      creatorCoinSymbol: c.creatorCoinSymbol,
      contentCoinCount: c.contentCoinCount,
      inFeed: c.inFeed,
    })),
    total,
    feedCount,
  });
}
