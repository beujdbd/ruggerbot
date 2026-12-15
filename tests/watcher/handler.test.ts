import { BN, BorshCoder, type Idl } from "@coral-xyz/anchor";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { openDb } from "../../src/shared/db.js";
import { PUMP_PROGRAM_ID } from "../../src/shared/pumpfun.js";
import type { TokenDetected } from "../../src/shared/messages.js";
import { createWatcherHandler } from "../../src/watcher/handler.js";

const idl = createRequire(import.meta.url)("../../src/idl/pump.json") as Idl;
const coder = new BorshCoder(idl);
const PID = PUMP_PROGRAM_ID.toBase58();
const SYSTEM = "11111111111111111111111111111111";
const WSOL = "So11111111111111111111111111111111111111112";
const pk = () => Keypair.generate().publicKey;
const key = () => pk().toBase58();
const n = (v: number) => new BN(v);
const SOL = 1_000_000_000;

function createLogs(o: { user: string; creator: string; quoteMint?: string; mint?: string; mayhem?: boolean }) {
  const data = {
    name: "T", symbol: "TST", uri: "u", mint: new PublicKey(o.mint ?? key()), bonding_curve: pk(),
    user: new PublicKey(o.user), creator: new PublicKey(o.creator), timestamp: n(1), virtual_token_reserves: n(1),
    virtual_sol_reserves: n(1), real_token_reserves: n(1), token_total_supply: n(1),
    token_program: TOKEN_PROGRAM_ID, is_mayhem_mode: o.mayhem ?? false, is_cashback_enabled: false,
    quote_mint: new PublicKey(o.quoteMint ?? SYSTEM), virtual_quote_reserves: n(0), creator_fee_bps: n(0),
    is_holder_reward: false, depth: 0,
  };
  const disc = Buffer.from(idl.events!.find((e) => e.name === "CreateEvent")!.discriminator);
  const line = "Program data: " + Buffer.concat([disc, coder.types.encode("CreateEvent", data)]).toString("base64");
  return [
    `Program ${PID} invoke [1]`,
    "Program log: Instruction: Create",
    line,
    `Program ${PID} success`,
  ];
}

function fundingTx(mother: string, dest: string, lamports: number): ParsedTransactionWithMeta {
  return {
    slot: 1,
    blockTime: 0,
    transaction: {
      signatures: ["fsig"],
      message: {
        instructions: [
          { program: "system", programId: SYSTEM, parsed: { type: "transfer", info: { source: mother, destination: dest, lamports } } },
        ],
      },
    },
    meta: { err: null, innerInstructions: [] },
  } as unknown as ParsedTransactionWithMeta;
}

function setup(clients = 1) {
  const db = openDb(":memory:");
  const mother = key();
  db.addMother(mother);
  const sent: TokenDetected[] = [];
  const logs: string[] = [];
  const mk = () =>
    createWatcherHandler({
      db,
      broadcast: (m) => {
        sent.push(m);
        return clients;
      },
      minLamports: 0.1 * SOL,
      now: () => 1234,
      listMothers: () => new Set(db.listMothers().map((m) => m.addr)),
      log: (s) => logs.push(s),
    });
  return { db, mother, sent, logs, mk };
}

describe("watcher handler", () => {
  it("records funding and broadcasts a creation by the funded signer", () => {
    const { mother, sent, mk } = setup();
    const h = mk();
    const a = key();
    const f = h.onMotherTx(fundingTx(mother, a, SOL));
    expect(f).toHaveLength(1);
    expect(h.fundedCount()).toBe(1);
    const mint = key();
    const coinCreator = key();
    const r = h.onPumpLogs("s1", createLogs({ user: a, creator: coinCreator, mint }), null);
    expect(sent).toHaveLength(1);
    expect(r).toEqual(sent[0]);
    expect(r).toMatchObject({ type: "token_detected", mint, creator: a, coinCreator, isMayhemMode: false, signature: "s1", detectedAtMs: 1234, symbol: "TST", tokenProgram: "spl-token" });
  });

  it("logs each detection with the number of buyers it reached", () => {
    const { mother, logs, mk } = setup(2);
    const h = mk();
    const a = key();
    h.onMotherTx(fundingTx(mother, a, SOL));
    const mint = key();
    h.onPumpLogs("s", createLogs({ user: a, creator: a, mint }), null);
    expect(logs.some((l) => l.includes(mint) && l.includes("2 buyer(s)"))).toBe(true);
    expect(logs.some((l) => l.includes("warning"))).toBe(false);
  });

  it("warns when a detection reached no buyer", () => {
    const { mother, logs, mk } = setup(0);
    const h = mk();
    const a = key();
    h.onMotherTx(fundingTx(mother, a, SOL));
    const mint = key();
    h.onPumpLogs("s", createLogs({ user: a, creator: a, mint }), null);
    expect(logs.some((l) => l.includes("warning") && l.includes("no buyer") && l.includes(mint))).toBe(true);
  });

  it("maps the mayhem flag", () => {
    const { mother, mk } = setup();
    const h = mk();
    const a = key();
    h.onMotherTx(fundingTx(mother, a, SOL));
    expect(h.onPumpLogs("s", createLogs({ user: a, creator: a, mayhem: true }), null)?.isMayhemMode).toBe(true);
  });

  it("does not re-report an already-funded wallet", () => {
    const { mother, mk } = setup();
    const h = mk();
    const a = key();
    expect(h.onMotherTx(fundingTx(mother, a, SOL))).toHaveLength(1);
    expect(h.onMotherTx(fundingTx(mother, a, SOL))).toHaveLength(0);
    expect(h.fundedCount()).toBe(1);
  });

  it("matches via creator only", () => {
    const { mother, sent, mk } = setup();
    const h = mk();
    const a = key();
    h.onMotherTx(fundingTx(mother, a, SOL));
    const r = h.onPumpLogs("s", createLogs({ user: key(), creator: a }), null);
    expect(r?.creator).toBe(a);
    expect(r?.coinCreator).toBe(a);
    expect(sent).toHaveLength(1);
  });

  it("prefers user when both match", () => {
    const { mother, mk } = setup();
    const h = mk();
    const a = key();
    const b = key();
    h.onMotherTx(fundingTx(mother, a, SOL));
    h.onMotherTx(fundingTx(mother, b, SOL));
    expect(h.onPumpLogs("s", createLogs({ user: a, creator: b }), null)?.creator).toBe(a);
  });

  it("ignores creations by unfunded wallets", () => {
    const { mother, sent, mk } = setup();
    const h = mk();
    h.onMotherTx(fundingTx(mother, key(), SOL));
    expect(h.onPumpLogs("s", createLogs({ user: key(), creator: key() }), null)).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("broadcasts once for duplicate logs, also across restart", () => {
    const { mother, sent, mk } = setup();
    const h = mk();
    const a = key();
    h.onMotherTx(fundingTx(mother, a, SOL));
    const logs = createLogs({ user: a, creator: a });
    expect(h.onPumpLogs("s", logs, null)).not.toBeNull();
    expect(h.onPumpLogs("s", logs, null)).toBeNull();
    expect(mk().onPumpLogs("s", logs, null)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("ignores failed txs", () => {
    const { mother, sent, mk } = setup();
    const h = mk();
    const a = key();
    h.onMotherTx(fundingTx(mother, a, SOL));
    expect(h.onPumpLogs("s", createLogs({ user: a, creator: a }), { InstructionError: [0, "x"] })).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("reloads funded wallets from the db on creation", () => {
    const { db, mother, sent, mk } = setup();
    const a = key();
    mk().onMotherTx(fundingTx(mother, a, SOL));
    const h2 = mk();
    expect(h2.fundedCount()).toBe(1);
    h2.onPumpLogs("s", createLogs({ user: a, creator: a }), null);
    expect(sent).toHaveLength(1);
    expect(db.listFunded()).toEqual([a]);
  });

  it("skips non-SOL quote mints, accepts wrapped SOL", () => {
    const { mother, sent, mk } = setup();
    const h2 = mk();
    const a = key();
    h2.onMotherTx(fundingTx(mother, a, SOL));
    expect(h2.onPumpLogs("s1", createLogs({ user: a, creator: a, quoteMint: key() }), null)).toBeNull();
    expect(sent).toHaveLength(0);
    expect(h2.onPumpLogs("s2", createLogs({ user: a, creator: a, quoteMint: WSOL }), null)).not.toBeNull();
    expect(sent).toHaveLength(1);
  });
});
