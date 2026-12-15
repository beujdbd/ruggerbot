import { PublicKey } from "@solana/web3.js";
import { loadConfig } from "../shared/config.js";
import { openDb } from "../shared/db.js";

const USAGE = "usage: mothers add <addr> [label] | list | remove <addr>";

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function validAddr(a: string | undefined): string {
  if (!a) fail(USAGE);
  try {
    return new PublicKey(a).toBase58();
  } catch {
    return fail(`invalid address: ${a}`);
  }
}

const [cmd, arg, ...rest] = process.argv.slice(2);
if (cmd !== "add" && cmd !== "list" && cmd !== "remove") fail(USAGE);
const addr = cmd === "list" ? "" : validAddr(arg);

const cfg = loadConfig(process.env);
const db = openDb(cfg.dbPath);
try {
  if (cmd === "add") {
    db.addMother(addr, rest.join(" ") || undefined);
    console.log(`added ${addr}`);
  } else if (cmd === "remove") {
    db.removeMother(addr);
    console.log(`removed ${addr}`);
  } else {
    for (const m of db.listMothers()) console.log(m.label ? `${m.addr} ${m.label}` : m.addr);
  }
} finally {
  db.close();
}
