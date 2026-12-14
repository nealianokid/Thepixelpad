// GET /api/feed?list=CIRCLE|CREATORS|POSTS|NEW|TOP_GAINERS|TOP_VOLUME_24H|HOUSE|PIXELPAD
// Serves the cached feed immediately with an honest as-of timestamp
// and a `stale` flag; POST /api/feed runs the refresh (the client
// fires it in the background when the cache is stale).

import { NextResponse } from "next/server";
import { getFeed, refreshOnce, type FeedListName } from "@/lib/data";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const LISTS: FeedListName[] = [
  "CIRCLE",
  "CREATORS",
  "POSTS",
  "NEW",
  "TOP_GAINERS",
  "TOP_VOLUME_24H",
  "HOUSE",
  "PIXELPAD",
];

export async function GET(req: Request) {
  const list = new URL(req.url).searchParams.get("list") ?? "NEW";
  if (!LISTS.includes(list as FeedListName)) {
    return NextResponse.json(
      { error: `Unknown feed list: ${list}` },
      { status: 400 },
    );
  }
  const feed = await getFeed({ list: list as FeedListName, force: false });
  return NextResponse.json(feed);
}

export async function POST() {
  const result = await refreshOnce();
  return NextResponse.json(result);
}
