# Launching Talon on mainnet, step by step

The order:

1. **Deploy the vault contracts** on HyperEVM mainnet, with no token yet.
2. **Put the website and the keeper** on the droplet.
3. **Test everything on mainnet** with small amounts, until you can show it works.
4. **Launch $TALON on Montra.**
5. **Deploy the buyback burner** on Elysium and connect it, once.

This works because the contracts don't need the token. Until the burner is connected, the platform's buyback share (50% of platform fees) is still turned into HYPE, and the HYPE **waits in the BuybackSender** contract. Nobody can take it out: not you, not the treasury. When the burner is connected, all of it goes to buy and burn $TALON.

> Nothing goes to mainnet from this project until you say so. The steps that spend money are Part 1 (HYPE for gas), your test deposits in Part 6, the Montra launch in Part 7 and Part 8 (gas).

---

## Part 0: Before you start

- [ ] **Back up the private key in `.env`** somewhere other than this computer, such as a password manager or on paper. This wallet:
  - receives the reserve and operations share of the platform fees (50% of the platform's income);
  - controls the deposit-cap brake;
  - is the only wallet that can connect the burner later.

  **None of this can be moved to another wallet after deployment.**
- [ ] The deployer wallet (the one in `.env`) needs:
  - **HYPE on HyperEVM**, for gas. A few tenths of a HYPE is plenty, and Claude estimates it exactly before deploying.
  - **An account on Hyperliquid (HyperCore).** Deposit or receive any USDC once. Deploying the factory needs "big blocks", which are switched on with a Hyperliquid action, and that only works for an address that exists on Hyperliquid.
- [ ] Decide **OPEN_AT**, the moment vaults may open and day 0 of the deposit caps. It's a Unix time in seconds; get it with `date -u -d "2026-12-20 12:00" +%s` in Git Bash. It must be at most 30 days after the deploy, and a time in the past means "open straight away". To test right after deploying, use the deploy time.
- [ ] Buy a **domain**, for example `yourdomain.com`. A wallet connects more smoothly on `https://`, and the droplet gets free HTTPS once a domain points at it.

---

## Part 1: Deploy the contracts on HyperEVM (Claude, when you say go)

Claude will:

1. **Show you for approval:** the deployer address and its HYPE balance, `OPEN_AT`, the estimated gas, and the roles (all the deployer wallet).
2. After your "go", run:
   ```
   TALON_NETWORK=mainnet ALLOW_MAINNET=yes node scripts/core.mjs bigblocks on
   TALON_NETWORK=mainnet ALLOW_MAINNET=yes OPEN_AT=<unix time> npx hardhat run scripts/deploy.js --network hyperevm
   TALON_NETWORK=mainnet ALLOW_MAINNET=yes node scripts/core.mjs bigblocks off
   ```
   No `BURNER`: the BuybackSender is deployed without one.
3. Check the result. All addresses are saved in `deployments/mainnet.json`.

---

## Part 2: Build the website

On this computer, in `d:\Ai\projects\talon`:

```
npm run build:mainnet
```

The finished site is in `web\dist`. It's a plain static site with the network fixed to mainnet and no testnet switch. Until Part 8, the $TALON page shows "–" for the token and the burner.

> You can put the droplet up before Part 1 if you like. Until the contracts exist, the site shows "not deployed yet". After Part 1, build and upload again (Part 9).

---

## Part 3: Create the droplet (you, on DigitalOcean)

1. **Create → Droplets:**
   - Image: **Ubuntu 24.04 LTS**
   - Size: the cheapest Basic plan (1 GB RAM) is enough
   - Authentication: **SSH key**, which is safer than a password. In PowerShell: `ssh-keygen`, then paste the contents of `C:\Users\user\.ssh\id_ed25519.pub`
2. Note the droplet's **IP address**.
3. At your domain registrar, add a DNS **A record**: `@` (and `www` if you like) → the droplet's IP. It can take a few minutes to an hour to work.

---

## Part 4: Put the website on the droplet

In **PowerShell** on this computer (replace `IP` with the droplet's IP):

```
ssh root@IP
```

On the droplet:

```
apt update && apt upgrade -y
apt install -y caddy
ufw allow OpenSSH && ufw allow 80 && ufw allow 443 && ufw --force enable
```

Tell Caddy about your domain (replace `yourdomain.com`):

```
cat > /etc/caddy/Caddyfile <<'EOF'
yourdomain.com, www.yourdomain.com {
    root * /var/www/talon
    encode gzip
    file_server
}
EOF
systemctl reload caddy
exit
```

Back in PowerShell on this computer, upload the site. `/var/www/talon` must not exist yet, so `dist` becomes that folder:

```
cd d:\Ai\projects\talon
scp -r web\dist root@IP:/var/www/talon
```

Open `https://yourdomain.com`. Caddy gets the HTTPS certificate by itself on the first visit, which may take a few seconds.

---

## Part 5: Run the keeper on the droplet

The keeper settles each 8-hour epoch, checks drawdowns, rebalances and runs the buyback steps. Without it, vaults wait until someone presses **Settle epoch** by hand.

> **Use a new wallet for the keeper, not the deployer.** A key on a server is a key that can leak. The keeper only needs a little HYPE for gas, and it earns the 0.006 USDC settlement tips. Create a fresh wallet in MetaMask, export its private key, and send it about 0.2 HYPE on HyperEVM.

On this computer, in PowerShell, pack the project. This leaves out `.env` and the generated folders:

```
cd d:\Ai\projects\talon
tar --exclude=node_modules --exclude=.env --exclude=artifacts --exclude=cache --exclude=build --exclude=web/dist -czf $env:TEMP\talon.tgz .
scp $env:TEMP\talon.tgz root@IP:/root/
ssh root@IP
```

On the droplet:

```
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs
mkdir -p /opt/talon && tar -xzf /root/talon.tgz -C /opt/talon && cd /opt/talon
npm ci
npx hardhat compile
nano .env
```

In `nano`, write these three lines, then save with Ctrl+O, Enter, Ctrl+X:

```
PRIVATE_KEY=<the KEEPER wallet's private key>
TALON_NETWORK=mainnet
ALLOW_MAINNET=yes
```

Then:

```
chmod 600 .env
TALON_NETWORK=mainnet ALLOW_MAINNET=yes node scripts/keeper.mjs --dry --once
```

That run only reports what it would do. If it shows no errors, make the keeper start by itself and restart if it crashes:

```
cat > /etc/systemd/system/talon-keeper.service <<'EOF'
[Unit]
Description=Talon keeper
After=network-online.target

[Service]
WorkingDirectory=/opt/talon
ExecStart=/usr/bin/node scripts/keeper.mjs
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now talon-keeper
journalctl -u talon-keeper -f
```

Press Ctrl+C to stop watching the log; the keeper keeps running.

---

## Part 6: Test everything on mainnet

Use small amounts: the minimum seed is 10 USDC and the minimum deposit is 10 USDC. The vault's rules can't be changed once created, so make a test vault with low leverage (1–2x) and a small notional cap.

- [ ] The site loads; **Vaults**, **Docs** and **$TALON** show the mainnet contracts.
- [ ] **Create** a vault (10 USDC seed).
- [ ] **Activate**: 2 USDC from your Hyperliquid account. Then **Open**, once `OPEN_AT` has passed.
- [ ] **Deposit** 10 USDC from a second wallet. After the next 00:00 / 08:00 / 16:00 UTC boundary, `journalctl -u talon-keeper` on the droplet shows the settle, and **Collect shares** works.
- [ ] **Move USDC (rebalance)**: USDC appears in the vault's Hyperliquid account (visible on the vault page).
- [ ] **Send order**: a small buy, then a reduce-only sell. Check that an order outside the rules is refused (for example a size over the leverage cap).
- [ ] **Withdraw at settlement**: request, wait for the next settlement, collect the USDC.
- [ ] **Exit now** with a small amount; the fee is taken.
- [ ] **Pay platform fees to FeeRouter**, then on **$TALON** run `distribute`: the reserve and operations shares arrive in the deployer wallet. The buyback share goes to the BuybackSender.
- [ ] **Buyback steps 1–3** (USDC → Hyperliquid, buy HYPE, HYPE back). Step 4, *sendToBurner*, is greyed out with "No burner yet" until Part 8. That's expected: the HYPE waits in the BuybackSender.
- [ ] Optional: the manager **Close** of the test vault, then **Redeem from closed vault**, **Release stake**.
- [ ] Check the keeper wallet's HYPE now and then, and top it up before it runs out.

---

## Part 7: Launch $TALON on Montra (you)

Montra docs: https://montramarkets.xyz/docs

1. Go to Montra and connect the wallet you want to launch from.
2. Choose these settings. The buyback burner depends on them.

   | Setting | Choose | Why |
   |---|---|---|
   | Quote asset | **HYPE (native)** | The burner buys only with native HYPE |
   | Fee tier | **2%** (or higher) | The burner's front-running protection relies on the pool fee |
   | Supply | **1,000,000,000** | Matches the site and the docs. Montra allows 1 billion to 1 quadrillion |
   | Name / symbol | Talon / TALON | Fixed forever once launched |
   | Creator fee recipient | an address you control | Your share of the pool's trading fees |

3. Launch. On the token's page, copy the **token contract address (CA)**: `0x…` on Elysium.
4. Also copy the **launch transaction hash** from your wallet's activity. Claude uses it to read the pool's exact settings.

**→ Send Claude the CA and the launch transaction hash.**

---

## Part 8: Deploy the burner and connect it (Claude, when you say go)

The deployer wallet needs a little **HYPE on Elysium** for gas.

1. Claude **reads the pool from the chain:** the Uniswap PoolManager address, fee, tick spacing, hook address and liquidity. It also checks that the token really has `burn(uint256)`. Then it shows you everything for approval.
2. After your "go", it **deploys the burner on Elysium:**
   ```
   TALON_NETWORK=mainnet ALLOW_MAINNET=yes TALON_TOKEN=<CA> \
   POOL_MANAGER=<…> POOL_FEE=<…> TICK_SPACING=<…> POOL_HOOKS=<…> LIQUIDITY_CAP=<…> \
     npx hardhat run scripts/deploy-elysium.js --network elysium
   ```
3. After a second "go", it **connects it**. This can only be done once, and only by the deployer wallet:
   ```
   TALON_NETWORK=mainnet ALLOW_MAINNET=yes npx hardhat run scripts/set-burner.js --network hyperevm
   ```
4. Rebuild and upload the website (Part 9) so the $TALON page shows the token and the burner.
5. From then on the keeper runs all four buyback steps and the burner's `buy`, and the HYPE that was waiting goes to buy and burn $TALON.

---

## Part 9: Updating later

**Website:** on this computer, `npm run build:mainnet`, then in PowerShell:

```
ssh root@IP "rm -rf /var/www/talon"
scp -r web\dist root@IP:/var/www/talon
```

**Keeper:** pack and upload as in Part 5, then on the droplet:

```
tar -xzf /root/talon.tgz -C /opt/talon && cd /opt/talon && npm ci && npx hardhat compile && systemctl restart talon-keeper
```

`.env` is not in the package, so the keeper's key on the droplet stays as it is.

---

## What to send Claude, in order

1. Your chosen **OPEN_AT**, then **"go"** for the HyperEVM deploy (Part 1).
2. After testing and the Montra launch: the $TALON **CA** and the **launch transaction hash** (Part 7).
3. **"go"** for the burner, then **"go"** to connect it (Part 8).
