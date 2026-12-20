// Writes web/src/generated.json: network config, deployed addresses for both networks, and the ABIs the
// website uses. Run after compiling and after every deployment.
const fs = require("fs");
const path = require("path");
const NETWORKS = require("../config/networks.json");
const { readDeployments } = require("./lib/guard");

const art = (dir, name) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "contracts", dir, `${name}.sol`, `${name}.json`), "utf8")).abi;

/// Every custom error in every compiled contract and library, so the site can name any refusal,
/// including those raised from libraries (RiskLib, VaultConfig, …) that are not in a contract's own ABI.
function allErrors() {
  const seen = new Map();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".json") && !e.name.endsWith(".dbg.json")) {
        for (const x of JSON.parse(fs.readFileSync(p, "utf8")).abi || []) {
          if (x.type === "error") seen.set(`${x.name}(${x.inputs.map((i) => i.type).join(",")})`, x);
        }
      }
    }
  };
  walk(path.join(__dirname, "..", "artifacts", "contracts"));
  return [...seen.values()];
}

const out = {
  networks: NETWORKS,
  deployments: { testnet: readDeployments("testnet"), mainnet: readDeployments("mainnet") },
  abi: {
    vault: art("vault", "TradingVault"),
    factory: art("factory", "VaultFactory"),
    router: art("fees", "FeeRouter"),
    sender: art("buyback", "BuybackSender"),
    burner: art("buyback", "BuybackBurner"),
    token: art("token", "TalonToken"),
    errors: allErrors(),
  },
};
const file = path.join(__dirname, "..", "web", "src", "generated.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(out));
console.log("Wrote", path.relative(process.cwd(), file));
