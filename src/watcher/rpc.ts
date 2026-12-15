import { PublicKey, type Connection, type ParsedTransactionWithMeta } from "@solana/web3.js";

/** Waits between reads of a seen tx: ~15 s in total for it to become readable at `confirmed`. */
export const FETCH_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000];

type Deps = { log: (line: string) => void; sleep: (ms: number) => Promise<void> };

/** Reads a tx at `confirmed`, retrying with exponential backoff. Null once every attempt missed. */
export async function fetchConfirmedTx(
  conn: Pick<Connection, "getParsedTransaction">,
  sig: string,
  deps: Deps,
): Promise<ParsedTransactionWithMeta | null> {
  const attempts = FETCH_BACKOFF_MS.length + 1;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await deps.sleep(FETCH_BACKOFF_MS[i - 1]!);
    try {
      const tx = await conn.getParsedTransaction(sig, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      });
      if (tx) return tx;
    } catch (e) {
      deps.log(`fetch ${sig} failed: ${(e as Error).message}`);
    }
  }
  deps.log(`tx ${sig} not found after ${attempts} attempts, giving up`);
  return null;
}

/**
 * Latest successful signatures of `mother`, oldest first. The commitment is explicit: the
 * watcher's Connection defaults to `processed`, which this RPC method refuses.
 */
export async function recentSignatures(
  conn: Pick<Connection, "getSignaturesForAddress">,
  mother: string,
  limit: number,
): Promise<string[]> {
  const sigs = await conn.getSignaturesForAddress(new PublicKey(mother), { limit }, "confirmed");
  return sigs
    .reverse()
    .filter((s) => !s.err)
    .map((s) => s.signature);
}
