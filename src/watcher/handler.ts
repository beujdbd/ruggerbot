import type { ParsedTransactionWithMeta } from "@solana/web3.js";
import type { Db } from "../shared/db.js";
import type { TokenDetected } from "../shared/messages.js";
import { decodeCreateFromLogs } from "../shared/pumpfun.js";
import { extractFundings, type Funding } from "./funding.js";

// Quote mints meaning "priced in SOL": native placeholder and wrapped SOL.
const SOL_QUOTES = new Set([
  "11111111111111111111111111111111",
  "So11111111111111111111111111111111111111112",
]);

export function createWatcherHandler(deps: {
  db: Db;
  /** Returns the number of buyers the message reached. */
  broadcast: (m: TokenDetected) => number;
  minLamports: number;
  now: () => number;
  listMothers: () => Set<string>;
  log?: (line: string) => void;
}): {
  onMotherTx(tx: ParsedTransactionWithMeta): Funding[];
  onPumpLogs(signature: string, logs: string[], err: unknown): TokenDetected | null;
  fundedCount(): number;
} {
  const { db, broadcast, minLamports, now, listMothers, log } = deps;
  const funded = new Set(db.listFunded());

  return {
    onMotherTx(tx) {
      const fresh: Funding[] = [];
      for (const f of extractFundings(tx, listMothers(), minLamports)) {
        if (db.addFunded(f.funded, f.mother, f.lamports, f.signature)) {
          funded.add(f.funded);
          fresh.push(f);
        }
      }
      return fresh;
    },

    onPumpLogs(signature, logs, err) {
      if (err) return null;
      const info = decodeCreateFromLogs(logs);
      if (!info) return null;
      const wallet = funded.has(info.user) ? info.user : funded.has(info.creator) ? info.creator : null;
      if (!wallet) return null;
      if (!SOL_QUOTES.has(info.quoteMint)) {
        log?.(`skip ${info.mint}: non-SOL quote ${info.quoteMint}`);
        return null;
      }
      if (!db.recordDetection(info.mint, wallet, signature)) return null;
      const msg: TokenDetected = {
        type: "token_detected",
        mint: info.mint,
        bondingCurve: info.bondingCurve,
        creator: wallet,
        coinCreator: info.creator,
        isMayhemMode: info.isMayhemMode,
        tokenProgram: info.tokenProgram,
        symbol: info.symbol,
        signature,
        detectedAtMs: now(),
      };
      const buyers = broadcast(msg);
      log?.(`detected: ${msg.symbol} mint ${msg.mint} creator ${wallet} sig ${signature}, sent to ${buyers} buyer(s)`);
      if (buyers === 0) log?.(`warning: no buyer connected, ${msg.mint} will not be bought`);
      return msg;
    },

    fundedCount: () => funded.size,
  };
}
