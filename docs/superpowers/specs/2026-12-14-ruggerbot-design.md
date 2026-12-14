# Ruggerbot — design

Date : 2026-12-14

## Intention

Acheter au plus tôt (idéalement dans le slot de création, « block 0 ») les tokens pump.fun
lancés par des ruggers connus, puis revendre à une cible fixe avant le rug.

L'avantage : un rugger finance ses wallets de déploiement depuis un **wallet mère**.
En surveillant ce wallet mère, on connaît le wallet déployeur **avant** que le token existe.
Il suffit alors de guetter la création d'un token par ce wallet.

## Décisions de l'utilisateur

- Chaîne : **Solana**. Launchpad : **pump.fun**.
- **Deux bots** :
  - **Bot 1 (watcher)** : lit les transactions des wallets mères, en extrait les adresses
    financées, et détecte les tokens créés par ces adresses.
  - **Bot 2 (buyer)** : achète les tokens que le bot 1 détecte, puis revend à un montant fixe.
- Les wallets mères sont trouvés par l'utilisateur et fournis au bot 1 (pas de découverte
  automatique des ruggers dans cette version).

## Objectifs

- Détecter un financement direct (transfert SOL) d'un wallet mère vers un nouveau wallet.
- Détecter l'instruction `create` / `create_v2` de pump.fun dont le créateur est un wallet financé.
- Envoyer l'achat le plus vite possible, en bundle Jito.
- Revendre toute la position quand la valeur atteint `TAKE_PROFIT_X` fois la mise.

## Non-objectifs (v1)

- Trouver automatiquement les wallets mères.
- Suivre les financements indirects (mère → relais → déployeur).
- Trader après la migration du token vers PumpSwap.
- Stop-loss, sortie sur timeout, sortie quand le dev vend.
- Interface graphique.

## Anti-objectifs

- Perdre des fonds à cause d'un bug : `DRY_RUN=true` par défaut, plafond de mise, plafond de positions.
- Acheter deux fois le même token.
- Fuite de la clé privée (jamais loggée, jamais commitée).

## Contraintes

- Le « vrai » block 0 demande de voir la tx de création avant confirmation (Jito ShredStream
  ou Geyser rapide, payants). La v1 lit le websocket RPC en commitment `processed`. La source
  d'événements est derrière une interface pour brancher ShredStream plus tard.
- Pas d'appel RPC sur le chemin critique de l'achat : l'état initial de la courbe vient du
  compte `Global` de pump.fun, lu une fois au démarrage.

## Approches envisagées

1. **Deux process reliés par un websocket local** (retenu). Correspond aux deux bots demandés.
   Chacun redémarre seul. Le saut réseau local coûte moins d'1 ms.
2. Un seul process avec deux modules. Un peu plus rapide, mais ce n'est pas ce que l'utilisateur a demandé.
3. Deux process reliés par Redis pub/sub. Ajoute un service à faire tourner, sans gain réel.

## Choix techniques (mes choix)

- TypeScript sur Node 22, `@solana/web3.js` v1, `@pump-fun/pump-sdk` (officiel) pour construire
  les instructions buy/sell, `ws` pour le bus local, `better-sqlite3` pour l'état, `zod` pour la config,
  `vitest` pour les tests.
- Vente : « montant fixe » interprété comme un **multiplicateur** de la mise (`TAKE_PROFIT_X`, défaut 2).
  À confirmer par l'utilisateur.
- Détection des créations : un seul `logsSubscribe` sur le programme pump.fun, filtré localement
  sur l'ensemble des wallets financés (évite un abonnement par wallet).

## Laissé au développeur

- Valeurs par défaut des frais de priorité et du tip Jito (configurables).
- Format des logs.
