// Units and the order math, as the contracts expect them.
//  - USDC and every USD amount: 6 decimals.
//  - Vault shares: 12 decimals (1 USDC buys 1e6 share units at the first price).
//  - Share price: 1e27 scale; FIRST_PRICE = 1e21 means 1 share = 1 USDC.
//  - Order limitPx and sz: 8 decimals. sz must be whole lots of 10^(8 - szDecimals).
//  - Perp prices: at most 5 significant figures and at most (6 - szDecimals) decimals.
import { formatUnits, parseUnits } from "viem";

export const PRICE_SCALE = 10n ** 27n;
export const FIRST_PRICE = 10n ** 21n;
export const VIRTUAL_SHARES = 10n ** 6n;

export const usd = (v, d = 2) => Number(formatUnits(BigInt(v), 6)).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
export const shares = (v) => Number(formatUnits(BigInt(v), 12)).toLocaleString(undefined, { maximumFractionDigits: 4 });
export const sharePrice = (p) => (Number(BigInt(p)) / 1e21).toFixed(6);
export const pct = (bps) => `${(Number(bps) / 100).toFixed(2).replace(/\.00$/, "")}%`;
export const lev = (bps) => `${(Number(bps) / 10000).toFixed(2).replace(/\.00$/, "")}x`;
export const toUsdc = (s) => parseUnits(String(s || "0"), 6);
export const toShares = (s) => parseUnits(String(s || "0"), 12);
export const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
export const valueOf = (sh, price) => (BigInt(sh) * BigInt(price)) / PRICE_SCALE;
export const sharesFor = (assets, price) => (BigInt(assets) * PRICE_SCALE) / BigInt(price);

/// Lowest exit fee allowed for a leverage ceiling: 1% per 1x, between 1% and 5% (VaultConfig.minExitFeeBps).
export const minExitFeeBps = (maxLeverageBps) => Math.min(Math.max(Math.ceil(maxLeverageBps / 100), 100), 500);

/// A perp price HyperCore accepts, rounded toward the oracle so it stays inside the vault's band.
export function roundPx(px, szDecimals, roundUp) {
  const maxDecimals = 6 - szDecimals;
  const digits = Math.floor(Math.log10(Math.abs(px))) + 1;
  const decimals = Math.max(0, Math.min(maxDecimals, 5 - digits));
  const f = 10 ** decimals;
  return (roundUp ? Math.ceil(px * f) : Math.floor(px * f)) / f;
}

/// Builds an IOC order for the vault: worth about `usdValue` at the oracle, limit `edge` of the band away from it.
/// `edge` is a fraction of the band (0.9 = 90% of the way to the band's edge) so a small oracle move between
/// building and sending does not push the price outside.
export function buildOrder({ perp, szDecimals, oraclePx, isBuy, usdValue, bandBps, reduceOnly, edge = 0.9 }) {
  const lotsPerCoin = 10 ** szDecimals;
  const lots = Math.floor((usdValue / oraclePx) * lotsPerCoin);
  if (lots <= 0) throw new Error("Size is under one lot.");
  const move = (bandBps / 10000) * edge;
  const raw = oraclePx * (isBuy ? 1 + move : 1 - move);
  const limit = roundPx(raw, szDecimals, !isBuy);
  return {
    perp,
    isBuy,
    reduceOnly: !!reduceOnly,
    limitPx: BigInt(Math.round(limit * 1e8)),
    sz: BigInt(lots) * 10n ** BigInt(8 - szDecimals),
    display: { coins: lots / lotsPerCoin, limit, notional: (lots / lotsPerCoin) * oraclePx },
  };
}

export const PHASES = ["Unset", "Created", "Open", "Reduce-only", "Unwinding", "Closed"];
