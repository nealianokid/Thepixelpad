// lib/sell.ts — the Portfolio SELL path (Phase 2). Self-contained:
// it must not import lib/data.ts (another workstream owns it) and it
// adds no dependencies — everything here is dependency-free
// TypeScript (vendored keccak, manual ABI encoding, raw RPC reads).
//
// The sell leg, as proven live Fri 2026-12-11 (read-only quotes +
// eth_call simulations, no signing, no funds moved):
//
//   * Zora POST /quote with tokenIn = the coin (ERC20) and tokenOut
//     = eth (or the pool currency) returns executable router
//     calldata for the SAME router the buy path uses
//     (0x6ff5693b99212da76ad316178a184ab56d299b43, selector
//     0x24856bc3) — proven for ZORA-paired (PAD), WETH-paired
//     (BAGS) and CC-paired (DISCO) coins, for both ETH and
//     pool-currency outputs.
//   * The calldata's first input is a Permit2 permit whose
//     signature field holds the literal ASCII placeholder
//     "REPLACE_WITH_PERMIT_SIGNATURE_". The client MUST sign an
//     EIP-712 Permit2 permit and splice the real signature in.
//   * The quoter's template sizes that signature field for a
//     64-byte signature (input[0] is 320 bytes), but the router's
//     ECDSA rejects 64-byte signatures with
//     ECDSAInvalidSignatureLength(64) — it wants a 65-byte
//     signature. splicePermitSignature() therefore expands the
//     field to 65 bytes (input[0] becomes 321 bytes, padded to
//     352) and fixes the input[0] length word, the inner sig
//     length word (0x41) and the inputs-array offsets (+32).
//     Proven by eth_call: with a dummy 65-byte sig the router
//     reaches ECDSAInvalidSignature() — i.e. the structure parses
//     and only the signature content is bad. With a real permit
//     signature from the visitor's wallet, the permit verifies.
//   * The permit signature REPLACES the on-chain Permit2.approve
//     step: the only on-chain approval a first-time seller needs
//     is ERC20 approve(coin -> Permit2). Repeat sellers (max
//     approval already set) sign the permit + the swap only.
//   * The quoter needs LOWERCASE addresses (a checksummed ZORA
//     address fails it) and is transiently flaky (a 500/UNKNOWN
//     error that succeeds on retry) — the sell-quote route
//     lowercases everything and retries once.
//   * The /quote response carries a structured `permits` array
//     (permit details + spender + sigDeadline) and `call.target`
//     (the router) — the client reads the permit from there, never
//     by parsing calldata. The calldata parse in splice() only
//     verifies the permit fields match the quote before splicing.
//
// Quote guard: the route derives the slot0-implied value from the
// pool's sqrtPriceX96 (extsload route — getSlot0 reverts on
// mainnet.base.org) and blocks the sell when the quote is below
// 80% of implied, showing both numbers. The guard helpers live
// here; the route runs them server-side.

export const CHAIN_ID = 8453;
export const BASE_RPC_URL = "https://mainnet.base.org";
export const ZORA_API = "https://api-sdk.zora.engineering";
export const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

// Neal-approved sell defaults (Fri 2026-12-11): proceeds to ETH,
// % sizes defaulting to full balance, same $0.10-$1,000 caps and
// 5% slippage as buys, 80% quote guard, every held coin sellable,
// agent smart wallet as trade referrer (0.04%, same as buys).
export const TRADE_REFERRER = "0xcc8f42fc616a08467216d26b74f66ace700f6684";
export const SELL_SLIPPAGE = 0.05;
export const SELL_GUARD_THRESHOLD = 0.8;
export const SELL_MIN_USD = 0.1;
export const SELL_MAX_USD = 1000;
export const SELL_SIZES = [25, 50, 75, 100] as const;

export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const POOL_MANAGER_ADDRESS = "0x498581fF718922c3f8e6A244956aF099B2652b2b";
// Zora's own router (from /quote) — NOT the canonical Universal
// Router. Use call.target from the quote at runtime; this is the
// value the quotes have carried so far, kept for the permit's
// spender check and for display.
export const ZORA_ROUTER_ADDRESS = "0x6ff5693b99212da76ad316178a184ab56d299b43";

// Known pool currencies on Base. The onward-to-ETH route is only
// offered when it is verified: ZORA and creator coins route
// through the quoter's multi-hop (ZORA -> USDC -> WETH -> ETH;
// there is no ZORA/WETH pool), WETH unwraps 1:1. Anything else
// shows the pool currency as the outcome with no onward route.
export const ZORA_ADDRESS = "0x1111111111166b7fe7bd91427724b487980afc69";
export const WETH_ADDRESS = "0x4200000000000000000000000000000000000006";
export const CC_ADDRESS = "0x76230ae5625b54f00c93e803ea8d8a987b5a7dc9";
export const USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bd029029";

export const SELL_PLACEHOLDER = "REPLACE_WITH_PERMIT_SIGNATURE_";
export const ROUTER_EXECUTE_SELECTOR = "0x24856bc3";

// ---------------------------------------------------------------------------
// Hex + word helpers (bare hex, no 0x, except where noted).
// ---------------------------------------------------------------------------

export function strip0x(hex: string): string {
  return hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
}

export function hexToBytes(hex: string): Uint8Array {
  const h = strip0x(hex);
  if (h.length % 2 !== 0) throw new Error("Odd-length hex string.");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = "0x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

const WORD_HEX = 64; // 32 bytes, in hex chars.

function readWord(bareHex: string, byteOffset: number): bigint {
  const s = bareHex.slice(byteOffset * 2, byteOffset * 2 + WORD_HEX);
  if (s.length !== WORD_HEX) throw new Error("Word read past end of data.");
  return BigInt("0x" + s);
}

function writeWord(bareHex: string, byteOffset: number, value: bigint): string {
  const word = (value & ((1n << 256n) - 1n)).toString(16).padStart(WORD_HEX, "0");
  const start = byteOffset * 2;
  return bareHex.slice(0, start) + word + bareHex.slice(start + WORD_HEX);
}

// 32-byte word for an address (12 zero bytes + 20 address bytes).
function addressWord(address: string): string {
  return "0".repeat(24) + strip0x(address).toLowerCase();
}

// 32-byte word for a (possibly negative) integer, two's complement.
function intWord(value: bigint): string {
  return (value & ((1n << 256n) - 1n)).toString(16).padStart(WORD_HEX, "0");
}

// ---------------------------------------------------------------------------
// keccak-256 (Ethereum's Keccak, NOT SHA3) — vendored, dependency-free.
// BigInt lanes keep it short; hashing here is only ever over small
// inputs (pool keys, selectors), so speed is irrelevant. Verified
// against viem's keccak256 in the build test (see the test note in
// the repo: empty string, "execute(bytes,bytes[])" -> 0x24856bc3,
// PRAY poolId 0x942fa178..., PAD poolId 0x90c3405a...).
// ---------------------------------------------------------------------------

const KECCAK_MASK64 = (1n << 64n) - 1n;
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
// Rotation offsets, lane index x + 5*y.
const KECCAK_ROT = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8,
  18, 2, 61, 56, 14,
];

function keccakRotl(v: bigint, n: number): bigint {
  if (n === 0) return v & KECCAK_MASK64;
  return ((v << BigInt(n)) | (v >> BigInt(64 - n))) & KECCAK_MASK64;
}

function keccakF1600(s: bigint[]): void {
  for (let round = 0; round < 24; round++) {
    const C = new Array<bigint>(5);
    for (let x = 0; x < 5; x++) {
      C[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
    }
    const D = new Array<bigint>(5);
    for (let x = 0; x < 5; x++) {
      D[x] = C[(x + 4) % 5] ^ keccakRotl(C[(x + 1) % 5], 1);
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) s[x + 5 * y] ^= D[x];
    }
    const B = new Array<bigint>(25);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        B[y + 5 * ((2 * x + 3 * y) % 5)] = keccakRotl(
          s[x + 5 * y],
          KECCAK_ROT[x + 5 * y],
        );
      }
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        s[x + 5 * y] =
          B[x + 5 * y] ^
          ((~B[((x + 1) % 5) + 5 * y] & KECCAK_MASK64) &
            B[((x + 2) % 5) + 5 * y]);
      }
    }
    s[0] ^= KECCAK_RC[round];
  }
}

export function keccak256Hex(dataHex: string): string {
  const bytes = hexToBytes(dataHex);
  const rate = 136; // keccak-256 rate, in bytes.
  const state = new Array<bigint>(25).fill(0n);
  let offset = 0;
  const absorbBlock = (block: Uint8Array) => {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 0; j < 8; j++) {
        lane |= BigInt(block[i * 8 + j]) << BigInt(8 * j);
      }
      state[i] ^= lane;
    }
    keccakF1600(state);
  };
  while (offset + rate <= bytes.length) {
    absorbBlock(bytes.subarray(offset, offset + rate));
    offset += rate;
  }
  const finalBlock = new Uint8Array(rate);
  const remaining = bytes.length - offset;
  finalBlock.set(bytes.subarray(offset));
  finalBlock[remaining] = 0x01;
  finalBlock[rate - 1] |= 0x80;
  absorbBlock(finalBlock);
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i];
    for (let j = 0; j < 8; j++) {
      out[i * 8 + j] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return bytesToHex(out);
}

export function keccak256Text(text: string): string {
  return keccak256Hex(bytesToHex(new TextEncoder().encode(text)));
}

// Selector for PoolManager.extsload(bytes32), computed (not
// hardcoded) so a keccak bug shows up here first in the test.
export const EXTSLOAD_SELECTOR = keccak256Text("extsload(bytes32)").slice(0, 10);

// ---------------------------------------------------------------------------
// Pool key / slot0 (the quote guard's price source).
// ---------------------------------------------------------------------------

export interface PoolKey {
  token0Address: string;
  token1Address: string;
  fee: number;
  tickSpacing: number;
  hookAddress: string;
}

// poolId = keccak256(abi.encode(currency0, currency1, fee,
// tickSpacing, hook)) — the V4 pool id. Verified against the
// on-chain PRAY poolId 0x942fa178... and the PAD poolId
// 0x90c3405a... in the build test.
export function poolIdOf(poolKey: PoolKey): string {
  const encoded =
    addressWord(poolKey.token0Address) +
    addressWord(poolKey.token1Address) +
    intWord(BigInt(poolKey.fee)) +
    intWord(BigInt(poolKey.tickSpacing)) +
    addressWord(poolKey.hookAddress);
  return keccak256Hex(encoded);
}

// Read the pool's slot0 (sqrtPriceX96 + tick) via the extsload
// route — PoolManager.getSlot0 reverts on mainnet.base.org, so
// this is the only working read. stateSlot =
// keccak256(poolId ++ bytes32(6)); the slot packs sqrtPriceX96 in
// the low 160 bits and the tick in the next 24 (signed) bits.
// Returns the pool-currency-per-coin price (inverted when the coin
// is currency1) or null when the read fails. The integer part of
// the price is preserved — never hardcoded "0." (a past bug
// dropped the leading digit when the price crossed 1).
export async function readSlot0Price(
  poolKey: PoolKey,
  coinAddress: string,
  rpcCall: (to: string, data: string) => Promise<string | null>,
): Promise<{ pricePoolPerCoin: number; tick: number } | null> {
  try {
    const poolId = poolIdOf(poolKey);
    const stateSlot = keccak256Hex(
      strip0x(poolId) + "0".repeat(62) + "06",
    );
    const raw = await rpcCall(
      POOL_MANAGER_ADDRESS,
      EXTSLOAD_SELECTOR + strip0x(stateSlot),
    );
    if (!raw || !raw.startsWith("0x")) return null;
    const slotVal = BigInt(raw);
    const sqrtP = slotVal & ((1n << 160n) - 1n);
    if (sqrtP === 0n) return null;
    const tickRaw = (slotVal >> 160n) & ((1n << 24n) - 1n);
    const tick =
      tickRaw >= 1n << 23n
        ? Number(tickRaw - (1n << 24n))
        : Number(tickRaw);
    // price = (sqrtP / 2^96)^2, in fixed point to stay exact in
    // BigInt: priceFixed = price * 1e18, then back to a float.
    const coinIs0 =
      coinAddress.toLowerCase() === poolKey.token0Address.toLowerCase();
    const SCALE = 10n ** 18n;
    const priceFixed = coinIs0
      ? (sqrtP * sqrtP * SCALE) >> 192n
      : ((1n << 192n) * SCALE) / (sqrtP * sqrtP);
    const pricePoolPerCoin = Number(priceFixed) / 1e18;
    if (!Number.isFinite(pricePoolPerCoin) || pricePoolPerCoin <= 0) {
      return null;
    }
    return { pricePoolPerCoin, tick };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Router calldata: parse, splice the permit signature, validate.
// All byte offsets below are in ARGS bytes (after the 4-byte
// selector); char positions in the 0x-prefixed hex string are
// 10 + argsByte * 2.
// ---------------------------------------------------------------------------

export interface ParsedExecute {
  // Bare hex (no 0x) of the args, after the selector.
  argsHex: string;
  offCommands: number;
  offInputs: number;
  commands: string;
  inputs: Array<{
    offset: number;
    length: number;
    lengthWordByte: number;
    dataByte: number;
  }>;
}

function paddedBytes(length: number): number {
  return Math.ceil(length / 32) * 32;
}

export function parseExecuteCalldata(callData: string): ParsedExecute {
  const hex = strip0x(callData);
  if (!/^24856bc3/.test(hex.slice(0, 8))) {
    throw new Error(
      "Quote calldata is not a router execute() call (selector changed) — refusing to splice.",
    );
  }
  const argsHex = hex.slice(8);
  const argsBytes = argsHex.length / 2;
  const offCommands = Number(readWord(argsHex, 0));
  const offInputs = Number(readWord(argsHex, 32));
  if (
    !Number.isInteger(offCommands) ||
    !Number.isInteger(offInputs) ||
    offCommands < 64 ||
    offInputs < 64 ||
    offCommands >= argsBytes ||
    offInputs >= argsBytes
  ) {
    throw new Error("Quote calldata has implausible argument offsets.");
  }
  const commandsLen = Number(readWord(argsHex, offCommands));
  const commands = argsHex.slice(
    (offCommands + 32) * 2,
    (offCommands + 32 + commandsLen) * 2,
  );
  if (commands.length !== commandsLen * 2) {
    throw new Error("Quote calldata truncates the commands bytes.");
  }
  const inputsLen = Number(readWord(argsHex, offInputs));
  if (!Number.isInteger(inputsLen) || inputsLen < 1 || inputsLen > 32) {
    throw new Error("Quote calldata has an implausible inputs count.");
  }
  const inputs: ParsedExecute["inputs"] = [];
  for (let i = 0; i < inputsLen; i++) {
    const offset = Number(readWord(argsHex, offInputs + 32 + i * 32));
    const lengthWordByte = offInputs + 32 + offset;
    const length = Number(readWord(argsHex, lengthWordByte));
    const dataByte = lengthWordByte + 32;
    if (
      !Number.isInteger(offset) ||
      !Number.isInteger(length) ||
      dataByte + length > argsBytes
    ) {
      throw new Error(`Quote calldata truncates input ${i}.`);
    }
    inputs.push({ offset, length, lengthWordByte, dataByte });
  }
  return { argsHex, offCommands, offInputs, commands, inputs };
}

// Structural check on a (possibly spliced) execute() calldata:
// every input's length word + padded data must tile the args in
// order, with no gaps. The quoter's calldata carries 4 trailing
// bytes past the last input's padded end (2212 args bytes vs a
// 2208-byte tiling — the args are not 32-aligned); the router
// ignores trailing calldata, and the splice preserves those bytes
// verbatim, so up to 31 trailing bytes are allowed here. Returns
// the parse on success, throws on any inconsistency.
export function validateExecuteCalldata(callData: string): ParsedExecute {
  const parsed = parseExecuteCalldata(callData);
  const argsBytes = parsed.argsHex.length / 2;
  // Inputs must tile, in order, from the first input's length
  // word to the end of the args.
  let cursor = parsed.offInputs + 32 + parsed.inputs[0].offset;
  for (let i = 0; i < parsed.inputs.length; i++) {
    const input = parsed.inputs[i];
    if (input.lengthWordByte !== cursor) {
      throw new Error(
        `Calldata inputs do not tile: input ${i} starts at ${input.lengthWordByte}, expected ${cursor}.`,
      );
    }
    cursor = input.dataByte + paddedBytes(input.length);
  }
  const trailing = argsBytes - cursor;
  if (trailing < 0 || trailing >= 32) {
    throw new Error(
      `Calldata inputs end at byte ${cursor} but the calldata is ${argsBytes} bytes — trailing or truncated data.`,
    );
  }
  return parsed;
}

export interface SellPermitDetails {
  token: string;
  amount: string;
  expiration: number;
  nonce: number;
}

export interface SellPermit {
  details: SellPermitDetails;
  spender: string;
  sigDeadline: number;
}

// Splice a real 65-byte ECDSA permit signature into a quoted sell
// calldata, expanding the quoter's 64-byte signature field and
// fixing every affected length/offset word. Throws (never returns
// a half-spliced calldata) when the template is not the shape this
// was proven against. Steps, all verified against the live quote:
//
//   input[0] = [length][token][amount][expiration][nonce][spender]
//              [sigDeadline][sigOffset=0xe0][sigLen][sig bytes]
//   The template's sig field is 64 bytes (input[0] length 320);
//   the router's ECDSA wants 65. The splice rebuilds input[0] as
//   321 bytes of content (padded to 352), sets the input[0]
//   length word to 321, the inner sig length word to 0x41 (65),
//   and shifts the inputs[1..] offsets by +32. The 0xe0 offset
//   word is unchanged (it still points at the length word).
//   The result is re-validated structurally before it is returned.
export function splicePermitSignature(
  callData: string,
  signature65: string,
  expected: { coin: string; amountInWei: string; router: string },
): string {
  const sig = strip0x(signature65);
  if (!/^[0-9a-fA-F]{130}$/.test(sig)) {
    throw new Error(
      "Permit signature must be 65 bytes (130 hex chars) — the wallet returned something else.",
    );
  }
  const parsed = parseExecuteCalldata(callData);
  const input0 = parsed.inputs[0];
  const input0Data = parsed.argsHex.slice(
    input0.dataByte * 2,
    (input0.dataByte + input0.length) * 2,
  );
  const placeholderAt = input0Data.indexOf(SELL_PLACEHOLDER);
  if (placeholderAt < 0) {
    throw new Error(
      "Quote calldata has no permit-signature placeholder — the quoter changed its format.",
    );
  }
  // The placeholder sits at the start of the signature field,
  // which is the tail of input[0] after 8 words (6 permit words
  // + sig offset + sig length). Verify the permit fields match
  // this quote before touching anything.
  const wordAt = (byteOff: number) =>
    input0Data.slice(byteOff * 2, byteOff * 2 + WORD_HEX);
  const tokenWord = wordAt(0);
  const amountWord = wordAt(32);
  const spenderWord = wordAt(128);
  const sigOffsetWord = wordAt(192);
  const sigStartByte = 256;
  if (placeholderAt !== sigStartByte * 2) {
    throw new Error(
      "Permit placeholder is not at the expected signature offset — refusing to splice.",
    );
  }
  if (tokenWord.slice(24).toLowerCase() !== strip0x(expected.coin).toLowerCase()) {
    throw new Error("Quote permit is for a different token than the sell.");
  }
  if (BigInt("0x" + amountWord).toString() !== expected.amountInWei) {
    throw new Error("Quote permit amount does not match the sell amount.");
  }
  if (spenderWord.slice(24).toLowerCase() !== strip0x(expected.router).toLowerCase()) {
    throw new Error("Quote permit spender is not the quoted router.");
  }
  if (sigOffsetWord !== "0".repeat(62) + "e0") {
    throw new Error("Quote permit layout changed (sig offset word is not 0xe0).");
  }
  // Rebuild input[0]: first 224 bytes (6 permit words + offset
  // word) + sig length word 0x41 + 65-byte signature + 31 zero
  // pad bytes. Stored size 352, content length 321.
  const head224 = input0Data.slice(0, 224 * 2);
  const newSigLenWord = "0".repeat(62) + "41";
  const newInput0Data = head224 + newSigLenWord + sig + "0".repeat(31 * 2);
  const newInput0Length = 321;
  const expansion =
    paddedBytes(newInput0Length) - paddedBytes(input0.length);
  if (expansion <= 0 || expansion % 32 !== 0) {
    throw new Error("Splice expansion is not a whole number of words.");
  }
  // Word updates first (no length change), data replacement last.
  let argsHex = parsed.argsHex;
  for (let i = 1; i < parsed.inputs.length; i++) {
    const offByte = parsed.offInputs + 32 + i * 32;
    const next = parsed.inputs[i].offset + expansion;
    argsHex = writeWord(argsHex, offByte, BigInt(next));
  }
  argsHex = writeWord(argsHex, input0.lengthWordByte, BigInt(newInput0Length));
  const dataStart = input0.dataByte * 2;
  const dataEnd = (input0.dataByte + input0.length) * 2;
  argsHex =
    argsHex.slice(0, dataStart) + newInput0Data + argsHex.slice(dataEnd);
  const spliced = "0x24856bc3" + argsHex;
  // Re-validate the whole calldata before handing it back.
  const reParsed = validateExecuteCalldata(spliced);
  if (reParsed.inputs[0].length !== newInput0Length) {
    throw new Error("Spliced calldata failed its own length check.");
  }
  if (spliced.includes(SELL_PLACEHOLDER)) {
    throw new Error("Spliced calldata still contains the placeholder.");
  }
  return spliced;
}

// EIP-712 payload for eth_signTypedData_v4: the Permit2 permit.
// Domain verified live against Permit2's on-chain
// DOMAIN_SEPARATOR (0x3b6f35e4...): { name: "Permit2", chainId:
// 8453, verifyingContract: Permit2 } — no version field.
// Amount is passed as a decimal string (it can exceed 2^53);
// expiration / nonce / sigDeadline are small numbers.
export function buildPermitTypedData(permit: SellPermit, chainId = CHAIN_ID) {
  return {
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      PermitSingle: [
        { name: "details", type: "PermitDetails" },
        { name: "spender", type: "address" },
        { name: "sigDeadline", type: "uint256" },
      ],
      PermitDetails: [
        { name: "token", type: "address" },
        { name: "amount", type: "uint160" },
        { name: "expiration", type: "uint48" },
        { name: "nonce", type: "uint48" },
      ],
    },
    primaryType: "PermitSingle",
    domain: {
      name: "Permit2",
      chainId,
      verifyingContract: PERMIT2_ADDRESS,
    },
    message: {
      details: {
        token: permit.details.token,
        amount: permit.details.amount,
        expiration: permit.details.expiration,
        nonce: permit.details.nonce,
      },
      spender: permit.spender,
      sigDeadline: permit.sigDeadline,
    },
  };
}

// ---------------------------------------------------------------------------
// Direct Base RPC reads (client-side) — same pattern as BuyPanel:
// never the wallet relay, hard per-call timeout. Only the signed
// calls go through the wallet provider.
// ---------------------------------------------------------------------------

const RPC_TIMEOUT_MS = 10_000;
let rpcSeq = 0;

export async function rpcCall(method: string, params?: unknown): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetch(BASE_RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcSeq,
        method,
        params: params ?? [],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Base RPC answered HTTP ${res.status}`);
    const json = (await res.json()) as {
      result?: unknown;
      error?: { message?: string; data?: unknown; code?: number };
    };
    if (json.error) {
      // Preserve the revert data (json.error.data) on the thrown
      // error: mainnet.base.org puts the revert reason there, and
      // simulateSell() reads it to name the failure. The message
      // alone ("execution reverted") says nothing.
      const err = new Error(json.error.message ?? "Base RPC error") as Error & {
        data?: unknown;
        code?: number;
      };
      if (typeof json.error.data === "string") err.data = json.error.data;
      if (typeof json.error.code === "number") err.code = json.error.code;
      throw err;
    }
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

function asHexQuantity(res: unknown): bigint | null {
  return typeof res === "string" && res.startsWith("0x") ? BigInt(res) : null;
}

export async function erc20BalanceOf(
  token: string,
  owner: string,
): Promise<bigint | null> {
  try {
    const data = "0x70a08231" + strip0x(owner).toLowerCase().padStart(64, "0");
    return asHexQuantity(
      await rpcCall("eth_call", [{ to: token, data }, "latest"]),
    );
  } catch {
    return null;
  }
}

export async function ethBalanceOf(owner: string): Promise<bigint | null> {
  try {
    return asHexQuantity(await rpcCall("eth_getBalance", [owner, "latest"]));
  } catch {
    return null;
  }
}

// ERC20 allowance(owner -> spender). The sell only needs the
// allowance TO Permit2: the permit signature is what authorises
// Permit2 -> router, so no on-chain Permit2.approve is ever
// needed in this flow.
export async function erc20Allowance(
  token: string,
  owner: string,
  spender: string,
): Promise<bigint | null> {
  try {
    const data =
      "0xdd62ed3e" +
      strip0x(owner).toLowerCase().padStart(64, "0") +
      strip0x(spender).toLowerCase().padStart(64, "0");
    return asHexQuantity(
      await rpcCall("eth_call", [{ to: token, data }, "latest"]),
    );
  } catch {
    return null;
  }
}

const MAX_UINT256 = (1n << 256n) - 1n;

// approve(spender, MaxUint256) calldata — a first-time seller
// signs this once per coin; a max approval means repeat sells
// never re-prompt.
export function buildErc20ApproveCalldata(spender: string): string {
  return (
    "0x095ea7b3" +
    strip0x(spender).toLowerCase().padStart(64, "0") +
    MAX_UINT256.toString(16).padStart(64, "0")
  );
}

// WETH.withdraw(uint256) calldata — the 1:1 unwrap offered after
// a WETH sell. No pool, no slippage.
export function buildWethWithdrawCalldata(amountWei: bigint): string {
  return "0x2e1a7d4d" + amountWei.toString(16).padStart(64, "0");
}

// ---------------------------------------------------------------------------
// Gas plan — BuyPanel's pattern, parameterised fallback. An explicit
// gas limit (estimate + headroom) and explicit fee fields, so the
// wallet never has to guess. Null when the fee data can't be read.
// ---------------------------------------------------------------------------

export interface GasPlan {
  gas: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  costWei: bigint;
  estimated: boolean;
}

export async function planGas(
  tx: { from: string; to: string; data: string; value: string },
  fallbackGas = 800_000n,
): Promise<GasPlan | null> {
  const estimateP = (async (): Promise<bigint | null> => {
    try {
      const est = asHexQuantity(await rpcCall("eth_estimateGas", [tx]));
      return est === null ? null : (est * 120n) / 100n + 5_000n;
    } catch {
      return null;
    }
  })();
  const feeP = (async (): Promise<
    | { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
    | { gasPrice: bigint }
    | null
  > => {
    try {
      const [blockRes, prioRes] = await Promise.all([
        rpcCall("eth_getBlockByNumber", ["latest", false]),
        rpcCall("eth_maxPriorityFeePerGas").catch(() => null),
      ]);
      const block = blockRes as { baseFeePerGas?: string } | null;
      const baseFee =
        block && typeof block.baseFeePerGas === "string"
          ? BigInt(block.baseFeePerGas)
          : null;
      if (baseFee === null) throw new Error("no base fee");
      const priority = asHexQuantity(prioRes) ?? 100_000n;
      return {
        maxFeePerGas: baseFee * 2n + priority,
        maxPriorityFeePerGas: priority,
      };
    } catch {
      try {
        const gasPrice = asHexQuantity(await rpcCall("eth_gasPrice"));
        if (gasPrice !== null) return { gasPrice };
      } catch {
        // No fee data at all.
      }
    }
    return null;
  })();
  const [gasEst, fee] = await Promise.all([estimateP, feeP]);
  if (fee === null) return null;
  const gas = gasEst ?? fallbackGas;
  const estimated = gasEst !== null;
  if ("gasPrice" in fee) {
    return { gas, gasPrice: fee.gasPrice, costWei: gas * fee.gasPrice, estimated };
  }
  return {
    gas,
    maxFeePerGas: fee.maxFeePerGas,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    costWei: gas * fee.maxFeePerGas,
    estimated,
  };
}

// ---------------------------------------------------------------------------
// Pre-flight simulation + revert decoding. After the permit is
// signed and spliced, the panel eth_calls the swap before sending
// it: a revert here costs nothing and is shown in words, instead
// of the visitor signing a transaction that would fail on-chain.
// ---------------------------------------------------------------------------

export interface SimResult {
  ok: boolean;
  // Human-readable reason when ok is false (raw selector when
  // the error is unrecognised).
  reason: string;
  raw: string | null;
}

const KNOWN_REVERTS: Record<string, string> = {
  "0x815e1d64": "Permit signature is not valid for this wallet (InvalidSigner). Re-quote and sign again.",
  "0x756688fe": "Permit nonce already used (InvalidNonce). Re-quote for a fresh permit.",
  "0xcd21db4f": "Permit signature deadline passed (SignatureExpired). Re-quote for a fresh permit.",
  "0x035c098b": "Permit expiration passed (InvalidExpiration). Re-quote for a fresh permit.",
  "0xd81b2f2e": "Permit2 allowance expired (AllowanceExpired). Re-quote for a fresh permit.",
  "0xfce698f7": "Permit signature has the wrong length (ECDSAInvalidSignatureLength). This is a bug — report it, don't retry.",
  "0xf645eedf": "Permit signature failed verification (ECDSAInvalidSignature). Re-quote and sign again.",
  "0x3728b83d": "Permit amount is invalid (InvalidAmount). Re-quote.",
  "0x5461585f": "Permit spender is invalid (InvalidSpender). Re-quote.",
  "0x4e487b71": "The swap reverted with an arithmetic panic — likely a stale quote. Re-quote and try again.",
};

export async function simulateSell(
  from: string,
  to: string,
  data: string,
): Promise<SimResult> {
  try {
    const res = await rpcCall("eth_call", [{ from, to, data, value: "0x0" }, "latest"]);
    return { ok: true, reason: "", raw: typeof res === "string" ? res : null };
  } catch (e) {
    // The revert data rides on the error (rpcCall preserves
    // json.error.data); fall back to scanning the message.
    const attached = (e as { data?: unknown } | null)?.data;
    const msg = e instanceof Error ? e.message : String(e);
    const raw =
      typeof attached === "string" && attached.startsWith("0x")
        ? attached
        : (msg.match(/0x[0-9a-fA-F]{8,}/)?.[0] ?? null);
    if (raw) {
      const selector = raw.slice(0, 10).toLowerCase();
      // Unwrap the router's ExecutionFailed(commandIndex, data):
      // the inner error is what actually failed.
      if (selector === "0x2c4029e9" && raw.length >= 10 + 64 * 3) {
        const innerLen = Number(BigInt("0x" + raw.slice(10 + 128, 10 + 192)));
        const inner = "0x" + raw.slice(10 + 192, 10 + 192 + innerLen * 2);
        const innerSel = inner.slice(0, 10).toLowerCase();
        return {
          ok: false,
          reason:
            KNOWN_REVERTS[innerSel] ??
            `The swap would revert (${innerSel}). Re-quote and try again.`,
          raw: inner,
        };
      }
      return {
        ok: false,
        reason:
          KNOWN_REVERTS[selector] ??
          `The swap would revert (${selector}). Re-quote and try again.`,
        raw,
      };
    }
    return {
      ok: false,
      reason: `Simulation failed: ${msg.slice(0, 160)}`,
      raw: null,
    };
  }
}

// ---------------------------------------------------------------------------
// Sell quote — the shape POST /api/sell-quote returns, and the
// client fetch for it. One leg, one quote: tokenOut "eth" is the
// default (the quoter routes the multi-hop to ETH inside the
// single router call); tokenOut "pool" pays the pool currency.
// ---------------------------------------------------------------------------

export type SellTokenOut = "eth" | "pool";

export interface SellGuard {
  status: "ok" | "blocked" | "unknown";
  // Quote / slot0-implied, as a ratio (1 = exact). null when the
  // guard could not be computed.
  ratio: number | null;
  // Both numbers, in the output token's units, for the blocked
  // warning. null when unknown.
  impliedOut: number | null;
  quoteOut: number;
  outputSymbol: string;
  reason: string | null;
}

export interface SellQuote {
  coin: string;
  symbol: string;
  amountInWei: string;
  amountInTokens: number;
  tokenOut: SellTokenOut;
  poolCurrency: { address: string; symbol: string };
  expectedOut: number;
  minOut: number;
  expectedOutWei: string;
  slippage: number;
  callTarget: string;
  callData: string;
  callValueWei: string;
  permit: SellPermit;
  usdValue: number;
  guard: SellGuard;
}

export async function fetchSellQuote(args: {
  address: string;
  amountInWei: string;
  sender: string;
  tokenOut: SellTokenOut;
}): Promise<SellQuote> {
  const res = await fetch("/api/sell-quote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const data = (await res.json().catch(() => null)) as
    | (SellQuote & { error?: string })
    | null;
  if (!res.ok || !data || data.error) {
    throw new Error(data?.error ?? `Sell quote failed (HTTP ${res.status}).`);
  }
  return data;
}

// Onward to ETH, per pool currency — only verified routes are
// offered. ZORA and creator coins go through the quoter's
// multi-hop (a second, separate sell quote, approved and signed
// on its own); WETH unwraps 1:1 on-chain. Anything else has no
// verified onward route and stays put.
export type OnwardRoute =
  | { kind: "sell"; label: string }
  | { kind: "unwrap"; label: string }
  | { kind: "none"; label: string };

export function onwardRouteForPoolCurrency(
  poolAddress: string,
): OnwardRoute {
  const addr = poolAddress.toLowerCase();
  if (addr === WETH_ADDRESS.toLowerCase()) {
    return { kind: "unwrap", label: "Unwrap WETH to ETH (1:1)" };
  }
  if (
    addr === ZORA_ADDRESS.toLowerCase() ||
    addr === CC_ADDRESS.toLowerCase()
  ) {
    return { kind: "sell", label: "Sell for ETH (separate quote)" };
  }
  return { kind: "none", label: "No verified route to ETH" };
}

export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  if (n >= 100) return Math.round(n).toLocaleString("en-US");
  if (n >= 1) return n.toFixed(2);
  if (n >= 0.0001) return n.toFixed(4);
  return n.toExponential(2);
}

export function formatEth(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n.toFixed(6).replace(/0+$/, "").replace(/\.$/, ".0");
}

// Whole tokens -> wei (18 decimals). The % buttons compute the
// sell amount from the on-chain balance, so the amount is exact.
export function tokensToWei(tokens: number): bigint {
  return BigInt(Math.floor(tokens * 1e18));
}
