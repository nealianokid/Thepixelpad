// GET /api/art?u=<zora preview image url> — coin art, proxied so it
// is served from this origin (the hosted version copies the bytes
// into its blob store at refresh time; the standalone serves the
// same bytes through this route with a day of cache). Only Zora /
// IPFS image hosts are proxied — this is not an open proxy.

import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ALLOWED_HOST_SUFFIXES = [
  "zora.co",
  "zora.engineering",
  "choicecdn.com", // Zora's image CDN — every coin previewImage lives here
  "ipfs.io",
  "cloudinary.com",
  "arweave.net",
];

export async function GET(req: Request) {
  const u = new URL(req.url).searchParams.get("u") ?? "";
  let target: URL;
  try {
    target = new URL(u);
  } catch {
    return NextResponse.json({ error: "Bad image URL." }, { status: 400 });
  }
  const host = target.hostname.toLowerCase();
  const allowed =
    target.protocol === "https:" &&
    ALLOWED_HOST_SUFFIXES.some(
      (s) => host === s || host.endsWith(`.${s}`),
    );
  if (!allowed) {
    return NextResponse.json({ error: "Host not allowed." }, { status: 403 });
  }
  const res = await fetch(target, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    return NextResponse.json(
      { error: `Art upstream answered HTTP ${res.status}.` },
      { status: 502 },
    );
  }
  const ct = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
  if (!ct.startsWith("image/")) {
    return NextResponse.json({ error: "Not an image." }, { status: 415 });
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength === 0 || buf.byteLength > 3_000_000) {
    return NextResponse.json({ error: "Image too large." }, { status: 413 });
  }
  return new NextResponse(buf, {
    headers: {
      "content-type": ct,
      "cache-control": "public, max-age=86400, immutable",
    },
  });
}
