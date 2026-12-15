import anchor from "@coral-xyz/anchor";
import type { Global } from "@pump-fun/pump-sdk";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type AccountInfo,
  type BlockhashWithExpiryBlockHeight,
  type Connection,
  type Keypair,
  type TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { createRequire } from "node:module";
import type { Config } from "../shared/config.js";
import type { Position } from "../shared/db.js";
import type { TokenDetected } from "../shared/messages.js";
import { expectedTokensOut, type CurveState } from "./strategy.js";

// The SDK's ESM build does not load under Node ESM (a dependency imports named
// exports from CommonJS anchor), so use its CommonJS build.
const pump = createRequire(import.meta.url)("@pump-fun/pump-sdk") as typeof import("@pump-fun/pump-sdk");
// Offline program: only builds instructions, the connection is never touched.
const pumpProgram = pump.getPumpProgram({} as Connection);
// anchor is CommonJS and its BN re-export is invisible to Node's named-export detection.
const { BN } = anchor;

export interface Trader {
  buy(t: TokenDetected, lamportsIn: bigint, minTokens: bigint): Promise<{ signature: string; tokens: bigint }>;
  /** `quoteLamports` is the engine's quote; a dry run reports it as the proceeds. */
  sell(p: Position, minLamportsOut: bigint, quoteLamports: bigint): Promise<{ signature: string; lamportsOut: bigint }>;
  /** Returns an unsubscribe function. */
  watchCurve(bondingCurve: string, cb: (c: CurveState) => void): () => void;
  /** Initial curve of a fresh coin, read from the Global account at start-up and cached. */
  initialCurve(): CurveState;
  /** The wallet's balance of `mint` (0 if it has no token account). Start-up only: one RPC call. */
  tokenBalance(mint: string, tokenProgram: string): Promise<bigint>;
}

/** Everything a transaction needs, all cached: building one makes no RPC call. */
export type TxContext = {
  global: Global;
  payer: Keypair;
  blockhash: string;
  tipAccount: PublicKey;
  tipLamports: number;
  priorityFeeMicroLamports: number;
};

const COMPUTE_UNIT_LIMIT = 200_000;
const BLOCKHASH_REFRESH_MS = 2_000;
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 500;
const JITO_TIMEOUT_MS = 5_000;
const CONFIRM_POLL_MS = 400;

/** A definitive failure: the tx landed and failed, or can no longer land. */
class TxFailed extends Error {}

function tokenProgramId(name: string): PublicKey {
  if (name === "spl-token") return TOKEN_PROGRAM_ID;
  if (name === "token-2022") return TOKEN_2022_PROGRAM_ID;
  throw new Error(`unknown token program: ${name}`);
}

const bn = (v: bigint) => new BN(v.toString());
const big = (v: { toString(): string }) => BigInt(v.toString());
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function decodeCurve(info: AccountInfo<Buffer>): CurveState {
  const c = pump.PUMP_SDK.decodeBondingCurve(info);
  return { virtualSolReserves: big(c.virtualQuoteReserves), virtualTokenReserves: big(c.virtualTokenReserves), complete: c.complete };
}

function signTx(ctx: TxContext, ixs: TransactionInstruction[]): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: ctx.payer.publicKey,
    recentBlockhash: ctx.blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: ctx.priorityFeeMicroLamports }),
      ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNIT_LIMIT }),
      ...ixs,
      SystemProgram.transfer({ fromPubkey: ctx.payer.publicKey, toPubkey: ctx.tipAccount, lamports: ctx.tipLamports }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign([ctx.payer]);
  return tx;
}

/** A listed Global buyback wallet, picked at random as the SDK does for SOL curves. */
function buybackRecipient(global: Global): PublicKey {
  const listed = global.buybackFeeRecipients.filter((k) => !k.equals(PublicKey.default));
  if (listed.length === 0) throw new Error("Global lists no buyback fee recipient");
  return listed[Math.floor(Math.random() * listed.length)]!;
}

/**
 * Block-0 buy, built from cached state only (the curve may not be visible to our RPC yet).
 * `buy_exact_sol_in` spends exactly `lamportsIn`, fees included, and requires at least
 * `minTokens`. The SDK has no builder for it: its accounts are the IDL's, resolved like the
 * SDK's `buy` (same fee recipient, creator vault and remaining accounts).
 */
export async function buildBuyTx(
  ctx: TxContext,
  t: TokenDetected,
  lamportsIn: bigint,
  minTokens: bigint,
): Promise<VersionedTransaction> {
  const mint = new PublicKey(t.mint);
  const user = ctx.payer.publicKey;
  const tokenProgram = tokenProgramId(t.tokenProgram);
  const associatedUser = getAssociatedTokenAddressSync(mint, user, true, tokenProgram);
  const buy = await pumpProgram.methods
    .buyExactSolIn(bn(lamportsIn), bn(minTokens), { 0: true }, { 0: false }) // track_volume, partial_fill
    .accountsPartial({
      feeRecipient: pump.getFeeRecipient(ctx.global, t.isMayhemMode),
      mint,
      associatedUser,
      user,
      creatorVault: pump.creatorVaultPda(new PublicKey(t.coinCreator)),
      tokenProgram,
    })
    .remainingAccounts([
      { pubkey: pump.bondingCurveV2Pda(mint), isWritable: false, isSigner: false },
      { pubkey: buybackRecipient(ctx.global), isWritable: true, isSigner: false },
    ])
    .instruction();
  return signTx(ctx, [
    createAssociatedTokenAccountIdempotentInstruction(user, associatedUser, user, mint, tokenProgram),
    buy,
  ]);
}

/** Sells the whole position for at least `minLamportsOut`, using the live curve account. */
export async function buildSellTx(
  ctx: TxContext,
  p: Position,
  curveInfo: AccountInfo<Buffer>,
  minLamportsOut: bigint,
): Promise<VersionedTransaction> {
  const curve = pump.PUMP_SDK.decodeBondingCurve(curveInfo);
  if (curve.complete) throw new Error(`bonding curve ${p.bondingCurve} is complete`);
  const ixs = await pump.PUMP_SDK.sellInstructions({
    global: ctx.global,
    bondingCurveAccountInfo: curveInfo,
    bondingCurve: curve,
    mint: new PublicKey(p.mint),
    user: ctx.payer.publicKey,
    amount: bn(p.tokens),
    solAmount: bn(minLamportsOut),
    slippage: 0, // min_sol_output = minLamportsOut exactly
    tokenProgram: tokenProgramId(p.tokenProgram),
    mayhemMode: curve.isMayhemMode,
    cashback: curve.isCashbackCoin,
  });
  return signTx(ctx, ixs);
}

async function jitoRpc(fetchFn: typeof fetch, blockEngineUrl: string, body: string): Promise<unknown> {
  const res = await fetchFn(`${blockEngineUrl.replace(/\/+$/, "")}/api/v1/bundles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(JITO_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`jito HTTP ${res.status}`);
  const json = (await res.json()) as { result?: unknown; error?: unknown };
  if (json.error !== undefined) throw new Error(`jito error: ${JSON.stringify(json.error)}`);
  return json.result;
}

export async function fetchTipAccounts(fetchFn: typeof fetch, blockEngineUrl: string): Promise<PublicKey[]> {
  const result = await jitoRpc(
    fetchFn,
    blockEngineUrl,
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTipAccounts", params: [] }),
  );
  if (!Array.isArray(result) || result.length === 0) throw new Error("jito getTipAccounts: no tip accounts");
  return result.map((a) => new PublicKey(String(a)));
}

export async function sendBundle(fetchFn: typeof fetch, blockEngineUrl: string, base64Tx: string): Promise<void> {
  await jitoRpc(
    fetchFn,
    blockEngineUrl,
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendBundle", params: [[base64Tx], { encoding: "base64" }] }),
  );
}

export async function createPumpTrader(
  cfg: Config,
  conn: Connection,
  wallet: Keypair | null,
  deps: { fetch?: typeof fetch; initialCurve?: CurveState; log?: (s: string) => void } = {},
): Promise<Trader> {
  const log = deps.log ?? console.log;
  const fetchFn = deps.fetch ?? fetch;
  if (!cfg.dryRun && !wallet) throw new Error("a wallet is required when DRY_RUN=false");

  // Live buys need Global (fee recipients, fresh curve); a dry run only for initialCurve().
  const global = !cfg.dryRun || !deps.initialCurve ? await new pump.OnlinePumpSdk(conn).fetchGlobal() : null;
  const initial: CurveState = deps.initialCurve ?? {
    virtualSolReserves: big(global!.initialVirtualSolReserves),
    virtualTokenReserves: big(global!.initialVirtualTokenReserves),
    complete: false,
  };

  function watchCurve(bondingCurve: string, cb: (c: CurveState) => void): () => void {
    const key = new PublicKey(bondingCurve);
    let updated = false;
    let closed = false;
    const emit = (info: AccountInfo<Buffer>) => {
      try {
        cb(decodeCurve(info));
      } catch (e) {
        log(`curve ${bondingCurve}: ${errMsg(e)}`);
      }
    };
    const id = conn.onAccountChange(
      key,
      (info) => {
        updated = true;
        emit(info);
      },
      { commitment: "processed" },
    );
    // One snapshot, so a resumed position is evaluated even if its curve no longer trades.
    conn.getAccountInfo(key, "processed").then(
      (info) => {
        if (info && !updated && !closed) emit(info);
      },
      (e) => log(`curve ${bondingCurve} snapshot failed: ${errMsg(e)}`),
    );
    return () => {
      closed = true;
      conn.removeAccountChangeListener(id).catch(() => {});
    };
  }

  if (cfg.dryRun) {
    // Simulated fills at the expected amounts (block-0 buy on the initial curve, sell at the
    // quote), not at the slippage floors, which would make every dry run look worse than live.
    return {
      async buy(t, lamportsIn, minTokens) {
        const tokens = expectedTokensOut(initial, lamportsIn, cfg.pumpFeeBps);
        log(`[DRY_RUN] buy ${t.symbol} ${t.mint}: ${lamportsIn} lamports for ${tokens} tokens (min ${minTokens}, not sent)`);
        return { signature: `dry-run-${t.mint}`, tokens };
      },
      async sell(p, minLamportsOut, quoteLamports) {
        log(`[DRY_RUN] sell ${p.mint}: ${p.tokens} tokens for ${quoteLamports} lamports (min ${minLamportsOut}, not sent)`);
        return { signature: `dry-run-${p.mint}`, lamportsOut: quoteLamports };
      },
      watchCurve,
      initialCurve: () => initial,
      // A dry run never buys, so the wallet never holds a dry-run position's tokens.
      tokenBalance: async () => 0n,
    };
  }

  const payer = wallet!;
  buybackRecipient(global!); // fail at start-up rather than on the first buy
  const tipAccounts = await fetchTipAccounts(fetchFn, cfg.jitoBlockEngineUrl);
  let latest: BlockhashWithExpiryBlockHeight = await conn.getLatestBlockhash("confirmed");
  setInterval(() => {
    conn.getLatestBlockhash("confirmed").then(
      (b) => {
        latest = b;
      },
      (e) => log(`blockhash refresh failed: ${errMsg(e)}`),
    );
  }, BLOCKHASH_REFRESH_MS).unref();
  log(`trader live: ${tipAccounts.length} jito tip accounts, wallet ${payer.publicKey.toBase58()}`);

  const context = (bh: BlockhashWithExpiryBlockHeight): TxContext => ({
    global: global!,
    payer,
    blockhash: bh.blockhash,
    tipAccount: tipAccounts[Math.floor(Math.random() * tipAccounts.length)]!,
    tipLamports: cfg.jitoTipLamports,
    priorityFeeMicroLamports: cfg.priorityFeeMicroLamports,
  });

  /**
   * Sends the same signed tx as a Jito bundle and through the RPC (same signature, so it
   * lands at most once). Fire and forget: a send error proves nothing (a timed-out Jito call
   * or an RPC 429/502 may already have forwarded the tx), so only confirm() decides.
   */
  function submit(tx: VersionedTransaction, skipPreflight: boolean): string {
    const raw = tx.serialize();
    const signature = bs58.encode(tx.signatures[0]!);
    sendBundle(fetchFn, cfg.jitoBlockEngineUrl, Buffer.from(raw).toString("base64")).catch((e) =>
      log(`jito send ${signature} failed: ${errMsg(e)}`),
    );
    conn
      .sendRawTransaction(raw, { skipPreflight, preflightCommitment: "processed" })
      .catch((e) => log(`rpc send ${signature} failed: ${errMsg(e)}`));
    return signature;
  }

  /**
   * Resolves once the tx is confirmed. Throws only on a definitive answer: the tx landed and
   * failed, or the blockhash expired and the tx is nowhere. RPC errors are retried.
   */
  async function confirm(signature: string, lastValidBlockHeight: number): Promise<void> {
    for (;;) {
      try {
        // Height first: once the confirmed height is past lastValidBlockHeight the tx can no
        // longer land, so a status read afterwards is final.
        const expired = (await conn.getBlockHeight("confirmed")) > lastValidBlockHeight;
        const status = (await conn.getSignatureStatuses([signature], { searchTransactionHistory: expired })).value[0];
        const level = status?.confirmationStatus;
        if (level === "confirmed" || level === "finalized") {
          if (status!.err) throw new TxFailed(`tx ${signature} failed: ${JSON.stringify(status!.err)}`);
          return;
        }
        if (expired && !status) throw new TxFailed(`tx ${signature} did not land before its blockhash expired`);
      } catch (e) {
        if (e instanceof TxFailed) throw e;
        log(`confirm ${signature}: ${errMsg(e)}, retrying`);
      }
      await sleep(CONFIRM_POLL_MS);
    }
  }

  async function readOr(what: string, read: () => Promise<bigint | null>, fallback: bigint): Promise<bigint> {
    for (let i = 0; i < READ_ATTEMPTS; i++) {
      if (i > 0) await sleep(READ_RETRY_MS);
      try {
        const v = await read();
        if (v !== null) return v;
      } catch (e) {
        log(`read ${what} failed: ${errMsg(e)}`);
      }
    }
    log(`could not read ${what}, using ${fallback}`);
    return fallback;
  }

  return {
    async buy(t, lamportsIn, minTokens) {
      const bh = latest;
      const tx = await buildBuyTx(context(bh), t, lamportsIn, minTokens);
      // No preflight: at block 0 the RPC may not see the new curve yet and would reject the buy.
      const signature = submit(tx, true);
      log(`buy ${t.mint} sent: ${signature}`);
      await confirm(signature, bh.lastValidBlockHeight);
      const ata = getAssociatedTokenAddressSync(new PublicKey(t.mint), payer.publicKey, true, tokenProgramId(t.tokenProgram));
      // buy_exact_sol_in delivers at least minTokens: the safe floor if the read fails.
      const tokens = await readOr(
        `token balance of ${ata.toBase58()}`,
        async () => BigInt((await conn.getTokenAccountBalance(ata, "confirmed")).value.amount),
        minTokens,
      );
      return { signature, tokens };
    },

    async sell(p, minLamportsOut) {
      const info = await conn.getAccountInfo(new PublicKey(p.bondingCurve), "processed");
      if (!info) throw new Error(`bonding curve ${p.bondingCurve} not found`);
      const bh = latest;
      const tx = await buildSellTx(context(bh), p, info, minLamportsOut);
      // Preflight on: a failing sell never lands (the RPC rejects it, Jito drops failing
      // bundles), so retries on each curve update do not burn fees.
      const signature = submit(tx, false);
      log(`sell ${p.mint} sent: ${signature}`);
      await confirm(signature, bh.lastValidBlockHeight);
      // Proceeds = wallet delta + network fee + tip (the wallet pays both in this tx).
      const lamportsOut = await readOr(
        `sell proceeds of ${signature}`,
        async () => {
          const r = await conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
          if (!r?.meta) return null;
          return BigInt(r.meta.postBalances[0]! - r.meta.preBalances[0]! + r.meta.fee + cfg.jitoTipLamports);
        },
        minLamportsOut,
      );
      return { signature, lamportsOut };
    },

    watchCurve,
    initialCurve: () => initial,

    async tokenBalance(mint, tokenProgram) {
      const programId = tokenProgramId(tokenProgram);
      const ata = getAssociatedTokenAddressSync(new PublicKey(mint), payer.publicKey, true, programId);
      const info = await conn.getAccountInfo(ata, "confirmed");
      return info ? unpackAccount(ata, info, programId).amount : 0n;
    },
  };
}
