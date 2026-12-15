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
Au redémarrage, il reprend le suivi des positions ouvertes enregistrées en base (voir
[Positions](#positions)). Si aucun buyer n'est connecté quand le watcher repère un token, le
watcher l'écrit dans ses logs (`warning: no buyer connected`) : ce token ne sera pas acheté.

## Positions

Chaque achat crée une position en base, avec un statut :

- `pending` : achat envoyé, pas encore confirmé ;
- `open` : tokens achetés, le bot suit la bonding curve et vend au take-profit ;
- `closed` : vendue ;
- `stuck` : bonding curve terminée, à vendre à la main ;
- `failed` : achat échoué, ou position abandonnée.

**Places.** Les positions `pending` et `open` occupent chacune une place. Quand il y en a
`MAX_OPEN_POSITIONS`, le buyer ignore les nouveaux tokens. Une position `closed`, `stuck` ou
`failed` ne compte plus.

**Ctrl-C.** Le buyer ne prend plus de nouveaux tokens et ne lance plus de vente, attend la fin
des achats et ventes déjà partis (120 s au plus), puis s'arrête. Les positions ouvertes restent
en base et sont reprises au prochain démarrage.

**Au démarrage**, chaque position restée `pending` (bot tué pendant un achat) est réglée avec
le solde de tokens du wallet : s'il en détient, elle passe `open` avec ce solde et elle est
suivie ; sinon elle passe `failed`. Si le solde ne peut pas être lu, elle reste `pending` et
garde sa place.

**Lister et abandonner :**

```sh
npm run positions -- list
npm run positions -- abandon <mint>
npm run positions -- --dry-run list
```

`list` affiche chaque position (mint, statut, mise en lamports, tokens, signatures d'achat et
de vente) et le nombre de places occupées. `abandon` passe une position `pending` ou `open` en
`failed` pour libérer sa place : le bot ne la suivra plus et ne la vendra pas, les tokens
éventuels restent sur le wallet. Faites-le de préférence buyer arrêté : un buyer en marche
continue de suivre la position (et peut encore la vendre) jusqu'à son redémarrage.
`--dry-run` vise le fichier des positions simulées (`*.dry-run.db`). Ce script, comme
`npm run mothers`, n'a besoin que de `DB_PATH`.

**Tokens morts.** Il n'y a pas de stop-loss en v1 : un token qui n'atteint jamais le
take-profit reste `open` et garde sa place indéfiniment. Abandonnez-le avec `abandon` pour
libérer la place.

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

L'achat dépense exactement `BUY_SOL` (frais pump.fun compris) et échoue s'il recevrait moins
que le minimum accepté (`SLIPPAGE_BPS`). La cible de revente est calculée sur `BUY_SOL`.

La vente a sa propre tolérance, `SELL_SLIPPAGE_BPS` (1000 bps = 10 % par défaut) : elle échoue
si elle rapporterait moins que le prix calculé moins cette marge, et le bot réessaie à la
mise à jour suivante de la courbe. Si les ventes échouent trop souvent pendant les chutes
rapides, augmentez-la.

Le bot refuse de démarrer si une valeur sort des bornes de sécurité : `BUY_SOL` doit être
supérieur à 0 et au plus 10, `JITO_TIP_LAMPORTS` au plus 100 000 000 (0,1 SOL),
`PRIORITY_FEE_MICRO_LAMPORTS` au plus 10 000 000, et `SLIPPAGE_BPS`, `SELL_SLIPPAGE_BPS`,
`PUMP_FEE_BPS` des entiers entre 0 et 10000.

## Attention

- **Il n'y a pas de stop-loss en v1.** Un token qui ne monte jamais reste en position ouverte
  (et garde sa place, voir [Positions](#positions)), et si le rugger vend, vous perdez la mise.
- Si la bonding curve se termine (migration vers PumpSwap), la position passe en `stuck` :
  le bot ne la vend pas, il faut la vendre à la main.
- Ne misez que ce que vous acceptez de perdre.

## Tests

```sh
npm test
npx tsc --noEmit
```
