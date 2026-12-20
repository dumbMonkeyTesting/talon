// A fake HyperCore for local tests: MockPrecompile code at every read precompile the contracts use,
// MockCoreWriter code at 0x3333...3333, and helpers that store answers in exactly the ABI layout HyperEVM uses.
const { ethers, network, artifacts } = require("hardhat");

const ADDR = {
  SPOT_BALANCE: "0x0000000000000000000000000000000000000801",
  WITHDRAWABLE: "0x0000000000000000000000000000000000000803",
  MARK_PX: "0x0000000000000000000000000000000000000806",
  ORACLE_PX: "0x0000000000000000000000000000000000000807",
  PERP_ASSET_INFO: "0x000000000000000000000000000000000000080a",
  SPOT_INFO: "0x000000000000000000000000000000000000080b",
  TOKEN_INFO: "0x000000000000000000000000000000000000080c",
  MARGIN_SUMMARY: "0x000000000000000000000000000000000000080f",
  CORE_USER_EXISTS: "0x0000000000000000000000000000000000000810",
  POSITION: "0x0000000000000000000000000000000000000813",
  CORE_WRITER: "0x3333333333333333333333333333333333333333",
};

const coder = ethers.AbiCoder.defaultAbiCoder();
const enc = (types, values) => coder.encode(types, values);

async function installHyperCore() {
  const pre = await artifacts.readArtifact("MockPrecompile");
  const cw = await artifacts.readArtifact("MockCoreWriter");
  for (const [k, a] of Object.entries(ADDR)) {
    const code = k === "CORE_WRITER" ? cw.deployedBytecode : pre.deployedBytecode;
    await network.provider.send("hardhat_setCode", [a, code]);
  }
  const at = (a) => new ethers.Contract(a, pre.abi, ethers.provider);
  const [signer] = await ethers.getSigners();
  const set = (a, input, output) => at(a).connect(signer).setAnswer(input, output);
  const writer = new ethers.Contract(ADDR.CORE_WRITER, cw.abi, signer);

  return {
    writer,
    userExists: (user, yes = true) => set(ADDR.CORE_USER_EXISTS, enc(["address"], [user]), enc(["bool"], [yes])),
    spot: (user, token, total, hold = 0n) =>
      set(ADDR.SPOT_BALANCE, enc(["address", "uint64"], [user, token]), enc(["uint64", "uint64", "uint64"], [total, hold, 0n])),
    withdrawable: (user, usd) => set(ADDR.WITHDRAWABLE, enc(["address"], [user]), enc(["uint64"], [usd])),
    oraclePx: (perp, px) => set(ADDR.ORACLE_PX, enc(["uint32"], [perp]), enc(["uint64"], [px])),
    markPx: (perp, px) => set(ADDR.MARK_PX, enc(["uint32"], [perp]), enc(["uint64"], [px])),
    // (accountValue, marginUsed, ntlPos, rawUsd)
    margin: (user, accountValue, ntlPos, rawUsd) =>
      set(
        ADDR.MARGIN_SUMMARY,
        enc(["uint32", "address"], [0, user]),
        enc(["int64", "uint64", "uint64", "int64"], [accountValue, 0n, ntlPos, rawUsd])
      ),
    // (szi, entryNtl, isolatedRawUsd, leverage, isIsolated)
    position: (user, perp, szi, leverage, isIsolated = false) =>
      set(
        ADDR.POSITION,
        enc(["address", "uint32"], [user, perp]),
        enc(["int64", "uint64", "int64", "uint32", "bool"], [szi, 0n, 0n, leverage, isIsolated])
      ),
  };
}

/// Splits a raw CoreWriter action into (version, actionId, decoded payload).
function decodeAction(data) {
  const bytes = ethers.getBytes(data);
  const version = bytes[0];
  const id = (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
  const payload = ethers.hexlify(bytes.slice(4));
  const layouts = {
    1: ["uint32", "bool", "uint64", "uint64", "bool", "uint8", "uint128"],
    7: ["uint64", "bool"],
    13: ["address", "address", "uint32", "uint32", "uint64", "uint64"],
    16: ["address", "uint8"],
  };
  return { version, id, args: layouts[id] ? coder.decode(layouts[id], payload) : payload };
}

module.exports = { installHyperCore, decodeAction, ADDR };
