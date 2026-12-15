import { z } from "zod";

export type Config = {
  rpcHttpUrl: string;
  rpcWsUrl: string;
  jitoBlockEngineUrl: string;
  jitoTipLamports: number;
  priorityFeeMicroLamports: number;
  buyLamports: number;
  slippageBps: number;
  takeProfitX: number;
  maxOpenPositions: number;
  minFundLamports: number;
  pumpFeeBps: number;
  dryRun: boolean;
  walletSecretKey: string | null;
  busPort: number;
  dbPath: string;
};

const num = (def: string) =>
  z.string().default(def).transform(Number).pipe(z.number().finite());
const int = (def: string) =>
  z.string().default(def).transform(Number).pipe(z.number().int().nonnegative());
const solToLamports = (def: string) =>
  z
    .string()
    .default(def)
    .transform(Number)
    .pipe(z.number().finite().nonnegative())
    .transform((x) => Math.round(x * 1e9));

const schema = z.object({
  RPC_HTTP_URL: z.string().min(1),
  RPC_WS_URL: z.string().min(1),
  JITO_BLOCK_ENGINE_URL: z.string().min(1).default("https://mainnet.block-engine.jito.wtf"),
  JITO_TIP_LAMPORTS: int("1000000"),
  PRIORITY_FEE_MICRO_LAMPORTS: int("500000"),
  BUY_SOL: solToLamports("0.1"),
  SLIPPAGE_BPS: int("3000"),
  TAKE_PROFIT_X: num("2").pipe(z.number().gt(1)),
  MAX_OPEN_POSITIONS: int("3"),
  MIN_FUND_SOL: solToLamports("0.1"),
  PUMP_FEE_BPS: int("100"),
  DRY_RUN: z
    .string()
    .default("true")
    .transform((s) => s.trim().toLowerCase())
    .pipe(z.enum(["true", "false"]))
    .transform((s) => s === "true"),
  WALLET_SECRET_KEY: z.string().optional(),
  BUS_PORT: int("8787"),
  DB_PATH: z.string().min(1).default("./data/ruggerbot.db"),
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
