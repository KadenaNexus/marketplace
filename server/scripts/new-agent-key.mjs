// Creates an agent key ON THE SERVER and appends it to the given .env file: the release agent (AUTO_RELEASE_SECRET,
// the default) or the price agent (PRICE_FEED_SECRET, escrow revision 4). Prints only the public account (k:…), which
// is what governance names (set-agent / set-price-agent) and what you fund with gas.
// The secret never leaves this machine: don't paste it anywhere.
//   node server/scripts/new-agent-key.mjs /path/to/.env [AUTO_RELEASE_SECRET | PRICE_FEED_SECRET]
import fs from "node:fs";
import { genKeyPair } from "@kadena/cryptography-utils";
const envPath = process.argv[2];
const name = process.argv[3] || "AUTO_RELEASE_SECRET";
if (!envPath || !["AUTO_RELEASE_SECRET", "PRICE_FEED_SECRET"].includes(name)) { console.error("Usage: node server/scripts/new-agent-key.mjs /path/to/.env [AUTO_RELEASE_SECRET | PRICE_FEED_SECRET]"); process.exit(1); }
const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
if (new RegExp(`^${name}=`, "m").test(existing)) { console.error(`${envPath} already has ${name}; not replacing it.`); process.exit(1); }
const { publicKey, secretKey } = genKeyPair();
fs.appendFileSync(envPath, `${existing && !existing.endsWith("\n") ? "\n" : ""}${name}=${secretKey}\n`, { mode: 0o600 });
if (name === "PRICE_FEED_SECRET") {
  console.log(`Price agent account: k:${publicKey}`);
  console.log("Next: send it about 1 KDA on chain 1 and 1 KDA on chain 2 for gas, and give this account to whoever builds the revision 4 upgrade (set-price-agent).");
} else {
  console.log(`Release agent account: k:${publicKey}`);
  console.log("Next: send it about 1 KDA on chain 1 for gas, and ask the governance wallets to run set-agent with this account.");
}
