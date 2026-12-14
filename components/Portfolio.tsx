"use client";

// Portfolio — the connected wallet's Zora holdings on Base, read
// live: every coin the wallet actually holds, with balance (verified
// on-chain), live price, USD value and 24h change.
//
// Buying more reuses BuyPanel exactly as the coin pages do.
// Selling is built in (Phase 2): each row's Sell button opens a
// SellPanel — % sizes, ETH or pool-currency output, a server-side
// quote with a slot0 guard, Permit2 approve + permit signature +
// swap, and a balance-delta receipt. See lib/sell.ts and
// PORTFOLIO_SPEC.md §5.

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BuyPanel } from "./BuyPanel";
import {
  CoinArt,
  fmtDelta,
  fmtInt,
  fmtMcap,
  fmtPrice,
  fmtUsd,
  shortAddr,
} from "./ui";
import { errText, matchWalletApp, useWallet } from "./Wallet";
import {
  changePct,
  fetchCoinMeta,
  loadPortfolio,
  sortRows,
  type LoadProgress,
  type PortfolioRow,
  type PortfolioSort,
} from "../lib/portfolio";
import {
  PERMIT2_ADDRESS,
  SELL_SIZES,
  buildErc20ApproveCalldata,
  buildPermitTypedData,
  buildWethWithdrawCalldata,
  erc20Allowance,
  erc20BalanceOf,
  ethBalanceOf,
  fetchSellQuote,
  formatEth,
  formatTokens,
  onwardRouteForPoolCurrency,
  planGas,
  rpcCall,
  simulateSell,
  splicePermitSignature,
  tokensToWei,
  type GasPlan,
  type SellQuote,
  type SellTokenOut,
} from "../lib/sell";

function fmtTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  if (n >= 100) return Math.round(n).toLocaleString("en-US");
  if (n >= 1) return n.toFixed(2);
  if (n >= 0.0001) return n.toFixed(4);
  return n.toExponential(2);
}

function fmtEth(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n.toFixed(6).replace(/0+$/, "").replace(/\.$/, ".0");
}

const SORTS: Array<{ value: PortfolioSort; label: string }> = [
  { value: "value", label: "Value" },
  { value: "change", label: "24h change" },
  { value: "name", label: "Name" },
  { value: "balance", label: "Balance" },
];

const PHASE_LABEL: Record<LoadProgress["phase"], string> = {
  discovering: "Finding your coins…",
  verifying: "Checking balances on-chain…",
  pricing: "Pricing…",
  done: "Done",
};

function ProgressLine({ progress }: { progress: LoadProgress | null }) {
  if (!progress || progress.phase === "done") return null;
  return (
    <p className="font-mono text-[11px] text-[var(--dim)]" aria-live="polite">
      {PHASE_LABEL[progress.phase]}{" "}
      {progress.total !== null
        ? `${progress.done} / ${progress.total}`
        : progress.done > 0
          ? `${progress.done} found`
          : ""}
    </p>
  );
}

export function Portfolio() {
  const wallet = useWallet();
  const account = wallet.account;
  const onBase = wallet.onBase;
  const [sort, setSort] = useState<PortfolioSort>("value");
  const [expandedBuy, setExpandedBuy] = useState<string | null>(null);
  const [expandedSell, setExpandedSell] = useState<string | null>(null);
  const [progress, setProgress] = useState<LoadProgress | null>(null);

  const portfolio = useQuery({
    queryKey: ["portfolio", account],
    queryFn: async () => {
      if (!account) throw new Error("Connect a wallet first.");
      return loadPortfolio(account, setProgress);
    },
    enabled: !!account && onBase,
    staleTime: 60_000,
  });

  const rows = useMemo(
    () => (portfolio.data ? sortRows(portfolio.data.rows, sort) : []),
    [portfolio.data, sort],
  );

  // A different account (or a disconnect) invalidates the open
  // buy/sell panels — they belong to the previous wallet.
  const lastAccount = useRef<string | null>(null);
  useEffect(() => {
    if (lastAccount.current !== account) {
      lastAccount.current = account;
      setExpandedBuy(null);
      setExpandedSell(null);
    }
  }, [account]);

  return (
    <div className="space-y-10">
      <section aria-label="Portfolio">
        <div className="flex items-baseline gap-3">
          <span className="tag">Portfolio</span>
          <h2 className="font-[family-name:var(--font-serif)] text-2xl font-medium">
            Your wallet, on Base
          </h2>
          {portfolio.data && <span className="status-live">● Live</span>}
        </div>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
          Every Zora coin this wallet holds, with live prices and
          values. Balances are checked on-chain — what you see is
          what the wallet actually holds. Buy more from any row;
          sell from any row too — the proceeds default to ETH, and
          every step shows what you&apos;d receive before you sign.
        </p>
      </section>

      {!account && (
        <div className="panel p-6 sm:p-8" aria-label="Connect your wallet">
          <p className="font-[family-name:var(--font-serif)] text-xl font-medium">
            Connect a wallet to see your coins
          </p>
          <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
            Portfolio reads the connected wallet's Zora holdings on
            Base — MetaMask, Coinbase Wallet, Rainbow, or any
            WalletConnect wallet. Nothing is stored, nothing is
            signed just to look.
          </p>
          <button
            type="button"
            onClick={wallet.openConnect}
            className="btn-accent mt-5 w-full px-4 py-3.5 text-[15px] sm:w-auto"
          >
            Connect wallet
          </button>
        </div>
      )}

      {account && !onBase && (
        <div className="panel p-6 sm:p-8" aria-label="Wrong network">
          <p className="font-mono text-xs text-[var(--dim)]">
            WALLET {shortAddr(account)} · WRONG NETWORK
          </p>
          <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
            Portfolio reads Base holdings — switch the wallet to Base
            to see them.
          </p>
          <button
            type="button"
            onClick={() => void wallet.switchToBase()}
            className="btn-accent mt-5 w-full px-4 py-3.5 text-[15px] sm:w-auto"
          >
            Switch to Base
          </button>
          {wallet.connectError && (
            <p role="alert" className="mt-3 text-sm font-medium text-[var(--red)]">
              {wallet.connectError}
            </p>
          )}
        </div>
      )}

      {account && onBase && (
        <>
          {portfolio.isPending && (
            <div className="py-10 text-center">
              <p className="font-[family-name:var(--font-serif)] text-xl italic text-[var(--dim)]">
                Loading your portfolio<span className="px-blink">…</span>
              </p>
              <div className="mt-3">
                <ProgressLine progress={progress} />
              </div>
            </div>
          )}

          {portfolio.error && (
            <div className="panel p-6 sm:p-8">
              <p className="text-sm text-[var(--red)]">
                Couldn't load your portfolio: {String(portfolio.error)}
              </p>
              <button
                type="button"
                className="btn-accent mt-4 px-5 py-2.5 text-sm"
                onClick={() => void portfolio.refetch()}
              >
                Try again
              </button>
            </div>
          )}

          {portfolio.data && (
            <>
              {/* Summary */}
              <section aria-label="Portfolio summary">
                <div className="grid grid-cols-2 gap-x-6 gap-y-4 font-mono sm:grid-cols-3">
                  <div>
                    <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                      Total value
                    </div>
                    <div className="mt-1 text-[13px] text-[var(--text)]">
                      {fmtUsd(portfolio.data.totalValueUsd)}
                      {portfolio.data.unpricedCount > 0 && (
                        <span className="text-[var(--dim)]"> + unpriced</span>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                      Coins held
                    </div>
                    <div className="mt-1 text-[13px] text-[var(--text)]">
                      {fmtInt(portfolio.data.rows.length)}
                      {portfolio.data.unpricedCount > 0 &&
                        ` · ${fmtInt(portfolio.data.unpricedCount)} unpriced`}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                      ETH on Base
                    </div>
                    <div className="mt-1 text-[13px] text-[var(--text)]">
                      {portfolio.data.ethBalance !== null
                        ? `${fmtEth(portfolio.data.ethBalance)} ETH`
                        : "—"}
                      {portfolio.data.ethValueUsd !== null &&
                        ` · ${fmtUsd(portfolio.data.ethValueUsd)}`}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                      Read at
                    </div>
                    <div className="mt-1 text-[13px] text-[var(--text)]">
                      {new Date(portfolio.data.asOf).toLocaleTimeString(
                        "en-US",
                        { hour: "numeric", minute: "2-digit" },
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                      Wallet
                    </div>
                    <div className="mt-1 text-[13px] text-[var(--text)]">
                      {shortAddr(account)}
                    </div>
                  </div>
                  <div className="flex items-end">
                    <button
                      type="button"
                      onClick={() => void portfolio.refetch()}
                      disabled={portfolio.isFetching}
                      className="btn-ghost px-4 py-1.5 text-xs disabled:opacity-60"
                    >
                      {portfolio.isFetching ? "Loading…" : "Refresh"}
                    </button>
                  </div>
                </div>
                {(portfolio.data.partial ||
                  portfolio.data.warnings.length > 0) && (
                  <div className="mt-4 space-y-1">
                    {portfolio.data.warnings.map((w, i) => (
                      <p
                        key={i}
                        className="font-mono text-[11px] leading-relaxed text-[var(--yellow)]"
                      >
                        {w}
                      </p>
                    ))}
                  </div>
                )}
              </section>

              {rows.length === 0 && (
                <div className="panel p-6 sm:p-8">
                  <p className="font-[family-name:var(--font-serif)] text-xl font-medium">
                    No Zora coins in this wallet yet
                  </p>
                  <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-[var(--dim)]">
                    This wallet holds no Zora coins on Base right now
                    — the on-chain check came back empty. When you
                    buy or launch one, it lands here with a live
                    price and value.
                  </p>
                  <a
                    href="/"
                    className="btn-ghost mt-5 inline-block px-5 py-2.5 text-sm"
                  >
                    Browse the feed
                  </a>
                </div>
              )}

              {rows.length > 0 && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <div
                      className="flex flex-wrap gap-2"
                      role="group"
                      aria-label="Sort portfolio"
                    >
                      {SORTS.map((s) => (
                        <button
                          key={s.value}
                          type="button"
                          aria-pressed={sort === s.value}
                          onClick={() => setSort(s.value)}
                          className="px-chip px-4 py-2 text-[13px]"
                          style={
                            sort === s.value
                              ? {
                                  borderColor: "var(--accent)",
                                  color: "var(--text)",
                                  background: "var(--surface-alt)",
                                  fontWeight: 600,
                                }
                              : { color: "var(--dim)" }
                          }
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                    <span className="ml-auto text-[11px] uppercase tracking-[0.18em] text-[var(--dim)]">
                      Sorted · {SORTS.find((s) => s.value === sort)?.label.toLowerCase()}
                    </span>
                  </div>

                  <div>
                    {rows.map((row, i) => (
                      <div
                        key={row.address}
                        style={
                          i > 0
                            ? { borderTop: "1px solid var(--border)" }
                            : undefined
                        }
                      >
                        <PortfolioRowView
                          row={row}
                          buyOpen={expandedBuy === row.address}
                          onToggleBuy={() => {
                            setExpandedBuy((cur) =>
                              cur === row.address ? null : row.address,
                            );
                            setExpandedSell((cur) =>
                              cur === row.address ? null : cur,
                            );
                          }}
                          sellOpen={expandedSell === row.address}
                          onToggleSell={() => {
                            setExpandedSell((cur) =>
                              cur === row.address ? null : row.address,
                            );
                            setExpandedBuy((cur) =>
                              cur === row.address ? null : cur,
                            );
                          }}
                          onSold={() => void portfolio.refetch()}
                        />
                      </div>
                    ))}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--dim)]">
                    Prices are live from Zora at load time; values move
                    with the market. Coins are speculative; most go to
                    zero. Buying or selling through this page runs from
                    your own wallet — Pixelpad never takes custody of
                    funds or keys.
                  </p>
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sell panel — the Phase 2 sell path, inline per portfolio row.
//
// One leg, one quote, one signature set at a time. The visitor picks
// a % of the on-chain balance and an output (ETH by default — the
// standing rule is sells go to ETH — or the pool currency), gets a
// quote, and walks three explicit steps, each its own signature:
//
//   1. Approve (first time per coin only): ERC20 approve of the coin
//      to Permit2. Checked first, so a repeat seller is never
//      re-prompted. The permit signature replaces the on-chain
//      Permit2.approve — no second approval transaction.
//   2. Sign permit: an off-chain EIP-712 Permit2 signature (no gas).
//      It is spliced into the quoted calldata (see lib/sell.ts —
//      the quoter's 64-byte field is expanded to the 65-byte
//      signature the router's ECDSA wants), then the spliced call
//      is eth_call-simulated before anything is sent. A revert
//      here costs nothing and is shown in words.
//   3. Sell: the router swap itself. Gas is planned up front and
//      the wallet's ETH balance is checked before dispatch.
//
// The quote guard runs server-side in POST /api/sell-quote: the
// quote is compared against the slot0-implied value, and below 80%
// the sell is blocked with both numbers shown. Receipt is the
// post-sell balance delta — never the quote.
//
// After a pool-currency sell, the onward step is separate and
// explicit: WETH unwraps 1:1 here; ZORA / creator coins open a
// second sell (a fresh quote, a fresh signature) through
// onOnwardSell; anything else has no verified onward route and
// stays in the wallet.
// ---------------------------------------------------------------------------

type SellPhase =
  | "idle"
  | "quoting"
  | "quoted"
  | "approving"
  | "approve-pending"
  | "permitting"
  | "simulating"
  | "sending"
  | "pending"
  | "done"
  | "failed";

const SIGN_TIMEOUT_MS = 90_000;
const PREPARE_TIMEOUT_MS = 30_000;

class SellSignTimeout extends Error {
  constructor() {
    super("wallet signature request timed out");
    this.name = "SellSignTimeout";
  }
}

class SellPrepareTimeout extends Error {
  constructor() {
    super("preparing the trade timed out");
    this.name = "SellPrepareTimeout";
  }
}

function SellPanel({
  row,
  onSold,
  onOnwardSell,
}: {
  row: PortfolioRow;
  onSold: () => void;
  onOnwardSell: (
    poolAddress: string,
    poolSymbol: string,
    receivedWei: bigint,
  ) => void;
}) {
  const wallet = useWallet();
  const provider = wallet.provider;
  const account = wallet.account;
  const [sizePct, setSizePct] = useState<number>(100);
  const [tokenOut, setTokenOut] = useState<SellTokenOut>("eth");
  const [phase, setPhase] = useState<SellPhase>("idle");
  const [balanceWei, setBalanceWei] = useState<bigint | null>(null);
  const [balanceFailed, setBalanceFailed] = useState(false);
  const [quote, setQuote] = useState<SellQuote | null>(null);
  const [allowanceWei, setAllowanceWei] = useState<bigint | null>(null);
  const [approveDone, setApproveDone] = useState(false);
  const [permitDone, setPermitDone] = useState(false);
  const [splicedCalldata, setSplicedCalldata] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ethBalWei, setEthBalWei] = useState<bigint | null>(null);
  const [gasPlan, setGasPlan] = useState<GasPlan | null>(null);
  const [approveTxHash, setApproveTxHash] = useState<string | null>(null);
  const [swapTxHash, setSwapTxHash] = useState<string | null>(null);
  const [received, setReceived] = useState<number | null>(null);
  const [receivedWei, setReceivedWei] = useState<bigint | null>(null);
  const [receivedExact, setReceivedExact] = useState(false);
  const [sendTimedOut, setSendTimedOut] = useState(false);
  const [unwrapPhase, setUnwrapPhase] = useState<
    "idle" | "sending" | "pending" | "done" | "failed"
  >("idle");
  const [unwrapTxHash, setUnwrapTxHash] = useState<string | null>(null);
  const [unwrappedEth, setUnwrappedEth] = useState<number | null>(null);
  const [unwrapError, setUnwrapError] = useState<string | null>(null);
  const mounted = useRef(true);
  const sendAttempt = useRef(0);
  const outputBefore = useRef<bigint | null>(null);
  const balanceBefore = useRef<bigint | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const amountWei = useMemo(() => {
    if (balanceWei !== null) return (balanceWei * BigInt(sizePct)) / 100n;
    if (row.balance !== null) return tokensToWei((row.balance * sizePct) / 100);
    return null;
  }, [balanceWei, row.balance, sizePct]);
  const amountTokens = amountWei !== null ? Number(amountWei) / 1e18 : null;

  const needsApprove =
    quote !== null &&
    allowanceWei !== null &&
    amountWei !== null &&
    allowanceWei < amountWei &&
    !approveDone;
  const guardBlocked = quote?.guard.status === "blocked";
  const permitExpired =
    quote !== null && Date.now() / 1000 > quote.permit.sigDeadline;
  const busy =
    phase === "quoting" ||
    phase === "approving" ||
    phase === "approve-pending" ||
    phase === "permitting" ||
    phase === "simulating" ||
    phase === "sending" ||
    phase === "pending";
  const appMatch = matchWalletApp(wallet.peerWalletName);
  const walletAppName =
    appMatch?.name ?? wallet.peerWalletName ?? "your wallet";

  // Bring the wallet app forward after a dispatch, ~1.75s later
  // and only while the request is still unanswered — the same
  // hand-off BuyPanel uses (a dispatch and an app switch in the
  // same instant can kill the request in transit).
  const bringWalletForward = (attempt: number, settled: () => boolean) => {
    if (wallet.via !== "walletconnect") return;
    setTimeout(() => {
      if (
        !mounted.current ||
        sendAttempt.current !== attempt ||
        settled() ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      wallet.openWalletApp();
    }, 1750);
  };

  const waitForReceipt = async (
    hash: string,
  ): Promise<"ok" | "reverted" | "timeout"> => {
    for (let i = 0; i < 48; i++) {
      await new Promise((r) => setTimeout(r, 2500));
      if (!mounted.current) return "timeout";
      let receipt: { status?: string } | null = null;
      try {
        receipt = (await rpcCall("eth_getTransactionReceipt", [
          hash,
        ])) as { status?: string } | null;
      } catch {
        receipt = null;
      }
      if (!receipt) continue;
      return receipt.status === "0x0" ? "reverted" : "ok";
    }
    return "timeout";
  };

  const requestQuote = async (pct: number, out: SellTokenOut) => {
    if (!account || !provider) return;
    setError(null);
    setQuote(null);
    setApproveDone(false);
    setPermitDone(false);
    setSplicedCalldata(null);
    setReceived(null);
    setReceivedWei(null);
    setReceivedExact(false);
    setSwapTxHash(null);
    setApproveTxHash(null);
    setUnwrapPhase("idle");
    setUnwrapTxHash(null);
    setUnwrappedEth(null);
    setUnwrapError(null);
    setPhase("quoting");
    try {
      // Balance first (exact for 100%, and the quote amount is
      // derived from it); the allowance read and the quote then
      // run in parallel.
      const bal = await erc20BalanceOf(row.address, account);
      const wei =
        bal !== null
          ? (bal * BigInt(pct)) / 100n
          : row.balance !== null
            ? tokensToWei((row.balance * pct) / 100)
            : null;
      if (wei === null || wei <= 0n) {
        throw new Error(
          "Nothing to sell — this wallet holds no balance of this coin.",
        );
      }
      const [allow, q] = await Promise.all([
        erc20Allowance(row.address, account, PERMIT2_ADDRESS),
        fetchSellQuote({
          address: row.address,
          amountInWei: wei.toString(),
          sender: account,
          tokenOut: out,
        }),
      ]);
      if (!mounted.current) return;
      setBalanceWei(bal);
      setBalanceFailed(bal === null && row.balance === null);
      setAllowanceWei(allow);
      setQuote(q);
      setPhase("quoted");
    } catch (e) {
      if (!mounted.current) return;
      setPhase("idle");
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // Auto-quote when the panel opens (100%, ETH) so the visitor
  // sees the numbers immediately; re-quote on size/output change.
  const firstQuote = useRef(false);
  useEffect(() => {
    if (!account || firstQuote.current) return;
    firstQuote.current = true;
    void requestQuote(100, "eth");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account]);

  const changeSize = (pct: number) => {
    setSizePct(pct);
    void requestQuote(pct, tokenOut);
  };
  const changeOutput = (out: SellTokenOut) => {
    setTokenOut(out);
    void requestQuote(sizePct, out);
  };

  const approve = async () => {
    if (!provider || !account || !quote || amountWei === null) return;
    const attempt = ++sendAttempt.current;
    setError(null);
    setSendTimedOut(false);
    setPhase("approving");
    let sendPromise: Promise<string> | null = null;
    try {
      const txBase = {
        from: account,
        to: row.address,
        data: buildErc20ApproveCalldata(PERMIT2_ADDRESS),
        value: "0x0",
      };
      const [bal, plan] = await Promise.race([
        Promise.all([ethBalanceOf(account), planGas(txBase, 120_000n)]),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new SellPrepareTimeout()), PREPARE_TIMEOUT_MS);
        }),
      ]);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      if (bal === null || plan === null) {
        setPhase("quoted");
        setError(
          "Couldn't check your balance and the network fee just now — the Base network didn't answer. Nothing was sent; tap Approve to try again.",
        );
        return;
      }
      setEthBalWei(bal);
      setGasPlan(plan);
      if (bal < plan.costWei) {
        setPhase("quoted");
        setError(
          `Not enough ETH on Base for the approval's network fee (≈ ${formatEth(Number(plan.costWei) / 1e18)} ETH). Add or bridge ETH to Base, then try again.`,
        );
        return;
      }
      const tx: Record<string, string> = {
        ...txBase,
        gas: `0x${plan.gas.toString(16)}`,
      };
      if (
        plan.maxFeePerGas !== undefined &&
        plan.maxPriorityFeePerGas !== undefined
      ) {
        tx.maxFeePerGas = `0x${plan.maxFeePerGas.toString(16)}`;
        tx.maxPriorityFeePerGas = `0x${plan.maxPriorityFeePerGas.toString(16)}`;
      } else if (plan.gasPrice !== undefined) {
        tx.gasPrice = `0x${plan.gasPrice.toString(16)}`;
      }
      if (wallet.via === "walletconnect") {
        const problem = wallet.checkSession();
        if (problem) {
          setPhase("quoted");
          setError(problem);
          return;
        }
      }
      setPhase("approving");
      let settled = false;
      sendPromise = provider.request({
        method: "eth_sendTransaction",
        params: [tx],
      }) as Promise<string>;
      void sendPromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      bringWalletForward(attempt, () => settled);
      const hash = await Promise.race([
        sendPromise,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new SellSignTimeout()), SIGN_TIMEOUT_MS);
        }),
      ]);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      setApproveTxHash(hash);
      setPhase("approve-pending");
      const result = await waitForReceipt(hash);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      if (result === "reverted") {
        setPhase("quoted");
        setError("The approval transaction reverted on-chain — nothing was approved. Tap Approve to try again.");
        return;
      }
      if (result === "timeout") {
        setPhase("quoted");
        setError("Still no confirmation after two minutes — check the transaction on Basescan before approving again.");
        return;
      }
      const allow = await erc20Allowance(row.address, account, PERMIT2_ADDRESS);
      setAllowanceWei(allow);
      setApproveDone(true);
      setPhase("quoted");
    } catch (e) {
      if (!mounted.current) return;
      setPhase("quoted");
      if (e instanceof SellSignTimeout) {
        setSendTimedOut(true);
        setError(
          "Your wallet didn't answer within 90 seconds — nothing was signed. The request may still be waiting inside the app: open your wallet and check. If it's there, approve it there; if nothing is there, tap Approve to send a fresh request.",
        );
        return;
      }
      setError(errText(e));
    }
  };

  const signPermit = async () => {
    if (!provider || !account || !quote) return;
    const attempt = ++sendAttempt.current;
    setError(null);
    setSendTimedOut(false);
    setPhase("permitting");
    let signPromise: Promise<string> | null = null;
    try {
      if (wallet.via === "walletconnect") {
        const problem = wallet.checkSession();
        if (problem) {
          setPhase("quoted");
          setError(problem);
          return;
        }
      }
      const typedData = buildPermitTypedData(quote.permit);
      let settled = false;
      signPromise = provider.request({
        method: "eth_signTypedData_v4",
        params: [account, JSON.stringify(typedData)],
      }) as Promise<string>;
      void signPromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      bringWalletForward(attempt, () => settled);
      const signature = await Promise.race([
        signPromise,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new SellSignTimeout()), SIGN_TIMEOUT_MS);
        }),
      ]);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      // Splice + simulate before anything is sent: a bad splice
      // or a stale permit fails here, for free, instead of in a
      // signed transaction.
      const spliced = splicePermitSignature(quote.callData, signature, {
        coin: row.address,
        amountInWei: quote.amountInWei,
        router: quote.callTarget,
      });
      setPhase("simulating");
      const sim = await simulateSell(account, quote.callTarget, spliced);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      if (!sim.ok) {
        setPhase("quoted");
        setError(`Pre-flight check failed: ${sim.reason}`);
        return;
      }
      setSplicedCalldata(spliced);
      setPermitDone(true);
      setPhase("quoted");
    } catch (e) {
      if (!mounted.current) return;
      setPhase("quoted");
      if (e instanceof SellSignTimeout) {
        setSendTimedOut(true);
        setError(
          "Your wallet didn't answer within 90 seconds — nothing was signed. The request may still be waiting inside the app: open your wallet and check. If it's there, sign it there; if nothing is there, tap Sign permit to send a fresh request.",
        );
        return;
      }
      setError(errText(e));
    }
  };

  const sell = async () => {
    if (!provider || !account || !quote || !splicedCalldata || amountWei === null) return;
    const attempt = ++sendAttempt.current;
    setError(null);
    setSendTimedOut(false);
    setPhase("sending");
    let sendPromise: Promise<string> | null = null;
    try {
      const txBase = {
        from: account,
        to: quote.callTarget,
        data: splicedCalldata,
        value: "0x0",
      };
      const [bal, plan] = await Promise.race([
        Promise.all([ethBalanceOf(account), planGas(txBase)]),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new SellPrepareTimeout()), PREPARE_TIMEOUT_MS);
        }),
      ]);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      if (bal === null || plan === null) {
        setPhase("quoted");
        setError(
          "Couldn't check your balance and the network fee just now — the Base network didn't answer. Nothing was sent; tap Sell to try again.",
        );
        return;
      }
      setEthBalWei(bal);
      setGasPlan(plan);
      if (bal < plan.costWei) {
        setPhase("quoted");
        setError(
          `Not enough ETH on Base for the sell's network fee (≈ ${formatEth(Number(plan.costWei) / 1e18)} ETH). Add or bridge ETH to Base, then try again.`,
        );
        return;
      }
      // Output balance before the swap — the receipt is the delta.
      outputBefore.current =
        quote.tokenOut === "eth"
          ? await ethBalanceOf(account)
          : await erc20BalanceOf(quote.poolCurrency.address, account);
      balanceBefore.current = await erc20BalanceOf(row.address, account);
      const tx: Record<string, string> = {
        ...txBase,
        gas: `0x${plan.gas.toString(16)}`,
      };
      if (
        plan.maxFeePerGas !== undefined &&
        plan.maxPriorityFeePerGas !== undefined
      ) {
        tx.maxFeePerGas = `0x${plan.maxFeePerGas.toString(16)}`;
        tx.maxPriorityFeePerGas = `0x${plan.maxPriorityFeePerGas.toString(16)}`;
      } else if (plan.gasPrice !== undefined) {
        tx.gasPrice = `0x${plan.gasPrice.toString(16)}`;
      }
      if (wallet.via === "walletconnect") {
        const problem = wallet.checkSession();
        if (problem) {
          setPhase("quoted");
          setError(problem);
          return;
        }
      }
      let settled = false;
      sendPromise = provider.request({
        method: "eth_sendTransaction",
        params: [tx],
      }) as Promise<string>;
      void sendPromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      bringWalletForward(attempt, () => settled);
      const hash = await Promise.race([
        sendPromise,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new SellSignTimeout()), SIGN_TIMEOUT_MS);
        }),
      ]);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      setSwapTxHash(hash);
      setPhase("pending");
      const result = await waitForReceipt(hash);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      if (result === "reverted") {
        setPhase("failed");
        setError("The sell transaction reverted on-chain — no coins were sold. Re-quote and try again.");
        return;
      }
      if (result === "timeout") {
        setPhase("failed");
        setError("Still no confirmation after two minutes — check the transaction on Basescan before selling again.");
        return;
      }
      const after =
        quote.tokenOut === "eth"
          ? await ethBalanceOf(account)
          : await erc20BalanceOf(quote.poolCurrency.address, account);
      const before = outputBefore.current;
      if (after !== null && before !== null && after >= before) {
        const delta = after - before;
        setReceivedWei(delta);
        setReceived(Number(delta) / 1e18);
        setReceivedExact(true);
      } else {
        setReceived(quote.expectedOut);
        setReceivedExact(false);
      }
      setPhase("done");
      onSold();
    } catch (e) {
      if (!mounted.current) return;
      setPhase("quoted");
      if (e instanceof SellSignTimeout) {
        setSendTimedOut(true);
        if (sendPromise) {
          void sendPromise.then(
            (hash) => {
              if (!mounted.current || sendAttempt.current !== attempt) return;
              setError(null);
              setSendTimedOut(false);
              setSwapTxHash(hash);
              setPhase("pending");
              void waitForReceipt(hash).then(async (result) => {
                if (!mounted.current || sendAttempt.current !== attempt) return;
                if (result !== "ok") {
                  setPhase("failed");
                  setError(
                    result === "reverted"
                      ? "The sell transaction reverted on-chain — no coins were sold."
                      : "Still no confirmation after two minutes — check the transaction on Basescan before selling again.",
                  );
                  return;
                }
                const after =
                  quote.tokenOut === "eth"
                    ? await ethBalanceOf(account)
                    : await erc20BalanceOf(quote.poolCurrency.address, account);
                const before = outputBefore.current;
                if (after !== null && before !== null && after >= before) {
                  const delta = after - before;
                  setReceivedWei(delta);
                  setReceived(Number(delta) / 1e18);
                  setReceivedExact(true);
                } else {
                  setReceived(quote.expectedOut);
                  setReceivedExact(false);
                }
                setPhase("done");
                onSold();
              });
            },
            () => {
              // A late rejection after the timeout is moot.
            },
          );
        }
        setError(
          "Your wallet didn't answer within 90 seconds — nothing was signed. The request may still be waiting inside the app: open your wallet and check. If it's there, approve it there and this panel will pick it up; if nothing is there, tap Sell to send a fresh request.",
        );
        return;
      }
      setError(errText(e));
    }
  };

  const unwrapWeth = async () => {
    if (!provider || !account || !quote || receivedWei === null || receivedWei <= 0n) return;
    const attempt = ++sendAttempt.current;
    setUnwrapError(null);
    setUnwrapPhase("sending");
    try {
      const txBase = {
        from: account,
        to: quote.poolCurrency.address,
        data: buildWethWithdrawCalldata(receivedWei),
        value: "0x0",
      };
      const [bal, plan] = await Promise.race([
        Promise.all([ethBalanceOf(account), planGas(txBase, 120_000n)]),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new SellPrepareTimeout()), PREPARE_TIMEOUT_MS);
        }),
      ]);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      if (bal === null || plan === null) {
        setUnwrapPhase("idle");
        setUnwrapError("Couldn't check the network fee just now — try again.");
        return;
      }
      if (bal < plan.costWei) {
        setUnwrapPhase("idle");
        setUnwrapError("Not enough ETH on Base for the unwrap's network fee.");
        return;
      }
      const ethBefore = await ethBalanceOf(account);
      const tx: Record<string, string> = {
        ...txBase,
        gas: `0x${plan.gas.toString(16)}`,
      };
      if (
        plan.maxFeePerGas !== undefined &&
        plan.maxPriorityFeePerGas !== undefined
      ) {
        tx.maxFeePerGas = `0x${plan.maxFeePerGas.toString(16)}`;
        tx.maxPriorityFeePerGas = `0x${plan.maxPriorityFeePerGas.toString(16)}`;
      } else if (plan.gasPrice !== undefined) {
        tx.gasPrice = `0x${plan.gasPrice.toString(16)}`;
      }
      const hash = (await provider.request({
        method: "eth_sendTransaction",
        params: [tx],
      })) as string;
      if (!mounted.current || sendAttempt.current !== attempt) return;
      setUnwrapTxHash(hash);
      setUnwrapPhase("pending");
      const result = await waitForReceipt(hash);
      if (!mounted.current || sendAttempt.current !== attempt) return;
      if (result !== "ok") {
        setUnwrapPhase("failed");
        setUnwrapError(
          result === "reverted"
            ? "The unwrap reverted on-chain — your WETH is still there."
            : "Still no confirmation after two minutes — check the transaction on Basescan.",
        );
        return;
      }
      const ethAfter = await ethBalanceOf(account);
      if (ethAfter !== null && ethBefore !== null && ethAfter >= ethBefore) {
        setUnwrappedEth(Number(ethAfter - ethBefore) / 1e18);
      } else {
        setUnwrappedEth(Number(receivedWei) / 1e18);
      }
      setUnwrapPhase("done");
      onSold();
    } catch (e) {
      if (!mounted.current) return;
      setUnwrapPhase("failed");
      setUnwrapError(errText(e));
    }
  };

  const outputSymbol = quote ? (quote.tokenOut === "eth" ? "ETH" : quote.poolCurrency.symbol) : "ETH";
  const onward =
    quote && quote.tokenOut === "pool"
      ? onwardRouteForPoolCurrency(quote.poolCurrency.address)
      : null;
  const permitDeadline =
    quote !== null
      ? new Date(quote.permit.sigDeadline * 1000).toLocaleTimeString("en-US", {
          hour: "numeric",
          minute: "2-digit",
        })
      : null;

  return (
    <section
      className="panel mt-4 p-6 sm:p-8"
      aria-label={`Sell ${row.symbol} through Pixelpad`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-[family-name:var(--font-serif)] text-xl font-medium">
          Sell ${row.symbol}
        </p>
        <span className="font-mono text-[11px] text-[var(--dim)]">
          {row.balance !== null
            ? `${formatTokens(row.balance)} held`
            : "balance unknown"}
        </span>
      </div>
      <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
        Your wallet signs every step; Pixelpad never holds your keys
        or funds. Proceeds default to ETH. Selling is irreversible —
        the quote, the guard, and what you&apos;d receive are shown
        before anything is signed.
      </p>

      {balanceFailed && (
        <p role="alert" className="mt-4 text-sm font-medium text-[var(--red)]">
          Couldn&apos;t read this coin&apos;s on-chain balance — refresh
          the portfolio and try again.
        </p>
      )}

      {/* Size + output */}
      <div className="mt-5">
        <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
          How much
        </div>
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Sell size">
          {SELL_SIZES.map((pct) => (
            <button
              key={pct}
              type="button"
              aria-pressed={sizePct === pct}
              disabled={busy || phase === "done"}
              onClick={() => changeSize(pct)}
              className="px-chip px-4 py-2 text-[13px] disabled:opacity-60"
              style={
                sizePct === pct
                  ? {
                      borderColor: "var(--accent)",
                      color: "var(--text)",
                      background: "var(--surface-alt)",
                      fontWeight: 600,
                    }
                  : { color: "var(--dim)" }
              }
            >
              {pct}%
            </button>
          ))}
          <span className="ml-1 self-center font-mono text-[12px] text-[var(--dim)]">
            {amountTokens !== null
              ? `≈ ${formatTokens(amountTokens)} ${row.symbol}`
              : "—"}
          </span>
        </div>
      </div>

      <div className="mt-4">
        <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
          You receive
        </div>
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Sell output">
          <button
            type="button"
            aria-pressed={tokenOut === "eth"}
            disabled={busy || phase === "done"}
            onClick={() => changeOutput("eth")}
            className="px-chip px-4 py-2 text-[13px] disabled:opacity-60"
            style={
              tokenOut === "eth"
                ? {
                    borderColor: "var(--accent)",
                    color: "var(--text)",
                    background: "var(--surface-alt)",
                    fontWeight: 600,
                  }
                : { color: "var(--dim)" }
            }
          >
            ETH
          </button>
          <button
            type="button"
            aria-pressed={tokenOut === "pool"}
            disabled={busy || phase === "done" || !row.poolCurrencySymbol}
            onClick={() => changeOutput("pool")}
            className="px-chip px-4 py-2 text-[13px] disabled:opacity-60"
            style={
              tokenOut === "pool"
                ? {
                    borderColor: "var(--accent)",
                    color: "var(--text)",
                    background: "var(--surface-alt)",
                    fontWeight: 600,
                  }
                : { color: "var(--dim)" }
            }
          >
            {row.poolCurrencySymbol ?? "Pool currency"}
          </button>
          {tokenOut === "pool" && (
            <span className="self-center text-[12px] text-[var(--dim)]">
              Paid in the pool currency — convert to ETH after, as a
              separate step.
            </span>
          )}
        </div>
      </div>

      {/* Quote */}
      {phase === "quoting" && (
        <p className="mt-5 font-mono text-[12px] text-[var(--dim)]" aria-live="polite">
          Getting a quote…
        </p>
      )}

      {quote && phase !== "quoting" && (
        <div className="mt-5 space-y-3">
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 font-mono sm:grid-cols-3">
            <div>
              <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                You&apos;d receive
              </div>
              <div className="mt-1 text-[13px] text-[var(--text)]">
                {quote.tokenOut === "eth"
                  ? `${formatEth(quote.expectedOut)} ETH`
                  : `${formatTokens(quote.expectedOut)} ${quote.poolCurrency.symbol}`}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                Minimum (5% slip)
              </div>
              <div className="mt-1 text-[13px] text-[var(--text)]">
                {quote.tokenOut === "eth"
                  ? `${formatEth(quote.minOut)} ETH`
                  : `${formatTokens(quote.minOut)} ${quote.poolCurrency.symbol}`}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                Worth
              </div>
              <div className="mt-1 text-[13px] text-[var(--text)]">
                {fmtUsd(quote.usdValue)}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                Network fee
              </div>
              <div className="mt-1 text-[13px] text-[var(--text)]">
                {gasPlan
                  ? `≈ ${formatEth(Number(gasPlan.costWei) / 1e18)} ETH`
                  : "estimating…"}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-[0.18em] text-[var(--dim)]">
                Quote valid until
              </div>
              <div className="mt-1 text-[13px] text-[var(--text)]">
                {permitDeadline ?? "—"}
              </div>
            </div>
          </div>

          {/* Guard */}
          {quote.guard.status === "ok" && (
            <p className="font-mono text-[11px] leading-relaxed text-[var(--green)]">
              Quote checks out against the pool price
              {quote.guard.ratio !== null
                ? ` (${Math.round(quote.guard.ratio * 100)}% of implied).`
                : "."}
            </p>
          )}
          {quote.guard.status === "unknown" && (
            <p className="font-mono text-[11px] leading-relaxed text-[var(--yellow)]">
              Couldn&apos;t verify this quote against the pool price —{" "}
              {quote.guard.reason ?? "proceed with care."}
            </p>
          )}
          {quote.guard.status === "blocked" && (
            <div
              role="alert"
              className="p-4"
              style={{
                border: "1px solid var(--red)",
                borderRadius: 10,
                background: "var(--ink)",
              }}
            >
              <p className="text-sm font-medium text-[var(--red)]">
                Quote blocked — it&apos;s well below the pool price
              </p>
              <p className="mt-2 font-mono text-[12px] leading-relaxed text-[var(--dim)]">
                Quoted: {quote.guard.quoteOut.toFixed(6)} {outputSymbol}
                <br />
                Pool-implied:{" "}
                {quote.guard.impliedOut !== null
                  ? `${quote.guard.impliedOut.toFixed(6)} ${outputSymbol}`
                  : "—"}
                <br />
                Ratio:{" "}
                {quote.guard.ratio !== null
                  ? `${Math.round(quote.guard.ratio * 100)}%`
                  : "—"}{" "}
                (guard: 80%)
              </p>
              <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
                Likely a thin pool or a stale quote. The sell is
                stopped here — nothing is signed. Re-quote in a
                moment, or sell a smaller amount.
              </p>
            </div>
          )}
          {permitExpired && (
            <p role="alert" className="font-mono text-[11px] text-[var(--red)]">
              This quote&apos;s permit has expired — re-quote before
              selling.
            </p>
          )}

          {/* Steps */}
          <ol className="space-y-2 pt-1">
            <li className="flex items-center gap-3 text-[13px]">
              <span
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px]"
                style={{
                  border: "1px solid var(--border)",
                  color: needsApprove ? "var(--text)" : "var(--green)",
                }}
              >
                {needsApprove ? "1" : "✓"}
              </span>
              <span>
                Approve {row.symbol} for Permit2{" "}
                <span className="text-[var(--dim)]">
                  {needsApprove
                    ? "— one signature, once per coin"
                    : allowanceWei === null
                      ? "— couldn't check the allowance; the sell will tell you if it's needed"
                      : "— already approved, no signature needed"}
                </span>
              </span>
              {needsApprove && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void approve()}
                  className="btn-ghost ml-auto shrink-0 px-4 py-2 text-[13px] disabled:opacity-60"
                >
                  {phase === "approving" || phase === "approve-pending"
                    ? "Approving…"
                    : "Approve"}
                </button>
              )}
            </li>
            <li className="flex items-center gap-3 text-[13px]">
              <span
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px]"
                style={{
                  border: "1px solid var(--border)",
                  color: permitDone ? "var(--green)" : "var(--text)",
                }}
              >
                {permitDone ? "✓" : "2"}
              </span>
              <span>
                Sign permit{" "}
                <span className="text-[var(--dim)]">
                  {permitDone
                    ? "— signed and pre-flight checked"
                    : "— off-chain, no gas; then the swap is simulated before anything is sent"}
                </span>
              </span>
              {!permitDone && !needsApprove && (
                <button
                  type="button"
                  disabled={busy || guardBlocked || permitExpired}
                  onClick={() => void signPermit()}
                  className="btn-ghost ml-auto shrink-0 px-4 py-2 text-[13px] disabled:opacity-60"
                >
                  {phase === "permitting"
                    ? "Waiting for signature…"
                    : phase === "simulating"
                      ? "Checking…"
                      : "Sign permit"}
                </button>
              )}
            </li>
            <li className="flex items-center gap-3 text-[13px]">
              <span
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px]"
                style={{
                  border: "1px solid var(--border)",
                  color: phase === "done" ? "var(--green)" : "var(--text)",
                }}
              >
                {phase === "done" ? "✓" : "3"}
              </span>
              <span>
                Sell{" "}
                <span className="text-[var(--dim)]">
                  {amountTokens !== null
                    ? `${formatTokens(amountTokens)} ${row.symbol} → ${outputSymbol}`
                    : ""}
                </span>
              </span>
              {phase !== "done" && (
                <button
                  type="button"
                  disabled={
                    busy || !permitDone || guardBlocked || permitExpired
                  }
                  onClick={() => void sell()}
                  className="btn-accent ml-auto shrink-0 px-4 py-2 text-[13px] disabled:opacity-60"
                >
                  {phase === "sending"
                    ? "Waiting for signature…"
                    : phase === "pending"
                      ? "Confirming…"
                      : "Sell"}
                </button>
              )}
            </li>
          </ol>

          {sendTimedOut && wallet.via === "walletconnect" && (
            <div>
              <button
                type="button"
                onClick={() => wallet.openWalletApp()}
                className="btn-accent w-full px-4 py-3.5 text-[15px]"
              >
                Open {walletAppName}
              </button>
              <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
                The request may be waiting inside {walletAppName} —
                open it and check.
              </p>
            </div>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="mt-4 text-sm font-medium text-[var(--red)]">
          {error}
        </p>
      )}

      {phase !== "done" && phase !== "idle" && phase !== "quoting" && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void requestQuote(sizePct, tokenOut)}
          className="btn-ghost mt-4 px-4 py-2 text-[13px] disabled:opacity-60"
        >
          Re-quote
        </button>
      )}

      {/* Receipt */}
      {phase === "done" && quote && (
        <div
          className="mt-5 p-4 sm:p-5"
          style={{
            border: "1px solid var(--border)",
            borderRadius: 10,
            background: "var(--ink)",
          }}
        >
          <p className="text-sm font-medium text-[var(--green)]">
            Sold — received{" "}
            {received !== null
              ? quote.tokenOut === "eth"
                ? `${formatEth(received)} ETH`
                : `${formatTokens(received)} ${quote.poolCurrency.symbol}`
              : `${formatTokens(quote.expectedOut)} ${outputSymbol}`}
            {receivedExact ? "" : " (quoted amount — balance read failed)"}
          </p>
          {swapTxHash && (
            <p className="mt-2 font-mono text-[12px] text-[var(--dim)]">
              <a
                href={`https://basescan.org/tx/${swapTxHash}`}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                {shortAddr(swapTxHash)} on Basescan ↗
              </a>
            </p>
          )}
          {approveTxHash && (
            <p className="mt-1 font-mono text-[12px] text-[var(--dim)]">
              Approval:{" "}
              <a
                href={`https://basescan.org/tx/${approveTxHash}`}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                {shortAddr(approveTxHash)} ↗
              </a>
            </p>
          )}
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
            The portfolio above has been refreshed with the new
            balance.
          </p>

          {/* Onward conversion — separate, explicit, only when a
              route is verified. */}
          {quote.tokenOut === "pool" && onward && (
            <div className="mt-4">
              {onward.kind === "unwrap" && receivedWei !== null && receivedWei > 0n && (
                <>
                  {unwrapPhase === "idle" && (
                    <button
                      type="button"
                      onClick={() => void unwrapWeth()}
                      className="btn-ghost px-4 py-2 text-[13px]"
                    >
                      Unwrap {formatTokens(Number(receivedWei) / 1e18)} WETH to ETH (1:1)
                    </button>
                  )}
                  {unwrapPhase === "sending" && (
                    <p className="font-mono text-[12px] text-[var(--dim)]">
                      Waiting for the unwrap signature…
                    </p>
                  )}
                  {unwrapPhase === "pending" && (
                    <p className="font-mono text-[12px] text-[var(--dim)]">
                      Unwrap confirming…
                    </p>
                  )}
                  {unwrapPhase === "done" && (
                    <p className="text-sm font-medium text-[var(--green)]">
                      Unwrapped — received{" "}
                      {unwrappedEth !== null ? `${formatEth(unwrappedEth)} ETH` : "ETH"}.
                    </p>
                  )}
                  {unwrapPhase === "failed" && unwrapError && (
                    <p role="alert" className="text-sm font-medium text-[var(--red)]">
                      {unwrapError}
                    </p>
                  )}
                  {unwrapTxHash && (
                    <p className="mt-1 font-mono text-[12px] text-[var(--dim)]">
                      <a
                        href={`https://basescan.org/tx/${unwrapTxHash}`}
                        target="_blank"
                        rel="noreferrer"
                        className="underline"
                      >
                        {shortAddr(unwrapTxHash)} on Basescan ↗
                      </a>
                    </p>
                  )}
                </>
              )}
              {onward.kind === "sell" && receivedWei !== null && receivedWei > 0n && (
                <button
                  type="button"
                  onClick={() =>
                    onOnwardSell(
                      quote.poolCurrency.address,
                      quote.poolCurrency.symbol,
                      receivedWei,
                    )
                  }
                  className="btn-ghost px-4 py-2 text-[13px]"
                >
                  Sell {formatTokens(Number(receivedWei) / 1e18)}{" "}
                  {quote.poolCurrency.symbol} for ETH (separate quote)
                </button>
              )}
              {onward.kind === "none" && (
                <p className="text-[13px] leading-relaxed text-[var(--dim)]">
                  No verified route from {quote.poolCurrency.symbol} to
                  ETH — it stays in your wallet.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {phase === "failed" && (
        <button
          type="button"
          onClick={() => void requestQuote(sizePct, tokenOut)}
          className="btn-accent mt-4 px-5 py-2.5 text-sm"
        >
          Re-quote and try again
        </button>
      )}
    </section>
  );
}

function PortfolioRowView({
  row,
  buyOpen,
  onToggleBuy,
  sellOpen,
  onToggleSell,
  onSold,
}: {
  row: PortfolioRow;
  buyOpen: boolean;
  onToggleBuy: () => void;
  sellOpen: boolean;
  onToggleSell: () => void;
  onSold: () => void;
}) {
  const wallet = useWallet();
  const account = wallet.account;
  const change = changePct(row);
  const up = (change ?? 0) >= 0;
  const zoraUrl = `https://zora.co/coin/base:${row.address}`;
  // Onward sell: after a pool-currency sell, the received pool
  // token (ZORA, CC, …) can itself be sold for ETH through the
  // same SellPanel. The pool token is not a portfolio row, so a
  // synthetic row is built from /coin metadata + the on-chain
  // balance and rendered as a second SellPanel below.
  const [onwardRow, setOnwardRow] = useState<PortfolioRow | null>(null);
  const [onwardError, setOnwardError] = useState<string | null>(null);

  const openOnwardSell = async (
    poolAddress: string,
    poolSymbol: string,
    receivedWei: bigint,
  ) => {
    if (!account) return;
    setOnwardError(null);
    const [meta, balWei] = await Promise.all([
      fetchCoinMeta(poolAddress),
      erc20BalanceOf(poolAddress, account),
    ]);
    const balance = balWei !== null ? Number(balWei) / 1e18 : Number(receivedWei) / 1e18;
    if (!meta) {
      setOnwardError(
        `Couldn't read ${poolSymbol} from Zora — sell it from your wallet instead.`,
      );
      return;
    }
    setOnwardRow({
      address: poolAddress.toLowerCase(),
      name: meta.name,
      symbol: meta.symbol,
      balance,
      priceUsd: meta.priceUsd,
      marketCap: meta.marketCap,
      marketCapDelta24h: meta.marketCapDelta24h,
      poolCurrencySymbol: meta.poolCurrencySymbol,
      creatorHandle: meta.creatorHandle,
      imageUrl: meta.imageUrl,
      poolKey: meta.poolKey,
      valueUsd: meta.priceUsd !== null ? balance * meta.priceUsd : null,
    });
  };

  return (
    <div className="py-5">
      <div className="flex w-full items-center gap-4 text-left">
        <span
          className="shrink-0 overflow-hidden rounded-[10px]"
          style={{ border: "1px solid var(--border)" }}
        >
          <CoinArt imageUrl={row.imageUrl} seed={row.address} size={56} alt="" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-2.5">
            <span className="min-w-0 truncate font-[family-name:var(--font-serif)] text-[21px] font-medium leading-tight">
              {row.name}
            </span>
            <span className="min-w-0 truncate font-mono text-xs text-[var(--accent2)]">
              ${row.symbol}
            </span>
            {row.poolCurrencySymbol && (
              <span className="hidden font-mono text-[10px] uppercase tracking-[0.1em] text-[var(--dim)] sm:inline">
                · {row.poolCurrencySymbol}-paired
              </span>
            )}
          </span>
          <span className="mt-1 block truncate text-[13px] text-[var(--dim)]">
            {row.creatorHandle
              ? `@${row.creatorHandle}`
              : shortAddr(row.address)}
            {" · "}
            {row.balance !== null
              ? `${fmtTokens(row.balance)} held`
              : "balance check failed"}
            {row.priceUsd === null
              ? " · price unavailable"
              : ` · ${fmtPrice(row.priceUsd)}`}
          </span>
        </span>
        <span className="shrink-0 text-right">
          <span className="block text-[18px] font-bold leading-none tabular-nums">
            {row.valueUsd !== null ? fmtUsd(row.valueUsd) : "—"}
          </span>
          <span className="mt-1.5 block font-mono text-[11px]">
            <span className="font-semibold text-[var(--text)]">
              MC {fmtMcap(row.marketCap)}
            </span>{" "}
            <span style={{ color: up ? "var(--green)" : "var(--red)" }}>
              {change !== null ? fmtDelta(change) : "—"}
            </span>
          </span>
        </span>
      </div>

      <div className="mt-3 flex flex-wrap gap-2 pl-[72px]">
        <button
          type="button"
          onClick={onToggleBuy}
          aria-expanded={buyOpen}
          className="btn-ghost px-4 py-2 text-[13px]"
        >
          {buyOpen ? "Close buy panel" : "Buy more"}
        </button>
        <button
          type="button"
          onClick={onToggleSell}
          aria-expanded={sellOpen}
          className="btn-ghost px-4 py-2 text-[13px]"
        >
          {sellOpen ? "Close sell panel" : "Sell"}
        </button>
        <a
          href={zoraUrl}
          target="_blank"
          rel="noreferrer"
          className="btn-ghost px-4 py-2 text-[13px]"
        >
          Zora ↗
        </a>
        <a
          href={`https://basescan.org/token/${row.address}`}
          target="_blank"
          rel="noreferrer"
          className="btn-ghost px-4 py-2 text-[13px]"
        >
          Basescan ↗
        </a>
      </div>

      {sellOpen && (
        <div className="mt-4">
          <SellPanel
            row={row}
            onSold={onSold}
            onOnwardSell={(poolAddress, poolSymbol, receivedWei) =>
              void openOnwardSell(poolAddress, poolSymbol, receivedWei)
            }
          />
        </div>
      )}

      {onwardError && (
        <p role="alert" className="mt-4 text-sm font-medium text-[var(--red)]">
          {onwardError}
        </p>
      )}

      {onwardRow && (
        <div className="mt-4">
          <p className="mb-2 font-mono text-[11px] uppercase tracking-[0.18em] text-[var(--dim)]">
            Onward — convert the pool currency to ETH
          </p>
          <SellPanel
            row={onwardRow}
            onSold={() => {
              onSold();
              setOnwardRow(null);
            }}
            onOnwardSell={(poolAddress, poolSymbol, receivedWei) =>
              void openOnwardSell(poolAddress, poolSymbol, receivedWei)
            }
          />
        </div>
      )}

      {buyOpen && (
        <div className="mt-4">
          <BuyPanel
            address={row.address}
            symbol={row.symbol}
            zoraUrl={zoraUrl}
          />
        </div>
      )}
    </div>
  );
}
