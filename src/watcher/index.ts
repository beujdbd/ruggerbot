import { Connection, PublicKey } from "@solana/web3.js";
import { startBusServer } from "../bus/server.js";
import { loadConfig } from "../shared/config.js";
import { openDb } from "../shared/db.js";
import { PUMP_PROGRAM_ID } from "../shared/pumpfun.js";
import { createWatcherHandler } from "./handler.js";
import { fetchConfirmedTx, recentSignatures } from "./rpc.js";

const REFRESH_MS = 60_000;
const REPLAY_LIMIT = 50;

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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

async function processMotherSig(sig: string): Promise<void> {
  try {
    const tx = await fetchConfirmedTx(connection, sig, { log, sleep });
    if (!tx) return;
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
    for (const sig of await recentSignatures(connection, mother, REPLAY_LIMIT)) await processMotherSig(sig);
  } catch (e) {
    log(`replay ${mother} failed: ${(e as Error).message}`);
  }
}

/** Never throws: it runs at start-up and from a timer, where a throw would kill the watcher. */
function syncMothers(): void {
  try {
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
  } catch (e) {
    log(`sync mothers failed, retrying in ${REFRESH_MS / 1000} s: ${(e as Error).message}`);
  }
}

const pumpSub = connection.onLogs(
  PUMP_PROGRAM_ID,
  (l) => {
    try {
      handler.onPumpLogs(l.signature, l.logs, l.err);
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
