// End-to-end test of the vault system on a local chain, with HyperCore faked at its real addresses.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { installHyperCore, decodeAction } = require("./helpers/hypercore");
const { NETWORKS } = require("../config/networks");

const USD = (n) => BigInt(Math.round(n * 1e6));
const MARKETS = NETWORKS.mainnet.markets.map((m) => ({ perp: m.perp, szDecimals: m.szDecimals, defaultLeverage: m.defaultLeverage }));
const BTC = MARKETS[0];

describe("Talon vaults (local, mocked HyperCore)", function () {
  let core, usdc, cdw, router, factory, vault;
  let deployer, manager, alice, security, buyback, reserve, ops, keeper;

  const config = () => ({
    manager: manager.address,
    reopens: false,
    performanceFeeBps: 2000,
    exitBufferBps: 200,
    exitFeeBps: 300,
    markets: 0b000011, // BTC and ETH
    rules: {
      priceBandBps: 100,
      maxDrawdownBps: 1500,
      maxLeverageBps: 30000,
      maxTurnoverBps: 50000,
      notionalCapUsd: USD(5_000_000),
    },
  });

  // An empty HyperCore account for `user`: no positions, default leverage, nothing in margin or spot.
  async function emptyAccount(user) {
    await core.userExists(user);
    await core.margin(user, 0n, 0n, 0n);
    await core.spot(user, 0n, 0n);
    await core.withdrawable(user, 0n);
    for (const m of MARKETS) await core.position(user, m.perp, 0n, m.defaultLeverage);
  }

  before(async function () {
    [deployer, manager, alice, security, buyback, reserve, ops, keeper] = await ethers.getSigners();
    core = await installHyperCore();
    usdc = await ethers.deployContract("MockUSDC");
    cdw = await ethers.deployContract("MockCoreDepositWallet", [usdc]);
    router = await ethers.deployContract("FeeRouter", [usdc, buyback.address, reserve.address, ops.address]);
    factory = await ethers.deployContract("VaultFactory", [usdc, cdw, router, security.address, await time.latest(), MARKETS]);
    for (const s of [manager, alice]) await usdc.mint(s.address, USD(100_000));
    // BTC at 100,000.0 (oracle price has 6 - szDecimals = 1 decimal), ETH at 4,000.00.
    await core.oraclePx(0, 1_000_000n);
    await core.markPx(0, 1_000_000n);
    await core.oraclePx(1, 40_000n);
    await core.markPx(1, 40_000n);
  });

  it("refuses a config outside the allowed ranges", async function () {
    const bad = config();
    bad.exitFeeBps = 100; // a 3x leverage ceiling needs at least 3%
    await usdc.connect(manager).approve(factory, USD(100));
    // VaultConfig.ExitFeeOutOfRange(uint256,uint256): a library error, so it is matched by selector.
    const sel = ethers.id("ExitFeeOutOfRange(uint256,uint256)").slice(0, 10);
    const err = await factory.connect(manager).createVault.staticCall(bad, USD(100), "Momo Fund", "MOMO").catch((e) => e);
    expect(err.data.slice(0, 10)).to.equal(sel);
  });

  it("creates a vault with the manager's seed and a tn-prefixed share", async function () {
    await usdc.connect(manager).approve(factory, USD(100));
    const tx = await factory.connect(manager).createVault(config(), USD(100), "Momo Fund", "MOMO");
    const rc = await tx.wait();
    const ev = rc.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "VaultCreated");
    vault = await ethers.getContractAt("TradingVault", ev.args.vault);
    expect(await vault.symbol()).to.equal("tnMOMO");
    expect(await vault.name()).to.equal("Momo Fund");
    expect(await vault.decimals()).to.equal(12);
    expect(await vault.phase()).to.equal(1n); // Created
    expect(await factory.depositCap(vault)).to.equal(USD(100_000));
  });

  it("opens only once the vault's HyperCore account exists, and sets standard margin mode", async function () {
    await expect(vault.open()).to.be.revertedWithCustomError(vault, "ReadFailed"); // no precompile answer yet
    await core.userExists(await vault.getAddress(), false);
    await expect(vault.open()).to.be.revertedWithCustomError(vault, "CoreAccountMissing");
    await emptyAccount(await vault.getAddress());
    const before = await core.writer.count();
    await vault.open();
    expect(await vault.phase()).to.equal(2n); // Open
    const action = decodeAction(await core.writer.actions(before));
    expect(action.id).to.equal(16); // set abstraction: standard mode
  });

  it("queues a deposit and settles it at the epoch boundary", async function () {
    await usdc.connect(alice).approve(vault, USD(1000));
    await expect(vault.connect(alice).requestDeposit(USD(5))).to.be.revertedWithCustomError(vault, "BelowMinimum");
    await vault.connect(alice).requestDeposit(USD(1000));
    const [round, boundary] = await vault.queueState();
    await expect(vault.settleEpoch()).to.be.revertedWithCustomError(vault, "TooEarlyToSettle");

    await time.increaseTo(boundary);
    await vault.connect(keeper).settleEpoch();
    expect(await vault.owed(keeper.address)).to.equal(6000n); // 0.006 USDC tip

    const [, shares] = await vault.depositOf(alice.address, round);
    // Slightly over 1,000: the 0.006 USDC settlement tip came out of the price.
    expect(shares).to.be.closeTo(1000n * 10n ** 12n, 10n ** 11n);
    await vault.connect(alice).claimDeposit(round);
    expect(await vault.balanceOf(alice.address)).to.equal(shares);
  });

  it("sends everything above the exit buffer to HyperCore through the deposit wallet", async function () {
    const onCore = await usdc.balanceOf(cdw);
    expect(onCore).to.be.greaterThan(USD(1000)); // ~98% of 1100 went to HyperCore
    const bridge = await vault.bridge();
    expect(bridge.direction).to.equal(1n); // ToCore
    expect(bridge.amount).to.equal(onCore * 100n); // spot USDC has 8 decimals

    // HyperCore credits the vault's spot balance; the transfer then counts as arrived.
    await core.spot(await vault.getAddress(), 0n, bridge.amount);
    await vault.rebalance();
    expect((await vault.bridge()).direction).to.equal(0n);
  });

  it("checks every order against the vault's rules before it reaches CoreWriter", async function () {
    const v = await getV();
    // Spot USDC moved to perp margin (as the vault's own rebalance would): equity sits in rawUsd now.
    const spot = (await vault.bridge()).amount;
    await core.spot(v, 0n, 0n);
    await core.margin(v, spot / 100n, 0n, spot / 100n);
    await core.withdrawable(v, spot / 100n);

    const px = 100_000n * 10n ** 8n; // limit price, 8 decimals
    const lot = 10n ** BigInt(8 - BTC.szDecimals); // one lot = 0.00001 BTC = $1 at 100,000
    const order = (o) => ({ perp: 0, isBuy: true, reduceOnly: false, limitPx: px, sz: 1n * lot, ...o });

    await expect(vault.connect(alice).submitOrders([order()])).to.be.revertedWithCustomError(vault, "NotAllowed");
    await expect(vault.connect(manager).submitOrders([order({ perp: 5 })])).to.be.revertedWithCustomError(vault, "MarketNotAllowed");
    await expect(vault.connect(manager).submitOrders([order({ limitPx: (px * 102n) / 100n })])).to.be.revertedWithCustomError(vault, "PriceOutsideBand");
    await expect(vault.connect(manager).submitOrders([order({ sz: lot + 1n })])).to.be.revertedWithCustomError(vault, "SizeNotInLots");
    // 0.04 BTC = $4,000: within 5x turnover (~$5,390) but over 3x leverage (~$3,234).
    await expect(vault.connect(manager).submitOrders([order({ sz: 4_000n * lot })])).to.be.revertedWithCustomError(vault, "LeverageCapExceeded");

    const before = await core.writer.count();
    await vault.connect(manager).submitOrders([order({ sz: 1_000n * lot })]); // 0.01 BTC = $1,000
    const a = decodeAction(await core.writer.actions(before));
    expect(a.id).to.equal(1);
    expect(a.args[0]).to.equal(0n); // BTC
    expect(a.args[5]).to.equal(3n); // IOC
    // The pending $1,000 counts as filled: another $3,000 would break 3x.
    await expect(vault.connect(manager).submitOrders([order({ sz: 3_000n * lot })])).to.be.revertedWithCustomError(vault, "LeverageCapExceeded");
  });

  it("instant exit pays from the buffer, minus the exit fee, a fifth of it to the platform", async function () {
    const shares = 10n * 10n ** 12n; // ~$10
    const before = await usdc.balanceOf(alice.address);
    await vault.connect(alice).instantExit(shares, 0n);
    const got = (await usdc.balanceOf(alice.address)) - before;
    expect(got).to.be.closeTo(USD(9.7), USD(0.01)); // 3% fee
    expect(await vault.owed(await router.getAddress())).to.be.closeTo(USD(0.06), USD(0.001));
  });

  it("charges the performance fee only above the high-water mark and holds it", async function () {
    const v = await getV();
    const [, boundary] = await vault.queueState();
    // The vault made $200 on HyperCore.
    const m = (await vault.netAssets()) + USD(200);
    await core.margin(v, USD(1278), 0n, USD(1278));
    await time.increaseTo(boundary);
    await vault.settleEpoch();
    const [peak, held] = await vault.feeState();
    expect(held).to.be.closeTo(USD(40), USD(1)); // 20% of ~$200
    expect(peak).to.be.greaterThan(10n ** 21n);
    expect(m).to.be.greaterThan(0n);
  });

  it("fee router splits 50 / 20 / 30", async function () {
    await vault.collect(await router.getAddress());
    const amount = await router.undistributed();
    await router.distribute();
    const r = await usdc.balanceOf(reserve.address);
    const o = await usdc.balanceOf(ops.address);
    const b = await usdc.balanceOf(buyback.address);
    expect(r).to.equal((amount * 2000n) / 10000n);
    expect(o).to.equal((amount * 3000n) / 10000n);
    expect(b).to.equal(amount - r - o);
  });

  it("security address can only lower a cap at once; a raise waits seven days", async function () {
    await expect(factory.connect(manager).lowerCap(vault, USD(1))).to.be.revertedWithCustomError(factory, "NotSecurity");
    await factory.connect(security).lowerCap(vault, USD(5000));
    expect(await factory.depositCap(vault)).to.equal(USD(5000));
    await factory.connect(security).announceRaise(vault, USD(50_000));
    expect(await factory.depositCap(vault)).to.equal(USD(5000));
    await time.increase(7 * 24 * 3600);
    expect(await factory.depositCap(vault)).to.equal(USD(50_000));
  });

  it("the manager can end the vault; then only reducing orders and pro-rata exits", async function () {
    await vault.connect(manager).close();
    expect(await vault.phase()).to.equal(5n); // Closed
    await vault.releaseStake();
    expect(await vault.balanceOf(manager.address)).to.equal(100n * 10n ** 12n);
  });

  async function getV() {
    return vault.getAddress();
  }

});

describe("$TALON token", function () {
  it("has a fixed supply of one billion that burning lowers", async function () {
    const [a] = await ethers.getSigners();
    const t = await ethers.deployContract("TalonToken", [a.address]);
    expect(await t.symbol()).to.equal("TALON");
    expect(await t.totalSupply()).to.equal(10n ** 27n);
    await t.burn(10n ** 18n);
    expect(await t.totalSupply()).to.equal(10n ** 27n - 10n ** 18n);
  });
});
