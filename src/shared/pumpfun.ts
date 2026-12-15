import { BorshCoder, type Idl } from "@coral-xyz/anchor";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { createRequire } from "node:module";

const idl = createRequire(import.meta.url)("../idl/pump.json") as Idl;
const coder = new BorshCoder(idl);

export const PUMP_PROGRAM_ID = new PublicKey(idl.address);

export type CreateInfo = {
  mint: string;
  bondingCurve: string;
  user: string;
  creator: string;
  name: string;
  symbol: string;
  uri: string;
  tokenProgram: "spl-token" | "token-2022";
  quoteMint: string;
  isMayhemMode: boolean;
};

const PUMP_ID = PUMP_PROGRAM_ID.toBase58();
const DATA_PREFIX = "Program data: ";
const INVOKE_RE = /^Program (\S+) invoke \[\d+\]$/;
const END_RE = /^Program (\S+) (?:success|failed.*)$/;

// Only tells that a create ran. Exact match: "Create" is a prefix of "CreateV2".
const CREATE_LINES = new Set(["Program log: Instruction: Create", "Program log: Instruction: CreateV2"]);

// The mint's token program, as CreateEvent.token_program names it.
const TOKEN_PROGRAMS = new Map<string, CreateInfo["tokenProgram"]>([
  [TOKEN_PROGRAM_ID.toBase58(), "spl-token"],
  [TOKEN_2022_PROGRAM_ID.toBase58(), "token-2022"],
]);

/**
 * Finds a pump.fun CreateEvent in a transaction log batch.
 * Only lines emitted while the pump program is the executing program are used.
 * Never throws; returns null if nothing decodable is found.
 */
export function decodeCreateFromLogs(logs: string[]): CreateInfo | null {
  try {
    const stack: string[] = [];
    let created = false;
    for (const line of logs) {
      const invoke = INVOKE_RE.exec(line);
      if (invoke) {
        stack.push(invoke[1]!);
        continue;
      }
      if (END_RE.test(line)) {
        stack.pop();
        continue;
      }
      if (stack[stack.length - 1] !== PUMP_ID) continue;
      if (CREATE_LINES.has(line)) {
        created = true;
        continue;
      }
      if (!line.startsWith(DATA_PREFIX) || !created) continue;
      const info = decodeCreateEvent(line.slice(DATA_PREFIX.length));
      if (info) return info;
    }
  } catch {
    // malformed input: fall through
  }
  return null;
}

/** Null unless it is a CreateEvent for an SPL Token or Token-2022 mint. */
function decodeCreateEvent(b64: string): CreateInfo | null {
  try {
    const ev = coder.events.decode(b64);
    if (!ev || ev.name !== "CreateEvent") return null;
    const d = ev.data as Record<string, unknown>;
    const tokenProgram = TOKEN_PROGRAMS.get(String(d.token_program));
    if (!tokenProgram) return null;
    return {
      mint: String(d.mint),
      bondingCurve: String(d.bonding_curve),
      user: String(d.user),
      creator: String(d.creator),
      name: String(d.name),
      symbol: String(d.symbol),
      uri: String(d.uri),
      tokenProgram,
      quoteMint: String(d.quote_mint),
      isMayhemMode: d.is_mayhem_mode === true,
    };
  } catch {
    return null;
  }
}
