# Ruggerbot — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal :** deux bots Solana. Le bot 1 détecte les tokens pump.fun créés par les wallets que financent des wallets mères. Le bot 2 achète ces tokens au plus tôt et revend à `TAKE_PROFIT_X`.

**Architecture :** deux process Node. Le watcher (bot 1) écoute le websocket RPC (wallets mères + programme pump.fun) et publie un message `TokenDetected` sur un websocket local. Le buyer (bot 2) s'y connecte, envoie l'achat en bundle Jito, suit le prix de la bonding curve et vend au take-profit. L'état est stocké dans un fichier SQLite partagé.

**Tech Stack :** TypeScript, Node 22, `@solana/web3.js@1`, `@pump-fun/pump-sdk`, `@coral-xyz/anchor` (décodage des events), `ws`, `better-sqlite3`, `zod`, `bs58`, `vitest`, `tsx`.

**Spec :** `docs/superpowers/specs/2026-12-14-ruggerbot-design.md`

## Global Constraints

- Programme pump.fun : `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`.
- Commitment de toutes les souscriptions : `processed`.
- `DRY_RUN` vaut `true` par défaut. Avec `DRY_RUN=true`, aucune tx n'est envoyée : on logge ce qui aurait été envoyé.
- La clé privée vient de `WALLET_SECRET_KEY` (base58). Elle n'est jamais loggée. `.env` est dans `.gitignore`.
- Aucun appel RPC entre la réception d'un `TokenDetected` et l'envoi du bundle d'achat (exception : le blockhash, rafraîchi en tâche de fond toutes les 2 s).
- Un mint n'est acheté qu'une seule fois, même après un redémarrage (contrainte d'unicité en base).
- Le container de dev n'a pas accès au RPC Solana : tous les tests utilisent des fixtures ou des fakes. Aucun test n'appelle le réseau.

## Review Focus

1. **Token déjà migré ou curve `complete` au moment de vendre** : la vente pump.fun échoue. La position passe en `stuck`, avec un log, et le bot ne boucle pas. Test dans la Task 8.
2. **Le même `create` reçu deux fois** (websocket qui se reconnecte, ou deux logs pour une même tx) : un seul `TokenDetected` et un seul achat. Tests dans les Tasks 6 et 8.
3. **Transfert du wallet mère sous `MIN_FUND_SOL`** (poussière, frais) : ignoré. Test dans la Task 4.
4. **Buyer redémarré avec des positions ouvertes** : il les recharge depuis la base et reprend leur suivi. Test dans la Task 8.
5. **Le websocket du bus tombe** : le buyer se reconnecte avec backoff (1 s, 2 s, 4 s, max 10 s) sans planter. Test dans la Task 5.

---

## Structure des fichiers

```
src/shared/config.ts       loadConfig(env) -> Config
src/shared/db.ts           openDb(path) -> Db (wallets mères, wallets financés, détections, positions)
src/shared/messages.ts     type TokenDetected + encode/decode
src/shared/pumpfun.ts      PUMP_PROGRAM_ID, decodeCreateFromLogs(logs)
src/watcher/funding.ts     extractFundings(tx, mothers, minLamports)
src/watcher/handler.ts     createWatcherHandler(deps) : logique pure du bot 1
src/watcher/index.ts       main du bot 1 (branchement RPC + bus)
src/bus/server.ts          startBusServer(port)
src/bus/client.ts          connectBus(url, onMessage)
src/buyer/strategy.ts      quoteSellLamports, takeProfitReached, expectedTokensOut
src/buyer/trader.ts        interface Trader + PumpTrader (SDK + Jito) + dry-run
src/buyer/engine.ts        createBuyerEngine(deps) : logique du bot 2
src/buyer/index.ts         main du bot 2
src/cli/mothers.ts         CLI : add / list / remove de wallets mères
src/idl/pump.json          IDL pump.fun (copiée depuis github.com/pump-fun/pump-public-docs)
tests/**                   un fichier de test par module
```

---

### Task 1 : Scaffold + config

**Files :**
- Create : `package.json`, `tsconfig.json`, `.gitignore`, `.env.example`, `src/shared/config.ts`
- Test : `tests/shared/config.test.ts`

**Interfaces :**
- Produces : `loadConfig(env: Record<string, string | undefined>): Config`, avec le type `Config` :

```ts
type Config = {
  rpcHttpUrl: string; rpcWsUrl: string;
  jitoBlockEngineUrl: string;      // défaut "https://mainnet.block-engine.jito.wtf"
  jitoTipLamports: number;         // défaut 1_000_000
  priorityFeeMicroLamports: number;// défaut 500_000
  buyLamports: number;             // BUY_SOL, défaut 0.1 SOL, converti en lamports
  slippageBps: number;             // défaut 3000
  takeProfitX: number;             // défaut 2, doit être > 1
  maxOpenPositions: number;        // défaut 3
  minFundLamports: number;         // MIN_FUND_SOL, défaut 0.1 SOL
  pumpFeeBps: number;              // défaut 100
  dryRun: boolean;                 // défaut true
  walletSecretKey: string | null;  // requis si dryRun=false
  busPort: number;                 // défaut 8787
  dbPath: string;                  // défaut "./data/ruggerbot.db"
}
```

- [ ] **Step 1 : init.** Lancer `npm init -y`. Installer les deps listées dans Tech Stack, puis `typescript @types/node @types/ws @types/better-sqlite3` en dev. Dans `package.json`, mettre `"type": "module"` et les scripts `test: vitest run`, `watcher: tsx src/watcher/index.ts`, `buyer: tsx src/buyer/index.ts`, `mothers: tsx src/cli/mothers.ts`. `.gitignore` contient `node_modules`, `.env`, `data/`.
- [ ] **Step 2 : test qui échoue.** `tests/shared/config.test.ts` :
  - `loadConfig({RPC_HTTP_URL:"http://x", RPC_WS_URL:"ws://x"})` donne `dryRun === true`, `buyLamports === 100_000_000` et `takeProfitX === 2`.
  - `loadConfig({..., DRY_RUN:"false"})` sans `WALLET_SECRET_KEY` lève une erreur dont le message contient `WALLET_SECRET_KEY`.
  - `loadConfig({..., TAKE_PROFIT_X:"1"})` lève une erreur.
  - `loadConfig({})` lève une erreur dont le message contient `RPC_HTTP_URL`.
- [ ] **Step 3 :** `npx vitest run tests/shared/config.test.ts` échoue (module introuvable).
- [ ] **Step 4 :** implémenter avec un schéma `zod` qui prend en entrée des strings. Les SOL sont convertis en lamports avec `Math.round(x * 1e9)`. Écrire `.env.example` avec toutes les clés et leurs valeurs par défaut (`WALLET_SECRET_KEY=` laissé vide).
- [ ] **Step 5 :** le test passe.
- [ ] **Step 6 :** commit `feat: scaffold and config loading`.

### Task 2 : Base de données

**Files :** Create `src/shared/db.ts`. Test `tests/shared/db.test.ts`.

**Interfaces :**
- Produces : `openDb(path: string): Db`. Avec `":memory:"`, la base vit en mémoire.

```ts
type PositionStatus = "pending" | "open" | "closed" | "stuck" | "failed";
type Position = { mint: string; bondingCurve: string; tokenProgram: string;
  creator: string; lamportsIn: number; tokens: bigint; status: PositionStatus;
  buySig: string | null; sellSig: string | null; lamportsOut: number | null };
interface Db {
  addMother(addr: string, label?: string): void;
  removeMother(addr: string): void;
  listMothers(): { addr: string; label: string | null }[];
  addFunded(addr: string, mother: string, lamports: number, sig: string): boolean; // false si déjà connu
  listFunded(): string[];
  recordDetection(mint: string, creator: string, sig: string): boolean;            // false si mint déjà vu
  insertPosition(p: Position): boolean;   // false si le mint existe déjà (contrainte d'unicité)
  updatePosition(mint: string, patch: Partial<Position>): void;
  listPositions(status: PositionStatus[]): Position[];
}
```

- [ ] **Step 1 : test qui échoue.**
  - `addFunded` renvoie `true`, puis `false` pour la même adresse.
  - `recordDetection` renvoie `true`, puis `false` pour le même mint.
  - `insertPosition` deux fois avec le même mint : `true`, puis `false`.
  - `tokens` relu reste un `bigint` égal à la valeur écrite (stocké en TEXT).
  - `listPositions(["open"])` ne renvoie que les positions `open`.
  - Ouvrir deux fois le même fichier temporaire conserve les données (test du Review Focus 4, côté stockage).
- [ ] **Step 2 :** le test échoue.
- [ ] **Step 3 :** implémenter avec `better-sqlite3`, en mode WAL (les deux process ouvrent le même fichier). Les tables sont créées par `CREATE TABLE IF NOT EXISTS` à l'ouverture. Créer le dossier parent si besoin.
- [ ] **Step 4 :** le test passe.
- [ ] **Step 5 :** commit `feat: sqlite state store`.

### Task 3 : Décodage des créations pump.fun

**Files :** Create `src/shared/pumpfun.ts` et `src/idl/pump.json`. Test `tests/shared/pumpfun.test.ts`.

**Interfaces :**
- Produces :

```ts
const PUMP_PROGRAM_ID: PublicKey;
type CreateInfo = { mint: string; bondingCurve: string; creator: string;
  name: string; symbol: string; uri: string;
  tokenProgram: "spl-token" | "token-2022" };
function decodeCreateFromLogs(logs: string[]): CreateInfo | null;
```

- [ ] **Step 1 :** copier l'IDL du programme pump depuis `https://raw.githubusercontent.com/pump-fun/pump-public-docs/main/idl/pump.json` (vérifier le chemin dans le repo) vers `src/idl/pump.json`.
- [ ] **Step 2 : test qui échoue.** Construire une fixture de logs avec le `BorshEventCoder` d'anchor, à partir de la même IDL : encoder un `CreateEvent` (mint, bondingCurve, user = créateur, name `"TEST"`, symbol `"TST"`, uri). Produire les lignes `"Program 6EF8... invoke [1]"`, `"Program log: Instruction: Create"`, `"Program data: <base64>"`, `"Program 6EF8... success"`. Assertions :
  - le décodage renvoie `creator`, `mint`, `bondingCurve` et `symbol` égaux à ce qui a été encodé, avec `tokenProgram === "spl-token"` ;
  - la même fixture avec `"Instruction: CreateV2"` renvoie `tokenProgram === "token-2022"` ;
  - des logs de `Buy` (pas de `CreateEvent`) renvoient `null` ;
  - une ligne `Program data:` dont le base64 est invalide renvoie `null` sans lever d'erreur.
- [ ] **Step 3 :** le test échoue.
- [ ] **Step 4 :** implémenter. Le créateur est le champ `user` de l'event (ou `creator` s'il existe dans l'IDL). Le type de token vient de la ligne `Instruction: CreateV2` ou `Instruction: Create`.
- [ ] **Step 5 :** le test passe.
- [ ] **Step 6 :** commit `feat: decode pump.fun create events`.

### Task 4 : Extraction des financements

**Files :** Create `src/watcher/funding.ts`. Test `tests/watcher/funding.test.ts`.

**Interfaces :**
- Produces :

```ts
type Funding = { mother: string; funded: string; lamports: number; signature: string };
function extractFundings(tx: ParsedTransactionWithMeta, mothers: Set<string>,
                         minLamports: number): Funding[];
```

- [ ] **Step 1 : test qui échoue.** Les fixtures sont des objets `ParsedTransactionWithMeta` écrits à la main, avec des instructions `system`/`transfer` parsées.
  - Un transfert mère → X de 0,5 SOL donne un `Funding`.
  - Un transfert mère → X de 0,01 SOL, avec `minLamports` = 0,1 SOL, donne `[]` (Review Focus 3).
  - Un transfert X → mère donne `[]`.
  - Une tx qui fait 3 transferts mère → A, B, C donne 3 `Funding`.
  - Un transfert placé dans les `innerInstructions` est pris en compte.
  - Une tx en échec (`meta.err` non nul) donne `[]`.
- [ ] **Step 2 :** le test échoue.
- [ ] **Step 3 :** implémenter en parcourant les instructions de haut niveau et les inner instructions. Garder `program === "system"`, et `parsed.type` égal à `"transfer"` ou `"transferWithSeed"`.
- [ ] **Step 4 :** le test passe.
- [ ] **Step 5 :** commit `feat: extract mother wallet fundings`.

### Task 5 : Bus local (websocket)

**Files :** Create `src/shared/messages.ts`, `src/bus/server.ts`, `src/bus/client.ts`. Test `tests/bus/bus.test.ts`.

**Interfaces :**
- Produces :

```ts
type TokenDetected = { type: "token_detected"; mint: string; bondingCurve: string;
  creator: string; tokenProgram: "spl-token" | "token-2022"; symbol: string;
  signature: string; detectedAtMs: number };
function encodeMessage(m: TokenDetected): string;
function decodeMessage(raw: string): TokenDetected | null;   // null si invalide
function startBusServer(port: number): { broadcast(m: TokenDetected): void; close(): Promise<void> };
function connectBus(url: string, onMessage: (m: TokenDetected) => void,
                    opts?: { maxBackoffMs?: number }): { close(): void };
```

- [ ] **Step 1 : test qui échoue.**
  - Encoder puis décoder un message redonne le même objet.
  - `decodeMessage("{}")` renvoie `null`.
  - Serveur sur un port libre et client connecté : un `broadcast` est reçu par le client.
  - Reconnexion (Review Focus 5) : fermer le serveur, en relancer un sur le même port, puis faire un `broadcast`. Le client le reçoit dans les 5 s.
- [ ] **Step 2 :** le test échoue.
- [ ] **Step 3 :** implémenter. Le serveur écoute sur `127.0.0.1` uniquement. Le backoff de reconnexion du client est 1 s, 2 s, 4 s, …, plafonné à `maxBackoffMs` (10 000 par défaut).
- [ ] **Step 4 :** le test passe.
- [ ] **Step 5 :** commit `feat: local websocket bus`.

### Task 6 : Bot 1 (watcher) + CLI des wallets mères

**Files :** Create `src/watcher/handler.ts`, `src/watcher/index.ts`, `src/cli/mothers.ts`. Test `tests/watcher/handler.test.ts`.

**Interfaces :**
- Consumes : `Db` (Task 2), `decodeCreateFromLogs` (Task 3), `extractFundings` (Task 4), `startBusServer` et `TokenDetected` (Task 5).
- Produces :

```ts
function createWatcherHandler(deps: { db: Db; broadcast: (m: TokenDetected) => void;
  minLamports: number; now: () => number }): {
  onMotherTx(tx: ParsedTransactionWithMeta): Funding[];   // enregistre les nouveaux wallets financés
  onPumpLogs(signature: string, logs: string[], err: unknown): TokenDetected | null;
  fundedCount(): number;
};
```

- [ ] **Step 1 : test qui échoue.** La `Db` est en `:memory:` et `broadcast` est un spy.
  - Après `onMotherTx` sur un financement vers A, des logs de création dont le créateur est A déclenchent un `broadcast`.
  - Des logs de création dont le créateur est B (non financé) ne déclenchent rien.
  - Les mêmes logs reçus deux fois ne déclenchent qu'un seul broadcast (Review Focus 2).
  - Des logs avec `err` non nul ne déclenchent rien.
  - Les wallets financés sont rechargés depuis la `Db` à la création du handler (redémarrage).
- [ ] **Step 2 :** le test échoue.
- [ ] **Step 3 :** implémenter le handler. L'ensemble des wallets financés est gardé dans un `Set` en mémoire, initialisé avec `db.listFunded()`.
- [ ] **Step 4 :** le test passe.
- [ ] **Step 5 : `index.ts`.** Charger la config, la `Db` et le bus. Pour chaque mère : `connection.onLogs(mère, cb, "processed")`. Le callback appelle `getParsedTransaction(sig, {maxSupportedTransactionVersion: 0, commitment: "confirmed"})` (avec 3 tentatives, car la tx peut ne pas encore être visible), puis `onMotherTx`. Un seul `connection.onLogs(PUMP_PROGRAM_ID, cb, "processed")` alimente `onPumpLogs`. Logger chaque financement et chaque détection. Au démarrage, rejouer les 50 dernières signatures de chaque mère (`getSignaturesForAddress`) pour rattraper ce qui s'est passé pendant l'arrêt. Toutes les 60 s, relire `listMothers()` pour prendre en compte les mères ajoutées.
- [ ] **Step 6 : CLI.** `npm run mothers -- add <addr> [label]`, `list` et `remove <addr>`. Une adresse est validée avec `new PublicKey(addr)`.
- [ ] **Step 7 :** `npx tsc --noEmit` passe, et `npm test` est vert.
- [ ] **Step 8 :** commit `feat: watcher bot and mothers CLI`.

### Task 7 : Calculs de stratégie

**Files :** Create `src/buyer/strategy.ts`. Test `tests/buyer/strategy.test.ts`.

**Interfaces :**
- Produces (fonctions pures, montants en `bigint`) :

```ts
type CurveState = { virtualSolReserves: bigint; virtualTokenReserves: bigint; complete: boolean };
function expectedTokensOut(curve: CurveState, lamportsIn: bigint, feeBps: number): bigint;
function quoteSellLamports(curve: CurveState, tokens: bigint, feeBps: number): bigint;
function takeProfitReached(lamportsIn: bigint, quoteLamports: bigint, x: number): boolean;
function minTokensWithSlippage(expected: bigint, slippageBps: number): bigint;
```

- [ ] **Step 1 : test qui échoue.** La courbe initiale vaut `vSol = 30_000_000_000n` et `vTok = 1_073_000_000_000_000n`.
  - `expectedTokensOut(init, 1_000_000_000n, 0)` vaut `vTok - (vSol*vTok)/(vSol+1e9)`, soit `34_612_903_225_807n` (produit constant, division entière).
  - `quoteSellLamports` appliqué aux tokens obtenus, avec la courbe mise à jour après l'achat et 0 frais, redonne 1 SOL à 1 lamport près.
  - Avec `feeBps = 100`, la quote vaut 99 % de celle sans frais (à 1 lamport près).
  - `takeProfitReached(100n, 199n, 2) === false` et `takeProfitReached(100n, 200n, 2) === true`.
  - `minTokensWithSlippage(10_000n, 3000) === 7_000n`.
- [ ] **Step 2 :** le test échoue.
- [ ] **Step 3 :** implémenter. Les frais sont déduits du SOL entrant (achat) et du SOL sortant (vente). Le multiplicateur `x` est appliqué en bigint via `BigInt(Math.round(x * 10_000))`, puis divisé par `10_000n`.
- [ ] **Step 4 :** le test passe.
- [ ] **Step 5 :** commit `feat: bonding curve math`.

### Task 8 : Trader + bot 2 (buyer)

**Files :** Create `src/buyer/trader.ts`, `src/buyer/engine.ts`, `src/buyer/index.ts`, `README.md`. Tests `tests/buyer/engine.test.ts` et `tests/buyer/trader.test.ts`.

**Interfaces :**
- Consumes : `Config` (1), `Db` et `Position` (2), `connectBus` et `TokenDetected` (5), toutes les fonctions de la Task 7.
- Produces :

```ts
interface Trader {
  buy(t: TokenDetected, lamportsIn: bigint, minTokens: bigint): Promise<{ signature: string; tokens: bigint }>;
  sell(p: Position, minLamportsOut: bigint): Promise<{ signature: string; lamportsOut: bigint }>;
  watchCurve(bondingCurve: string, cb: (c: CurveState) => void): () => void;  // renvoie unsubscribe
  initialCurve(): CurveState;   // lu depuis le compte Global au démarrage, mis en cache
}
function createPumpTrader(cfg: Config, conn: Connection, wallet: Keypair | null): Promise<Trader>;
function createBuyerEngine(deps: { db: Db; trader: Trader; cfg: Config; log: (s: string) => void }): {
  onToken(t: TokenDetected): Promise<void>;
  resume(): void;   // reprend le suivi des positions "open" stockées en base
};
```

- [ ] **Step 1 : test du moteur, qui échoue.** Utiliser un `FakeTrader` en mémoire. Son `watchCurve` expose une fonction `push(curve)` pour simuler les variations de prix.
  - `onToken` achète avec `minTokens = minTokensWithSlippage(expectedTokensOut(initialCurve, buyLamports, fee), slippage)`. La position passe en `open`.
  - Le même `onToken` reçu deux fois ne déclenche qu'un seul `buy` (Review Focus 2).
  - Quand `maxOpenPositions` positions sont déjà ouvertes, l'achat est refusé et logué.
  - Pousser une courbe dont la quote vaut moins que `x × mise` ne déclenche pas de vente. Une courbe à `x × mise` ou plus déclenche `sell`, puis la position passe en `closed` avec `lamportsOut` renseigné, et le suivi de la courbe est arrêté.
  - Une courbe `complete: true` passe la position en `stuck`, ne déclenche pas de vente et arrête le suivi (Review Focus 1).
  - Si `buy` lève une erreur, la position passe en `failed` et aucun suivi n'est lancé.
  - Si `sell` lève une erreur, la position reste `open` et une nouvelle tentative a lieu à la courbe suivante.
  - `resume()` relance `watchCurve` pour chaque position `open` présente en base (Review Focus 4).
- [ ] **Step 2 :** le test échoue.
- [ ] **Step 3 :** implémenter le moteur. La position est insérée en `pending` **avant** l'appel à `buy` : la contrainte d'unicité empêche ainsi un double achat entre deux process.
- [ ] **Step 4 :** le test passe.
- [ ] **Step 5 : test du trader, qui échoue.** Avec `dryRun: true` et un faux `fetch` injecté : `buy` ne fait aucun appel à `fetch`, renvoie une signature `dry-run-<mint>`, et `tokens` vaut le `minTokens` reçu.
- [ ] **Step 6 :** implémenter `createPumpTrader`.
  - Au démarrage : lire le compte `Global` via le SDK pour `initialCurve()`, et récupérer les tip accounts Jito (`getTipAccounts`). Démarrer un rafraîchissement du blockhash toutes les 2 s.
  - `buy` construit une `VersionedTransaction` avec : `ComputeBudgetProgram.setComputeUnitPrice(priorityFeeMicroLamports)`, `setComputeUnitLimit(200_000)`, `createAssociatedTokenAccountIdempotent` (avec le bon programme token selon `tokenProgram`), les instructions buy de `@pump-fun/pump-sdk` (vérifier les signatures exactes dans les `.d.ts` installés), puis un transfert de `jitoTipLamports` vers un tip account choisi au hasard.
  - L'envoi se fait en `POST {jitoBlockEngineUrl}/api/v1/bundles` avec le corps `{"jsonrpc":"2.0","id":1,"method":"sendBundle","params":[[<base64 tx>],{"encoding":"base64"}]}`. En parallèle, envoyer la même tx via `sendRawTransaction(skipPreflight: true)`.
  - La quantité réelle de tokens est lue après confirmation (solde de l'ATA).
  - `sell` suit le même schéma avec les instructions sell du SDK.
  - `watchCurve` utilise `onAccountChange` en `processed` et décode le compte avec le SDK.
- [ ] **Step 7 :** le test passe.
- [ ] **Step 8 : `index.ts`.** Config, `Db`, keypair (`bs58.decode(walletSecretKey)`, ou `null` en dry-run), trader, moteur. Appeler `resume()`, puis `connectBus("ws://127.0.0.1:" + busPort, engine.onToken)`. Au démarrage, logger `DRY_RUN` en évidence.
- [ ] **Step 9 : README.md.** Expliquer `cp .env.example .env`, `npm run mothers -- add <addr>`, puis `npm run watcher` et `npm run buyer` dans deux terminaux. Préciser que `DRY_RUN=true` est le défaut, et qu'il faut tester avec une petite `BUY_SOL` avant tout.
- [ ] **Step 10 :** `npx tsc --noEmit` passe et `npm test` est vert.
- [ ] **Step 11 :** commit `feat: buyer bot with jito bundles and take-profit`.

---

## Vérification finale

- [ ] `npm test` : tous les tests passent.
- [ ] `npx tsc --noEmit` : aucune erreur.
- [ ] `git grep -n "WALLET_SECRET_KEY"` : la clé n'apparaît que dans `config.ts`, `.env.example` et le README, jamais dans un log.
- [ ] Le test en conditions réelles (RPC mainnet, `DRY_RUN=true`) est fait par l'utilisateur : le container de dev n'a pas accès au RPC Solana.
