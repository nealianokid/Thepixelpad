// The name-lab pick: GET /api/setup → { namePick }, POST { name }.
// In-memory, like the launches store (see the README caveat).

import { NextResponse } from "next/server";
import { getNamePick, setNamePick } from "@/lib/data";

export const dynamic = "force-dynamic";

const NAMES = ["Pixelpad", "Insert Coin", "Press Start", "Bitcade", "Pixelforge"];

export async function GET() {
  return NextResponse.json({ namePick: getNamePick() });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { name?: unknown } | null;
  if (typeof body?.name !== "string" || !NAMES.includes(body.name)) {
    return NextResponse.json(
      { error: "Pick one of the shortlisted names." },
      { status: 400 },
    );
  }
  setNamePick(body.name);
  return NextResponse.json({ ok: true as const });
}
