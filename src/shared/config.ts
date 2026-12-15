import { z } from "zod";

export type Config = {
  rpcHttpUrl: string;
  rpcWsUrl: string;
  jitoBlockEngineUrl: string;
  jitoTipLamports: number;
  priorityFeeMicroLamports: number;
  buyLamports: number;
  /** Buy tolerance: the buy fails if it would get fewer tokens than expected minus this. */
  slippageBps: number;
  /** Sell tolerance: the sell fails if it would get fewer lamports than quoted minus this. */
  sellSlippageBps: number;
  takeProfitX: number;
  maxOpenPositions: number;
  minFundLamports: number;
  pumpFeeBps: number;
  dryRun: boolean;
  walletSecretKey: string | null;
  busPort: number;
  dbPath: string;
};

const DEFAULT_DB_PATH = "./data/ruggerbot.db";

const num = (def: string) =>
  z.string().default(def).transform(Number).pipe(z.number().finite());
const int = (def: string) =>
  z.string().default(def).transform(Number).pipe(z.number().int().nonnegative());
/** Integer with a sanity cap, so a typo (an extra zero) cannot drain the wallet in fees. */
const capped = (def: string, max: number, unit: string) =>
  int(def).pipe(z.number().max(max, `must be at most ${max} ${unit}`));
const BPS_MSG = "must be an integer in 0..10000";
const bps = (def: string) =>
  z.string().default(def).transform(Number).pipe(z.number().int(BPS_MSG).min(0, BPS_MSG).max(10_000, BPS_MSG));
const solToLamports = (def: string, sol = z.number().finite().nonnegative()) =>
  z
    .string()
    .default(def)
    .transform(Number)
    .pipe(sol)
    .transform((x) => Math.round(x * 1e9));

const schema = z.object({
  RPC_HTTP_URL: z.string().min(1),
  RPC_WS_URL: z.string().min(1),
  JITO_BLOCK_ENGINE_URL: z.string().min(1).default("https://mainnet.block-engine.jito.wtf"),
  JITO_TIP_LAMPORTS: capped("1000000", 100_000_000, "lamports (0.1 SOL, sanity cap)"),
  PRIORITY_FEE_MICRO_LAMPORTS: capped("500000", 10_000_000, "micro-lamports (sanity cap)"),
  BUY_SOL: solToLamports(
    "0.1",
    z.number().finite().gt(0, "must be greater than 0").max(10, "must be at most 10 SOL (sanity cap)"),
  ),
  SLIPPAGE_BPS: bps("3000"),
  SELL_SLIPPAGE_BPS: bps("1000"),
  TAKE_PROFIT_X: num("2").pipe(z.number().gt(1)),
  MAX_OPEN_POSITIONS: int("3"),
  MIN_FUND_SOL: solToLamports("0.1"),
  PUMP_FEE_BPS: bps("100"),
  DRY_RUN: z
    .string()
    .default("true")
    .transform((s) => s.trim().toLowerCase())
    .pipe(z.enum(["true", "false"]))
    .transform((s) => s === "true"),
  WALLET_SECRET_KEY: z.string().optional(),
  BUS_PORT: int("8787"),
  DB_PATH: z.string().min(1).default(DEFAULT_DB_PATH),
});

export function loadConfig(env: Record<string, string | undefined>): Config {
  // Treat empty strings as unset so `KEY=` in .env falls back to defaults.
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== "") cleaned[k] = v;

  const r = schema.safeParse(cleaned);
  if (!r.success) {
    const msg = r.error.issues
      .map((i) => `${i.path.join(".") || "config"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid config: ${msg}`);
  }
  const v = r.data;
  if (!v.DRY_RUN && !v.WALLET_SECRET_KEY) {
    throw new Error("Invalid config: WALLET_SECRET_KEY is required when DRY_RUN=false");
  }
  return {
    rpcHttpUrl: v.RPC_HTTP_URL,
    rpcWsUrl: v.RPC_WS_URL,
    jitoBlockEngineUrl: v.JITO_BLOCK_ENGINE_URL,
    jitoTipLamports: v.JITO_TIP_LAMPORTS,
    priorityFeeMicroLamports: v.PRIORITY_FEE_MICRO_LAMPORTS,
    buyLamports: v.BUY_SOL,
    slippageBps: v.SLIPPAGE_BPS,
    sellSlippageBps: v.SELL_SLIPPAGE_BPS,
    takeProfitX: v.TAKE_PROFIT_X,
    maxOpenPositions: v.MAX_OPEN_POSITIONS,
    minFundLamports: v.MIN_FUND_SOL,
    pumpFeeBps: v.PUMP_FEE_BPS,
    dryRun: v.DRY_RUN,
    walletSecretKey: v.WALLET_SECRET_KEY ?? null,
    busPort: v.BUS_PORT,
    dbPath: v.DB_PATH,
  };
}

/** DB_PATH alone, for the CLIs: they need no RPC or wallet settings. Empty means unset, as above. */
export function dbPathFromEnv(env: Record<string, string | undefined>): string {
  return env.DB_PATH || DEFAULT_DB_PATH;
}

/** The buyer's DB in dry run: its own file, so a live run never resumes or sells simulated positions. */
export function dryRunDbPath(dbPath: string): string {
  return dbPath.replace(/(\.db)?$/, ".dry-run.db");
}
