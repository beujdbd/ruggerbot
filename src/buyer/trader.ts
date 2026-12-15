import type { Position } from "../shared/db.js";
import type { TokenDetected } from "../shared/messages.js";
import type { CurveState } from "./strategy.js";

export interface Trader {
  buy(t: TokenDetected, lamportsIn: bigint, minTokens: bigint): Promise<{ signature: string; tokens: bigint }>;
  sell(p: Position, minLamportsOut: bigint): Promise<{ signature: string; lamportsOut: bigint }>;
  /** Returns an unsubscribe function. */
  watchCurve(bondingCurve: string, cb: (c: CurveState) => void): () => void;
  /** Initial curve of a fresh coin, read from the Global account at start-up and cached. */
  initialCurve(): CurveState;
}
