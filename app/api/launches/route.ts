// Launch records: GET /api/launches (list), GET /api/launches?pack=<id>
// (deploy pack JSON), POST (create), PATCH (status flow + verified
// mark-as-launched), DELETE /api/launches?id=<id>.
//
// The store lives in lib/data.ts, in memory in front of a durable
// Vercel Blob record (launches.json) — cold starts load it before
// serving. Marking a launch "launched" verifies the contract address
// against the live Zora API before it is accepted, exactly like the
// hosted version.

import { NextResponse } from "next/server";
import {
  createLaunch,
  deleteLaunch,
  ensureLaunchesLoaded,
  fetchJson,
  getLaunch,
  launchPack,
  listLaunches,
  updateLaunch,
  type Launch,
} from "@/lib/data";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TXHASH = /^0x[0-9a-fA-F]{64}$/;

function out(l: Launch) {
  return {
    id: l.id,
    name: l.name,
    ticker: l.ticker,
    description: l.description,
    imageUrl: l.imageDataUrl,
    backingCurrency: l.backingCurrency,
    targetMcapUsd: l.targetMcapUsd,
    firstBuyUsd: l.firstBuyUsd,
    creatorWallet: l.creatorWallet,
    referrerWallet: l.referrerWallet,
    status: l.status,
    contractAddress: l.contractAddress,
    txHash: l.txHash,
    createdAt: l.createdAt,
    updatedAt: l.updatedAt,
  };
}

function bad(error: string, status = 400) {
  return NextResponse.json({ error }, { status });
}

export async function GET(req: Request) {
  await ensureLaunchesLoaded();
  const sp = new URL(req.url).searchParams;
  const pack = sp.get("pack");
  if (pack) {
    const launch = getLaunch(Number.parseInt(pack, 10));
    if (!launch) return bad("Launch not found.", 404);
    return NextResponse.json({
      packJson: JSON.stringify(launchPack(launch), null, 2),
    });
  }
  return NextResponse.json({ launches: listLaunches().map(out) });
}

export async function POST(req: Request) {
  await ensureLaunchesLoaded();
  const body = (await req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!body) return bad("Send a JSON launch pack request.");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const ticker = typeof body.ticker === "string" ? body.ticker.trim() : "";
  const description =
    typeof body.description === "string" ? body.description : "";
  const backing = body.backingCurrency;
  const creatorWallet =
    typeof body.creatorWallet === "string" ? body.creatorWallet.trim() : "";
  const referrerWallet =
    typeof body.referrerWallet === "string" ? body.referrerWallet.trim() : "";
  if (!name || name.length > 60) return bad("Give the coin a name (up to 60 characters).");
  if (!ticker || ticker.length > 12) return bad("Give the coin a ticker (up to 12 characters).");
  if (description.length > 500) return bad("Description is capped at 500 characters.");
  if (backing !== "ZORA" && backing !== "WETH" && backing !== "CC_8BITKID") {
    return bad("Pick a backing currency: ZORA, WETH, or $8bitkid CC.");
  }
  if (!ADDRESS.test(creatorWallet)) {
    return bad("Creator wallet must be a full 0x address (42 characters).");
  }
  if (!ADDRESS.test(referrerWallet)) {
    return bad("Platform referrer wallet must be a full 0x address (42 characters).");
  }
  const targetMcapUsd =
    typeof body.targetMcapUsd === "number" ? body.targetMcapUsd : null;
  const firstBuyUsd =
    typeof body.firstBuyUsd === "number" ? body.firstBuyUsd : null;
  if (targetMcapUsd !== null && !(targetMcapUsd > 0 && targetMcapUsd <= 10_000_000)) {
    return bad("Target market cap must be a positive dollar amount.");
  }
  if (firstBuyUsd !== null && !(firstBuyUsd >= 0 && firstBuyUsd <= 100_000)) {
    return bad("First buy must be zero or more.");
  }
  let image: { dataBase64: string; mimeType: string } | null = null;
  if (body.image && typeof body.image === "object") {
    const img = body.image as { dataBase64?: unknown; mimeType?: unknown };
    if (
      typeof img.dataBase64 === "string" &&
      typeof img.mimeType === "string" &&
      ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(img.mimeType) &&
      img.dataBase64.length <= 4_000_000
    ) {
      image = { dataBase64: img.dataBase64, mimeType: img.mimeType };
    } else {
      return bad("Coin art must be a PNG, JPG, WEBP or GIF image under 3 MB.");
    }
  }
  const launch = createLaunch({
    name,
    ticker,
    description,
    backingCurrency: backing,
    targetMcapUsd,
    firstBuyUsd,
    creatorWallet,
    referrerWallet,
    image,
  });
  return NextResponse.json({
    launch: out(launch),
    packJson: JSON.stringify(launchPack(launch), null, 2),
  });
}

export async function PATCH(req: Request) {
  await ensureLaunchesLoaded();
  const body = (await req.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  const id = typeof body?.id === "number" ? body.id : NaN;
  const launch = Number.isFinite(id) ? getLaunch(id) : null;
  if (!launch || !body) return bad("Launch not found.", 404);

  const status = body.status;
  if (status !== undefined && status !== "draft" && status !== "ready" && status !== "launched") {
    return bad("Unknown launch status.");
  }
  const contractAddress =
    body.contractAddress === undefined
      ? undefined
      : typeof body.contractAddress === "string"
        ? body.contractAddress.trim().toLowerCase()
        : null;
  const txHash =
    body.txHash === undefined
      ? undefined
      : typeof body.txHash === "string" && TXHASH.test(body.txHash.trim())
        ? body.txHash.trim()
        : null;

  if (status === "launched") {
    const contract = contractAddress ?? launch.contractAddress;
    if (!contract || !ADDRESS.test(contract)) {
      return NextResponse.json({
        ok: false,
        message: "Add the deployed contract address first — a full 0x address.",
        launch: out(launch),
      });
    }
    // Verify against the live Zora API before accepting the link.
    let verified = false;
    try {
      const d = (await fetchJson(
        `https://api-sdk.zora.engineering/coin?address=${contract}&chain=8453`,
      )) as { zora20Token?: { address?: string } };
      verified = Boolean(d.zora20Token?.address);
    } catch {
      verified = false;
    }
    if (!verified) {
      return NextResponse.json({
        ok: false,
        message:
          "Zora doesn't know that contract address yet — double-check it, or wait a moment after the deploy lands and try again.",
        launch: out(launch),
      });
    }
    const updated = updateLaunch(launch.id, {
      status: "launched",
      contractAddress: contract,
      ...(txHash !== undefined ? { txHash } : {}),
    });
    return NextResponse.json({
      ok: true,
      message: null,
      launch: out(updated ?? launch),
    });
  }

  const updated = updateLaunch(launch.id, {
    ...(status !== undefined ? { status } : {}),
    ...(contractAddress !== undefined ? { contractAddress } : {}),
    ...(txHash !== undefined ? { txHash } : {}),
  });
  return NextResponse.json({
    ok: true,
    message: null,
    launch: out(updated ?? launch),
  });
}

export async function DELETE(req: Request) {
  await ensureLaunchesLoaded();
  const id = Number.parseInt(
    new URL(req.url).searchParams.get("id") ?? "",
    10,
  );
  if (!Number.isFinite(id) || !deleteLaunch(id)) {
    return bad("Launch not found.", 404);
  }
  return NextResponse.json({ ok: true as const });
}
