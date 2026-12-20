#!/usr/bin/env bash
# Sets up, or updates, the Talon droplet: the website (Caddy + HTTPS) and the keeper (systemd).
# Run as root on Ubuntu 24.04. Normally started for you by scripts/droplet-upload.ps1; by hand:
#   bash /root/droplet.sh yourdomain.com
# It needs /root/talon.tgz (the project, packed by droplet-upload.ps1, with web/dist built for mainnet).
# Safe to run again: it updates the code and the website and keeps the keeper's key (/opt/talon/.env).
set -euo pipefail

PKG=/root/talon.tgz
APP=/opt/talon
WEB=/var/www/talon
CONF=/etc/talon
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

say()  { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31mxx %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Run as root."
[ -f "$PKG" ] || die "$PKG not found. Upload it first with scripts/droplet-upload.ps1."

# ---- Domain: from the argument, or the one used last time, or ask.
mkdir -p "$CONF"
DOMAIN="${1:-$(cat "$CONF/domain" 2>/dev/null || true)}"
[ -n "$DOMAIN" ] || read -rp "Your domain, without www (e.g. example.com): " DOMAIN
DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN#www.}"; DOMAIN="${DOMAIN%%/*}"
[ -n "$DOMAIN" ] || die "No domain given."
echo "$DOMAIN" > "$CONF/domain"

# ---- Swap: the cheapest droplet has 1 GB RAM, which npm ci and the compiler can run out of.
if [ -z "$(swapon --show)" ]; then
  say "Adding 2 GB of swap"
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

say "Installing system packages"
apt-get update -q
apt-get upgrade -yq
apt-get install -yq caddy ufw rsync curl ca-certificates
if ! node -v 2>/dev/null | grep -qE '^v(2[2-9]|[3-9][0-9])\.'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -yq nodejs
fi
echo "node $(node -v), npm $(npm -v)"

say "Firewall: SSH, HTTP, HTTPS only"
ufw allow OpenSSH >/dev/null && ufw allow 80/tcp >/dev/null && ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null && echo "ufw on"

say "Unpacking the project"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
tar -xzf "$PKG" -C "$TMP"
[ -f "$TMP/web/dist/index.html" ] || die "The package has no web/dist. Build it first (npm run build:mainnet)."
[ -f "$TMP/deployments/mainnet.json" ] || die "The package has no deployments/mainnet.json."
[ ! -e "$TMP/.env" ] || die "The package contains a .env (a private key). Not using it: repack without .env."
mkdir -p "$APP" "$WEB"
rsync -a --delete --exclude /.env --exclude node_modules --exclude /artifacts --exclude /cache "$TMP"/ "$APP"/
rsync -a --delete "$TMP/web/dist/" "$WEB/"
echo "code in $APP, website in $WEB"

say "Website: Caddy for $DOMAIN"
HOSTS="$DOMAIN"
if getent hosts "www.$DOMAIN" >/dev/null; then HOSTS="$DOMAIN, www.$DOMAIN"; fi
cat > /etc/caddy/Caddyfile <<EOF
$HOSTS {
    root * $WEB
    encode gzip
    file_server
}
EOF
systemctl enable caddy >/dev/null 2>&1
systemctl reload caddy 2>/dev/null || systemctl restart caddy
MYIP=$(hostname -I | awk '{print $1}')
DOMIP=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}' || true)
if [ "$DOMIP" = "$MYIP" ]; then
  echo "$DOMAIN points here ($MYIP). Serving: $HOSTS"
else
  warn "$DOMAIN points to '${DOMIP:-nothing}', not this droplet ($MYIP). Add an A record @ -> $MYIP"
  warn "(and www -> $MYIP if you want www), then run this script again. HTTPS starts once DNS is right."
fi

say "Keeper: installing dependencies and compiling (a few minutes)"
cd "$APP"
npm ci --no-audit --no-fund
npx hardhat compile

if [ ! -s "$APP/.env" ]; then
  say "Keeper wallet"
  echo "Paste the private key of the KEEPER wallet: a new wallet with about 0.2 HYPE on HyperEVM."
  echo "Not the deployer wallet. The key is stored only in $APP/.env (readable by root only)."
  read -rsp "Keeper private key (hidden): " KEY; echo
  KEY="${KEY//[[:space:]]/}"; KEY="${KEY#0x}"
  [[ "$KEY" =~ ^[0-9a-fA-F]{64}$ ]] || die "That is not a private key (64 hex characters)."
  ( umask 077; printf 'PRIVATE_KEY=0x%s\nTALON_NETWORK=mainnet\nALLOW_MAINNET=yes\n' "$KEY" > "$APP/.env" )
  unset KEY
fi
chmod 600 "$APP/.env"

KEEPER=$(node --input-type=module -e '
  import "dotenv/config";
  import { privateKeyToAccount } from "viem/accounts";
  const k = process.env.PRIVATE_KEY.trim();
  console.log(privateKeyToAccount(k.startsWith("0x") ? k : "0x" + k).address);')
DEPLOYER=$(node -p 'require("./deployments/mainnet.json").deployer')
if [ "${KEEPER,,}" = "${DEPLOYER,,}" ]; then
  rm -f "$APP/.env"
  die "That is the DEPLOYER's key. It must never be on a server. Removed it; run again with a new keeper wallet."
fi

say "Keeper wallet balances"
node scripts/core.mjs balances || warn "Could not read the balances."

say "Keeper dry run (reports only, sends nothing)"
node scripts/keeper.mjs --dry --once || die "The dry run failed, so the keeper was not started. Fix the error above and run again."

say "Starting the keeper service"
cat > /etc/systemd/system/talon-keeper.service <<EOF
[Unit]
Description=Talon keeper
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$APP
ExecStart=$(command -v node) scripts/keeper.mjs
Restart=always
RestartSec=30

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable talon-keeper >/dev/null 2>&1
systemctl restart talon-keeper
sleep 5
systemctl is-active --quiet talon-keeper || die "The keeper did not stay running. See: journalctl -u talon-keeper -n 50"

say "Done"
echo "Website : https://$DOMAIN"
echo "Keeper  : $KEEPER (running; keep about 0.2 HYPE on it)"
echo "Logs    : journalctl -u talon-keeper -f      (Ctrl+C stops watching, not the keeper)"
echo "Update  : run scripts/droplet-upload.ps1 again on your computer"
