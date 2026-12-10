// GET /api/coin?address=0x… — live detail for one Zora coin: Zora
// stats (with the GeckoTerminal volume cross-check) plus Dexscreener
// liquidity and buy/sell counts, and the trade/explorer links.

import { NextResponse } from "next/server";
import { getCoinDetail } from "@/lib/data";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const address = new URL(req.url).searchParams.get("address") ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    return NextResponse.json(
      { error: "Pass a full 0x contract address." },
      { status: 400 },
    );
  }
  try {
    return NextResponse.json(await getCoinDetail(address));
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 404 },
    );
  }
}
