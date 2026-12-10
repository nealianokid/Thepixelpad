// POST /api/quote { address, usdAmount, sender } — a buy quote from
// Zora's POST /quote with Pixelpad as trade referrer. Returns the
// executable Universal Router calldata; the visitor's own wallet
// signs and sends it from the browser. Nothing is broadcast here.

import { NextResponse } from "next/server";
import { getBuyQuote } from "@/lib/data";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    address?: unknown;
    usdAmount?: unknown;
    sender?: unknown;
  } | null;
  const address = typeof body?.address === "string" ? body.address : "";
  const sender = typeof body?.sender === "string" ? body.sender : "";
  const usdAmount = typeof body?.usdAmount === "number" ? body.usdAmount : NaN;
  if (!ADDRESS.test(address)) {
    return NextResponse.json(
      { error: "Pass a full 0x coin contract address." },
      { status: 400 },
    );
  }
  if (!ADDRESS.test(sender)) {
    return NextResponse.json(
      { error: "Connect a wallet first — the quote is priced for its address." },
      { status: 400 },
    );
  }
  if (!Number.isFinite(usdAmount) || usdAmount < 0.1 || usdAmount > 1000) {
    return NextResponse.json(
      { error: "Site buys run from $0.10 to $1,000." },
      { status: 400 },
    );
  }
  try {
    return NextResponse.json(await getBuyQuote({ address, usdAmount, sender }));
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
}
