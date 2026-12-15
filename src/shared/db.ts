import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type PositionStatus = "pending" | "open" | "closed" | "stuck" | "failed";

export type Position = {
  mint: string;
  bondingCurve: string;
  tokenProgram: string;
  creator: string;
  lamportsIn: number;
  tokens: bigint;
  status: PositionStatus;
  buySig: string | null;
  sellSig: string | null;
  lamportsOut: number | null;
};

export interface Db {
  addMother(addr: string, label?: string): void;
  removeMother(addr: string): void;
  listMothers(): { addr: string; label: string | null }[];
  addFunded(addr: string, mother: string, lamports: number, sig: string): boolean;
  listFunded(): string[];
  recordDetection(mint: string, creator: string, sig: string): boolean;
  insertPosition(p: Position): boolean;
  updatePosition(mint: string, patch: Partial<Position>): void;
  listPositions(status: PositionStatus[]): Position[];
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mothers (
  addr TEXT PRIMARY KEY,
  label TEXT
);
CREATE TABLE IF NOT EXISTS funded (
  addr TEXT PRIMARY KEY,
  mother TEXT NOT NULL,
  lamports INTEGER NOT NULL,
  sig TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS detections (
  mint TEXT PRIMARY KEY,
  creator TEXT NOT NULL,
  sig TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS positions (
  mint TEXT PRIMARY KEY,
  bonding_curve TEXT NOT NULL,
  token_program TEXT NOT NULL,
  creator TEXT NOT NULL,
  lamports_in INTEGER NOT NULL,
  tokens TEXT NOT NULL,
  status TEXT NOT NULL,
  buy_sig TEXT,
  sell_sig TEXT,
  lamports_out INTEGER
);
`;

// Position field -> column. Single source for insert, update and read.
const COLUMNS = {
  mint: "mint",
  bondingCurve: "bonding_curve",
  tokenProgram: "token_program",
  creator: "creator",
  lamportsIn: "lamports_in",
  tokens: "tokens",
  status: "status",
  buySig: "buy_sig",
  sellSig: "sell_sig",
  lamportsOut: "lamports_out",
} as const satisfies Record<keyof Position, string>;

const FIELDS = Object.keys(COLUMNS) as (keyof Position)[];

const toDb = (v: unknown) => (typeof v === "bigint" ? v.toString() : v);

type Row = Record<string, unknown>;

const fromRow = (r: Row): Position =>
  ({
    mint: r.mint,
    bondingCurve: r.bonding_curve,
    tokenProgram: r.token_program,
    creator: r.creator,
    lamportsIn: r.lamports_in,
    tokens: BigInt(r.tokens as string),
    status: r.status,
    buySig: r.buy_sig,
    sellSig: r.sell_sig,
    lamportsOut: r.lamports_out,
  }) as Position;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  // busy_timeout first: switching to WAL takes a lock, and must wait for another process holding one.
  db.pragma("busy_timeout = 5000");
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);

  const addMother = db.prepare("INSERT OR REPLACE INTO mothers (addr, label) VALUES (?, ?)");
  const removeMother = db.prepare("DELETE FROM mothers WHERE addr = ?");
  const listMothers = db.prepare("SELECT addr, label FROM mothers ORDER BY rowid");
  const addFunded = db.prepare(
    "INSERT OR IGNORE INTO funded (addr, mother, lamports, sig) VALUES (?, ?, ?, ?)",
  );
  const listFunded = db.prepare("SELECT addr FROM funded ORDER BY rowid");
  const recordDetection = db.prepare(
    "INSERT OR IGNORE INTO detections (mint, creator, sig) VALUES (?, ?, ?)",
  );
  const insertPosition = db.prepare(
    `INSERT OR IGNORE INTO positions (${FIELDS.map((f) => COLUMNS[f]).join(", ")})
     VALUES (${FIELDS.map((f) => "@" + f).join(", ")})`,
  );

  return {
    addMother: (addr, label) => void addMother.run(addr, label ?? null),
    removeMother: (addr) => void removeMother.run(addr),
    listMothers: () => listMothers.all() as { addr: string; label: string | null }[],
    addFunded: (addr, mother, lamports, sig) =>
      addFunded.run(addr, mother, lamports, sig).changes > 0,
    listFunded: () => (listFunded.all() as { addr: string }[]).map((r) => r.addr),
    recordDetection: (mint, creator, sig) => recordDetection.run(mint, creator, sig).changes > 0,
    insertPosition: (p) =>
      insertPosition.run(Object.fromEntries(FIELDS.map((f) => [f, toDb(p[f])]))).changes > 0,
    updatePosition: (mint, patch) => {
      const keys = FIELDS.filter((f) => f !== "mint" && patch[f] !== undefined);
      if (keys.length === 0) return;
      const set = keys.map((k) => `${COLUMNS[k]} = @${k}`).join(", ");
      db.prepare(`UPDATE positions SET ${set} WHERE mint = @mint`).run({
        ...Object.fromEntries(keys.map((k) => [k, toDb(patch[k])])),
        mint,
      });
    },
    listPositions: (status) => {
      if (status.length === 0) return [];
      const q = status.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT * FROM positions WHERE status IN (${q}) ORDER BY rowid`)
        .all(...status) as Row[];
      return rows.map(fromRow);
    },
    close: () => void db.close(),
  };
}
