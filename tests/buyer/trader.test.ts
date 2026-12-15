import { BN, type BorshInstructionCoder } from "@coral-xyz/anchor";
import {
  ACCOUNT_SIZE,
  AccountLayout,
  AccountState,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  type AccountInfo,
  type Connection,
  type VersionedTransaction,
} from "@solana/web3.js";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { expectedTokensOut, type CurveState } from "../../src/buyer/strategy.js";
import {
  buildBuyTx,
  buildSellTx,
  createPumpTrader,
  fetchTipAccounts,
  sendBundle,
  type TxContext,
} from "../../src/buyer/trader.js";
import type { Config } from "../../src/shared/config.js";
import type { Position } from "../../src/shared/db.js";
import type { TokenDetected } from "../../src/shared/messages.js";

type PumpSdk = typeof import("@pump-fun/pump-sdk");
const require = createRequire(import.meta.url);
const sdk = require("@pump-fun/pump-sdk") as PumpSdk;
const localIdl = require("../../src/idl/pump.json") as { instructions: { name: string; discriminator: number[] }[] };
const ixCoder = sdk.getPumpProgram({} as Connection).coder.instruction as unknown as BorshInstructionCoder;

const pk = () => Keypair.generate().publicKey;
const CURVE: CurveState = { virtualSolReserves: 30_000_000_000n, virtualTokenReserves: 1_073_000_000_000_000n, complete: false };

const cfg = {
  jitoBlockEngineUrl: "https://jito.invalid",
  jitoTipLamports: 1_000_000,
  priorityFeeMicroLamports: 500_000,
  pumpFeeBps: 100,
  dryRun: true,
} as Config;

const token = (o: Partial<TokenDetected> = {}): TokenDetected => ({
  type: "token_detected",
  mint: pk().toBase58(),
  bondingCurve: pk().toBase58(),
  creator: pk().toBase58(),
  coinCreator: pk().toBase58(),
  isMayhemMode: false,
  tokenProgram: "token-2022",
  symbol: "T",
  signature: "sig",
  detectedAtMs: 0,
  ...o,
});

const position = (o: Partial<Position> = {}): Position => ({
  mint: pk().toBase58(),
  bondingCurve: pk().toBase58(),
  tokenProgram: "spl-token",
  creator: pk().toBase58(),
  lamportsIn: 100_000_000,
  tokens: 1234n,
  status: "open",
  buySig: "b",
  sellSig: null,
  lamportsOut: null,
  ...o,
});

/** A Connection that fails the test on any use. */
const noRpc = new Proxy({} as Connection, {
  get(_t, prop) {
    throw new Error(`unexpected RPC use: ${String(prop)}`);
  },
});

/** Legacy 83-byte BondingCurve layout, which PumpSdk.decodeBondingCurve accepts. */
function curveAccount(o: { vSol: bigint; vTok: bigint; complete?: boolean; creator?: PublicKey }): AccountInfo<Buffer> {
  const disc = Buffer.from(sdk.pumpIdl.accounts.find((a) => a.name === "BondingCurve")!.discriminator);
  const body = Buffer.alloc(75);
  body.writeBigUInt64LE(o.vTok, 0);
  body.writeBigUInt64LE(o.vSol, 8);
  body.writeUInt8(o.complete ? 1 : 0, 40);
  (o.creator ?? pk()).toBuffer().copy(body, 41);
  return { data: Buffer.concat([disc, body]), owner: sdk.PUMP_PROGRAM_ID, lamports: 1, executable: false };
}

/** One fee recipient per list (zero keys are skipped), so recipient picks are deterministic. */
function fakeGlobal() {
  return {
    feeRecipient: pk(),
    feeRecipients: [PublicKey.default],
    reservedFeeRecipient: pk(),
    reservedFeeRecipients: [PublicKey.default],
    buybackFeeRecipients: [pk(), PublicKey.default],
    initialVirtualTokenReserves: new BN(CURVE.virtualTokenReserves.toString()),
    initialVirtualSolReserves: new BN(CURVE.virtualSolReserves.toString()),
    // The global feature flag must not make every coin a mayhem coin.
    mayhemModeEnabled: true,
  } as unknown as import("@pump-fun/pump-sdk").Global;
}

function ctx(): TxContext & { global: ReturnType<typeof fakeGlobal> } {
  return {
    global: fakeGlobal(),
    payer: Keypair.generate(),
    blockhash: Keypair.generate().publicKey.toBase58(),
    tipAccount: pk(),
    tipLamports: 1_000_000,
    priorityFeeMicroLamports: 500_000,
  };
}

const decompile = (tx: VersionedTransaction) => TransactionMessage.decompile(tx.message).instructions;

describe("pump trader, dry run", () => {
  it("buys and sells without fetch or RPC and returns the expected amounts", async () => {
    const fetch = vi.fn();
    const logs: string[] = [];
    const trader = await createPumpTrader(cfg, noRpc, null, {
      fetch: fetch as unknown as typeof globalThis.fetch,
      initialCurve: CURVE,
      log: (s) => logs.push(s),
    });
    expect(trader.initialCurve()).toEqual(CURVE);

    const t = token();
    // Expected amounts, not the slippage floors: a dry run should not look worse than a live one.
    const expected = expectedTokensOut(CURVE, 100_000_000n, cfg.pumpFeeBps);
    expect(expected).toBeGreaterThan(42n);
    expect(await trader.buy(t, 100_000_000n, 42n)).toEqual({ signature: `dry-run-${t.mint}`, tokens: expected });
    const p = position();
    expect(await trader.sell(p, 777n, 1_000n)).toEqual({ signature: `dry-run-${p.mint}`, lamportsOut: 1_000n });

    // Nothing was ever bought: a pending dry-run position always settles as failed.
    expect(await trader.tokenBalance(t.mint, "spl-token")).toBe(0n);

    expect(fetch).not.toHaveBeenCalled();
    expect(logs.some((l) => l.includes("DRY_RUN") && l.includes(t.mint))).toBe(true);
    expect(logs.some((l) => l.includes("DRY_RUN") && l.includes(p.mint))).toBe(true);
  });

  it("refuses to start live without a wallet", async () => {
    await expect(
      createPumpTrader({ ...cfg, dryRun: false }, noRpc, null, { initialCurve: CURVE }),
    ).rejects.toThrow(/wallet/i);
  });
});

describe("pump trader, watchCurve", () => {
  function fakeConn(snapshot: AccountInfo<Buffer> | null) {
    let listener: ((info: AccountInfo<Buffer>) => void) | null = null;
    let resolveSnap!: (v: AccountInfo<Buffer> | null) => void;
    const snapPromise = new Promise<AccountInfo<Buffer> | null>((r) => (resolveSnap = r));
    const conn = {
      onAccountChange: vi.fn((_pk: PublicKey, cb: (info: AccountInfo<Buffer>) => void) => {
        listener = cb;
        return 7;
      }),
      removeAccountChangeListener: vi.fn(async () => {}),
      getAccountInfo: vi.fn(() => snapPromise),
    };
    return {
      conn: conn as unknown as Connection,
      raw: conn,
      update: (info: AccountInfo<Buffer>) => listener!(info),
      resolveSnapshot: () => resolveSnap(snapshot),
    };
  }

  it("decodes processed account updates and unsubscribes", async () => {
    const f = fakeConn(null);
    const trader = await createPumpTrader(cfg, f.conn, null, { initialCurve: CURVE, log: () => {} });
    const seen: CurveState[] = [];
    const curve = pk().toBase58();
    const stop = trader.watchCurve(curve, (c) => seen.push(c));

    const [subKey, , subCfg] = f.raw.onAccountChange.mock.calls[0]! as unknown as [PublicKey, unknown, unknown];
    expect(subKey.toBase58()).toBe(curve);
    expect(subCfg).toEqual({ commitment: "processed" });

    f.update(curveAccount({ vSol: 40n, vTok: 900n }));
    f.update(curveAccount({ vSol: 50n, vTok: 800n, complete: true }));
    expect(seen).toEqual([
      { virtualSolReserves: 40n, virtualTokenReserves: 900n, complete: false },
      { virtualSolReserves: 50n, virtualTokenReserves: 800n, complete: true },
    ]);
    stop();
    expect(f.raw.removeAccountChangeListener).toHaveBeenCalledWith(7);
  });

  it("emits the current account once when no update came first", async () => {
    const f = fakeConn(curveAccount({ vSol: 60n, vTok: 700n }));
    const trader = await createPumpTrader(cfg, f.conn, null, { initialCurve: CURVE, log: () => {} });
    const seen: CurveState[] = [];
    trader.watchCurve(pk().toBase58(), (c) => seen.push(c));
    f.resolveSnapshot();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({ virtualSolReserves: 60n, virtualTokenReserves: 700n, complete: false });
  });

  it("drops the snapshot when a live update arrived first", async () => {
    const f = fakeConn(curveAccount({ vSol: 60n, vTok: 700n }));
    const trader = await createPumpTrader(cfg, f.conn, null, { initialCurve: CURVE, log: () => {} });
    const seen: CurveState[] = [];
    trader.watchCurve(pk().toBase58(), (c) => seen.push(c));
    f.update(curveAccount({ vSol: 70n, vTok: 600n }));
    f.resolveSnapshot();
    await new Promise((r) => setImmediate(r));
    expect(seen.map((c) => c.virtualSolReserves)).toEqual([70n]);
  });

  it("logs and survives an undecodable account", async () => {
    const f = fakeConn(null);
    const logs: string[] = [];
    const trader = await createPumpTrader(cfg, f.conn, null, { initialCurve: CURVE, log: (s) => logs.push(s) });
    const cb = vi.fn();
    trader.watchCurve(pk().toBase58(), cb);
    f.update({ data: Buffer.alloc(3), owner: sdk.PUMP_PROGRAM_ID, lamports: 1, executable: false });
    expect(cb).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
  });
});

describe("pump trader, transaction building (offline)", () => {
  it("builds the block-0 buy from cached state only", async () => {
    const c = ctx();
    const t = token();
    const tx = await buildBuyTx(c, t, 100_000_000n, 2_000_000n);
    const ixs = decompile(tx);

    expect(tx.message.recentBlockhash).toBe(c.blockhash);
    expect(tx.signatures).toHaveLength(1);
    expect(tx.message.staticAccountKeys[0]!.equals(c.payer.publicKey)).toBe(true);

    expect(ixs.map((ix) => ix.programId.toBase58())).toEqual([
      ComputeBudgetProgram.programId.toBase58(),
      ComputeBudgetProgram.programId.toBase58(),
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      sdk.PUMP_PROGRAM_ID.toBase58(),
      SystemProgram.programId.toBase58(),
    ]);
    // createAssociatedTokenAccountIdempotent under the coin's token program
    expect(ixs[2]!.data).toEqual(Buffer.from([1]));
    expect(ixs[2]!.keys[5]!.pubkey.equals(TOKEN_2022_PROGRAM_ID)).toBe(true);

    const buy = ixs[3]!;
    const disc = localIdl.instructions.find((i) => i.name === "buy_exact_sol_in")!.discriminator;
    expect([...buy.data.subarray(0, 8)]).toEqual(disc);
    const decoded = ixCoder.decode(buy.data) as { name: string; data: Record<string, unknown> };
    expect(decoded.name).toBe("buyExactSolIn");
    expect(String(decoded.data.spendableSolIn)).toBe("100000000");
    expect(String(decoded.data.minTokensOut)).toBe("2000000");
    expect(decoded.data.trackVolume).toEqual({ 0: true });
    expect(decoded.data.partialFill).toEqual({ 0: false });
    const keys = buy.keys.map((k) => k.pubkey.toBase58());
    expect(keys[2]).toBe(t.mint);
    expect(keys[3]).toBe(sdk.bondingCurvePda(new PublicKey(t.mint)).toBase58());
    expect(keys[6]).toBe(c.payer.publicKey.toBase58());
    expect(keys[8]).toBe(TOKEN_2022_PROGRAM_ID.toBase58());
    expect(keys[9]).toBe(sdk.creatorVaultPda(new PublicKey(t.coinCreator)).toBase58());
    expect(keys[1]).toBe(c.global.feeRecipient.toBase58());

    // Same accounts, flags and remaining accounts as the SDK's own `buy` builder.
    const sdkBuy = await sdk.PUMP_SDK.getBuyInstructionRaw({
      user: c.payer.publicKey,
      mint: new PublicKey(t.mint),
      creator: new PublicKey(t.coinCreator),
      amount: new BN(1),
      solAmount: new BN(1),
      feeRecipient: c.global.feeRecipient,
      buybackFeeRecipient: c.global.buybackFeeRecipients[0]!,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    });
    const meta = (ks: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[]) =>
      ks.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]);
    expect(meta(buy.keys)).toEqual(meta(sdkBuy.keys));

    const tip = ixs[4]!;
    expect(tip.keys[0]!.pubkey.equals(c.payer.publicKey)).toBe(true);
    expect(tip.keys[1]!.pubkey.equals(c.tipAccount)).toBe(true);
    expect(tip.data.readBigUInt64LE(4)).toBe(1_000_000n);
  });

  it("pays the mayhem fee recipient for a mayhem coin", async () => {
    const c = ctx();
    const ixs = decompile(await buildBuyTx(c, token({ isMayhemMode: true }), 1n, 1n));
    expect(ixs[3]!.keys[1]!.pubkey.equals(c.global.reservedFeeRecipient)).toBe(true);
  });

  it("refuses to build a buy when Global lists no buyback recipient", async () => {
    const c = ctx();
    c.global.buybackFeeRecipients = [PublicKey.default];
    await expect(buildBuyTx(c, token(), 1n, 1n)).rejects.toThrow(/buyback/);
  });

  it("builds the sell from the live curve account", async () => {
    const c = ctx();
    const creator = pk();
    const p = position({ tokens: 5_000n });
    const tx = await buildSellTx(c, p, curveAccount({ vSol: 1n, vTok: 1n, creator }), 900n);
    const ixs = decompile(tx);
    expect(ixs).toHaveLength(4);
    const sell = ixs[2]!;
    expect(sell.programId.equals(sdk.PUMP_PROGRAM_ID)).toBe(true);
    const decoded = ixCoder.decode(sell.data) as { name: string; data: Record<string, BN> };
    expect(decoded.name).toBe("sell");
    expect(decoded.data.amount!.toString()).toBe("5000");
    expect(decoded.data.minSolOutput!.toString()).toBe("900");
    expect(sell.keys[8]!.pubkey.equals(sdk.creatorVaultPda(creator))).toBe(true);
  });

  it("refuses to sell on a complete curve", async () => {
    await expect(
      buildSellTx(ctx(), position(), curveAccount({ vSol: 1n, vTok: 1n, complete: true }), 1n),
    ).rejects.toThrow(/complete/);
  });
});

describe("jito client", () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

  it("fetches tip accounts by JSON-RPC on /api/v1/bundles", async () => {
    const a = pk().toBase58();
    const fetch = vi.fn(async () => ok({ jsonrpc: "2.0", id: 1, result: [a] }));
    const accounts = await fetchTipAccounts(fetch as unknown as typeof globalThis.fetch, "https://be.example/");
    expect(accounts.map((k) => k.toBase58())).toEqual([a]);
    const [url, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://be.example/api/v1/bundles");
    expect(init.method).toBe("POST");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body as string)).toEqual({ jsonrpc: "2.0", id: 1, method: "getTipAccounts", params: [] });
  });

  it("rejects an empty tip account list", async () => {
    const fetch = vi.fn(async () => ok({ jsonrpc: "2.0", id: 1, result: [] }));
    await expect(fetchTipAccounts(fetch as unknown as typeof globalThis.fetch, "https://be.example")).rejects.toThrow();
  });

  it("sends a base64 bundle with the exact body", async () => {
    const fetch = vi.fn(async () => ok({ jsonrpc: "2.0", id: 1, result: "bundle-id" }));
    await sendBundle(fetch as unknown as typeof globalThis.fetch, "https://be.example", "AQID");
    const [url, init] = fetch.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://be.example/api/v1/bundles");
    expect(init.body).toBe('{"jsonrpc":"2.0","id":1,"method":"sendBundle","params":[["AQID"],{"encoding":"base64"}]}');
  });

  it("throws on a JSON-RPC error from sendBundle", async () => {
    const fetch = vi.fn(async () => ok({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad" } }));
    await expect(sendBundle(fetch as unknown as typeof globalThis.fetch, "https://be.example", "AQID")).rejects.toThrow(/bad/);
  });
});

describe("pump trader, live send and confirm (fake RPC, fake Jito)", () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

  /** A Global account as the RPC returns it, built with the SDK's own layout. */
  function globalAccount(): AccountInfo<Buffer> {
    const disc = Buffer.from(sdk.pumpIdl.accounts.find((a) => a.name === "Global")!.discriminator);
    const info = (data: Buffer) => ({ data, owner: sdk.PUMP_PROGRAM_ID, lamports: 1, executable: false });
    const g = sdk.PUMP_SDK.decodeGlobal(info(disc)); // zero-padded: every field at its default
    g.feeRecipient = pk();
    g.buybackFeeRecipients[0] = pk();
    g.initialVirtualSolReserves = new BN(CURVE.virtualSolReserves.toString());
    g.initialVirtualTokenReserves = new BN(CURVE.virtualTokenReserves.toString());
    const coderTypes = sdk.getPumpProgram({} as Connection).coder.types as unknown as {
      typeLayouts: Map<string, { encode(v: unknown, b: Buffer): number }>;
    };
    const buf = Buffer.alloc(4096);
    const len = coderTypes.typeLayouts.get("global")!.encode(g, buf);
    return info(Buffer.concat([disc, buf.subarray(0, len)]));
  }

  function live(o: { status: "confirmed" | null; blockHeight: number; curve?: AccountInfo<Buffer> }) {
    const global = globalAccount();
    const raw = {
      getAccountInfo: vi.fn(async (key: PublicKey) => (key.equals(sdk.GLOBAL_PDA) ? global : (o.curve ?? null))),
      getLatestBlockhash: vi.fn(async () => ({ blockhash: pk().toBase58(), lastValidBlockHeight: 100 })),
      sendRawTransaction: vi.fn(async (_raw: Uint8Array, _opts: { skipPreflight: boolean }) => {
        throw new Error("502 Bad Gateway");
      }),
      getBlockHeight: vi.fn(async () => o.blockHeight),
      getSignatureStatuses: vi.fn(async () => ({
        context: { slot: 1 },
        value: [o.status ? { slot: 1, confirmations: 1, err: null, confirmationStatus: o.status } : null],
      })),
      getTokenAccountBalance: vi.fn(async () => ({
        context: { slot: 1 },
        value: { amount: "4242", decimals: 6, uiAmount: null },
      })),
      getTransaction: vi.fn(async () => ({ meta: { preBalances: [1_000_000_000], postBalances: [1_150_000_000], fee: 5_000 } })),
    };
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const { method } = JSON.parse(init.body as string) as { method: string };
      if (method === "getTipAccounts") return ok({ jsonrpc: "2.0", id: 1, result: [pk().toBase58()] });
      throw new DOMException("This operation was aborted", "AbortError");
    });
    const logs: string[] = [];
    const wallet = Keypair.generate();
    const start = () =>
      createPumpTrader({ ...cfg, dryRun: false }, raw as unknown as Connection, wallet, {
        fetch: fetch as unknown as typeof globalThis.fetch,
        log: (s) => logs.push(s),
      });
    return { raw, fetch, logs, wallet, start };
  }

  it("buy resolves with the ATA amount when both sends failed but the tx landed", async () => {
    const f = live({ status: "confirmed", blockHeight: 50 });
    const trader = await f.start();
    const r = await trader.buy(token(), 100_000_000n, 1_000n);
    expect(r.tokens).toBe(4242n);
    expect(r.signature.length).toBeGreaterThan(60);
    expect(f.raw.sendRawTransaction.mock.calls[0]![1]).toMatchObject({ skipPreflight: true });
    await vi.waitFor(() => {
      expect(f.logs.some((l) => l.includes("jito send") && l.includes("aborted"))).toBe(true);
      expect(f.logs.some((l) => l.includes("rpc send") && l.includes("502"))).toBe(true);
    });
  });

  it("buy throws when both sends failed and the blockhash expired with no status", async () => {
    const f = live({ status: null, blockHeight: 101 });
    const trader = await f.start();
    await expect(trader.buy(token(), 100_000_000n, 1_000n)).rejects.toThrow(/did not land/);
    expect(f.raw.getTokenAccountBalance).not.toHaveBeenCalled();
  });

  it("retries confirmation after an RPC error instead of failing the buy", async () => {
    const f = live({ status: "confirmed", blockHeight: 50 });
    f.raw.getBlockHeight.mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const trader = await f.start();
    expect((await trader.buy(token(), 100_000_000n, 1_000n)).tokens).toBe(4242n);
    expect(f.raw.getBlockHeight).toHaveBeenCalledTimes(2);
    expect(f.logs.some((l) => l.includes("429") && l.includes("retrying"))).toBe(true);
  });

  it("buy throws when the tx landed and failed on chain", async () => {
    const f = live({ status: "confirmed", blockHeight: 50 });
    f.raw.getSignatureStatuses.mockResolvedValue({
      context: { slot: 1 },
      value: [{ slot: 1, confirmations: 1, err: { InstructionError: [3, { Custom: 6002 }] }, confirmationStatus: "confirmed" }],
    } as never);
    const trader = await f.start();
    await expect(trader.buy(token(), 100_000_000n, 1_000n)).rejects.toThrow(/failed: .*6002/);
  });

  it("tokenBalance reads the wallet's ATA under the coin's token program, 0 when it does not exist", async () => {
    const f = live({ status: "confirmed", blockHeight: 50 });
    const trader = await f.start();
    const mint = pk();
    const ata = getAssociatedTokenAddressSync(mint, f.wallet.publicKey, true, TOKEN_2022_PROGRAM_ID);
    const data = Buffer.alloc(ACCOUNT_SIZE);
    AccountLayout.encode(
      {
        mint,
        owner: f.wallet.publicKey,
        amount: 31_337n,
        delegateOption: 0,
        delegate: PublicKey.default,
        state: AccountState.Initialized,
        isNativeOption: 0,
        isNative: 0n,
        delegatedAmount: 0n,
        closeAuthorityOption: 0,
        closeAuthority: PublicKey.default,
      },
      data,
    );
    f.raw.getAccountInfo.mockImplementation(async (key: PublicKey) =>
      key.equals(ata) ? { data, owner: TOKEN_2022_PROGRAM_ID, lamports: 1, executable: false } : null,
    );
    expect(await trader.tokenBalance(mint.toBase58(), "token-2022")).toBe(31_337n);
    expect(f.raw.getAccountInfo).toHaveBeenLastCalledWith(ata, "confirmed");
    expect(await trader.tokenBalance(pk().toBase58(), "token-2022")).toBe(0n);
  });

  it("sell resolves with the proceeds when both sends failed but the tx landed", async () => {
    const p = position({ tokens: 5_000n });
    const f = live({ status: "confirmed", blockHeight: 50, curve: curveAccount({ vSol: 1n, vTok: 1n }) });
    const trader = await f.start();
    const r = await trader.sell(p, 900n, 1_000n);
    expect(r.lamportsOut).toBe(150_000_000n + 5_000n + BigInt(cfg.jitoTipLamports));
    expect(f.raw.sendRawTransaction.mock.calls[0]![1]).toMatchObject({ skipPreflight: false });
  });
});
