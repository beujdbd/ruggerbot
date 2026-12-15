export type CurveState = { virtualSolReserves: bigint; virtualTokenReserves: bigint; complete: boolean };

const BPS = 10_000n;

function assertBps(name: string, bps: number): void {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new RangeError(`${name} must be an integer in 0..10000, got ${bps}`);
  }
}

/** Tokens received for `lamportsIn` on a constant-product curve, after a fee on the incoming SOL. */
export function expectedTokensOut(curve: CurveState, lamportsIn: bigint, feeBps: number): bigint {
  assertBps("feeBps", feeBps);
  if (lamportsIn <= 0n) return 0n;
  const net = (lamportsIn * (BPS - BigInt(feeBps))) / BPS;
  const k = curve.virtualSolReserves * curve.virtualTokenReserves;
  const newVSol = curve.virtualSolReserves + net;
  const newVTok = k / newVSol;
  return curve.virtualTokenReserves - newVTok;
}

/** Lamports received for selling `tokens` on a constant-product curve, after a fee on the outgoing SOL. */
export function quoteSellLamports(curve: CurveState, tokens: bigint, feeBps: number): bigint {
  assertBps("feeBps", feeBps);
  if (tokens <= 0n) return 0n;
  const gross = (tokens * curve.virtualSolReserves) / (curve.virtualTokenReserves + tokens);
  return (gross * (BPS - BigInt(feeBps))) / BPS;
}

/** True when `quoteLamports >= lamportsIn * x`, with `x` applied at 4-decimal precision. */
export function takeProfitReached(lamportsIn: bigint, quoteLamports: bigint, x: number): boolean {
  return quoteLamports * BPS >= lamportsIn * BigInt(Math.round(x * 10_000));
}

/** Floor `expected` by `slippageBps`. Unit-agnostic: works on token or lamport amounts. */
export function minTokensWithSlippage(expected: bigint, slippageBps: number): bigint {
  assertBps("slippageBps", slippageBps);
  if (expected <= 0n) return 0n;
  return (expected * (BPS - BigInt(slippageBps))) / BPS;
}
