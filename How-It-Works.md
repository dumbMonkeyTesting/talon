# How Talon works

Talon is a platform of **permissionless, rule-bound trading vaults on Hyperliquid**. Anyone can create a vault and trade Hyperliquid perpetuals with it. Anyone can deposit USDC and get the vault's shares back as an ERC-20 token (`tn` + ticker, e.g. `tnMOMO`).

The manager can **only send orders, and every order passes the vault's rules on-chain first**. The manager can never move the vault's USDC. Part of every fee is used to buy back and burn **$TALON**.

The contracts are a 1:1 port of ArgoVault's verified, MIT-licensed source (see [Origin](#origin)). Only the names changed: ARGO → TALON, share prefix `ag` → `tn`.

---

## 1. The big picture

```
                        HyperEVM (chain 999 / testnet 998)                         HyperCore (Hyperliquid L1)
 ┌─────────────────────────────────────────────────────────────────┐      ┌───────────────────────────────┐
 │                                                                 │      │                               │
 │  User wallet ──USDC──► TradingVault (one per vault, ERC-20)     │      │  The vault's own account:     │
 │                         │  shares, epoch queue, fees, rules     │      │   perp margin + spot USDC     │
 │                         │                                       │      │   positions (BTC, ETH, …)     │
 │                         ├─ reads ──► precompiles 0x0801…0x0813 ─┼─────►│                               │
 │                         ├─ writes ─► CoreWriter 0x3333…3333 ────┼─────►│  IOC orders, margin⇄spot,     │
 │                         │                                       │      │  USDC back to HyperEVM        │
 │                         └─ USDC ──► Circle CoreDepositWallet ───┼─────►│  (spot credit)                │
 │                                                                 │      │                               │
 │  VaultFactory ── creates clones, holds names + deposit caps     │      └───────────────────────────────┘
 │  FeeRouter ───── 50% buyback / 20% reserve / 30% operations     │
 │  BuybackSender ─ USDC → HYPE on HyperCore → bridge to Elysium ──┼──────► Elysium (Arbitrum Orbit L2,
 └─────────────────────────────────────────────────────────────────┘          chain 99901 / testnet 99801)
                                                                             BuybackBurner: buys $TALON in
                                                                             the HYPE/TALON Uniswap-v4 pool
                                                                             and burns it
```

Three chains are involved:

| Chain | What runs there | Chain ID (main / test) | RPC |
|---|---|---|---|
| **HyperEVM** | All vault contracts, the fee router, the buyback sender | 999 / 998 | `rpc.hyperliquid.xyz/evm` / `rpc.hyperliquid-testnet.xyz/evm` |
| **HyperCore** | The actual trading: each vault contract *is* an account here | (not an EVM) | `api.hyperliquid.xyz` / `api.hyperliquid-testnet.xyz` |
| **Elysium** (Kinetiq) | $TALON, its HYPE/TALON pool, the burner | 99901 / 99801 | `rpc.elysium.kinetiq.xyz` / `testnet-rpc.elysium.kinetiq.xyz` |

The key fact about Hyperliquid: **every HyperEVM address is also a HyperCore address.** A contract can read its HyperCore account through **read precompiles**, and act on it through the **CoreWriter** system contract. That is how a smart contract can be a trader that nobody (not even its manager) can take money out of.

---

## 2. Talking to HyperCore from a contract

### 2.1 Reading: precompiles (`contracts/core/CoreReader.sol`)

| Address | Read | Input | Output |
|---|---|---|---|
| `0x…0801` | spot balance | `(address user, uint64 token)` | `(uint64 total, uint64 hold, uint64 entryNtl)` |
| `0x…0803` | withdrawable | `(address user)` | `uint64` USD (6 dec) |
| `0x…0806` | mark price | `(uint32 perp)` | `uint64` |
| `0x…0807` | oracle price | `(uint32 perp)` | `uint64`, `6 − szDecimals` decimals |
| `0x…080F` | margin summary | `(uint32 dex, address user)` | `(int64 accountValue, uint64 marginUsed, uint64 ntlPos, int64 rawUsd)` |
| `0x…0810` | core user exists | `(address user)` | `bool` |
| `0x…0813` | position | `(address user, uint32 perp)` | `(int64 szi, uint64 entryNtl, int64 isolatedRawUsd, uint32 leverage, bool isIsolated)` |

The BuybackSender also reads `0x…080a` (perp info), `0x…080b` (spot pair info) and `0x…080c` (token info) at deployment, to check that its market indexes really are HYPE and HYPE/USDC.

The reads are defensive, because a wrong read moves the share price:

- every read gets a fixed 60,000 gas and reverts if less than 70,000 is left, so nobody can starve a read to make it fail;
- a call that fails, **or answers with the wrong length**, reverts. An address with no precompile answers "success" with empty data, so empty data is never read as zero.

**Valuing the account.** The vault's HyperCore equity is

```
equityUsd = rawUsd (perp cash, signed)  +  spot USDC / 100  +  Σ szi × oraclePx   (for each of the 6 markets)
```

`rawUsd` is very negative for a long (cash net of what the position cost), so everything stays **signed** until the very end. Other spot tokens count as zero: anyone can send junk to the account. If a market's position cannot be read, the vault only treats it as empty when the other markets explain HyperCore's whole reported notional (`ntlPos`).

**Units:** USD has 6 decimals; spot USDC has 8; `szi` has `szDecimals`; oracle price has `6 − szDecimals`. So `|szi| × oraclePx` is already USD with 6 decimals.

### 2.2 Writing: CoreWriter (`contracts/core/CoreActions.sol`)

`CoreWriter` at `0x3333333333333333333333333333333333333333` takes `sendRawAction(bytes)`, where the bytes are `uint8 version (1) ‖ uint24 actionId ‖ abi.encode(payload)`. HyperCore runs the action a moment after the EVM block (measured at 0.33 – 0.53 s), and **a failed action fails silently**.

A vault can only build these five actions, with every sensitive field hard-coded:

| ID | Action | Used for | Fixed parts |
|---|---|---|---|
| 1 | Limit order | manager orders, forced unwinds | TIF is always **IOC** (3): fills now or never |
| 7 | USD class transfer | margin ⇄ spot | own account only |
| 13 | Send asset | spot USDC → HyperEVM | destination = USDC system address `0x2000…0000`, token 0: USDC can only go **home** |
| 16 | Set abstraction | once, at `open()` | standard mode (perp margin and spot kept apart) |

No action takes raw bytes, an action number, a destination or a token from a caller. So the actions that could give the account away (agent keys, transfers to others, native-vault deposits) **cannot be built at all**.

### 2.3 Moving USDC between the two sides

- **HyperEVM → HyperCore:** approve Circle's **CoreDepositWallet** and call `deposit(amount, 0xFFFFFFFF /*spot*/)`, or `depositFor(recipient, …)`. The USDC appears in the HyperCore spot balance.
- **HyperCore → HyperEVM:** CoreWriter action 13 sends spot USDC to `0x2000…0000`, which credits the same address on HyperEVM. A person does the same with a signed `sendAsset` (or `spotSend`) to `0x2000…0000` from their Hyperliquid account; it arrives within seconds.

**Perp and spot are two balances on HyperCore.** USDC deposited to Hyperliquid (and the testnet faucet) lands in the **perp** balance. In the default account mode a transfer "from spot" can't use it. Either move it first (`usdClassTransfer`, perp → spot), or send it straight from perp with `sendAsset({sourceDex: "", destinationDex: "spot"})`. Accounts in **unified** mode refuse `spotSend` ("Action disabled when unified account is active"); `sendAsset` works in both modes, so the website and the scripts use it.

**Seen on testnet (not on mainnet):** USDC that a *contract* (a vault) sends through the testnet CoreDepositWallet with `deposit` **never arrived** on HyperCore. The same call from an ordinary wallet arrived after about a minute. The vault then sits with a transfer pending, and settling is refused (`TransferPending`) until it lands. To keep testing, the testnet scripts send the same amount to the vault on HyperCore by hand; the vault counts it as arrived on its next `rebalance`. The USDC stuck in the deposit wallet is lost (about 18 USDC per test vault).

| | Mainnet | Testnet |
|---|---|---|
| USDC (HyperEVM) | `0xb88339CB7199b77E23DB6E890353E22632Ba630f` | `0x2B3370eE501B4a559b57D449569354196457D8Ab` |
| CoreDepositWallet | `0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24` | `0x0B80659a4076E9E93C7DbE0f10675A16a3e5C206` |

A transfer is **on neither side** for a moment, and nobody can tell late from lost. `BridgeLedger` handles this:

- only **one** transfer in flight at a time;
- it is written down with a *baseline* reading of the destination, and counts as arrived when the destination has grown by at least the amount. Exactly the amount is credited, never the reading, so USDC that someone else sends stays uncounted;
- a transfer whose money **never left** fails after 1 minute. One that **left and hasn't arrived** stays pending, and **no share price is set meanwhile**. It is only given up for lost after **8 hours and 28,800 blocks** (both, so neither a halted chain nor fast blocks shortcut it);
- a return given up for lost is *written off*; if it lands later, it is credited back up to the written-off amount.

---

## 3. The contracts

| Contract | File | Role |
|---|---|---|
| `VaultFactory` | `contracts/factory/VaultFactory.sol` | Creates vaults (as clones), stores names and tickers, the 6 markets, and the deposit-cap brake |
| `TradingVault` | `contracts/vault/TradingVault.sol` | One vault: ERC-20 shares, queue, fees, rules, its HyperCore account |
| `CapSchedule` | `contracts/factory/CapSchedule.sol` | Deposit ceiling by vault age, plus the security brake |
| `RiskLib` / `RiskLedger` | `contracts/risk/` | The order checks, and the counters they use |
| `EpochQueue` | `contracts/vault/EpochQueue.sol` | Deposits and withdrawals settled once per epoch at one price |
| `FeeLedger` | `contracts/vault/FeeLedger.sol` | Performance fee: high-water mark, 3-epoch hold, refunds |
| `BridgeLedger` | `contracts/vault/BridgeLedger.sol` | The one USDC transfer in flight |
| `VaultConfig` | `contracts/vault/VaultConfig.sol` | What a manager chooses, and the allowed ranges |
| `UnwindOrders` | `contracts/vault/UnwindOrders.sol` | Builds the forced-close order |
| `CoreReader` / `CoreActions` | `contracts/core/` | Precompile reads, CoreWriter actions |
| `FeeRouter` | `contracts/fees/FeeRouter.sol` | Splits platform revenue 50/20/30 |
| `BuybackSender` | `contracts/buyback/BuybackSender.sol` | USDC → HYPE → Elysium |
| `BuybackBurner` | `contracts/buyback/BuybackBurner.sol` | Buys $TALON on Elysium and burns it |
| `TalonToken` | `contracts/token/TalonToken.sol` | $TALON: fixed 1,000,000,000 supply, burnable, no mint, no owner |

Nothing has an owner, an upgrade path or a pause. Two things can be set after deployment, both by the deployer wallet:

- a vault's **deposit cap**, which the security address can lower (instantly) or raise again (after 7 days). It moves no money and blocks no withdrawal;
- the BuybackSender's **burner**, **once**, if it was left unset at deployment (§5).

### 3.1 How a vault is deployed: clones with immutable args

The factory deploys **one** `TradingVault` implementation in its own constructor. Every vault is an OpenZeppelin `Clones.cloneWithImmutableArgs` proxy. The vault's `Config` (manager, rules, fees, markets) is **appended to the clone's bytecode**, and the vault reads it back with `Clones.fetchCloneArgs`. No function takes a config, so the config cannot be changed. The share's `name()` and `symbol()` are forwarded to the factory, which stores them at creation and never changes them.

`TradingVault` compiles to 24,567 bytes, just under the 24,576-byte EVM limit. That is why it uses `viaIR`, why some getters are left out, and why `name()` returns the factory's raw reply in assembly.

Deploying the factory costs about 6.7M gas. HyperEVM's normal ("small") blocks hold 2M gas, so the deployer must first switch to **big blocks** (30M gas, one a minute): `node scripts/core.mjs bigblocks on`.

---

## 4. Life of a vault

### 4.1 Create → Activate → Open

1. **Create** (`VaultFactory.createVault(config, seed, name, ticker)`): the manager must be the caller and put in a **seed of at least 10 USDC**. The vault is cloned, funded and initialised in one transaction. The manager's seed shares stay **locked in the vault** while it trades, so the manager always has money in it.
   - Name: 3–32 letters and digits, a single space or hyphen only between two of them. Ticker: 2–8 capitals or digits. Both checks stop a name from looking like a link or another script.
2. **Activate**: HyperCore silently drops actions from an address that has no account there. Someone sends 2 USDC to the vault's address **from their own Hyperliquid account**: a HyperCore `sendAsset`, signed by the browser wallet on the website or by `scripts/core.mjs activate`. HyperCore keeps 1 USDC as its new-account fee, and the rest lands in the vault's spot balance. The website sends it straight from the person's perp balance (one signature), and falls back to perp → spot, then spot → vault (two signatures).
   - **Don't** activate through `CoreDepositWallet.depositFor` from HyperEVM. A deposit to an address with no HyperCore account yet can be lost (the BuybackSender source warns about this too). In the testnet run, 2 USDC sent that way never arrived.
3. **Open** (`open()`, anyone, in a later block): checks `coreUserExists` (precompile 0x810), sets standard margin mode (action 16), sets the first share price and opens the queue. Its first settlement is the next epoch turn.

### 4.2 Epochs, the queue and the share price

Epochs are **8 hours**, turning at **00:00, 08:00 and 16:00 UTC** (`timestamp / 28800`).

- **Deposit** (`requestDeposit`, min $10): the USDC is queued into the open round. A request made after the round's settlement time joins the *next* round, so nobody can deposit at a price they can already see.
- **Cancel** (`cancelDeposit`): allowed until **30 minutes** before the round settles.
- **Withdrawal** (`requestRedeem`): shares go into escrow. No fee. A request under $10 is only taken if it is the whole balance.
- **Settle** (`settleEpoch`, anyone, once the time has come): the caller is owed a **0.006 USDC tip**. The steps are:
  1. read the HyperCore account and value everything;
  2. pay the tip;
  3. run the performance fee (§4.4);
  4. set the share price;
  5. apply the limits (drawdown, the 1% floor);
  6. settle the queue: mint shares for accepted deposits, burn escrowed shares it can pay, set USDC aside;
  7. rebalance USDC between the two sides.
- **Collect** (`claimDeposit`, `claimRedeem`): each person collects their own part later, so settlement costs the same whatever the number of depositors.
- **Until someone settles, the vault waits.** From **10 s before** a boundary until `settleEpoch` runs, orders and forced unwinds are refused (`OrdersPaused`), and a new deposit already joins the round after next. A deposit only turns into shares once *its own* round has been settled, and then its owner collects them. On mainnet the keeper settles each boundary within seconds.

**Share price** (scale 1e27):

```
price = (assets + 1) × 1e27 / (totalSupply + 1e6)          FIRST_PRICE = 1e21  (1 share = 1 USDC)
```

Shares have **12 decimals** and USDC has 6, so 1 USDC buys 1e6 share units at the first price. The `+1` and `+1e6` are a virtual offset that makes the classic first-depositor inflation attack unprofitable. Every division rounds against the person collecting.

**Net assets** = USDC held here (`cash`) + USDC in flight to HyperCore − debts (owed tips and fees, and every held performance fee) + HyperCore equity. The raw USDC balance is never used, so USDC sent to the vault by mistake changes nothing.

**When cash is short:** redemptions are paid **pro-rata**, and the unpaid rest joins the next round at that round's price. Deposits in the same round pay redemptions first.

**Deposit cap** (`CapSchedule`): **$100k** for the first 14 days, **$3M** until 90 days, **$5M** until 270 days, then **$10M**. Deposits beyond the cap are refunded at settlement.

### 4.3 Trading: the six rules

Only the manager can call `submitOrders(orders[])` (up to 16 per transaction). Each order is `{perp, isBuy, reduceOnly, limitPx, sz}` (price and size with 8 decimals), and each one must pass `RiskLib.checkOrder`:

| # | Rule | Range | Check |
|---|---|---|---|
| 1 | **Allowed markets** | chosen from the factory's 6 | the perp is in the vault's bitmask |
| 2 | **Price band** | ±0.5% – ±1% | `oracle × (1 − band) ≤ limitPx ≤ oracle × (1 + band)`, both sides, so orders that can never fill can't be spammed |
| 3 | **Leverage cap** | up to 10x (above 5x is flagged high-risk) | `(open + pending + order notional) ≤ cap × (equity − worst fill loss)` |
| 4 | **Notional cap** | any USD amount | total exposure after the order ≤ cap |
| 5 | **Turnover cap** | up to 10x equity per epoch | volume traded this epoch (reduce-only orders included) ≤ cap × equity |
| 6 | **Drawdown limit** | up to 25% from the high-water mark | past it: reduce-only for good, or close and reopen once |

Further details:

- Size must be a whole number of **lots** (`10^(8 − szDecimals)`), and notional is exact.
- **Reduce-only orders skip the caps**, because cutting risk must always work. They must really reduce: against the position and no larger than it, net of other reduce-only orders still in flight.
- **Orders count as filled before HyperCore shows them.** A precompile read shows the state at the start of the block, and the order runs later. So every order stays "pending" for at least one 5-second window (`RiskLedger`). The check errs toward refusing, never toward allowing.
- **Leverage is measured on the equity that stays:** the minimum of (net assets × shares not queued to leave) and (HyperCore equity not about to be withdrawn).
- **No orders from 10 seconds before a settlement** until it has run, so the price is never set with an order in flight.
- If the account's margin settings differ from what the rules assume (isolated margin, or leverage changed from HyperCore's default), only reduce-only orders are allowed.
- Every order is **IOC**. A resting order could fill later, outside every check made now.

The six markets are fixed in the factory (`config/networks.json`):

- **Mainnet:** BTC, ETH, SOL, HYPE, BNB, XRP. These are the same perps, order and default leverage as ArgoVault's deployed factory.
- **Testnet:** BTC, ETH, SOL, BNB, AVAX, SUI. Testnet has no XRP perp, and its HYPE perp is isolated-only, which the vault does not accept.

### 4.4 Performance fee (`FeeLedger`)

- Rate **5% – 30%**, set by the manager. There is **no management fee**.
- Charged only above the **high-water mark**, which **never goes down**, not even on reopen. The peak is the share price *before* the fee.
- `fee = (price − peak) × supply × rate`, taken at a settlement that makes a new high.
- The fee is **held for 3 epochs (24 h)**. At each settlement in between, if the price has fallen below its level right after the charge, each share gets back the fee on what it fell by. Only the shares that were charged count, so later depositors are never charged for an earlier gain.
- Settlement tips are added back when comparing prices, so a vault sitting in cash doesn't refund its own fee.
- When released, the fee becomes a debt: **80% to the manager, 20% to the FeeRouter**. Debts are paid by `collect(creditor)`, separately from settlement, so a creditor that can't be paid never blocks a settlement.

### 4.5 Exits

- **Withdraw at settlement:** no fee (above).
- **Exit now** (`instantExit(shares, minAssets)`): paid at once from the vault's **instant buffer** (1–5% of equity kept as USDC on HyperEVM). The price is the **lower** of the last settled price and the live price, so neither a stale price nor a pushed oracle pays the person leaving.
  - Exit fee: **1%–5%, with at least 1% per 1x of leverage cap** (3x → ≥ 3%; 5x and up → 5%).
  - Of the fee, **one fifth goes to the platform** and the rest stays in the vault for those who remain. No fee while a vault is unwinding.
- **Forced unwind** (`forceUnwind`, anyone, at most once a minute): when a withdrawal has been **unpaid for 24 h**, or the vault is unwinding or closed. Each call closes a slice of a position: what is missing, or 5% of the vault. The limit price is at the edge of the band, and markets are taken in rotation, so a market with no book can't block the others.
  - **Why anyone, and not only the manager:** the manager can already close positions at any time with reduce-only orders. Force unwind is there for the cases where the manager *won't* (an unpaid withdrawal, a breached drawdown limit) or *can't* (gone, key lost). It only ever closes positions, can't move USDC, and gives the caller nothing; one slice a minute and the price band limit the damage of a badly timed call.
- **Rebalance** (`rebalance`, anyone): keeps on HyperEVM what is owed + what the queue needs + the buffer, and moves the rest to or from HyperCore, one move at a time:
  - excess goes out through CoreDepositWallet;
  - when cash is short, money comes back from spot (action 13) or from margin to spot first (action 7);
  - spare spot USDC goes into margin (action 7).

  Nothing leaves HyperCore below the margin that open positions need at the vault's own leverage cap. A spot reserve of 0.50 USDC stays on HyperCore to pay HyperCore's transfer fee.

### 4.6 Drawdown, closing, reopening

- `checkDrawdown()` can be called by **anyone, at any time**. It doesn't wait for the manager's next order, because a HyperCore liquidation would take the whole account.
- **Past the drawdown limit:**
  - *reduce-only* vaults move to `ReduceOnly` for good;
  - *close-and-reopen* vaults move to `Unwinding`. Positions are force-closed and a **24 h fee-free exit window** opens. After it, the manager may `reopen()` **once**: the drawdown counter restarts, but the high-water mark does not. A second breach closes the vault.
- A share worth less than **1%** of where it started, or a negative HyperCore equity, closes the vault for good.
- `close()`: the manager can end the vault. Held fees go back to the vault (the platform keeps its 20% cut of what is still held).
- **Closed** vault:
  - all positions are unwound;
  - `redeemClosed` pays each share its part of the USDC, once nothing reachable is left on HyperCore;
  - queued deposits can be cancelled at any time;
  - `releaseStake` gives the manager's seed shares back.

**Phases:** `Unset → Created → Open → (ReduceOnly | Unwinding ⇄ Open) → Closed`.

---

## 5. Platform revenue, buyback and burn

```
 vault performance fee ─┐ 20%
 vault exit fee ────────┴ 1/5 ──► FeeRouter ─┬─ 50% ─► BuybackSender ─► (HYPE) ─► Elysium bridge ─► BuybackBurner ─► burn $TALON
                                             ├─ 20% ─► Reserve (deployer wallet)
                                             └─ 30% ─► Operations (deployer wallet)
```

**FeeRouter.** No owner and nothing to configure. `distribute()` (anyone) splits what arrived and pays each recipient. A recipient that can't be paid (for example a frozen address) keeps its debt and is retried, while the others are paid. Rounding dust goes to the buyback.

**BuybackSender (HyperEVM).** Four steps, each a separate call that anyone can make. Each acts only on the balance it reads at that moment:

1. `depositUsdc`: all its USDC → its HyperCore spot account (CoreDepositWallet).
2. `buyHype`: a spot **IOC buy** of HYPE/USDC at **oracle + 0.5%** at most, **≤ $1,000 per call, once a minute**. The caller chooses nothing.
3. `returnHype`: HYPE → HyperEVM (send to `0x2222…2222`), keeping a small reserve on HyperCore for the transfer fee.
4. `sendToBurner`: native HYPE → Elysium through the Arbitrum-Orbit **Inbox** `createRetryableTicket`. The burner is the destination and both refund addresses. If the bridge refuses sends for **30 days**, anyone can send the HYPE and USDC to the treasury instead.

**Why the HYPE passes through HyperEVM.** HyperCore can only send HYPE to the sender's own address on HyperEVM (step 3). The bridge to Elysium is a contract on HyperEVM (the Arbitrum-Orbit Inbox), so step 4 starts there. The HYPE is bought on HyperCore, crosses HyperEVM, and ends on Elysium, where the burner spends it in the $TALON pool.

**Deploying before $TALON exists.** The burner needs the HYPE/TALON pool, which only exists after the token launches. So the BuybackSender can be deployed with **no burner**: steps 1–3 run as usual, and `sendToBurner` is refused (`BurnerNotSet`), so the HYPE waits in the sender. Since nothing was sent, the bridge never refused anything, and the 30-day way out to the treasury stays closed. Once the burner is deployed, the treasury (deployer) wallet calls `setBurner` **once** (`scripts/set-burner.js`). It can never be changed after that, and a burner given at deployment can't be changed either.

**BuybackBurner (Elysium).** It talks directly to the Uniswap-v4 **PoolManager** of the native-HYPE/$TALON pool:

- `buy()` (anyone, every **10 minutes**) spends at most what moves the price up **1%**. The amount is computed from the pool's own state, read with `extsload`, and the price limit is a hard stop. With the pool's 2% fee on each side, front-running one call costs 4% to gain 1%.
- Liquidity added for a single transaction is not trusted. Purchases are sized on at most `LIQUIDITY_CAP` (the pool's liquidity read before deployment), and liquidity that starts at the tick boundary just below the price is left out.
- Everything bought is burned in the same transaction (`burn` lowers total supply). There is no owner and no withdrawal function.

**$TALON.** Fixed supply of **1,000,000,000**, no mint, burnable. No vote, revenue share or claim on vaults. ArgoVault launched its token through a launchpad pool (Montra) on Elysium. `TalonToken.sol` is a plain equivalent you can deploy yourself, and the burner works with any token that has `balanceOf` and `burn`.

---

## 6. The website (`web/`)

A plain Vite + [viem](https://viem.sh) single-page app with no framework. `web/src/generated.json` is produced by `scripts/export-web.js` from the compiled ABIs, `config/networks.json` and `deployments/*.json`.

**Network switch.** The selector in the header switches between **Testnet** and **Mainnet**. The choice is saved in `localStorage`, every address and RPC changes with it, and mainnet shows a red banner and asks for confirmation. **The public site has no switch:** `npm run build:mainnet` builds it with `VITE_NETWORK=mainnet` (from `web/.env.mainnet`), which fixes the network at build time and removes the selector and the banner. `npm run dev` and `npm run build` keep the switch for testing. HyperEVM testnet has no working block explorer (`testnet.hyperevmscan.io` does not exist, and Purrsec's testnet site does not load), so on testnet address links go to Hyperliquid's explorer and transactions get no link.

**Wallet.** Works with any EIP-1193 browser wallet (`window.ethereum`). Connecting only shares the address. Before the first transaction the site asks the wallet to switch to (or add) HyperEVM. Every transaction is **simulated first**, so a rule violation shows the contract's own error name (for example `LeverageCapExceeded(…)`) before you sign anything. `export-web.js` collects the custom errors of **every** compiled contract and library, because checks in `RiskLib`, `VaultConfig` and the factory revert with errors that are not in the vault's or factory's own ABI.

**Reads.** Contract state comes through Multicall3 on HyperEVM. Positions, spot balances and oracle prices come from the Hyperliquid info API (`clearinghouseState`, `spotClearinghouseState`, `metaAndAssetCtxs`). Whether the vault has a HyperCore account is read from precompile `0x810`, the same check `open()` uses.

| Page | What it does |
|---|---|
| **Vaults** | Every vault from `VaultFactory.vaults`, with TVL, share price, markets and caps |
| **Vault** | Stats, the vault's rules, its live HyperCore positions, and every action:<br>• *you:* deposit (approve + `requestDeposit`), cancel, collect shares, request withdrawal, collect USDC, exit now (with a quote and a 2% `minAssets` margin), collect what you're owed<br>• *anyone:* activate, open, settle, check drawdown, rebalance, force unwind<br>• *manager:* order ticket (market, side, USD size, reduce-only), close, reopen, release stake |
| **Create** | The full config form. Every factory check (name, ticker, ranges, minimum exit fee for the leverage, seed, your HyperEVM USDC balance) runs in the page first, so nothing is approved for a vault the factory would refuse; then approve + `createVault` |
| **Portfolio** | Your USDC on HyperEVM, HyperCore spot and HyperCore perp, with **HyperCore → HyperEVM** (signed `sendAsset` to `0x2000…0000`, perp → spot first if needed) and **HyperEVM → HyperCore** (approve + CoreDepositWallet `deposit`); then your vaults: shares, value, queued and collectable items |
| **$TALON** | Supply, amount burned, HYPE spent, FeeRouter state, buttons for every buyback step, and all contract addresses |
| **Docs** | A static explainer (`web/src/docs.js`) with an inline-SVG diagram per flow: where the money is, phases, epochs, deposit, withdraw (settlement vs Exit now), fees, drawdown limit, activate, moving USDC, and a table of the upkeep buttons |

The order ticket turns a USD size into whole lots (`10^szDecimals` per coin). It sets the IOC limit at 90% of the way to the band's edge, rounded to HyperCore's tick rules (≤ 5 significant figures, ≤ `6 − szDecimals` decimals) and **toward** the oracle, so the order always stays inside the band.

Your deposits and withdrawals are found by scanning the last 30 rounds (10 days) with `depositOf` / `redeemOf`, so no indexer is needed.

Smaller behaviours worth knowing:

- **Send order** first settles the vault when a boundary has passed (or is under 10 s away), so the order isn't refused with `OrdersPaused`: two confirmations, settle then order.
- **Check drawdown** reports what it found: within the limit (with the current drawdown), or the new phase. The vault page also shows **Drawdown now** against the limit.
- Before a vault is open, the Manager panel shows **Activate** and **Open** instead of the order ticket.
- After an action the page refreshes its data in place, keeping the scroll position and what was typed.
- Buttons the contract would refuse right now are greyed out, with the reason under them. The page simulates each call (every 15 s, and when the countdown reaches 0), so it never keeps its own copy of the rules. Buttons that depend on a typed amount are checked when clicked.
- **max** next to Exit now fills in only as many shares as the vault can pay out instantly right now.
- The vault phase is a `uint8`, which viem returns as a JavaScript number. The page turns it into a `BigInt` on load, because every comparison is written against `1n`, `2n`, …; without that, `1 === 1n` is false and the Activate and Open buttons never showed.

---

## 7. Scripts and operations

| Command | What it does |
|---|---|
| `npm test` | Local end-to-end test: HyperCore is faked by putting `MockPrecompile` code at the precompile addresses and `MockCoreWriter` at `0x3333…` (`hardhat_setCode`). It covers creation, activation, open, deposit and settlement, bridging, every order rule, instant exit, the performance fee, the fee router, the cap brake, close, $TALON, and the BuybackSender's set-once burner |
| `node scripts/core.mjs balances [addr]` | HyperEVM and HyperCore balances |
| `node scripts/core.mjs bigblocks on` | Signed `evmUserModify` through the Hyperliquid API; needed before deploying the factory |
| `node scripts/core.mjs to-evm <usdc>` / `to-core <usdc>` | Move your own USDC between HyperCore spot and HyperEVM |
| `node scripts/core.mjs activate <vault> [usdc]` | Create a vault's HyperCore account with a HyperCore `sendAsset` (works for unified-mode accounts, where `spotSend` is refused) |
| `node scripts/e2e-testnet.mjs create\|activate\|open\|rebalance\|deposit\|claim\|order\|status` | Live step-by-step check on testnet; refuses mainnet and stops if HYPE would drop below 0.05 |
| `npm run deploy:testnet` | BuybackSender → FeeRouter → VaultFactory (+ implementation) on HyperEVM; writes `deployments/testnet.json` |
| `node scripts/build-fast.js` + `npx hardhat --config hardhat.fast.config.js run scripts/deploy-fast.js --network hyperevmTestnet` | **Testnet only.** Copies the contracts to `build/fast-contracts` with 3-minute epochs, unpaid grace and exit window (`EPOCH_MINUTES`, `GRACE_MINUTES`), and deploys that factory as `fastVaultFactory`, reusing the testnet FeeRouter. The real contracts are not changed |
| `node scripts/e2e-limits.mjs A\|B\|AB` | **Testnet only**, on the fast factory. A: unpaid withdrawal → forced unwind → manager closes → payout. B: drawdown breach → Unwinding → forced unwind → reopen → second breach → Closed → payout. Settles like the keeper, unblocks stuck testnet transfers, stops if HYPE would drop below 0.05. `RESUME_B=<vault>` continues B on an existing vault |
| `npm run deploy:elysium-testnet` | $TALON (or `TALON_TOKEN=<address>` for a token launched elsewhere, e.g. Montra), plus the BuybackBurner once a HYPE/TALON v4 pool exists |
| `npx hardhat run scripts/set-burner.js --network hyperevm…` | Points the BuybackSender at the burner, once, from the treasury (deployer) wallet. Uses `BURNER`, or `buybackBurner` from the deployments file |
| `npm run keeper` | Simulates every public upkeep call (open, settle, drawdown, unwind, rebalance, collect, distribute, buyback steps) and sends only those that would succeed. Settling earns the 0.006 USDC tip |
| `npm run dev` / `npm run build` | Website, with the Testnet / Mainnet switch |
| `npm run build:mainnet` | The public website: locked to mainnet, no network switch (output in `web/dist`) |

**Mainnet is locked.** Scripts use testnet unless `TALON_NETWORK=mainnet` **and** `ALLOW_MAINNET=yes` are both set. On mainnet the deploy script also refuses to run without an `OPEN_AT`. `BURNER` is optional: without it the BuybackSender is deployed with no burner, set later with `scripts/set-burner.js`. Every other role (security, reserve, operations, treasury) is the deployer wallet, on both networks; no multisig is used, a choice made for the expected size of the project.

---

## 8. What has been tested on testnet

Local (`npm test`, mocked HyperCore): 12 tests, all passing.

Live on HyperEVM testnet + Hyperliquid testnet (factory `0x113d…1b3f`, fast factory `0x1ea1…14fC`):

| Path | Result |
|---|---|
| Create, activate (HyperCore `sendAsset`), open | ✅ |
| Deposit → settle → collect shares; performance fee held back, released after 3 epochs and split 80/20 | ✅ |
| Rebalance to HyperCore margin (action 7) and back to HyperEVM (action 13, arrives in ~20 s) | ✅ (HyperEVM → HyperCore from a vault: see §2.3) |
| Orders: IOC fills, cross margin at the default leverage; `MarketNotAllowed`, `TurnoverCapExceeded`, reduce-only close | ✅ |
| Instant exit with fee (1/5 to the platform), withdrawal at settlement paid pro-rata and the rest a round later | ✅ |
| Unpaid withdrawal: `forceUnwind` refused before the grace (`UnwindNotArmed`), allowed after it, closes only what is missing; the rest paid at the next settlement | ✅ |
| Manager `close()` → forced unwind to flat in ~$11 slices → `releaseStake`, `redeemClosed`, `collect` | ✅ |
| Drawdown breach → `Unwinding`; opening order refused (`OnlyReducing`); forced unwind; `reopen()` once after the exit window; second breach → `Closed`; payout | ✅ |
| `reopen()` refused *before* the exit window ends | not shown on testnet (the window had passed by then) |
| FeeRouter `distribute`, BuybackSender steps, BuybackBurner | not run on testnet (the burner needs a HYPE/TALON v4 pool on Elysium) |

Total HYPE spent on gas for all of the above: about 0.005.

---

## 9. Threat model in one table

| Threat | Defence |
|---|---|
| Manager steals funds | Only the 5 hard-coded CoreWriter actions exist; USDC can only go to the vault's own HyperCore account and back |
| Manager trades wildly | Six on-chain rules on every order, all IOC; caps measured as if pending orders had filled |
| Bad or missing precompile read | Fixed gas per read; revert on failure or wrong length; never fall back to zero |
| Price set with money in flight | One transfer at a time; no settlement while one is pending; 10 s order pause before settlement |
| Front-running a settlement | Requests after the settlement time join the next round; cancel cut-off 30 min |
| First-depositor share inflation | Virtual offset of 1e6 shares and 1 asset unit |
| USDC or tokens sent to the vault directly | Counted only from internal books and HyperCore; junk spot tokens count as zero |
| Fee on a gain that disappears | 3-epoch hold with per-share refunds; high-water mark never resets |
| Unpaid withdrawals | Pro-rata payout; after 24 h anyone can force-unwind; trading becomes reduce-only |
| Admin abuse | No owner, no pause, no upgrade; the only lever is lowering deposit caps |
| Burner sandwiched or drained | ≤ 1% price move per 10 min; liquidity capped at the pool's own; hard price limit; balance-delta accounting |

The original contracts state that they had in-house and AI-assisted review, but **no external audit**. The same applies here. Get an audit before mainnet.

---

## Origin

The Solidity in `contracts/` (everything except `token/` and `test/`) is ArgoVault's source, verified on Sourcify (MIT license):

- HyperEVM: VaultFactory `0xc94eA0DaAD48BED04536da3209BF5B4820C56f3E`, TradingVault `0x70f83cF112ea5e9b87c3bC549f7A7346c222d0a7`, FeeRouter `0x8e74428c5E30aE655E529fbA406016ed568751E9`, BuybackSender `0x2333510B063952461113c29A3f16a4e7294dAdD2`
- Elysium: BuybackBurner `0x42A5bE13D6Cf96b74983050639D5d19D415d182D`

It is compiled with the same settings: solc 0.8.30, viaIR, optimizer 200 runs, cancun, OpenZeppelin 5.7.0. Changes: names only ($ARGO → $TALON, `ag` → `tn`, `argoBurned` → `talonBurned`), plus the new `TalonToken`, the test mocks, and the testnet market table.
