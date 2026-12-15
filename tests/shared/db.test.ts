import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Position } from "../../src/shared/db.js";

const pos = (over: Partial<Position> = {}): Position => ({
  mint: "M1",
  bondingCurve: "BC1",
  tokenProgram: "TP1",
  creator: "C1",
  lamportsIn: 100_000_000,
  tokens: 123456789012345678901234567890n,
  status: "pending",
  buySig: null,
  sellSig: null,
  lamportsOut: null,
  ...over,
});

describe("db", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("mothers add/list/remove", () => {
    const db = openDb(":memory:");
    db.addMother("A", "lbl");
    db.addMother("B");
    expect(db.listMothers()).toEqual([
      { addr: "A", label: "lbl" },
      { addr: "B", label: null },
    ]);
    db.removeMother("A");
    expect(db.listMothers()).toEqual([{ addr: "B", label: null }]);
  });

  it("addFunded returns false for known address", () => {
    const db = openDb(":memory:");
    expect(db.addFunded("W", "A", 5, "sig")).toBe(true);
    expect(db.addFunded("W", "A", 5, "sig2")).toBe(false);
    expect(db.listFunded()).toEqual(["W"]);
  });

  it("recordDetection returns false for known mint", () => {
    const db = openDb(":memory:");
    expect(db.recordDetection("M", "C", "s")).toBe(true);
    expect(db.recordDetection("M", "C", "s")).toBe(false);
  });

  it("insertPosition is unique per mint and keeps bigint", () => {
    const db = openDb(":memory:");
    expect(db.insertPosition(pos())).toBe(true);
    expect(db.insertPosition(pos())).toBe(false);
    const [p] = db.listPositions(["pending"]);
    expect(typeof p.tokens).toBe("bigint");
    expect(p.tokens).toBe(123456789012345678901234567890n);
    expect(p).toEqual(pos());
  });

  it("updatePosition patches fields", () => {
    const db = openDb(":memory:");
    db.insertPosition(pos());
    db.updatePosition("M1", { status: "open", buySig: "b", tokens: 7n });
    const [p] = db.listPositions(["open"]);
    expect(p.buySig).toBe("b");
    expect(p.tokens).toBe(7n);
    expect(p.lamportsIn).toBe(100_000_000);
    db.updatePosition("M1", {});
  });

  it("listPositions filters by status", () => {
    const db = openDb(":memory:");
    db.insertPosition(pos({ mint: "a", status: "open" }));
    db.insertPosition(pos({ mint: "b", status: "closed" }));
    db.insertPosition(pos({ mint: "c", status: "stuck" }));
    expect(db.listPositions(["open"]).map((p) => p.mint)).toEqual(["a"]);
    expect(db.listPositions(["open", "stuck"]).map((p) => p.mint).sort()).toEqual(["a", "c"]);
    expect(db.listPositions([])).toEqual([]);
  });

  it("persists across reopen, creating parent dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "rugger-db-"));
    dirs.push(dir);
    const file = join(dir, "sub", "state.db");
    const a = openDb(file);
    a.insertPosition(pos());
    a.addMother("A");
    const b = openDb(file);
    expect(b.listPositions(["pending"])).toHaveLength(1);
    expect(b.insertPosition(pos())).toBe(false);
    expect(b.listMothers()).toHaveLength(1);
    a.close();
    b.close();
  });
});
