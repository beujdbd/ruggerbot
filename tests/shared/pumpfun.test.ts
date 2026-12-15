import { describe, expect, it } from "vitest";
import { BN, BorshCoder, type Idl } from "@coral-xyz/anchor";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createRequire } from "node:module";
import { PUMP_PROGRAM_ID, decodeCreateFromLogs } from "../../src/shared/pumpfun.js";

const idl = createRequire(import.meta.url)("../../src/idl/pump.json") as Idl;
const coder = new BorshCoder(idl);
const PID = PUMP_PROGRAM_ID.toBase58();
const n = (v: number) => new BN(v);
const pk = () => Keypair.generate().publicKey;

function eventLine(name: "CreateEvent" | "TradeEvent", data: Record<string, unknown>): string {
  const disc = Buffer.from(idl.events!.find((e) => e.name === name)!.discriminator);
  const body = coder.types.encode(name, data);
  return "Program data: " + Buffer.concat([disc, body]).toString("base64");
}

const mint = pk();
const bondingCurve = pk();
const creator = pk();
const user = pk();
const quoteMint = pk();

const createData = {
  name: "TEST",
  symbol: "TST",
  uri: "https://example.com/t.json",
  mint,
  bonding_curve: bondingCurve,
  user,
  creator,
  timestamp: n(1),
  virtual_token_reserves: n(1),
  virtual_sol_reserves: n(1),
  real_token_reserves: n(1),
  token_total_supply: n(1),
  token_program: TOKEN_PROGRAM_ID,
  is_mayhem_mode: false,
  is_cashback_enabled: false,
  quote_mint: quoteMint,
  virtual_quote_reserves: n(0),
  creator_fee_bps: n(0),
  is_holder_reward: false,
  depth: 0,
};

const logs = (ix: string, data: string) => [
  `Program ${PID} invoke [1]`,
  `Program log: Instruction: ${ix}`,
  data,
  `Program ${PID} success`,
];

describe("decodeCreateFromLogs", () => {
  const line = eventLine("CreateEvent", createData);

  it("decodes Create as spl-token", () => {
    expect(decodeCreateFromLogs(logs("Create", line))).toEqual({
      mint: mint.toBase58(),
      bondingCurve: bondingCurve.toBase58(),
      user: user.toBase58(),
      creator: creator.toBase58(),
      name: "TEST",
      symbol: "TST",
      uri: "https://example.com/t.json",
      tokenProgram: "spl-token",
      quoteMint: quoteMint.toBase58(),
      isMayhemMode: false,
    });
  });

  it("carries is_mayhem_mode", () => {
    const mayhem = eventLine("CreateEvent", { ...createData, is_mayhem_mode: true });
    expect(decodeCreateFromLogs(logs("CreateV2", mayhem))?.isMayhemMode).toBe(true);
  });

  it("decodes a CreateV2 (exact line match, not prefix) with a Token-2022 mint as token-2022", () => {
    const v2 = eventLine("CreateEvent", { ...createData, token_program: TOKEN_2022_PROGRAM_ID });
    expect(decodeCreateFromLogs(logs("CreateV2", v2))?.tokenProgram).toBe("token-2022");
  });

  it("takes the token program from CreateEvent.token_program, not from the instruction line", () => {
    const v2 = eventLine("CreateEvent", { ...createData, token_program: TOKEN_2022_PROGRAM_ID });
    expect(decodeCreateFromLogs(logs("Create", v2))?.tokenProgram).toBe("token-2022");
    expect(decodeCreateFromLogs(logs("CreateV2", line))?.tokenProgram).toBe("spl-token");
  });

  it("returns null for an unknown token program", () => {
    const odd = eventLine("CreateEvent", { ...createData, token_program: pk() });
    expect(decodeCreateFromLogs(logs("Create", odd))).toBeNull();
  });

  it("returns null for Buy logs with a TradeEvent", () => {
    const trade = eventLine("TradeEvent", {
      mint, sol_amount: n(1), token_amount: n(1), is_buy: true, user: pk(), timestamp: n(1),
      virtual_sol_reserves: n(1), virtual_token_reserves: n(1), real_sol_reserves: n(1),
      real_token_reserves: n(1), fee_recipient: pk(), fee_basis_points: n(1), fee: n(1),
      creator: pk(), creator_fee_basis_points: n(1), creator_fee: n(1), track_volume: false,
      total_unclaimed_tokens: n(0), total_claimed_tokens: n(0), current_sol_volume: n(0),
      last_update_timestamp: n(0), ix_name: "buy",
    });
    expect(decodeCreateFromLogs(logs("Buy", trade))).toBeNull();
  });

  it("returns null on invalid base64 / garbage without throwing", () => {
    expect(decodeCreateFromLogs(logs("Create", "Program data: !!!not base64!!!"))).toBeNull();
    expect(decodeCreateFromLogs(logs("Create", "Program data: AAAA"))).toBeNull();
    expect(decodeCreateFromLogs([])).toBeNull();
  });

  it("ignores data emitted by a different program", () => {
    const foreign = [
      "Program Other1111111111111111111111111111111111111 invoke [1]",
      "Program log: Instruction: Create",
      line,
      "Program Other1111111111111111111111111111111111111 success",
    ];
    expect(decodeCreateFromLogs(foreign)).toBeNull();
  });

  it("handles pump invoked via CPI (depth 2)", () => {
    const cpi = [
      "Program Other1111111111111111111111111111111111111 invoke [1]",
      `Program ${PID} invoke [2]`,
      "Program log: Instruction: CreateV2",
      line,
      `Program ${PID} success`,
      "Program Other1111111111111111111111111111111111111 success",
    ];
    expect(decodeCreateFromLogs(cpi)?.creator).toBe(creator.toBase58());
  });

  it("returns null when instruction is neither Create nor CreateV2", () => {
    expect(decodeCreateFromLogs(logs("Buy", line))).toBeNull();
  });
});

describe("PUMP_PROGRAM_ID", () => {
  it("matches the IDL address", () => {
    expect(PUMP_PROGRAM_ID.equals(new PublicKey(idl.address))).toBe(true);
  });
});
