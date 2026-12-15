import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { USAGE, runPositions } from "../../src/cli/positions-command.js";
import { dryRunDbPath } from "../../src/shared/config.js";
import { openDb, type Position } from "../../src/shared/db.js";

const pos = (mint: string, status: Position["status"], over: Partial<Position> = {}): Position => ({
  mint,
  bondingCurve: `Curve-${mint}`,
  tokenProgram: "spl-token",
  creator: "C",
  lamportsIn: 100_000_000,
  tokens: 4242n,
  status,
  buySig: `buy-${mint}`,
  sellSig: null,
  lamportsOut: null,
  ...over,
});

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A DB file with the given positions; the CLI gets nothing but DB_PATH. */
function fixture(positions: Position[], file = "state.db") {
  const dir = mkdtempSync(join(tmpdir(), "rugger-cli-"));
  dirs.push(dir);
  const path = join(dir, file);
  const db = openDb(path);
  for (const p of positions) db.insertPosition(p);
  db.close();
  const out: string[] = [];
  const err: string[] = [];
  const run = (...args: string[]) => runPositions(args, { DB_PATH: path }, { out: (s) => out.push(s), err: (s) => err.push(s) });
  const read = (p = path) => {
    const d = openDb(p);
    try {
      return d.listPositions(["pending", "open", "closed", "stuck", "failed"]);
    } finally {
      d.close();
    }
  };
  return { path, out, err, run, read };
}

describe("positions CLI", () => {
  it("lists every position with status, stake, tokens and signatures", () => {
    const f = fixture([pos("A", "open"), pos("B", "closed", { sellSig: "sell-B" }), pos("C", "pending", { buySig: null, tokens: 0n })]);
    expect(f.run("list")).toBe(0);
    expect(f.err).toEqual([]);
    expect(f.out).toEqual([
      "A open in=100000000 tokens=4242 buy=buy-A sell=-",
      "B closed in=100000000 tokens=4242 buy=buy-B sell=sell-B",
      "C pending in=100000000 tokens=0 buy=- sell=-",
      "2 position(s) pending or open hold a slot",
    ]);
  });

  it("abandon marks a pending or open position failed, freeing its slot", () => {
    const f = fixture([pos("A", "open"), pos("B", "pending")]);
    expect(f.run("abandon", "A")).toBe(0);
    expect(f.run("abandon", "B")).toBe(0);
    expect(f.read().map((p) => [p.mint, p.status])).toEqual([
      ["A", "failed"],
      ["B", "failed"],
    ]);
    expect(f.out.some((l) => l.includes("A") && l.includes("abandoned"))).toBe(true);
  });

  it("refuses to abandon an unknown mint or a position that holds no slot", () => {
    const f = fixture([pos("S", "stuck"), pos("X", "closed")]);
    expect(f.run("abandon", "nope")).toBe(1);
    expect(f.run("abandon", "S")).toBe(1);
    expect(f.run("abandon", "X")).toBe(1);
    expect(f.err).toHaveLength(3);
    expect(f.err[0]).toContain("nope");
    expect(f.read().map((p) => p.status)).toEqual(["stuck", "closed"]);
  });

  it("prints usage and exits 1 on a bad command", () => {
    const f = fixture([]);
    expect(f.run()).toBe(1);
    expect(f.run("abandon")).toBe(1);
    expect(f.run("remove", "A")).toBe(1);
    expect(f.err).toEqual([USAGE, USAGE, USAGE]);
  });

  it("targets the dry-run file with --dry-run", () => {
    const f = fixture([pos("LIVE", "open")]);
    const dry = openDb(dryRunDbPath(f.path));
    dry.insertPosition(pos("DRY", "open"));
    dry.close();

    expect(f.run("--dry-run", "list")).toBe(0);
    expect(f.out[0]).toMatch(/^DRY open/);
    expect(f.run("abandon", "DRY", "--dry-run")).toBe(0);
    expect(f.read(dryRunDbPath(f.path)).map((p) => p.status)).toEqual(["failed"]);
    expect(f.read().map((p) => p.status)).toEqual(["open"]);
  });
});
