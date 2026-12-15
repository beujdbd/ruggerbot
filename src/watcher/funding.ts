import type { ParsedTransactionWithMeta } from "@solana/web3.js";

export type Funding = { mother: string; funded: string; lamports: number; signature: string };

const TRANSFER_TYPES = new Set(["transfer", "transferWithSeed"]);

type Parsed = { type?: unknown; info?: { source?: unknown; destination?: unknown; lamports?: unknown } };

/**
 * Finds SOL transfers sent by a mother wallet (top-level and inner instructions).
 * A transfer counts when lamports >= minLamports. Failed txs yield [].
 */
export function extractFundings(
  tx: ParsedTransactionWithMeta,
  mothers: Set<string>,
  minLamports: number,
): Funding[] {
  if (!tx.meta || tx.meta.err) return [];
  const signature = tx.transaction.signatures[0] ?? "";
  const instructions: unknown[] = [
    ...tx.transaction.message.instructions,
    ...(tx.meta.innerInstructions ?? []).flatMap((i) => i.instructions),
  ];

  const out: Funding[] = [];
  for (const ix of instructions) {
    const { program, parsed } = ix as { program?: unknown; parsed?: Parsed };
    if (program !== "system" || !parsed || typeof parsed.type !== "string") continue;
    if (!TRANSFER_TYPES.has(parsed.type)) continue;
    const { source, destination, lamports } = parsed.info ?? {};
    if (typeof source !== "string" || typeof destination !== "string") continue;
    if (typeof lamports !== "number" || lamports < minLamports) continue;
    if (!mothers.has(source) || mothers.has(destination)) continue;
    out.push({ mother: source, funded: destination, lamports, signature });
  }
  return out;
}
