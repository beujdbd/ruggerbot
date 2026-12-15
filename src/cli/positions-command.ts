import { dbPathFromEnv, dryRunDbPath } from "../shared/config.js";
import { openDb, type PositionStatus } from "../shared/db.js";

export const USAGE = "usage: positions [--dry-run] list | abandon <mint>";

const ALL: PositionStatus[] = ["pending", "open", "closed", "stuck", "failed"];
/** The statuses that hold one of the MAX_OPEN_POSITIONS slots. */
const ACTIVE: PositionStatus[] = ["pending", "open"];

/**
 * `positions list | abandon <mint>` on the DB named by DB_PATH alone (`--dry-run`: the buyer's
 * dry-run file). Returns the exit code: 0 on success, 1 on bad usage or a refused abandon.
 */
export function runPositions(
  args: string[],
  env: Record<string, string | undefined>,
  io: { out(line: string): void; err(line: string): void },
): number {
  const dryRun = args.includes("--dry-run");
  const [cmd, mint] = args.filter((a) => a !== "--dry-run");
  if (cmd !== "list" && !(cmd === "abandon" && mint)) {
    io.err(USAGE);
    return 1;
  }
  const path = dbPathFromEnv(env);
  const db = openDb(dryRun ? dryRunDbPath(path) : path);
  try {
    const positions = db.listPositions(ALL);
    if (cmd === "list") {
      for (const p of positions) {
        io.out(`${p.mint} ${p.status} in=${p.lamportsIn} tokens=${p.tokens} buy=${p.buySig ?? "-"} sell=${p.sellSig ?? "-"}`);
      }
      io.out(`${positions.filter((p) => ACTIVE.includes(p.status)).length} position(s) pending or open hold a slot`);
      return 0;
    }
    const p = positions.find((x) => x.mint === mint);
    if (!p) {
      io.err(`no position for ${mint}`);
      return 1;
    }
    if (!ACTIVE.includes(p.status)) {
      io.err(`${mint} is ${p.status}: it holds no slot, nothing to abandon`);
      return 1;
    }
    db.updatePosition(p.mint, { status: "failed" });
    io.out(`abandoned ${p.mint} (was ${p.status}): marked failed, slot freed`);
    return 0;
  } finally {
    db.close();
  }
}
