import { describe, expect, it } from "vitest";
import { createBuyerEngine } from "../../src/buyer/engine.js";
import {
  expectedTokensOut,
  minTokensWithSlippage,
  quoteSellLamports,
  type CurveState,
} from "../../src/buyer/strategy.js";
import type { Trader } from "../../src/buyer/trader.js";
import type { Config } from "../../src/shared/config.js";
import { openDb, type Db, type Position } from "../../src/shared/db.js";
import type { TokenDetected } from "../../src/shared/messages.js";

const INITIAL: CurveState = {
  virtualSolReserves: 30_000_000_000n,
  virtualTokenReserves: 1_073_000_000_000_000n,
  complete: false,
};
const scaled = (k: bigint): CurveState => ({ ...INITIAL, virtualSolReserves: INITIAL.virtualSolReserves * k });

const cfg = {
  buyLamports: 100_000_000,
  slippageBps: 3000,
  sellSlippageBps: 1000,
  takeProfitX: 2,
  maxOpenPositions: 3,
  pumpFeeBps: 100,
  dryRun: true,
} as Config;

const MIN_TOKENS = minTokensWithSlippage(
  expectedTokensOut(INITIAL, BigInt(cfg.buyLamports), cfg.pumpFeeBps),
  cfg.slippageBps,
);

type Deferred<T> = { promise: Promise<T>; resolve(v: T): void; reject(e: Error): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeTrader implements Trader {
  buys: { t: TokenDetected; lamportsIn: bigint; minTokens: bigint }[] = [];
  sells: { p: Position; minLamportsOut: bigint }[] = [];
  watchers = new Map<string, (c: CurveState) => void>();
  watchCalls: string[] = [];
  unsubscribed: string[] = [];
  buyImpl: (t: TokenDetected, minTokens: bigint) => Promise<{ signature: string; tokens: bigint }> = async (
    t,
    minTokens,
  ) => ({ signature: `buy-${t.mint}`, tokens: minTokens });
  sellImpl: (p: Position, min: bigint) => Promise<{ signature: string; lamportsOut: bigint }> = async (p, min) => ({
    signature: `sell-${p.mint}`,
    lamportsOut: min,
  });

  buy(t: TokenDetected, lamportsIn: bigint, minTokens: bigint) {
    this.buys.push({ t, lamportsIn, minTokens });
    return this.buyImpl(t, minTokens);
  }
  sell(p: Position, minLamportsOut: bigint) {
    this.sells.push({ p, minLamportsOut });
    return this.sellImpl(p, minLamportsOut);
  }
  watchCurve(bondingCurve: string, cb: (c: CurveState) => void) {
    this.watchCalls.push(bondingCurve);
    this.watchers.set(bondingCurve, cb);
    return () => {
      this.watchers.delete(bondingCurve);
      this.unsubscribed.push(bondingCurve);
    };
  }
  initialCurve() {
    return INITIAL;
  }
  push(bondingCurve: string, c: CurveState) {
    this.watchers.get(bondingCurve)?.(c);
  }
}

const token = (n: number): TokenDetected => ({
  type: "token_detected",
  mint: `Mint${n}`,
  bondingCurve: `Curve${n}`,
  creator: `Wallet${n}`,
  coinCreator: `CoinCreator${n}`,
  isMayhemMode: false,
  tokenProgram: "spl-token",
  symbol: `T${n}`,
  signature: `Sig${n}`,
  detectedAtMs: 0,
});

const flush = () => new Promise<void>((r) => setImmediate(r));

function setup(db: Db = openDb(":memory:")) {
  const trader = new FakeTrader();
  const logs: string[] = [];
  const engine = createBuyerEngine({ db, trader, cfg, log: (s) => logs.push(s) });
  const position = (mint: string) => db.listPositions(["pending", "open", "closed", "stuck", "failed"]).find((p) => p.mint === mint);
  return { db, trader, logs, engine, position };
}

describe("buyer engine", () => {
  it("buys with slippage-floored minTokens and opens the position", async () => {
    const { trader, engine, position } = setup();
    await engine.onToken(token(1));
    expect(trader.buys).toHaveLength(1);
    expect(trader.buys[0]!.lamportsIn).toBe(100_000_000n);
    expect(trader.buys[0]!.minTokens).toBe(MIN_TOKENS);
    expect(position("Mint1")).toEqual({
      mint: "Mint1",
      bondingCurve: "Curve1",
      tokenProgram: "spl-token",
      creator: "CoinCreator1",
      lamportsIn: 100_000_000,
      tokens: MIN_TOKENS,
      status: "open",
      buySig: "buy-Mint1",
      sellSig: null,
      lamportsOut: null,
    });
    expect(trader.watchCalls).toEqual(["Curve1"]);
  });

  it("keeps the position pending until buy resolves", async () => {
    const { trader, engine, position } = setup();
    const d = deferred<{ signature: string; tokens: bigint }>();
    trader.buyImpl = () => d.promise;
    const done = engine.onToken(token(1));
    expect(position("Mint1")?.status).toBe("pending");
    expect(trader.watchCalls).toEqual([]);
    d.resolve({ signature: "s", tokens: 5n });
    await done;
    expect(position("Mint1")).toMatchObject({ status: "open", tokens: 5n, buySig: "s" });
  });

  it("buys only once when the same token arrives twice", async () => {
    const { trader, engine } = setup();
    await Promise.all([engine.onToken(token(1)), engine.onToken(token(1))]);
    await engine.onToken(token(1));
    expect(trader.buys).toHaveLength(1);
  });

  it("refuses and logs a buy when maxOpenPositions are open", async () => {
    const { db, trader, logs, engine, position } = setup();
    for (const n of [1, 2, 3]) await engine.onToken(token(n));
    await engine.onToken(token(4));
    expect(trader.buys).toHaveLength(3);
    expect(position("Mint4")).toBeUndefined();
    expect(logs.some((l) => l.includes("Mint4") && l.includes("max open positions"))).toBe(true);
    expect(db.listPositions(["open"])).toHaveLength(3);
  });

  it("counts in-flight (pending) buys against maxOpenPositions", async () => {
    const { trader, engine } = setup();
    trader.buyImpl = () => new Promise(() => {});
    for (const n of [1, 2, 3, 4]) void engine.onToken(token(n));
    await flush();
    expect(trader.buys).toHaveLength(3);
  });

  it("sells at take profit, closes the position and stops watching", async () => {
    const { trader, engine, position } = setup();
    await engine.onToken(token(1));
    const below = scaled(2n);
    const above = scaled(4n);
    const stake = 2n * BigInt(cfg.buyLamports);
    expect(quoteSellLamports(below, MIN_TOKENS, cfg.pumpFeeBps) < stake).toBe(true);
    expect(quoteSellLamports(above, MIN_TOKENS, cfg.pumpFeeBps) >= stake).toBe(true);

    trader.push("Curve1", below);
    await flush();
    expect(trader.sells).toHaveLength(0);
    expect(position("Mint1")?.status).toBe("open");

    trader.push("Curve1", above);
    await flush();
    // The sell has its own tolerance (SELL_SLIPPAGE_BPS), not the buy's.
    expect(cfg.sellSlippageBps).not.toBe(cfg.slippageBps);
    const expectedMin = minTokensWithSlippage(quoteSellLamports(above, MIN_TOKENS, cfg.pumpFeeBps), cfg.sellSlippageBps);
    expect(trader.sells).toHaveLength(1);
    expect(trader.sells[0]!.minLamportsOut).toBe(expectedMin);
    expect(trader.sells[0]!.p.tokens).toBe(MIN_TOKENS);
    expect(position("Mint1")).toMatchObject({
      status: "closed",
      sellSig: "sell-Mint1",
      lamportsOut: Number(expectedMin),
    });
    expect(trader.unsubscribed).toEqual(["Curve1"]);
    trader.push("Curve1", above);
    await flush();
    expect(trader.sells).toHaveLength(1);
  });

  it("marks a complete curve stuck without selling and stops watching", async () => {
    const { trader, engine, position } = setup();
    await engine.onToken(token(1));
    trader.push("Curve1", { ...scaled(4n), complete: true });
    await flush();
    expect(trader.sells).toHaveLength(0);
    expect(position("Mint1")?.status).toBe("stuck");
    expect(trader.unsubscribed).toEqual(["Curve1"]);
  });

  it("marks the position failed and does not watch when buy throws", async () => {
    const { trader, logs, engine, position } = setup();
    trader.buyImpl = async () => {
      throw new Error("boom");
    };
    await engine.onToken(token(1));
    expect(position("Mint1")?.status).toBe("failed");
    expect(trader.watchCalls).toEqual([]);
    expect(logs.some((l) => l.includes("boom"))).toBe(true);
  });

  it("keeps the position open when sell throws and retries on the next curve", async () => {
    const { trader, engine, position } = setup();
    await engine.onToken(token(1));
    trader.sellImpl = async () => {
      throw new Error("sell boom");
    };
    trader.push("Curve1", scaled(4n));
    await flush();
    expect(trader.sells).toHaveLength(1);
    expect(position("Mint1")?.status).toBe("open");
    expect(trader.unsubscribed).toEqual([]);

    trader.sellImpl = async (p, min) => ({ signature: `sell-${p.mint}`, lamportsOut: min });
    trader.push("Curve1", scaled(5n));
    await flush();
    expect(trader.sells).toHaveLength(2);
    expect(position("Mint1")?.status).toBe("closed");
  });

  it("does not start a second sell while one is in flight", async () => {
    const { trader, engine, position } = setup();
    await engine.onToken(token(1));
    const d = deferred<{ signature: string; lamportsOut: bigint }>();
    trader.sellImpl = () => d.promise;
    trader.push("Curve1", scaled(4n));
    trader.push("Curve1", scaled(5n));
    await flush();
    expect(trader.sells).toHaveLength(1);
    d.resolve({ signature: "s", lamportsOut: 1n });
    await flush();
    expect(position("Mint1")?.status).toBe("closed");
    expect(trader.sells).toHaveLength(1);
  });

  it("marks stuck when the curve completes while a failing sell is in flight", async () => {
    const { trader, engine, position } = setup();
    await engine.onToken(token(1));
    const d = deferred<{ signature: string; lamportsOut: bigint }>();
    trader.sellImpl = () => d.promise;
    trader.push("Curve1", scaled(4n));
    trader.push("Curve1", { ...scaled(4n), complete: true });
    d.reject(new Error("curve completed"));
    await flush();
    expect(trader.sells).toHaveLength(1);
    expect(position("Mint1")?.status).toBe("stuck");
    expect(trader.unsubscribed).toEqual(["Curve1"]);
  });

  it("resume() watches every open position stored in the db", async () => {
    const db = openDb(":memory:");
    const stored = (mint: string, status: Position["status"]): Position => ({
      mint,
      bondingCurve: `Curve-${mint}`,
      tokenProgram: "spl-token",
      creator: "C",
      lamportsIn: cfg.buyLamports,
      tokens: MIN_TOKENS,
      status,
      buySig: "b",
      sellSig: null,
      lamportsOut: null,
    });
    db.insertPosition(stored("A", "open"));
    db.insertPosition(stored("B", "open"));
    db.insertPosition(stored("C", "closed"));
    db.insertPosition(stored("D", "failed"));
    db.insertPosition(stored("E", "stuck"));
    const { trader, engine, position } = setup(db);
    engine.resume();
    expect(trader.watchCalls.sort()).toEqual(["Curve-A", "Curve-B"]);

    trader.push("Curve-A", scaled(4n));
    await flush();
    expect(trader.sells.map((s) => s.p.mint)).toEqual(["A"]);
    expect(position("A")?.status).toBe("closed");
    expect(position("B")?.status).toBe("open");
  });

  it("resume() survives a curve it cannot watch", () => {
    const db = openDb(":memory:");
    for (const mint of ["A", "B"]) {
      db.insertPosition({
        mint,
        bondingCurve: `Curve-${mint}`,
        tokenProgram: "spl-token",
        creator: "C",
        lamportsIn: 1,
        tokens: 1n,
        status: "open",
        buySig: "b",
        sellSig: null,
        lamportsOut: null,
      });
    }
    const { trader, logs, engine } = setup(db);
    const watch = trader.watchCurve.bind(trader);
    trader.watchCurve = (bc, cb) => {
      if (bc === "Curve-A") throw new Error("bad key");
      return watch(bc, cb);
    };
    expect(() => engine.resume()).not.toThrow();
    expect(trader.watchers.has("Curve-B")).toBe(true);
    expect(logs.some((l) => l.includes("A") && l.includes("bad key"))).toBe(true);
  });

  it("skips a buy when minTokens would be zero", async () => {
    const db = openDb(":memory:");
    const trader = new FakeTrader();
    const logs: string[] = [];
    const engine = createBuyerEngine({ db, trader, cfg: { ...cfg, buyLamports: 0 }, log: (s) => logs.push(s) });
    await engine.onToken(token(1));
    expect(trader.buys).toHaveLength(0);
    expect(db.listPositions(["pending", "open", "failed"])).toHaveLength(0);
    expect(logs.some((l) => l.includes("Mint1"))).toBe(true);
  });
});
