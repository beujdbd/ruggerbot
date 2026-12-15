import type { Connection, ParsedTransactionWithMeta } from "@solana/web3.js";
import { Keypair } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";
import { FETCH_BACKOFF_MS, fetchConfirmedTx, recentSignatures } from "../../src/watcher/rpc.js";

const tx = { slot: 1 } as unknown as ParsedTransactionWithMeta;

function deps() {
  const slept: number[] = [];
  const logs: string[] = [];
  return {
    slept,
    logs,
    sleep: async (ms: number) => {
      slept.push(ms);
    },
    log: (s: string) => logs.push(s),
  };
}

describe("fetchConfirmedTx", () => {
  it("backs off 0.5, 1, 2, 4, 8 s, then gives up and logs the miss", async () => {
    const getParsedTransaction = vi.fn(async () => null);
    const d = deps();
    const r = await fetchConfirmedTx({ getParsedTransaction } as unknown as Connection, "sig1", d);
    expect(r).toBeNull();
    expect(FETCH_BACKOFF_MS).toEqual([500, 1_000, 2_000, 4_000, 8_000]);
    expect(d.slept).toEqual([500, 1_000, 2_000, 4_000, 8_000]);
    expect(getParsedTransaction).toHaveBeenCalledTimes(6);
    expect(getParsedTransaction).toHaveBeenCalledWith("sig1", { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    expect(d.logs.some((l) => l.includes("sig1") && l.includes("not found"))).toBe(true);
  });

  it("returns as soon as the tx is readable, retrying RPC errors", async () => {
    const getParsedTransaction = vi
      .fn<() => Promise<ParsedTransactionWithMeta | null>>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("429 Too Many Requests"))
      .mockResolvedValueOnce(tx);
    const d = deps();
    const r = await fetchConfirmedTx({ getParsedTransaction } as unknown as Connection, "sig2", d);
    expect(r).toBe(tx);
    expect(d.slept).toEqual([500, 1_000]);
    expect(d.logs.some((l) => l.includes("429"))).toBe(true);
    expect(d.logs.some((l) => l.includes("not found"))).toBe(false);
  });
});

describe("recentSignatures", () => {
  it("asks for at least `confirmed`, which a `processed` Connection does not give by default", async () => {
    const mother = Keypair.generate().publicKey.toBase58();
    const getSignaturesForAddress = vi.fn(async () => [
      { signature: "new", err: null },
      { signature: "failed", err: { InstructionError: [0, "x"] } },
      { signature: "old", err: null },
    ]);
    const sigs = await recentSignatures({ getSignaturesForAddress } as unknown as Connection, mother, 50);
    const [key, opts, commitment] = getSignaturesForAddress.mock.calls[0]! as unknown as [
      { toBase58(): string },
      unknown,
      unknown,
    ];
    expect(key.toBase58()).toBe(mother);
    expect(opts).toEqual({ limit: 50 });
    expect(commitment).toBe("confirmed");
    expect(sigs).toEqual(["old", "new"]);
  });
});
