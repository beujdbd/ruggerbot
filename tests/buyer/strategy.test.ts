import { describe, expect, it } from "vitest";
import {
  expectedTokensOut,
  minTokensWithSlippage,
  quoteSellLamports,
  takeProfitReached,
  type CurveState,
} from "../../src/buyer/strategy.js";

const SOL = 1_000_000_000n;
const init: CurveState = {
  virtualSolReserves: 30_000_000_000n,
  virtualTokenReserves: 1_073_000_000_000_000n,
  complete: false,
};

describe("expectedTokensOut", () => {
  it("matches the constant-product result for 1 SOL with no fee", () => {
    expect(expectedTokensOut(init, SOL, 0)).toBe(34_612_903_225_807n);
  });

  it("returns fewer tokens when a fee is charged", () => {
    expect(expectedTokensOut(init, SOL, 100)).toBeLessThan(expectedTokensOut(init, SOL, 0));
  });

  it("returns 0n for zero or negative input", () => {
    expect(expectedTokensOut(init, 0n, 0)).toBe(0n);
    expect(expectedTokensOut(init, -5n, 0)).toBe(0n);
  });
});

describe("quoteSellLamports", () => {
  const tokensOut = expectedTokensOut(init, SOL, 0);
  const afterBuy: CurveState = {
    virtualSolReserves: init.virtualSolReserves + SOL,
    virtualTokenReserves: init.virtualTokenReserves - tokensOut,
    complete: false,
  };

  it("round-trips the buy back to about 1 SOL with no fee", () => {
    const back = quoteSellLamports(afterBuy, tokensOut, 0);
    const diff = back - SOL;
    expect(diff >= -1n && diff <= 1n).toBe(true);
  });

  it("returns 99% of the no-fee quote with a 1% fee", () => {
    const noFee = quoteSellLamports(afterBuy, tokensOut, 0);
    const withFee = quoteSellLamports(afterBuy, tokensOut, 100);
    const diff = noFee * 9900n / 10000n - withFee;
    expect(diff >= -1n && diff <= 1n).toBe(true);
  });

  it("returns 0n for zero or negative tokens", () => {
    expect(quoteSellLamports(afterBuy, 0n, 0)).toBe(0n);
    expect(quoteSellLamports(afterBuy, -1n, 0)).toBe(0n);
  });
});

describe("takeProfitReached", () => {
  it("is false just below the multiplier and true at it", () => {
    expect(takeProfitReached(100n, 199n, 2)).toBe(false);
    expect(takeProfitReached(100n, 200n, 2)).toBe(true);
  });
});

describe("minTokensWithSlippage", () => {
  it("applies the slippage tolerance", () => {
    expect(minTokensWithSlippage(10_000n, 3000)).toBe(7_000n);
  });

  it("returns 0n for a non-positive expected amount", () => {
    expect(minTokensWithSlippage(0n, 3000)).toBe(0n);
    expect(minTokensWithSlippage(-10n, 3000)).toBe(0n);
  });
});

describe("basis-point validation", () => {
  it("throws RangeError for an invalid feeBps", () => {
    expect(() => expectedTokensOut(init, SOL, 10001)).toThrow(RangeError);
    expect(() => expectedTokensOut(init, SOL, -1)).toThrow(RangeError);
    expect(() => quoteSellLamports(init, SOL, 1.5)).toThrow(RangeError);
  });

  it("throws RangeError for an invalid slippageBps", () => {
    expect(() => minTokensWithSlippage(10_000n, 10001)).toThrow(RangeError);
    expect(() => minTokensWithSlippage(10_000n, -1)).toThrow(RangeError);
    expect(() => minTokensWithSlippage(10_000n, 0.5)).toThrow(RangeError);
  });
});
