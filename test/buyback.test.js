// BuybackSender: the burner can be left unset at deployment and set once, later, by the treasury.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { installHyperCore, ADDR } = require("./helpers/hypercore");

const HYPE_TOKEN = 150n;
const HYPE_SPOT = 107;
const HYPE_PERP = 159;
const coder = ethers.AbiCoder.defaultAbiCoder();

async function setup(burner = ethers.ZeroAddress) {
  const [treasury, stranger, elysiumBurner] = await ethers.getSigners();
  await installHyperCore();
  const pre = await ethers.getContractAt("MockPrecompile", ADDR.SPOT_INFO);
  const set = (a, input, output) => pre.attach(a).setAnswer(input, output);
  await set(ADDR.SPOT_INFO, coder.encode(["uint32"], [HYPE_SPOT]), coder.encode(["tuple(string,uint64[2])"], [["HYPE/USDC", [HYPE_TOKEN, 0n]]]));
  const token = (name, sz, wei) => coder.encode(["tuple(string,uint64[],uint64,address,address,uint8,uint8,int8)"], [[name, [], 0n, ethers.ZeroAddress, ethers.ZeroAddress, sz, wei, 0]]);
  await set(ADDR.TOKEN_INFO, coder.encode(["uint64"], [HYPE_TOKEN]), token("HYPE", 2, 8));
  await set(ADDR.TOKEN_INFO, coder.encode(["uint64"], [0n]), token("USDC", 2, 8));
  await set(ADDR.PERP_ASSET_INFO, coder.encode(["uint32"], [HYPE_PERP]), coder.encode(["tuple(string,uint32,uint8,uint8,bool)"], [["HYPE", 0, 2, 10, false]]));

  const usdc = await ethers.deployContract("MockUSDC");
  const cdw = await ethers.deployContract("MockCoreDepositWallet", [await usdc.getAddress()]);
  const inbox = await ethers.deployContract("MockInbox");
  const sender = await ethers.deployContract("BuybackSender", [{
    usdc: await usdc.getAddress(),
    coreDepositWallet: await cdw.getAddress(),
    inbox: await inbox.getAddress(),
    burner,
    treasury: treasury.address,
    hypeToken: HYPE_TOKEN,
    hypeSpot: HYPE_SPOT,
    hypePerp: HYPE_PERP,
    hypeCoreReserve: 1000n,
    l2GasLimit: 100_000n,
    l2MaxFeePerGas: 1n,
  }]);
  await network.provider.send("hardhat_setBalance", [await sender.getAddress(), "0x" + (10n ** 18n).toString(16)]);
  return { sender, inbox, usdc, treasury, stranger, elysiumBurner };
}

describe("BuybackSender burner", function () {
  it("deploys with no burner, holds the HYPE and keeps the treasury exit closed", async function () {
    const { sender } = await setup();
    expect(await sender.burner()).to.equal(ethers.ZeroAddress);
    await expect(sender.sendToBurner()).to.be.revertedWithCustomError(sender, "BurnerNotSet");
    expect(await sender.failedSince()).to.equal(0n);
    await expect(sender.exitHypeToTreasury()).to.be.revertedWithCustomError(sender, "ExitClosed");
  });

  it("only the treasury sets it, only once, and then HYPE goes to it", async function () {
    const { sender, inbox, stranger, elysiumBurner } = await setup();
    await expect(sender.connect(stranger).setBurner(elysiumBurner.address)).to.be.revertedWithCustomError(sender, "NotTreasury");
    await expect(sender.setBurner(ethers.ZeroAddress)).to.be.revertedWithCustomError(sender, "ZeroAddress");
    await expect(sender.setBurner(await inbox.getAddress())).to.be.revertedWithCustomError(sender, "BurnerHasCodeHere");
    await expect(sender.setBurner(elysiumBurner.address)).to.emit(sender, "BurnerSet").withArgs(elysiumBurner.address);
    await expect(sender.setBurner(stranger.address)).to.be.revertedWithCustomError(sender, "BurnerAlreadySet");

    await sender.sendToBurner();
    expect(await inbox.lastTo()).to.equal(elysiumBurner.address);
    expect(await inbox.lastValue()).to.equal(10n ** 18n - 100_000n);
  });

  it("a burner given at deployment cannot be changed", async function () {
    const [, , , given] = await ethers.getSigners();
    const { sender, stranger } = await setup(given.address);
    expect(await sender.burner()).to.equal(given.address);
    await expect(sender.setBurner(stranger.address)).to.be.revertedWithCustomError(sender, "BurnerAlreadySet");
  });
});
