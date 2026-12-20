// Public links set in the root .env (read at build time): the X account and the $TALON contract address.
export const X_URL = (import.meta.env.VITE_X_URL || "").trim() || "https://x.com";
export const TALON_CA = (import.meta.env.VITE_TALON_CA || "").trim(); // empty until launch: the site says "soon"

/// Points every <a data-x> at the X account.
export function applyLinks(root = document) {
  root.querySelectorAll("a[data-x]").forEach((a) => (a.href = X_URL));
}
