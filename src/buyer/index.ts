import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { connectBus } from "../bus/client.js";
import { dryRunDbPath, loadConfig } from "../shared/config.js";
import { openDb } from "../shared/db.js";
import { createBuyerEngine } from "./engine.js";
import { createPumpTrader } from "./trader.js";

/** Ctrl-C waits at most this long for buys and sells in flight. */
const SHUTDOWN_TIMEOUT_MS = 120_000;

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function main(): Promise<void> {
  const cfg = loadConfig(process.env);
  // Dry-run positions get their own file: a later live run must never resume or sell them.
  const dbPath = cfg.dryRun ? dryRunDbPath(cfg.dbPath) : cfg.dbPath;

  let wallet: Keypair | null = null;
  if (!cfg.dryRun) {
    try {
      wallet = Keypair.fromSecretKey(bs58.decode(cfg.walletSecretKey!));
    } catch {
      throw new Error("invalid wallet secret key: expected a base58 64-byte secret key");
    }
  }

  log(
    cfg.dryRun
      ? "=============== DRY_RUN=true: no transaction will be sent ==============="
      : "=============== LIVE: real transactions with real SOL ===============",
  );
  log(
    `buy ${cfg.buyLamports / 1e9} SOL, take profit ${cfg.takeProfitX}x, ` +
      `slippage buy ${cfg.slippageBps} bps / sell ${cfg.sellSlippageBps} bps, ` +
      `max ${cfg.maxOpenPositions} open positions, db ${dbPath}`,
  );

  const db = openDb(dbPath);
  const connection = new Connection(cfg.rpcHttpUrl, { wsEndpoint: cfg.rpcWsUrl, commitment: "confirmed" });
  const trader = await createPumpTrader(cfg, connection, wallet, { log });
  const engine = createBuyerEngine({ db, trader, cfg, log });
  await engine.resume();

  const bus = connectBus(`ws://127.0.0.1:${cfg.busPort}`, (t) => {
    engine.onToken(t).catch((e) => log(`token ${t.mint} failed: ${errMsg(e)}`));
  });
  log(`buyer up: listening on bus port ${cfg.busPort}`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    bus.close();
    log(`stopping: no new tokens, waiting up to ${SHUTDOWN_TIMEOUT_MS / 1000} s for buys and sells in flight`);
    const left = await engine.stop(SHUTDOWN_TIMEOUT_MS);
    if (left > 0) log(`warning: ${left} operation(s) still in flight; the next start settles pending positions`);
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((e) => {
  console.error(`buyer failed to start: ${errMsg(e)}`);
  process.exit(1);
});
