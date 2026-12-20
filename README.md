# Talon ($TALON)

Permissionless, rule-bound trading vaults on Hyperliquid (HyperEVM + HyperCore), with a $TALON buyback and burn on Elysium.
**How it all works: [How-It-Works.md](How-It-Works.md).**

## Setup

```sh
npm install
cp .env.example .env      # put the deployer/test wallet's PRIVATE_KEY in .env (never commit it)
npm run compile
npm test                  # local end-to-end test with HyperCore mocked
```

## Testnet deployment

```sh
node scripts/core.mjs balances                  # check HYPE for gas on HyperEVM testnet
node scripts/core.mjs bigblocks on              # the factory needs ~6.7M gas (> 2M small-block limit)
npm run deploy:testnet                          # writes deployments/testnet.json
node scripts/core.mjs bigblocks off
npm run deploy:elysium-testnet                  # optional: $TALON on Elysium testnet
npm run dev                                     # website at http://localhost:5173 (Testnet / Mainnet switch)
```

The public site is built with `npm run build:mainnet`: locked to mainnet, without the network switch
(output in `web/dist`). Only build it once the mainnet contracts are deployed.

To trade, a vault needs USDC on HyperEVM (the seed) and a HyperCore account:
`node scripts/core.mjs to-evm 15` moves HyperCore spot USDC to HyperEVM; the website's **Activate** button (or
`node scripts/core.mjs activate <vault>`) creates the vault's HyperCore account; then **Open**.

Run `npm run keeper` (or `npm run keeper -- --once`) to settle epochs and do the other public upkeep.

## Mainnet switch

- Website: the network selector in the header (asks for confirmation, shows a red banner).
- Scripts: `TALON_NETWORK=mainnet` **and** `ALLOW_MAINNET=yes`; the mainnet deploy also requires `OPEN_AT`
  (`BURNER` is optional: set it later, once, with `scripts/set-burner.js`). The deployer wallet holds every other role. Nothing is deployed on mainnet by this repo until you do that on purpose.

Step-by-step mainnet launch (contracts, droplet, keeper, testing, Montra, burner): [LAUNCH.md](LAUNCH.md).

## Layout

```
contracts/   Solidity (vault system, fee router, buyback, $TALON, test mocks)
config/      networks.json: chain IDs, RPCs, USDC, CoreDepositWallet, markets, per network
scripts/     deploy, deploy-elysium, core (HyperCore helpers), keeper, export-web
deployments/ addresses written by the deploy scripts
test/        hardhat tests with a fake HyperCore
web/         the website (Vite + viem)
```
