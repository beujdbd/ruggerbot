import { Connection, PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { startBusServer } from "../bus/server.js";
import { loadConfig } from "../shared/config.js";
import { openDb } from "../shared/db.js";
import { PUMP_PROGRAM_ID } from "../shared/pumpfun.js";
import { createWatcherHandler } from "./handler.js";

const REFRESH_MS = 60_000;
const REPLAY_LIMIT = 50;
const FETCH_ATTEMPTS = 3;
const FETCH_RETRY_MS = 500;

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cfg = loadConfig(process.env);
const db = openDb(cfg.dbPath);
const bus = startBusServer(cfg.busPort, {
  onError: (err) => {
    console.error(`bus error: ${err.message}`);
    process.exit(1);
  },
});
const connection = new Connection(cfg.rpcHttpUrl, { wsEndpoint: cfg.rpcWsUrl, commitment: "processed" });

const mothers = () => new Set(db.listMothers().map((m) => m.addr));
const handler = createWatcherHandler({
  db,
  broadcast: bus.broadcast,
  minLamports: cfg.minFundLamports,
  now: Date.now,
  listMothers: mothers,
  log,
});

async function fetchTx(sig: string): Promise<ParsedTransactionWithMeta | null> {
  for (let i = 0; i < FETCH_ATTEMPTS; i++) {
    try {
      const tx = await connection.getParsedTransaction(sig, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      });
      if (tx) return tx;
    } catch (e) {
      log(`fetch ${sig} failed: ${(e as Error).message}`);
    }
    await sleep(FETCH_RETRY_MS);
  }
  return null;
}

async function processMotherSig(sig: string): Promise<void> {
  try {
    const tx = await fetchTx(sig);
    if (!tx) {
      log(`tx ${sig} not found`);
      return;
    }
    for (const f of handler.onMotherTx(tx)) {
      log(`funding: mother ${f.mother} -> ${f.funded} (${f.lamports} lamports) sig ${f.signature}`);
    }
  } catch (e) {
    log(`mother tx ${sig} failed: ${(e as Error).message}`);
  }
}

const subs = new Map<string, number>();

async function replay(mother: string): Promise<void> {
  try {
    const sigs = await connection.getSignaturesForAddress(new PublicKey(mother), { limit: REPLAY_LIMIT });
    for (const s of sigs.reverse()) if (!s.err) await processMotherSig(s.signature);
  } catch (e) {
    log(`replay ${mother} failed: ${(e as Error).message}`);
  }
}

function syncMothers(): void {
  const current = mothers();
  for (const m of current) {
    if (subs.has(m)) continue;
    subs.set(
      m,
      connection.onLogs(
        new PublicKey(m),
        (l) => {
          if (!l.err) void processMotherSig(l.signature);
        },
        "processed",
      ),
    );
    log(`watching mother ${m}`);
    void replay(m);
  }
  for (const [m, id] of subs) {
    if (current.has(m)) continue;
    subs.delete(m);
    void connection.removeOnLogsListener(id).catch(() => {});
    log(`unwatched mother ${m}`);
  }
}

const pumpSub = connection.onLogs(
  PUMP_PROGRAM_ID,
  (l) => {
    try {
      const msg = handler.onPumpLogs(l.signature, l.logs, l.err);
      if (msg) log(`detected: ${msg.symbol} mint ${msg.mint} creator ${msg.creator} sig ${msg.signature}`);
    } catch (e) {
      log(`pump logs ${l.signature} failed: ${(e as Error).message}`);
    }
  },
  "processed",
);

syncMothers();
const timer = setInterval(() => syncMothers(), REFRESH_MS);
log(`watcher up: ${handler.fundedCount()} funded wallets, bus port ${cfg.busPort}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await Promise.allSettled([
    ...[...subs.values()].map((id) => connection.removeOnLogsListener(id)),
    connection.removeOnLogsListener(pumpSub),
  ]);
  await bus.close();
  db.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
