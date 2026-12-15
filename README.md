# ruggerbot

Deux bots Solana pour pump.fun :

- **watcher** (bot 1) : surveille les wallets mères, repère les wallets qu'ils financent, et
  signale chaque token pump.fun créé par un de ces wallets.
- **buyer** (bot 2) : achète le token dès qu'il est signalé (bundle Jito), suit le prix de la
  bonding curve, et revend toute la position à `TAKE_PROFIT_X` fois la mise.

## Installation

Il faut Node 22 et un RPC Solana (HTTP et WebSocket).

```sh
npm install
cp .env.example .env
```

Dans `.env`, renseignez au minimum `RPC_HTTP_URL` et `RPC_WS_URL`. Les autres valeurs ont un
défaut raisonnable (voir `.env.example`). Le fichier `.env` n'est jamais commité.

## Wallets mères

```sh
npm run mothers -- add <adresse> [label]
npm run mothers -- list
npm run mothers -- remove <adresse>
```

## Lancer les deux bots

Dans deux terminaux :

```sh
npm run watcher
npm run buyer
```

Le buyer se connecte au watcher sur `ws://127.0.0.1:BUS_PORT` et se reconnecte tout seul.
Au redémarrage, il reprend le suivi des positions ouvertes enregistrées en base.

## DRY_RUN (par défaut)

`DRY_RUN=true` est la valeur par défaut. Le buyer ne signe et n'envoie aucune transaction :
il logue ce qu'il achèterait et vendrait, et suit les vrais prix pour simuler la revente.
Les positions simulées sont dans un fichier à part (`data/ruggerbot.dry-run.db`), pour
qu'un passage en réel ne les reprenne jamais.

## Passer en réel

1. Mettez `DRY_RUN=false` et `WALLET_SECRET_KEY=<clé secrète en base58>` dans `.env`.
   La clé n'est jamais loguée.
2. **Commencez avec une petite `BUY_SOL`** (par exemple `0.01`) et `MAX_OPEN_POSITIONS=1`,
   le temps de vérifier que les achats et les ventes passent.
3. Gardez sur le wallet de quoi payer les frais : tip Jito (`JITO_TIP_LAMPORTS`), frais de
   priorité, et la création du compte de tokens à chaque achat.

L'achat reçoit exactement le minimum de tokens accepté (`BUY_SOL` moins `SLIPPAGE_BPS`) et
dépense au plus `BUY_SOL`. La dépense réelle est donc souvent un peu sous `BUY_SOL`. La cible
de revente est calculée sur `BUY_SOL`.

## Attention

- **Il n'y a pas de stop-loss en v1.** Un token qui ne monte jamais reste en position ouverte,
  et si le rugger vend, vous perdez la mise.
- Si la bonding curve se termine (migration vers PumpSwap), la position passe en `stuck` :
  le bot ne la vend pas, il faut la vendre à la main.
- Ne misez que ce que vous acceptez de perdre.

## Tests

```sh
npm test
npx tsc --noEmit
```
