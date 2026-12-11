// GET /api/activity — recent swaps across the circle's coins.
// Serves the cached activity snapshot immediately with an honest
// as-of timestamp; POST /api/activity runs the refresh (the client
// fires it in the background when the snapshot is stale, and the
// 30-minute seed runs it after the feed refresh).

import { NextResponse } from "next/server";
import { getActivity, refreshActivityOnce } from "@/lib/data";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET() {
  const activity = await getActivity();
  return NextResponse.json(activity);
}

export async function POST() {
  const result = await refreshActivityOnce();
  return NextResponse.json(result);
}
