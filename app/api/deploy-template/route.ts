// POST /api/deploy-template — builds the user-signed deploy template
// SERVER-SIDE and returns it as a DeployTemplate (see
// lib/deploy-user-signed.ts for the client contract).
//
// The browser must never build the template itself: both the coins
// SDK calls it needs go through the key-gated Zora API, and the key
// must never reach the browser. This route replicates, with raw
// fetch + a minimal hand-rolled ABI codec, exactly what the proven
// CLI pipeline does (tools/deploy_pxlt_zora.mjs, verified live on
// PXLT and PAD) — because this app has no viem / ethers / Zora SDK
// dependency and package.json is not to be touched:
//
//   1. Upload the launch's stored image + metadata to IPFS via
//      Zora's uploader (JWT minted from the API key):
//        POST https://api-sdk.zora.engineering/createUploadJWT
//          { creatorAddress } -> data.createUploadJwtFromApiKey
//        POST https://ipfs-uploader.zora.co/api/v0/add?cid-version=1
//          (Bearer JWT, multipart file) -> { cid } -> ipfs://<cid>
//   2. POST https://api-sdk.zora.engineering/create/content
//      { currency, chainId: 8453, metadata: { type: "RAW_URI", uri },
//        creator, name, symbol, platformReferrer,
//        enableSmartWalletRouting: false }
//      -> data.calls[0] (CoinFactory deploy calldata) +
//         data.predictedCoinAddress
//   3. Verify the template the way the CLI pipeline does:
//      decode deploy(payoutRecipient, owners, uri, name, symbol,
//      poolConfig, platformReferrer, postDeployHook, postDeployHookData,
//      coinSalt); check factory/value/selector/payout/name/symbol/
//      poolConfig version + currency/referrer; check the factory's
//      coinAddress(creator, name, symbol, poolConfig, referrer, salt)
//      prediction matches; check the tick calibration lands in the
//      $100-$300 LOW band at the live pool-currency USD price.
//
// ZORA backing ships first. WETH uses the same verification with
// the tick formula re-derived and verified live (see
// impliedMarketCapUsd — one formula for every pool currency);
// $8bitkid CC backing is not supported yet and is refused with a
// clear error.
//
// API key: process.env.ZORA_API_KEY only. Set it in Vercel project
// env vars (production + preview) and in .env.local for local dev.
// The key itself is never printed, logged, or returned.
//
// Fee recipient (plan TODO 4, still open — Neal's call): defaults
// to the platform referrer wallet. If Neal picks a separate
// platform wallet, change FEE_RECIPIENT_DEFAULT only.

import { NextResponse } from "next/server";
import { keccak_256 } from "@noble/hashes/sha3";
import {
  ensureLaunchesLoaded,
  fetchEthUsd,
  getLaunch,
  POOL_CURRENCIES,
} from "@/lib/data";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// --- Constants mirrored from lib/deploy-user-signed.ts (that file is
// a "use client" module, so the route keeps its own copies) ---------
const COIN_FACTORY = "0x777777751622c0d3258f214F9DF38E35BF45baF3";
const DEFAULT_PLATFORM_REFERRER =
  "0xcc8f42fc616a08467216d26b74f66ace700f6684";
const DEPLOY_SELECTOR = "0xa423ada1";
const LOW_MCAP_BAND_USD: [number, number] = [100, 300];
const LAUNCH_FEE_USD = 0.5;
const FIRST_BUY_USD = 0.5;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const ZORA_API_BASE = "https://api-sdk.zora.engineering";
const IPFS_UPLOADER_URL = "https://ipfs-uploader.zora.co/api/v0/add?cid-version=1";
const BASE_RPC_URL = "https://mainnet.base.org";
const METADATA_GATEWAY = "https://magic.decentralized-content.com/ipfs/";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const CHAIN_ID = 8453;

// The API key is required for every Zora call this route makes.
// Read once per request from the environment only — never from a
// file, never logged, never returned.
function getApiKey(): string | null {
  const k = process.env.ZORA_API_KEY;
  return k && k.length > 0 ? k : null;
}

// ---------------------------------------------------------------------------
// Minimal ABI codec — no viem/ethers in this app by design.
// Only the exact shapes this route needs: decoding the deploy()
// calldata + poolConfig, and encoding the factory coinAddress() call.
// ---------------------------------------------------------------------------

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) throw new Error("Odd-length hex string.");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let s = "0x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

function keccak256Hex(data: Uint8Array): string {
  return bytesToHex(keccak_256(data));
}

function fnSelector(signature: string): string {
  return "0x" + keccak256Hex(new TextEncoder().encode(signature)).slice(2, 10);
}

function readWord(data: Uint8Array, byteOffset: number): bigint {
  if (byteOffset + 32 > data.length) throw new Error("Calldata truncated.");
  let v = 0n;
  for (let i = 0; i < 32; i++) v = (v << 8n) | BigInt(data[byteOffset + i]);
  return v;
}

function wordToAddress(word: bigint): string {
  return "0x" + word.toString(16).padStart(64, "0").slice(-40);
}

function wordToInt24(word: bigint): number {
  // Sign-extend a 24-bit two's-complement value stored in a word.
  const masked = word & 0xffffffn;
  return masked >= 0x800000n ? Number(masked - 0x1000000n) : Number(masked);
}

function readDynamicBytes(data: Uint8Array, byteOffset: number): Uint8Array {
  const len = Number(readWord(data, byteOffset));
  const start = byteOffset + 32;
  if (start + len > data.length) throw new Error("Calldata truncated.");
  return data.slice(start, start + len);
}

function readDynamicString(data: Uint8Array, byteOffset: number): string {
  return new TextDecoder().decode(readDynamicBytes(data, byteOffset));
}

function readAddressArray(data: Uint8Array, byteOffset: number): string[] {
  const len = Number(readWord(data, byteOffset));
  const out: string[] = [];
  for (let i = 0; i < len; i++) {
    out.push(wordToAddress(readWord(data, byteOffset + 32 + i * 32)));
  }
  return out;
}

interface DecodedDeploy {
  payoutRecipient: string;
  owners: string[];
  uri: string;
  name: string;
  symbol: string;
  poolConfig: Uint8Array;
  platformReferrer: string;
  postDeployHook: string;
  postDeployHookData: Uint8Array;
  coinSalt: string;
}

function decodeDeployCalldata(dataHex: string): DecodedDeploy {
  const data = hexToBytes(dataHex);
  if (data.length < 4 + 10 * 32) throw new Error("Deploy calldata too short.");
  const sel = bytesToHex(data.slice(0, 4));
  if (sel.toLowerCase() !== DEPLOY_SELECTOR) {
    throw new Error(`Calldata selector is ${sel}, not deploy() ${DEPLOY_SELECTOR}.`);
  }
  const head = 4;
  const w = (i: number) => readWord(data, head + i * 32);
  const dyn = (i: number) => head + Number(w(i));
  return {
    payoutRecipient: wordToAddress(w(0)),
    owners: readAddressArray(data, dyn(1)),
    uri: readDynamicString(data, dyn(2)),
    name: readDynamicString(data, dyn(3)),
    symbol: readDynamicString(data, dyn(4)),
    poolConfig: readDynamicBytes(data, dyn(5)),
    platformReferrer: wordToAddress(w(6)),
    postDeployHook: wordToAddress(w(7)),
    postDeployHookData: readDynamicBytes(data, dyn(8)),
    coinSalt: bytesToHex(data.slice(head + 9 * 32, head + 10 * 32)),
  };
}

interface DecodedPoolConfig {
  version: number;
  currency: string;
  tickLower: number[];
  tickUpper: number[];
  numDiscoveryPositions: number[];
  maxSharePerDiscoveryPosition: bigint[];
}

function decodePoolConfig(bytes: Uint8Array): DecodedPoolConfig {
  if (bytes.length < 6 * 32) throw new Error("poolConfig too short.");
  const w = (i: number) => readWord(bytes, i * 32);
  const version = Number(w(0) & 0xffn);
  const currency = wordToAddress(w(1));
  const readInt24Array = (byteOffset: number): number[] => {
    const len = Number(readWord(bytes, byteOffset));
    const out: number[] = [];
    for (let i = 0; i < len; i++) {
      out.push(wordToInt24(readWord(bytes, byteOffset + 32 + i * 32)));
    }
    return out;
  };
  const readUint16Array = (byteOffset: number): number[] => {
    const len = Number(readWord(bytes, byteOffset));
    const out: number[] = [];
    for (let i = 0; i < len; i++) {
      out.push(Number(readWord(bytes, byteOffset + 32 + i * 32) & 0xffffn));
    }
    return out;
  };
  const readUint256Array = (byteOffset: number): bigint[] => {
    const len = Number(readWord(bytes, byteOffset));
    const out: bigint[] = [];
    for (let i = 0; i < len; i++) {
      out.push(readWord(bytes, byteOffset + 32 + i * 32));
    }
    return out;
  };
  return {
    version,
    currency,
    tickLower: readInt24Array(Number(w(2))),
    tickUpper: readInt24Array(Number(w(3))),
    numDiscoveryPositions: readUint16Array(Number(w(4))),
    maxSharePerDiscoveryPosition: readUint256Array(Number(w(5))),
  };
}

// Encode coinAddress(address,string,string,bytes,address,bytes32).
function encodeCoinAddressCall(args: {
  creator: string;
  name: string;
  symbol: string;
  poolConfig: Uint8Array;
  platformReferrer: string;
  salt: string;
}): string {
  const sel = fnSelector(
    "coinAddress(address,string,string,bytes,address,bytes32)",
  );
  const encAddress = (a: string) =>
    a.slice(2).toLowerCase().padStart(64, "0");
  const encUint = (v: bigint) => v.toString(16).padStart(64, "0");
  const encBytes32 = (h: string) => h.slice(2).toLowerCase().padStart(64, "0");
  const encDyn = (b: Uint8Array) => {
    const lenHex = b.length.toString(16).padStart(64, "0");
    const dataHex = Buffer.from(b).toString("hex");
    const padded = dataHex.padEnd(Math.ceil(dataHex.length / 64) * 64, "0");
    return lenHex + padded;
  };
  // Head is 6 words; dynamic tails follow in argument order.
  const headSize = 6 * 32;
  const nameBytes = new TextEncoder().encode(args.name);
  const symbolBytes = new TextEncoder().encode(args.symbol);
  const nameOff = headSize;
  const symbolOff = nameOff + 32 + Math.ceil(nameBytes.length / 32) * 32;
  const pcOff =
    symbolOff + 32 + Math.ceil(symbolBytes.length / 32) * 32;
  const head =
    encAddress(args.creator) +
    encUint(BigInt(nameOff)) +
    encUint(BigInt(symbolOff)) +
    encUint(BigInt(pcOff)) +
    encAddress(args.platformReferrer) +
    encBytes32(args.salt);
  return (
    sel + head + encDyn(nameBytes) + encDyn(symbolBytes) + encDyn(args.poolConfig)
  );
}

async function rpcCall(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(BASE_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`Base RPC answered HTTP ${res.status}.`);
  const json = (await res.json()) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (json.error) throw new Error(json.error.message ?? "Base RPC error.");
  return json.result;
}

// ---------------------------------------------------------------------------
// Zora API (key-gated) — raw fetch equivalents of the coins SDK calls.
// ---------------------------------------------------------------------------

async function zoraPost(
  apiKey: string,
  path: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${ZORA_API_BASE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "api-key": apiKey,
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as {
    data?: Record<string, unknown>;
    error?: string;
    message?: string;
  } | null;
  if (!res.ok || !json) {
    throw new Error(
      `Zora API ${path} failed (HTTP ${res.status})${json?.message ? `: ${json.message}` : ""}.`,
    );
  }
  if (json.error) throw new Error(`Zora API ${path}: ${json.error}.`);
  return (json.data ?? json) as Record<string, unknown>;
}

// Mint the IPFS upload JWT (SDK: ZoraUploader.getJWTApiKey).
async function getUploadJwt(
  apiKey: string,
  creator: string,
): Promise<string> {
  const data = await zoraPost(apiKey, "/createUploadJWT", {
    creatorAddress: creator,
  });
  const jwt = data.createUploadJwtFromApiKey;
  if (typeof jwt !== "string" || jwt.length === 0) {
    throw new Error("Zora did not return an upload JWT.");
  }
  return jwt;
}

// Upload one file to Zora's IPFS uploader (SDK: ZoraUploader.upload).
async function uploadToIpfs(
  file: File,
  jwt: string,
): Promise<{ cid: string; url: string }> {
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await fetch(IPFS_UPLOADER_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}`, Accept: "*/*" },
    body: form,
  });
  if (res.status === 401) {
    throw new Error("IPFS upload unauthorized — the upload JWT was rejected.");
  }
  if (!res.ok) {
    throw new Error(`IPFS upload failed (HTTP ${res.status}).`);
  }
  const json = (await res.json().catch(() => null)) as {
    cid?: unknown;
  } | null;
  if (!json || typeof json.cid !== "string" || !json.cid) {
    throw new Error("IPFS upload returned no CID.");
  }
  return { cid: json.cid, url: `ipfs://${json.cid}` };
}

// Validate the uploaded metadata the way the SDK does
// (validateMetadataURIContent + validateMetadataJSON): fetch it
// through the gateway and check the JSON shape.
async function validateMetadataUri(uri: string): Promise<void> {
  if (!uri.startsWith("ipfs://")) {
    throw new Error("Metadata URI is not an IPFS URI.");
  }
  const gatewayUrl = METADATA_GATEWAY + uri.slice("ipfs://".length);
  let res: Response;
  try {
    res = await fetch(gatewayUrl);
  } catch (e) {
    throw new Error(
      `Metadata fetch failed: ${e instanceof Error ? e.message : String(e)}.`,
    );
  }
  if (!res.ok) {
    throw new Error(`Metadata fetch failed (HTTP ${res.status}).`);
  }
  const json = (await res.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!json || typeof json.name !== "string" || typeof json.description !== "string") {
    throw new Error("Metadata JSON is missing its name or description.");
  }
  if (typeof json.image !== "string" || !/^(\w+:|ipfs:)/.test(json.image)) {
    throw new Error("Metadata JSON is missing a valid image URI.");
  }
}

// ---------------------------------------------------------------------------
// Prices + tick calibration
// ---------------------------------------------------------------------------

async function fetchZoraUsd(): Promise<number> {
  // Same source the proven CLI pipeline uses: Dexscreener ZORA/USDC.
  const res = await fetch(
    "https://api.dexscreener.com/latest/dex/tokens/0x1111111111166b7fe7bd91427724b487980afc69",
  );
  if (!res.ok) throw new Error("Could not read the live ZORA price.");
  const json = (await res.json()) as {
    pairs?: Array<{
      chainId?: string;
      dexId?: string;
      quoteToken?: { symbol?: string };
      priceUsd?: string;
    }>;
  };
  const pair = (json.pairs ?? []).find(
    (p) => p.chainId === "base" && p.quoteToken?.symbol === "USDC",
  );
  const price = pair?.priceUsd ? parseFloat(pair.priceUsd) : NaN;
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Could not read the live ZORA price.");
  }
  return price;
}

// Implied starting market cap from the template's first discovery
// tick, at the live pool-currency USD price. The formula is the
// proven pipeline's, and it is the SAME for every pool currency:
//
//   poolCurrencyPerCoin = 1.0001^tickLower[0]
//   impliedMcap = poolCurrencyPerCoin × poolCurrencyUsd × 1e9
//
// Verified two ways (see the WETH calibration notes in the route
// report): the PXLT receipt replays exactly — tickLower[0] =
// -104400, ZORA $0.003446 → $100.81, matching the receipt to the
// cent. And a live dry ETH template (no broadcast) returns
// tickLower[0] = -233900 at ETH $1,442.64 → $100.35, inside the
// LOW band; the tick offset vs ZORA (-233900 vs -104400) is
// exactly ln(ETH-USD / ZORA-USD) / ln(1.0001), i.e. the API's
// ticks already encode the pool currency's value, so no
// token-ordering flip applies. (An ordering flip was considered
// and rejected: for the live ETH template the coin sorts BELOW
// WETH, and the flipped formula gives $2.07e22 — absurd — while
// the universal formula lands at $100.35.) The LOW-band check
// remains the guard.
function impliedMarketCapUsd(
  tickLower0: number,
  poolCurrencyUsd: number,
): number {
  return Math.pow(1.0001, tickLower0) * poolCurrencyUsd * 1e9;
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

function bad(error: string, status = 400) {
  return NextResponse.json({ error }, { status });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    launchId?: unknown;
    creator?: unknown;
  } | null;
  const launchId = typeof body?.launchId === "number" ? body.launchId : NaN;
  const creator =
    typeof body?.creator === "string" ? body.creator.trim() : "";
  if (!Number.isFinite(launchId)) {
    return bad("Pass the launch id to build a template for.");
  }
  if (!ADDRESS_RE.test(creator)) {
    return bad("Pass the creator wallet address that will sign the deploy.");
  }

  await ensureLaunchesLoaded();
  const launch = getLaunch(launchId);
  if (!launch) return bad("Launch not found.", 404);
  if (launch.creatorWallet.toLowerCase() !== creator.toLowerCase()) {
    return bad(
      "That launch names a different creator wallet than the connected wallet — the deploy signs as the creator.",
      403,
    );
  }

  // Backing currency: ZORA ships first; WETH is verified by the
  // same route with the re-derived tick formula; CC is later.
  const backing = launch.backingCurrency;
  if (backing === "CC_8BITKID") {
    return bad(
      "$8bitkid CC backing isn't live for user-signed deploys yet — pick ZORA or WETH for now.",
    );
  }
  const pool = POOL_CURRENCIES[backing];
  const currency = backing === "ZORA" ? "ZORA" : "ETH";

  const apiKey = getApiKey();
  if (!apiKey) {
    return NextResponse.json(
      {
        error:
          "The deploy service isn't configured yet — the server is missing its Zora API key. Add ZORA_API_KEY to the project environment and try again.",
      },
      { status: 503 },
    );
  }

  // The launch's stored art, decoded back to bytes (plan TODO 6):
  // the form stores a data: URL, the SDK uploader takes a File.
  if (!launch.imageDataUrl) {
    return bad("This launch has no art — add an image and try again.");
  }
  const imgMatch = launch.imageDataUrl.match(
    /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/,
  );
  if (!imgMatch) {
    return bad("This launch's stored art is not a readable image.");
  }
  const [, mimeType, dataBase64] = imgMatch;
  // The Zora uploader accepts PNG, JPEG, JPG, GIF, SVG only —
  // the Launch form also accepts WEBP, which the uploader rejects.
  if (
    !["image/png", "image/jpeg", "image/jpg", "image/gif", "image/svg+xml"].includes(
      mimeType,
    )
  ) {
    return bad(
      "Coin art must be a PNG, JPEG, GIF or SVG for the deploy upload — rebuild this pack with one of those and try again.",
    );
  }
  let imageBytes: Buffer;
  try {
    imageBytes = Buffer.from(dataBase64, "base64");
  } catch {
    return bad("This launch's stored art is not valid base64.");
  }
  if (imageBytes.length === 0 || imageBytes.length > 10_000_000) {
    return bad("This launch's stored art is empty or too large.");
  }

  const referrer =
    ADDRESS_RE.test(launch.referrerWallet) &&
    launch.referrerWallet.toLowerCase() !== ZERO_ADDRESS
      ? launch.referrerWallet
      : DEFAULT_PLATFORM_REFERRER;
  // Fee recipient — plan TODO 4 is still open (Neal's call). Until
  // he picks a separate platform wallet, the fee goes to the
  // platform referrer wallet, matching the launch pack.
  const feeRecipient = referrer;
  const firstBuyUsd =
    typeof launch.firstBuyUsd === "number" && launch.firstBuyUsd > 0
      ? launch.firstBuyUsd
      : FIRST_BUY_USD;

  try {
    // 1. Upload image + metadata to IPFS via Zora's uploader.
    const jwt = await getUploadJwt(apiKey, creator);
    const imageFile = new File([imageBytes], "image", { type: mimeType });
    const imageUpload = await uploadToIpfs(imageFile, jwt);
    const metadata = {
      name: launch.name,
      symbol: launch.ticker.toUpperCase(),
      description: launch.description,
      image: imageUpload.url,
    };
    const metadataFile = new File([JSON.stringify(metadata)], "metadata.json", {
      type: "application/json",
    });
    let metadataUpload: { cid: string; url: string };
    try {
      metadataUpload = await uploadToIpfs(metadataFile, jwt);
    } catch (e) {
      // The JWT lasts an hour; a 401 here means it went stale
      // mid-flow — mint a fresh one once and retry.
      if (e instanceof Error && e.message.includes("unauthorized")) {
        const freshJwt = await getUploadJwt(apiKey, creator);
        metadataUpload = await uploadToIpfs(metadataFile, freshJwt);
      } else {
        throw e;
      }
    }
    const metadataUri = metadataUpload.url;
    await validateMetadataUri(metadataUri);

    // 2. The deploy template from the Zora API (SDK: createCoinCall).
    const created = await zoraPost(apiKey, "/create/content", {
      currency,
      chainId: CHAIN_ID,
      metadata: { type: "RAW_URI", uri: metadataUri },
      creator,
      name: launch.name,
      symbol: launch.ticker.toUpperCase(),
      platformReferrer: referrer,
      enableSmartWalletRouting: false,
    });
    const calls = created.calls as
      | Array<{ to?: unknown; data?: unknown; value?: unknown }>
      | undefined;
    const predictedCoinAddress =
      typeof created.predictedCoinAddress === "string"
        ? created.predictedCoinAddress
        : "";
    if (!Array.isArray(calls) || calls.length !== 1) {
      throw new Error(
        `Zora returned ${Array.isArray(calls) ? calls.length : "no"} template calls — expected exactly one.`,
      );
    }
    const call = calls[0];
    const to = typeof call.to === "string" ? call.to : "";
    const data = typeof call.data === "string" ? call.data : "";
    const valueRaw = call.value;
    const valueIsZero =
      valueRaw === 0 ||
      valueRaw === "0" ||
      valueRaw === "0x0" ||
      valueRaw === "0x00";
    if (!ADDRESS_RE.test(to) || to.toLowerCase() !== COIN_FACTORY.toLowerCase()) {
      throw new Error(`Template targets ${to || "(no address)"}, not the CoinFactory.`);
    }
    if (!valueIsZero) {
      throw new Error(`Template carries value ${String(valueRaw)} — the factory deploy takes value 0.`);
    }
    if (!ADDRESS_RE.test(predictedCoinAddress)) {
      throw new Error("Zora returned no valid predicted coin address.");
    }

    // 3. Decode + verify the template (CLI pipeline step 3).
    const decoded = decodeDeployCalldata(data);
    if (decoded.payoutRecipient.toLowerCase() !== creator.toLowerCase()) {
      throw new Error(
        `Template pays the creator cut to ${decoded.payoutRecipient}, not the creator ${creator}.`,
      );
    }
    if (decoded.uri !== metadataUri) {
      throw new Error("Template metadata URI does not match the uploaded metadata.");
    }
    if (decoded.name !== launch.name || decoded.symbol !== launch.ticker.toUpperCase()) {
      throw new Error("Template name/symbol do not match the launch.");
    }
    if (decoded.platformReferrer.toLowerCase() !== referrer.toLowerCase()) {
      throw new Error(
        `Template sets platform referrer ${decoded.platformReferrer}, not the pack's ${referrer}.`,
      );
    }
    const pc = decodePoolConfig(decoded.poolConfig);
    if (pc.version !== 4) {
      throw new Error(`Template poolConfig version is ${pc.version}, not 4.`);
    }
    // The poolConfig currency is the pool currency address — except
    // for ETH-backed coins, where the API uses the zero address to
    // mean native ETH (verified on a live dry ETH template).
    const expectedCurrency =
      backing === "WETH" ? ZERO_ADDRESS : pool.address;
    if (pc.currency.toLowerCase() !== expectedCurrency.toLowerCase()) {
      throw new Error(
        `Template pool currency is ${pc.currency}, not the chosen ${pool.symbol} ${expectedCurrency}.`,
      );
    }
    if (!pc.tickLower.length || !pc.tickUpper.length) {
      throw new Error("Template poolConfig has no discovery ticks.");
    }

    // Factory prediction check: coinAddress(creator, name, symbol,
    // poolConfig, platformReferrer, salt) must equal the template's
    // predicted address.
    const callData = encodeCoinAddressCall({
      creator,
      name: launch.name,
      symbol: launch.ticker.toUpperCase(),
      poolConfig: decoded.poolConfig,
      platformReferrer: referrer,
      salt: decoded.coinSalt,
    });
    const predicted = (await rpcCall("eth_call", [
      { to: COIN_FACTORY, data: callData },
      "latest",
    ])) as string;
    if (typeof predicted !== "string" || predicted.length < 42) {
      throw new Error("Factory coinAddress() returned no address.");
    }
    const predictedViaFactory = "0x" + predicted.slice(-40);
    if (
      predictedViaFactory.toLowerCase() !== predictedCoinAddress.toLowerCase()
    ) {
      throw new Error(
        `Factory prediction ${predictedViaFactory} does not match the template prediction ${predictedCoinAddress}.`,
      );
    }

    // Tick calibration: implied mcap in the LOW band at the live
    // pool-currency USD price.
    const poolCurrencyUsd =
      backing === "ZORA" ? await fetchZoraUsd() : await fetchEthUsd();
    const implied = impliedMarketCapUsd(pc.tickLower[0], poolCurrencyUsd);
    if (
      !Number.isFinite(implied) ||
      implied < LOW_MCAP_BAND_USD[0] ||
      implied > LOW_MCAP_BAND_USD[1]
    ) {
      throw new Error(
        `Implied starting market cap $${Number.isFinite(implied) ? implied.toFixed(2) : "NaN"} is outside the $${LOW_MCAP_BAND_USD[0]}–$${LOW_MCAP_BAND_USD[1]} LOW band — refusing to hand out this template.`,
      );
    }

    return NextResponse.json({
      launchId: launch.id,
      to: COIN_FACTORY,
      data,
      value: "0",
      predictedCoinAddress,
      metadataUri,
      creator,
      payoutRecipient: decoded.payoutRecipient,
      platformReferrer: referrer,
      poolCurrency: { symbol: pool.symbol, address: pool.address },
      impliedMarketCapUsd: implied,
      startingMarketCap: "LOW",
      feeUsd: LAUNCH_FEE_USD,
      feeRecipient,
      firstBuyUsd,
    });
  } catch (e) {
    // Never leak the API key or upstream internals — a plain
    // message is all the client (and the log) gets.
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[deploy-template] failed:", msg);
    return NextResponse.json(
      { error: `Could not build the deploy template: ${msg}` },
      { status: 502 },
    );
  }
}
