import type { Config } from "../shared/config.js";
import type { Db, Position } from "../shared/db.js";
import type { TokenDetected } from "../shared/messages.js";
import {
  expectedTokensOut,
  minTokensWithSlippage,
  quoteSellLamports,
  takeProfitReached,
  type CurveState,
} from "./strategy.js";
import type { Trader } from "./trader.js";

type Tracked = {
  position: Position;
  unsubscribe: () => void;
  selling: boolean;
  /** Latest curve seen while a sell was in flight; replayed if that sell fails. */
  missed: CurveState | null;
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createBuyerEngine(deps: { db: Db; trader: Trader; cfg: Config; log: (s: string) => void }): {
  onToken(t: TokenDetected): Promise<void>;
  resume(): void;
} {
  const { db, trader, cfg, log } = deps;
  const tracked = new Map<string, Tracked>();

  function stopWatching(mint: string): void {
    const t = tracked.get(mint);
    if (!t) return;
    tracked.delete(mint);
    t.unsubscribe();
  }

  function watch(position: Position): void {
    if (tracked.has(position.mint)) return;
    const entry: Tracked = { position, unsubscribe: () => {}, selling: false, missed: null };
    tracked.set(position.mint, entry);
    try {
      entry.unsubscribe = trader.watchCurve(position.bondingCurve, (c) => {
        onCurve(position.mint, c).catch((e) => log(`curve update ${position.mint} failed: ${errMsg(e)}`));
      });
    } catch (e) {
      tracked.delete(position.mint);
      log(`cannot watch ${position.mint}, position stays open untracked: ${errMsg(e)}`);
    }
  }

  async function onCurve(mint: string, curve: CurveState): Promise<void> {
    const t = tracked.get(mint);
    if (!t) return;
    if (t.selling) {
      t.missed = curve;
      return;
    }
    const p = t.position;
    if (curve.complete) {
      stopWatching(mint);
      db.updatePosition(mint, { status: "stuck" });
      log(`stuck ${mint}: bonding curve complete, cannot sell on pump.fun`);
      return;
    }
    const lamportsIn = BigInt(p.lamportsIn);
    const quote = quoteSellLamports(curve, p.tokens, cfg.pumpFeeBps);
    if (!takeProfitReached(lamportsIn, quote, cfg.takeProfitX)) return;

    const minLamportsOut = minTokensWithSlippage(quote, cfg.sellSlippageBps);
    t.selling = true;
    log(`take profit ${mint}: quote ${quote} >= ${cfg.takeProfitX}x ${lamportsIn}, selling (min ${minLamportsOut})`);
    try {
      const r = await trader.sell(p, minLamportsOut);
      stopWatching(mint);
      db.updatePosition(mint, { status: "closed", sellSig: r.signature, lamportsOut: Number(r.lamportsOut) });
      log(`closed ${mint}: in ${lamportsIn} out ${r.lamportsOut} lamports, sig ${r.signature}`);
    } catch (e) {
      log(`sell ${mint} failed, will retry on next curve update: ${errMsg(e)}`);
      t.selling = false;
      const missed = t.missed;
      t.missed = null;
      if (missed) await onCurve(mint, missed);
    }
  }

  return {
    async onToken(t) {
      const active = db.listPositions(["pending", "open"]).length;
      if (active >= cfg.maxOpenPositions) {
        log(`skip ${t.symbol} ${t.mint}: max open positions reached (${active}/${cfg.maxOpenPositions})`);
        return;
      }
      const lamportsIn = BigInt(cfg.buyLamports);
      const minTokens = minTokensWithSlippage(
        expectedTokensOut(trader.initialCurve(), lamportsIn, cfg.pumpFeeBps),
        cfg.slippageBps,
      );
      if (minTokens <= 0n) {
        log(`skip ${t.symbol} ${t.mint}: computed minTokens is 0, check BUY_SOL`);
        return;
      }
      const position: Position = {
        mint: t.mint,
        bondingCurve: t.bondingCurve,
        tokenProgram: t.tokenProgram,
        creator: t.coinCreator,
        lamportsIn: cfg.buyLamports,
        tokens: 0n,
        status: "pending",
        buySig: null,
        sellSig: null,
        lamportsOut: null,
      };
      // Inserted before buying: the unique mint key blocks a second buy, also from another process.
      if (!db.insertPosition(position)) {
        log(`skip ${t.symbol} ${t.mint}: position already exists`);
        return;
      }
      log(`buy ${t.symbol} ${t.mint}: ${lamportsIn} lamports, min ${minTokens} tokens`);
      let r: { signature: string; tokens: bigint };
      try {
        r = await trader.buy(t, lamportsIn, minTokens);
      } catch (e) {
        db.updatePosition(t.mint, { status: "failed" });
        log(`buy ${t.mint} failed: ${errMsg(e)}`);
        return;
      }
      db.updatePosition(t.mint, { status: "open", buySig: r.signature, tokens: r.tokens });
      log(`open ${t.mint}: ${r.tokens} tokens, sig ${r.signature}`);
      watch({ ...position, status: "open", buySig: r.signature, tokens: r.tokens });
    },

    resume() {
      for (const p of db.listPositions(["pending"])) {
        log(`warning: ${p.mint} is still pending from an earlier run; check the wallet by hand`);
      }
      const open = db.listPositions(["open"]);
      for (const p of open) watch(p);
      log(`resumed ${open.length} open position(s)`);
    },
  };
}
