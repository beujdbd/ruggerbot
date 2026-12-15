import { describe, it, expect } from "vitest";
import { loadConfig } from "../../src/shared/config.js";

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
});
