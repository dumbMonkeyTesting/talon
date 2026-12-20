// Shared by the plain-node scripts (core.mjs, keeper.mjs): network selection, clients and ABIs.
import "dotenv/config";
import { createRequire } from "module";
import { createPublicClient, createWalletClient, http, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const require = createRequire(import.meta.url);
const { selectedNetwork } = require("../../config/networks.js");
const { readDeployments } = require("./guard.js");

export const net = selectedNetwork();
export const deployments = readDeployments(net.name);

export const hyperevm = defineChain({
  id: net.hyperevm.chainId,
  name: net.hyperevm.name,
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [net.hyperevm.rpc] } },
});

export const publicClient = createPublicClient({ chain: hyperevm, transport: http() });

export function account() {
  const pk = process.env.PRIVATE_KEY;
  if (!pk) throw new Error("PRIVATE_KEY is not set (copy .env.example to .env).");
  return privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
}

export const walletClient = () => createWalletClient({ account: account(), chain: hyperevm, transport: http() });

export const abi = (name, dir) => require(`../../artifacts/contracts/${dir}/${name}.sol/${name}.json`).abi;
export const ABI = {
  vault: abi("TradingVault", "vault"),
  factory: abi("VaultFactory", "factory"),
  router: abi("FeeRouter", "fees"),
  sender: abi("BuybackSender", "buyback"),
};
export const ERC20 = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
];

export async function info(body) {
  const r = await fetch(`${net.hyperliquidApi}/info`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Hyperliquid info ${body.type}: HTTP ${r.status}`);
  return r.json();
}
