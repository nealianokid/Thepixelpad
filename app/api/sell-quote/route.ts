// POST /api/sell-quote { address, amountInWei, sender, tokenOut }
// — a sell quote from Zora's POST /quote with the legs swapped
// (tokenIn = the coin, tokenOut = eth or the pool currency) and
// Pixelpad as trade referrer. Returns the executable router
// calldata, the structured Permit2 permit, and the slot0 quote
// guard. The visitor's own wallet signs and sends it from the
// browser; nothing is broadcast here.
//
// Proven live Fri 2026-12-11: /quote returns executable calldata
// for ERC20 tokenIn for ZORA-paired (PAD), WETH-paired (BAGS)
// and CC-paired (DISCO) coins, for both ETH and pool-currency
// outputs. Two quoter quirks, handled here: it needs LOWERCASE
// addresses (a checksummed ZORA address fails it), and it is
// transiently flaky (a 500/UNKNOWN error that succeeds on retry)
// — one retry before giving up.

import { NextResponse } from "next/server";
import {
  CHAIN_ID,
  SELL_GUARD_THRESHOLD,
  SELL_MAX_USD,
  SELL_MIN_USD,
  SELL_SLIPPAGE,
  TRADE_REFERRER,
  UA,
  WETH_ADDRESS,
  ZORA_API,
  readSlot0Price,
  rpcCall,
  type PoolKey,
  type SellGuard,
  type SellPermit,
  type SellQuote,
  type SellTokenOut,
} from "@/lib/sell";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const GT_API = "https://api.geckoterminal.com/api/v2";

interface ZoraCoinNode {
  name?: string;
  symbol?: string;
  tokenPrice?: { priceInUsdc?: string } | null;
  poolCurrencyToken?: { symbol?: string; name?: string } | null;
  uniswapV4PoolKey?: {
    token0Address?: string;
    token1Address?: string;
    fee?: number;
    tickSpacing?: number;
    hookAddress?: string;
  } | null;
}

interface ZoraQuoteResponse {
  success?: boolean | string;
  error?: string;
  errorType?: string;
  call?: { data?: string; value?: string; target?: string };
  quote?: { amountOut?: string; slippage?: number };
  permits?: Array<{ permit?: SellPermit }>;
}

function numOrNull(v: string | number | null | undefined): number | null {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function rawToTokens(raw: string): number {
  try {
    return Number(BigInt(raw)) / 1e18;
  } catch {
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n / 1e18 : 0;
  }
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchEthUsd(): Promise<number | null> {
  try {
    const d = (await fetchJson(
      "https://api.coinbase.com/v2/prices/ETH-USD/spot",
      10_000,
    )) as { data?: { amount?: string } };
    const p = numOrNull(d.data?.amount);
    if (p !== null && p > 0) return p;
  } catch {
    // Fall through to GeckoTerminal.
  }
  try {
    const g = (await fetchJson(
      `${GT_API}/networks/base/tokens/${WETH_ADDRESS}`,
      12_000,
    )) as { data?: { attributes?: { price_usd?: string | number | null } } };
    const p = numOrNull(g.data?.attributes?.price_usd);
    if (p !== null && p > 0) return p;
  } catch {
    // Both price sources failed.
  }
  return null;
}

// USD price for a pool currency, for the guard's conversion to
// ETH. WETH is ETH 1:1. Everything else goes through /coin, then
// GeckoTerminal as a fallback. null when unpriceable (the guard
// then reports "unknown" instead of blocking on a guess).
async function fetchPoolCurrencyUsd(
  poolAddress: string,
  ethUsd: number | null,
): Promise<number | null> {
  if (poolAddress.toLowerCase() === WETH_ADDRESS.toLowerCase()) {
    return ethUsd;
  }
  try {
    const data = (await fetchJson(
      `${ZORA_API}/coin?address=${poolAddress}&chainId=${CHAIN_ID}`,
      12_000,
    )) as { zora20Token?: ZoraCoinNode };
    const p = numOrNull(data.zora20Token?.tokenPrice?.priceInUsdc);
    if (p !== null && p > 0) return p;
  } catch {
    // Fall through to GeckoTerminal.
  }
  try {
    const g = (await fetchJson(
      `${GT_API}/networks/base/tokens/${poolAddress}`,
      12_000,
    )) as { data?: { attributes?: { price_usd?: string | number | null } } };
    const p = numOrNull(g.data?.attributes?.price_usd);
    if (p !== null && p > 0) return p;
  } catch {
    // Unpriceable.
  }
  return null;
}

async function zoraQuote(body: Record<string, unknown>): Promise<ZoraQuoteResponse> {
  const res = await fetch(`${ZORA_API}/quote`, {
    method: "POST",
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await res.json().catch(() => null)) as ZoraQuoteResponse | null;
  if (!data) throw new Error(`Zora's quote endpoint answered HTTP ${res.status}.`);
  return data;
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    address?: unknown;
    amountInWei?: unknown;
    sender?: unknown;
    tokenOut?: unknown;
  } | null;
  const address = typeof body?.address === "string" ? body.address : "";
  const sender = typeof body?.sender === "string" ? body.sender : "";
  const amountInWei =
    typeof body?.amountInWei === "string" ? body.amountInWei : "";
  const tokenOut = body?.tokenOut === "pool" ? "pool" : "eth";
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
  let amountIn: bigint;
  try {
    amountIn = BigInt(amountInWei);
  } catch {
    return NextResponse.json(
      { error: "Sell amount must be a whole-token wei integer." },
      { status: 400 },
    );
  }
  if (amountIn <= 0n) {
    return NextResponse.json(
      { error: "Sell amount must be greater than zero." },
      { status: 400 },
    );
  }
  const coin = address.toLowerCase();
  const amountInTokens = Number(amountIn) / 1e18;

  // 1. The coin: live price (USD band), symbol, pool key.
  let node: ZoraCoinNode;
  try {
    const data = (await fetchJson(
      `${ZORA_API}/coin?address=${coin}&chainId=${CHAIN_ID}`,
      12_000,
    )) as { zora20Token?: ZoraCoinNode };
    if (!data.zora20Token) throw new Error("Coin not found.");
    node = data.zora20Token;
  } catch (e) {
    return NextResponse.json(
      {
        error:
          e instanceof Error && e.message === "Coin not found."
            ? "Zora doesn't know this coin — it may not exist on Base."
            : "Couldn't read this coin from Zora right now — try again in a moment.",
      },
      { status: 502 },
    );
  }
  const priceUsd = numOrNull(node.tokenPrice?.priceInUsdc);
  if (priceUsd === null || priceUsd <= 0) {
    return NextResponse.json(
      { error: "Couldn't price this coin right now — try again in a moment." },
      { status: 400 },
    );
  }
  const usdValue = amountInTokens * priceUsd;
  if (usdValue < SELL_MIN_USD) {
    return NextResponse.json(
      { error: `That sell is worth ${usdValue.toFixed(4)} — site sells start at $${SELL_MIN_USD.toFixed(2)}.` },
      { status: 400 },
    );
  }
  if (usdValue > SELL_MAX_USD) {
    return NextResponse.json(
      { error: `That sell is worth about $${Math.round(usdValue)} — site sells are capped at $${SELL_MAX_USD.toLocaleString()}. Use Zora for bigger sells.` },
      { status: 400 },
    );
  }
  const pk = node.uniswapV4PoolKey;
  const poolKey: PoolKey | null =
    pk &&
    typeof pk.token0Address === "string" &&
    typeof pk.token1Address === "string" &&
    typeof pk.fee === "number"
      ? {
          token0Address: pk.token0Address,
          token1Address: pk.token1Address,
          fee: pk.fee,
          tickSpacing: typeof pk.tickSpacing === "number" ? pk.tickSpacing : 0,
          hookAddress: typeof pk.hookAddress === "string" ? pk.hookAddress : "",
        }
      : null;
  // The pool currency is the pool's other token.
  const poolCurrencyAddress = poolKey
    ? (poolKey.token0Address.toLowerCase() === coin
        ? poolKey.token1Address
        : poolKey.token0Address
      ).toLowerCase()
    : null;
  const poolCurrencySymbol =
    node.poolCurrencyToken?.symbol ?? node.poolCurrencyToken?.name ?? "pool token";
  if (tokenOut === "pool" && !poolCurrencyAddress) {
    return NextResponse.json(
      { error: "Couldn't determine this coin's pool currency — sell to ETH instead." },
      { status: 400 },
    );
  }

  // 2. The quote — legs swapped, everything lowercased (the
  // quoter fails on checksummed addresses), one retry on its
  // transient 500/UNKNOWN failures.
  const quoteBody: Record<string, unknown> = {
    tokenIn: { type: "erc20", address: coin },
    tokenOut:
      tokenOut === "eth"
        ? { type: "eth" }
        : { type: "erc20", address: poolCurrencyAddress },
    amountIn: amountIn.toString(),
    sender: sender.toLowerCase(),
    recipient: sender.toLowerCase(),
    referrer: TRADE_REFERRER,
    chainId: CHAIN_ID,
    slippage: SELL_SLIPPAGE,
  };
  let data: ZoraQuoteResponse;
  try {
    data = await zoraQuote(quoteBody);
    const ok = data.success === true || data.success === "true";
    if (!ok || !data.call?.data || !data.call?.target) {
      // One retry — the quoter is transiently flaky.
      await new Promise((r) => setTimeout(r, 1500));
      data = await zoraQuote(quoteBody);
    }
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 502 },
    );
  }
  const ok = data.success === true || data.success === "true";
  if (!ok || !data.call?.data || !data.call?.target) {
    return NextResponse.json(
      {
        error:
          data.error ??
          (data.errorType === "LIQUIDITY"
            ? "Not enough liquidity to quote this sell right now."
            : "Zora couldn't quote this sell right now."),
      },
      { status: 502 },
    );
  }
  const permitRaw = data.permits?.[0]?.permit;
  if (!permitRaw?.details) {
    return NextResponse.json(
      { error: "Zora quoted the swap but returned no permit — can't sell without it." },
      { status: 502 },
    );
  }
  const permit: SellPermit = {
    details: {
      token: permitRaw.details.token,
      amount: String(permitRaw.details.amount),
      expiration: Number(permitRaw.details.expiration),
      nonce: Number(permitRaw.details.nonce),
    },
    spender: permitRaw.spender,
    sigDeadline: Number(permitRaw.sigDeadline),
  };
  const expectedOut = rawToTokens(data.quote?.amountOut ?? "0");
  const slippage =
    typeof data.quote?.slippage === "number" ? data.quote.slippage : SELL_SLIPPAGE;
  const outputSymbol = tokenOut === "eth" ? "ETH" : poolCurrencySymbol;

  // 3. The quote guard — slot0-implied value vs the quote.
  // A quote below 80% of implied blocks the sell; a guard that
  // can't be computed reports "unknown" and never blocks on a
  // guess.
  let guard: SellGuard = {
    status: "unknown",
    ratio: null,
    impliedOut: null,
    quoteOut: expectedOut,
    outputSymbol,
    reason: poolKey
      ? "Couldn't read the pool price to verify this quote."
      : "No pool key for this coin, so the quote couldn't be verified against the pool price.",
  };
  if (poolKey && poolCurrencyAddress) {
    try {
      const slot0 = await readSlot0Price(poolKey, coin, async (to, dataHex) => {
        const r = await rpcCall("eth_call", [{ to, data: dataHex }, "latest"]);
        return typeof r === "string" ? r : null;
      });
      if (slot0) {
        const impliedPool = amountInTokens * slot0.pricePoolPerCoin;
        let impliedOut: number | null = null;
        if (tokenOut === "pool") {
          impliedOut = impliedPool;
        } else {
          const ethUsd = await fetchEthUsd();
          const poolUsd = await fetchPoolCurrencyUsd(poolCurrencyAddress, ethUsd);
          if (ethUsd !== null && poolUsd !== null && poolUsd > 0) {
            impliedOut = (impliedPool * poolUsd) / ethUsd;
          }
        }
        if (impliedOut !== null && impliedOut > 0) {
          const ratio = expectedOut / impliedOut;
          guard = {
            status: ratio >= SELL_GUARD_THRESHOLD ? "ok" : "blocked",
            ratio,
            impliedOut,
            quoteOut: expectedOut,
            outputSymbol,
            reason:
              ratio >= SELL_GUARD_THRESHOLD
                ? null
                : `Quote is ${Math.round(ratio * 100)}% of the pool-implied value — below the ${Math.round(SELL_GUARD_THRESHOLD * 100)}% guard.`,
          };
        }
      }
    } catch {
      // Guard reads are best-effort; a failed read leaves the
      // guard "unknown" and the quote still stands.
    }
  }

  const quote: SellQuote = {
    coin,
    symbol: node.symbol ?? "???",
    amountInWei: amountIn.toString(),
    amountInTokens,
    tokenOut: tokenOut as SellTokenOut,
    poolCurrency: {
      address: poolCurrencyAddress ?? "",
      symbol: poolCurrencySymbol,
    },
    expectedOut,
    minOut: expectedOut * (1 - slippage),
    expectedOutWei: data.quote?.amountOut ?? "0",
    slippage,
    callTarget: data.call.target,
    callData: data.call.data,
    callValueWei: data.call.value ?? "0",
    permit,
    usdValue,
    guard,
  };
  return NextResponse.json(quote);
}
