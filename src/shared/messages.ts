export type TokenDetected = {
  type: "token_detected";
  mint: string;
  bondingCurve: string;
  /** Matched funded wallet (CreateEvent.user preferred, else CreateEvent.creator). */
  creator: string;
  /** CreateEvent.creator: the coin creator, which keys the creator-vault PDA in buy/sell. */
  coinCreator: string;
  /** CreateEvent.is_mayhem_mode: selects the mayhem fee recipient in the buy. */
  isMayhemMode: boolean;
  tokenProgram: "spl-token" | "token-2022";
  symbol: string;
  signature: string;
  detectedAtMs: number;
};

const STRING_FIELDS = ["mint", "bondingCurve", "creator", "coinCreator", "symbol", "signature"] as const;

export function encodeMessage(m: TokenDetected): string {
  return JSON.stringify(m);
}

/** Returns null for anything that is not a valid TokenDetected. Never throws. */
export function decodeMessage(raw: string): TokenDetected | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.type !== "token_detected") return null;
  if (o.tokenProgram !== "spl-token" && o.tokenProgram !== "token-2022") return null;
  if (typeof o.detectedAtMs !== "number" || !Number.isFinite(o.detectedAtMs)) return null;
  if (typeof o.isMayhemMode !== "boolean") return null;
  for (const f of STRING_FIELDS) if (typeof o[f] !== "string") return null;
  return {
    type: "token_detected",
    mint: o.mint as string,
    bondingCurve: o.bondingCurve as string,
    creator: o.creator as string,
    coinCreator: o.coinCreator as string,
    isMayhemMode: o.isMayhemMode,
    tokenProgram: o.tokenProgram,
    symbol: o.symbol as string,
    signature: o.signature as string,
    detectedAtMs: o.detectedAtMs,
  };
}
