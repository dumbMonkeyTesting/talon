// Network switch, read clients, wallet connection and transactions.
import { createPublicClient, createWalletClient, custom, http, defineChain, getAddress, decodeErrorResult } from "viem";
import G from "./generated.json";
import { ExchangeClient, HttpTransport } from "@nktkas/hyperliquid";

export const ABI = G.abi;
export const ERC20 = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
];
export const CDW_ABI = [
  { type: "function", name: "deposit", stateMutability: "nonpayable", inputs: [{ type: "uint256" }, { type: "uint32" }], outputs: [] },
  { type: "function", name: "depositFor", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }, { type: "uint32" }], outputs: [] },
];
export const SPOT_DEX = 0xffffffff;

// ───────── network switch (testnet / mainnet), remembered in localStorage ─────────

const KEY = "talon.network";
const saved = localStorage.getItem(KEY);
/// A build made with `npm run build:mainnet` (VITE_NETWORK=mainnet, from web/.env.mainnet) is locked to one
/// network: no switch, no testnet. Every other build keeps the Testnet / Mainnet switch.
export const lockedNetwork = import.meta.env.VITE_NETWORK || null;
export let networkName = lockedNetwork || (saved === "mainnet" ? "mainnet" : "testnet");
export const net = () => G.networks[networkName];
export const dep = () => G.deployments[networkName] || {};
export function setNetwork(name) {
  if (lockedNetwork) return;
  localStorage.setItem(KEY, name);
  location.reload();
}

const chainOf = (side) => {
  const c = net()[side];
  return defineChain({
    id: c.chainId,
    name: c.name,
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [c.rpc] } },
    ...(c.explorer ? { blockExplorers: { default: { name: "Explorer", url: c.explorer } } } : {}),
    contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
  });
};
export const evmChain = chainOf("hyperevm");
export const elyChain = chainOf("elysium");
export const evm = createPublicClient({ chain: evmChain, transport: http(), batch: { multicall: true } });
export const ely = createPublicClient({ chain: elyChain, transport: http(), batch: { multicall: true } });

export const read = (address, abi, functionName, args = []) => evm.readContract({ address, abi, functionName, args });

// ───────── Hyperliquid API ─────────

export async function hl(body) {
  const r = await fetch(`${net().hyperliquidApi}/info`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Hyperliquid API ${r.status}`);
  return r.json();
}

let ctxCache = null;
/// Oracle and mark prices of every perp, by perp index. Cached for 5 s.
export async function perpPrices() {
  if (ctxCache && Date.now() - ctxCache.at < 5000) return ctxCache.data;
  const [meta, ctxs] = await hl({ type: "metaAndAssetCtxs" });
  const data = meta.universe.map((u, i) => ({ name: u.name, szDecimals: u.szDecimals, oraclePx: Number(ctxs[i].oraclePx), markPx: Number(ctxs[i].markPx) }));
  ctxCache = { at: Date.now(), data };
  return data;
}

/// Whether an address has an account on HyperCore, from precompile 0x810 (what the vault itself checks).
export async function coreUserExists(address) {
  const data = "0x" + getAddress(address).slice(2).toLowerCase().padStart(64, "0");
  const r = await evm.call({ to: "0x0000000000000000000000000000000000000810", data });
  return !!r.data && BigInt(r.data) === 1n;
}

// ───────── wallet ─────────

export let account = null;
const listeners = new Set();
export const onAccount = (fn) => listeners.add(fn);

export async function connect() {
  if (!window.ethereum) throw new Error("No EVM wallet found in this browser.");
  const [a] = await window.ethereum.request({ method: "eth_requestAccounts" });
  account = getAddress(a);
  listeners.forEach((f) => f(account));
}

if (window.ethereum) {
  window.ethereum.request({ method: "eth_accounts" }).then(([a]) => {
    if (a) {
      account = getAddress(a);
      listeners.forEach((f) => f(account));
    }
  });
  window.ethereum.on?.("accountsChanged", ([a]) => {
    account = a ? getAddress(a) : null;
    listeners.forEach((f) => f(account));
  });
}

/// Asks the wallet to switch to (or add) the chain, the first time a transaction needs it.
async function ensureChain(chain) {
  const hex = "0x" + chain.id.toString(16);
  const current = await window.ethereum.request({ method: "eth_chainId" });
  if (current === hex) return;
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if (e.code !== 4902 && e?.data?.originalError?.code !== 4902) throw e;
    await window.ethereum.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: hex,
        chainName: chain.name,
        nativeCurrency: chain.nativeCurrency,
        rpcUrls: chain.rpcUrls.default.http,
        ...(chain.blockExplorers ? { blockExplorerUrls: [chain.blockExplorers.default.url] } : {}),
      }],
    });
  }
}

const ALL_ABIS = Object.values(ABI).flat().filter((x) => x.type === "error");
/// Turns a revert into the contract's own error name and arguments.
/// Finds the contract's custom error inside a viem error: { name, args }, or null when it isn't one.
export function decodeError(e) {
  // viem keeps the raw revert bytes somewhere down the cause chain ("raw" when it could not decode them).
  let data;
  for (let c = e; c && !data; c = c.cause) {
    if (c.data?.errorName) return { name: c.data.errorName, args: c.data.args || [] };
    for (const v of [c.raw, c.data?.data, c.data]) if (typeof v === "string" && v.startsWith("0x")) { data = v; break; }
  }
  if (typeof data === "string" && data.length >= 10) {
    try {
      const d = decodeErrorResult({ abi: ALL_ABIS, data });
      return { name: d.errorName, args: d.args || [] };
    } catch {}
  }
  return null;
}

// ── plain-language messages ──
// USD amounts in the contracts have 6 decimals; leverage and turnover are in bps of 1x (10000 = 1x);
// fees, bands and drawdown are in bps of 100% (100 = 1%).
const $usd = (v) => "$" + (Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
const $x = (bps) => `${+(Number(bps) / 10000).toFixed(2)}x`;
const $pct = (bps) => `${+(Number(bps) / 100).toFixed(2)}%`;
const $time = (ts) => new Date(Number(ts) * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const PHASE_NAMES = ["not set up", "created but not open", "open", "reduce-only", "unwinding", "closed"];
const NO_MARKET_DATA = "Couldn't read market data from Hyperliquid. Try again in a moment.";
const NOTHING_YET = "There's nothing to do yet: the balance for this is empty.";

const MESSAGES = {
  // trading rules
  TurnoverCapExceeded: (t, eq, max) => `Too much trading this epoch. With this order the vault would have traded ${$usd(t)}, but it may trade at most ${$x(max)} its equity per epoch (${$usd((BigInt(eq) * BigInt(max)) / 10000n)} on ${$usd(eq)}). Try a smaller order, or wait for the next settlement.`,
  LeverageCapExceeded: (exp, eq, max) => `Too much leverage. This order would bring open positions to ${$usd(exp)}, but the vault's ${$x(max)} limit allows ${$usd((BigInt(eq) * BigInt(max)) / 10000n)} on its ${$usd(eq)} equity. Try a smaller order.`,
  NotionalCapExceeded: (exp, cap) => `This order would bring open positions to ${$usd(exp)}, above the vault's position cap of ${$usd(cap)}. Try a smaller order.`,
  PriceOutsideBand: (_l, _o, band) => `The order price is more than ${$pct(band)} away from the market price. Refresh the price and try again.`,
  MarketNotAllowed: () => "This vault isn't allowed to trade that market.",
  OnlyReducing: () => "The vault is reduce-only: orders can only close or shrink positions.",
  NotReducing: () => "Only orders that shrink a position are allowed right now, and this one would grow it.",
  SizeNotInLots: () => "That order size doesn't fit the market's size steps. Try a slightly different amount.",
  TooManyOrders: () => "Too many orders at once. Wait a moment and try again.",
  OrdersPaused: () => "Orders are paused until the settlement that's due runs. Try again in a few seconds.",
  DirectionIsNone: () => "Pick buy or sell.",
  // money in and out
  AmountIsZero: () => "Enter an amount above zero.",
  BelowMinimum: () => "That amount is below the minimum.",
  NotEnoughCash: () => "The vault doesn't have enough USDC on hand for this right now.",
  ExitClosed: () => "Instant exits are closed right now. Use Withdraw at settlement instead.",
  NothingToCollect: () => "There's nothing to collect yet.",
  TooLateToCancel: () => "Too late to cancel: its settlement is less than 30 minutes away.",
  RoundNotSettled: () => "That round hasn't been settled yet.",
  RoundAlreadySettled: () => "That round has already been settled.",
  TransferPending: () => "A USDC transfer is still on its way. Try again in a minute.",
  // vault life cycle
  WrongPhase: (p) => `Not possible while the vault is ${PHASE_NAMES[Number(p)] ?? "in this state"}.`,
  NotOpen: () => "The vault isn't open.",
  CannotOpen: () => "The vault can't be opened yet.",
  TooEarlyToOpen: () => "Wait one block after creating the vault, then open it.",
  CoreAccountMissing: () => "The vault has no Hyperliquid account yet. Activate it first.",
  CoreAccountNotActive: () => "The vault's Hyperliquid account isn't active yet. Activate it first.",
  CoreNotEmpty: () => "The vault still holds funds on Hyperliquid. Close its positions and bring the USDC back first.",
  TooEarlyToSettle: (b) => `It isn't time to settle yet. The next settlement is at ${$time(b)}.`,
  UnwindNotArmed: () => "Positions can only be force-closed after a withdrawal has gone unpaid for 24 hours, or while the vault is unwinding or closed.",
  UnwindTooSoon: () => "Positions can be force-closed once a minute. Wait a few seconds.",
  NothingToUnwind: () => "There's no open position to close.",
  // who may do what
  NotAllowed: () => "Only the vault's manager can do this.",
  ManagerIsNotCaller: () => "Only the vault's manager can do this.",
  NotTreasury: () => "Only the treasury can do this.",
  NotSecurity: () => "Only the security council can do this.",
  OnlyPoolManager: () => "Only the pool manager can do this.",
  // creating a vault
  NameInvalid: () => "Name: 3–32 letters or digits, with single spaces or hyphens only between them.",
  TickerInvalid: () => "Ticker: 2–8 capital letters or digits.",
  SeedTooSmall: () => "The seed deposit is too small: at least 10 USDC.",
  MarketsInvalid: () => "Pick at least one market.",
  MarketInvalid: () => "One of the picked markets isn't available.",
  LeverageOutOfRange: () => "Max leverage must be above 0 and at most 10x.",
  PriceBandOutOfRange: () => "Price band must be between 0.5% and 1%.",
  TurnoverOutOfRange: () => "Turnover cap must be above 0 and at most 10x.",
  DrawdownOutOfRange: () => "Drawdown limit must be above 0 and at most 25%.",
  NotionalCapIsZero: () => "Notional cap must be above 0.",
  ExitBufferOutOfRange: () => "Instant-exit buffer must be between 1% and 5%.",
  ExitFeeOutOfRange: (_f, min) => `Exit fee must be between ${$pct(min)} and 5% for this leverage.`,
  RateOutOfRange: () => "Performance fee must be between 5% and 30%.",
  ManagerIsZero: () => "The vault needs a manager address.",
  // market data
  MarketDataInvalid: () => NO_MARKET_DATA,
  OraclePriceIsZero: () => NO_MARKET_DATA,
  ReferencePriceIsZero: () => NO_MARKET_DATA,
  ReadFailed: () => NO_MARKET_DATA,
  ReadGasTooLow: () => "The transaction ran short of gas while reading Hyperliquid. Try again.",
  // $TALON buyback and token
  BuyTooSoon: (at) => `Too soon. Try again after ${$time(at)}.`,
  TooSoon: (at) => `Too soon. Try again after ${$time(at)}.`,
  ReturnPending: (at) => `A return is still pending. Try again after ${$time(at)}.`,
  OpensTooFarAhead: () => "That opening time is too far ahead.",
  NothingToBuy: () => NOTHING_YET, NothingBought: () => NOTHING_YET, NothingToSpend: () => NOTHING_YET,
  NothingToReturn: () => NOTHING_YET, NothingToSend: () => NOTHING_YET, NothingToDeposit: () => NOTHING_YET, NothingToRaise: () => NOTHING_YET,
};

/// Any other contract error name becomes a sentence: "BurnerNotSet" -> "Burner not set."
const sentence = (name) => { const w = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase(); return w[0].toUpperCase() + w.slice(1) + "."; };

/// A plain-language message for anything a transaction or a read can throw.
export function explain(e) {
  const err = decodeError(e);
  if (err) {
    try { if (MESSAGES[err.name]) return MESSAGES[err.name](...err.args); } catch {}
    return sentence(err.name);
  }
  for (let c = e; c; c = c.cause) {
    if (c.code === 4001 || /user (rejected|denied)/i.test(c.message || "")) return "You cancelled it in your wallet.";
    if (/insufficient funds/i.test(c.message || "")) return "Not enough HYPE in your wallet to pay for gas.";
  }
  const text = e?.cause?.reason || e?.shortMessage || e?.message || String(e);
  return text.length > 200 ? text.slice(0, 200) + "…" : text;
}

/// Simulates, sends and waits for a transaction on HyperEVM (or Elysium with side = "elysium").
export async function send({ address, abi, functionName, args = [], side = "hyperevm" }) {
  if (!account) await connect();
  const chain = side === "elysium" ? elyChain : evmChain;
  const client = side === "elysium" ? ely : evm;
  await ensureChain(chain);
  const { request } = await client.simulateContract({ account, address, abi, functionName, args });
  const wallet = createWalletClient({ account, chain, transport: custom(window.ethereum) });
  const hash = await wallet.writeContract(request);
  const rc = await client.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
  return rc;
}

/// HyperEVM testnet has no working block explorer: transactions get no link, and addresses link to
/// Hyperliquid's own explorer (which shows the address's HyperCore side).
export const explorerTx = (hash, side = "hyperevm") => (net()[side].explorer ? `${net()[side].explorer}/tx/${hash}` : null);
export const explorerAddr = (a, side = "hyperevm") =>
  net()[side].explorer ? `${net()[side].explorer}/address/${a}` : `${net().hyperliquidApp}/explorer/address/${a}`;

// ───────── HyperCore actions signed by the browser wallet ─────────

/// Sends spot USDC on HyperCore from the connected wallet's own Hyperliquid account (a user-signed action).
/// This is how a vault's HyperCore account is created ("Activate"): HyperCore keeps 1 USDC as the
/// new-account fee. A HyperEVM deposit through CoreDepositWallet to an address with no HyperCore account
/// yet can be lost, so it is not used for activation.
export async function hlSendUsdc(destination, amount) {
  if (!account) await connect();
  const exchange = hlExchange();
  const [meta, spot] = await Promise.all([hl({ type: "spotMeta" }), hl({ type: "spotClearinghouseState", user: account })]);
  const token = `USDC:${meta.tokens.find((t) => t.name === "USDC").tokenId}`;
  const send = (sourceDex) => exchange.sendAsset({ destination, sourceDex, destinationDex: "spot", token, amount: String(amount) });
  const haveSpot = Number(spot.balances.find((b) => b.coin === "USDC")?.total ?? 0);
  if (haveSpot >= Number(amount)) return send("spot");
  // One signature: straight from the perp balance to the destination's spot balance.
  try {
    return await send("");
  } catch (e) {
    // Fallback, two signatures: perp -> own spot, then spot -> destination.
    await hlEnsureSpot(exchange, Number(amount));
    return send("spot");
  }
}

const hlExchange = () =>
  new ExchangeClient({
    transport: new HttpTransport({ isTestnet: networkName === "testnet" }),
    wallet: createWalletClient({ account, transport: custom(window.ethereum) }),
  });

/// Deposits to Hyperliquid credit the perp account. In the default (non-unified) account mode spot
/// and perp are separate, so the missing part is moved perp -> spot first (one more signature).
async function hlEnsureSpot(exchange, amount) {
  const [spot, perp] = await Promise.all([hl({ type: "spotClearinghouseState", user: account }), hl({ type: "clearinghouseState", user: account })]);
  const have = Number(spot.balances.find((b) => b.coin === "USDC")?.total ?? 0);
  const missing = Math.ceil((amount - have) * 100) / 100;
  if (missing <= 0) return;
  if (Number(perp.withdrawable) < missing) throw new Error(`Not enough USDC on HyperCore: ${have} spot, ${perp.withdrawable} withdrawable in perp, ${amount} needed.`);
  await exchange.usdClassTransfer({ amount: String(missing), toPerp: false });
}

export const USDC_SYSTEM_ADDRESS = "0x2000000000000000000000000000000000000000";

/// HyperCore -> HyperEVM: spot USDC sent to USDC's system address arrives as the ERC-20 at the same address
/// on HyperEVM, usually within a few seconds.
export const hlUsdcToEvm = (amount) => hlSendUsdc(USDC_SYSTEM_ADDRESS, amount);

/// The connected wallet's USDC on each side.
export async function usdcBalances() {
  if (!account) return null;
  const [spot, perp, evmUsdc] = await Promise.all([
    hl({ type: "spotClearinghouseState", user: account }),
    hl({ type: "clearinghouseState", user: account }),
    read(net().usdc, ERC20, "balanceOf", [account]),
  ]);
  return { spot: Number(spot.balances.find((b) => b.coin === "USDC")?.total ?? 0), perp: Number(perp.withdrawable), evm: evmUsdc };
}
