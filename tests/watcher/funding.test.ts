import { Keypair, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { extractFundings } from "../../src/watcher/funding.js";

const key = () => Keypair.generate().publicKey.toBase58();
const SOL = 1_000_000_000;
const SYSTEM = "11111111111111111111111111111111";

function transfer(source: string, destination: string, lamports: number, type = "transfer") {
  return {
    program: "system",
    programId: SYSTEM,
    parsed: { type, info: { source, destination, lamports } },
  };
}

function makeTx(
  instructions: unknown[],
  opts: { inner?: unknown[]; err?: unknown; meta?: null } = {},
): ParsedTransactionWithMeta {
  return {
    slot: 1,
    blockTime: 0,
    transaction: { signatures: ["sig1"], message: { instructions } },
    meta:
      opts.meta === null
        ? null
        : {
            err: opts.err ?? null,
            innerInstructions: opts.inner ? [{ index: 0, instructions: opts.inner }] : [],
          },
  } as unknown as ParsedTransactionWithMeta;
}

describe("extractFundings", () => {
  const mother = key();
  const mothers = new Set([mother]);

  it("returns a funding for a mother transfer", () => {
    const x = key();
    expect(extractFundings(makeTx([transfer(mother, x, SOL / 2)]), mothers, 0.1 * SOL)).toEqual([
      { mother, funded: x, lamports: SOL / 2, signature: "sig1" },
    ]);
  });

  it("ignores transfers below minLamports, keeps equal", () => {
    const x = key();
    expect(extractFundings(makeTx([transfer(mother, x, 0.01 * SOL)]), mothers, 0.1 * SOL)).toEqual([]);
    expect(extractFundings(makeTx([transfer(mother, x, 100)]), mothers, 100)).toHaveLength(1);
  });

  it("ignores transfers into the mother", () => {
    expect(extractFundings(makeTx([transfer(key(), mother, SOL)]), mothers, 0)).toEqual([]);
  });

  it("returns 3 fundings for 3 transfers", () => {
    const [a, b, c] = [key(), key(), key()];
    const r = extractFundings(
      makeTx([transfer(mother, a, SOL), transfer(mother, b, SOL), transfer(mother, c, SOL)]),
      mothers,
      0,
    );
    expect(r.map((f) => f.funded)).toEqual([a, b, c]);
  });

  it("reads inner instructions and transferWithSeed, skips undecoded ones", () => {
    const [a, b] = [key(), key()];
    const r = extractFundings(
      makeTx([{ programId: SYSTEM, accounts: [], data: "x" }], {
        inner: [transfer(mother, a, SOL), transfer(mother, b, SOL, "transferWithSeed")],
      }),
      mothers,
      0,
    );
    expect(r.map((f) => f.funded)).toEqual([a, b]);
  });

  it("ignores non-system programs and other types", () => {
    const x = key();
    const spl = { ...transfer(mother, x, SOL), program: "spl-token" };
    const create = transfer(mother, x, SOL, "createAccount");
    expect(extractFundings(makeTx([spl, create]), mothers, 0)).toEqual([]);
  });

  it("returns [] for failed tx and null meta", () => {
    const ix = [transfer(mother, key(), SOL)];
    expect(extractFundings(makeTx(ix, { err: { InstructionError: [0, "x"] } }), mothers, 0)).toEqual([]);
    expect(extractFundings(makeTx(ix, { meta: null }), mothers, 0)).toEqual([]);
  });
});
