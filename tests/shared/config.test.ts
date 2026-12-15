import { describe, it, expect } from "vitest";
import { dbPathFromEnv, dryRunDbPath, loadConfig } from "../../src/shared/config.js";

const base = { RPC_HTTP_URL: "http://x", RPC_WS_URL: "ws://x" };

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.dryRun).toBe(true);
    expect(c.buyLamports).toBe(100_000_000);
    expect(c.takeProfitX).toBe(2);
    expect(c.walletSecretKey).toBeNull();
  });
  it("requires WALLET_SECRET_KEY when DRY_RUN=false", () => {
    expect(() => loadConfig({ ...base, DRY_RUN: "false" })).toThrow(/WALLET_SECRET_KEY/);
  });
  it("accepts key when DRY_RUN=false", () => {
    const c = loadConfig({ ...base, DRY_RUN: "false", WALLET_SECRET_KEY: "abc" });
    expect(c.dryRun).toBe(false);
    expect(c.walletSecretKey).toBe("abc");
  });
  it("rejects TAKE_PROFIT_X <= 1", () => {
    expect(() => loadConfig({ ...base, TAKE_PROFIT_X: "1" })).toThrow();
  });
  it("requires RPC_HTTP_URL", () => {
    expect(() => loadConfig({})).toThrow(/RPC_HTTP_URL/);
  });
  it("has a sell slippage separate from the buy slippage, default 1000 bps", () => {
    const c = loadConfig(base);
    expect(c.slippageBps).toBe(3000);
    expect(c.sellSlippageBps).toBe(1000);
    expect(loadConfig({ ...base, SELL_SLIPPAGE_BPS: "2500" }).sellSlippageBps).toBe(2500);
  });
  it("caps PRIORITY_FEE_MICRO_LAMPORTS at 10_000_000", () => {
    expect(loadConfig({ ...base, PRIORITY_FEE_MICRO_LAMPORTS: "10000000" }).priorityFeeMicroLamports).toBe(10_000_000);
    expect(() => loadConfig({ ...base, PRIORITY_FEE_MICRO_LAMPORTS: "10000001" })).toThrow(
      /PRIORITY_FEE_MICRO_LAMPORTS: must be at most 10000000/,
    );
  });
  it("caps JITO_TIP_LAMPORTS at 100_000_000 (0.1 SOL)", () => {
    expect(loadConfig({ ...base, JITO_TIP_LAMPORTS: "100000000" }).jitoTipLamports).toBe(100_000_000);
    expect(() => loadConfig({ ...base, JITO_TIP_LAMPORTS: "100000001" })).toThrow(
      /JITO_TIP_LAMPORTS: must be at most 100000000/,
    );
  });
  it("requires BUY_SOL > 0 and <= 10", () => {
    expect(loadConfig({ ...base, BUY_SOL: "10" }).buyLamports).toBe(10_000_000_000);
    expect(() => loadConfig({ ...base, BUY_SOL: "0" })).toThrow(/BUY_SOL: must be greater than 0/);
    expect(() => loadConfig({ ...base, BUY_SOL: "-1" })).toThrow(/BUY_SOL: must be greater than 0/);
    expect(() => loadConfig({ ...base, BUY_SOL: "10.01" })).toThrow(/BUY_SOL: must be at most 10/);
  });
  describe.each(["SLIPPAGE_BPS", "SELL_SLIPPAGE_BPS", "PUMP_FEE_BPS"])("%s", (key) => {
    it.each(["10001", "-1", "1.5"])("rejects %s", (v) => {
      expect(() => loadConfig({ ...base, [key]: v })).toThrow(`${key}: must be an integer in 0..10000`);
    });
    it.each(["0", "10000"])("accepts %s", (v) => {
      expect(() => loadConfig({ ...base, [key]: v })).not.toThrow();
    });
  });
});

describe("dbPathFromEnv", () => {
  it("reads DB_PATH alone, with the loadConfig default", () => {
    expect(dbPathFromEnv({ DB_PATH: "/tmp/x.db" })).toBe("/tmp/x.db");
    expect(dbPathFromEnv({})).toBe("./data/ruggerbot.db");
    expect(dbPathFromEnv({ DB_PATH: "" })).toBe("./data/ruggerbot.db");
    expect(dbPathFromEnv({})).toBe(loadConfig(base).dbPath);
  });
});

describe("dryRunDbPath", () => {
  it("names the dry-run file next to the live one", () => {
    expect(dryRunDbPath("./data/ruggerbot.db")).toBe("./data/ruggerbot.dry-run.db");
    expect(dryRunDbPath("state")).toBe("state.dry-run.db");
  });
});
