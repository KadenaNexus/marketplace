#!/usr/bin/env node
/**
 * Builds the revision 4 migration.
 *   node contracts/deploy/build-upgrade-rev4.mjs                 the upgrade only; market pricing stays off until
 *                                                                governance runs set-price-agent and seeds prices
 *   node contracts/deploy/build-upgrade-rev4.mjs k:<price agent>  the upgrade plus, in the same signed transaction,
 *                                                                set-price-agent and fresh CoinGecko prices for this
 *                                                                chain's currencies (one signing per chain)
 * With prices in it, build it again if it is more than a day old (each price is also the 50% reference band).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { referencePrices } from "../../server/priceFeed.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "..", "p2p-escrow-v11.pact"), "utf8");
const priceAgent = process.argv[2] || "";
if (priceAgent && !/^k:[0-9a-f]{64}$/.test(priceAgent)) throw new Error("The price agent must be a k: account (64 hex)");
let seeding = "";
if (priceAgent) {
  const api = "https://api.coingecko.com/api/v3/simple/price?ids=kadena,ethereum,zelcash&vs_currencies=usd&include_last_updated_at=true";
  const cg = await (await fetch(api, { signal: AbortSignal.timeout(15000) })).json();
  const ref = referencePrices(cg);
  const dec = (c) => {
    const n = ref[c];
    if (!(Number.isFinite(n) && n > 0)) throw new Error(`No fresh CoinGecko price for ${c}`);
    const s = (Math.floor(n * 1e12) / 1e12).toFixed(12).replace(/0+$/, "").replace(/\.$/, ".0");
    if (!(Number(s) > 0)) throw new Error(`${c} rounds to zero`);
    return s;
  };
  const seed = (list) => list.map((c) => `      (free.p2p-escrow-v11.set-market-price-gov "${c}" ${dec(c)})`).join("\n");
  seeding = `
;; The dedicated price agent and the first prices (CoinGecko, ${new Date(Number(cg.kadena.last_updated_at) * 1000).toISOString()}).
;; BRO has no outside price, so BRO pools stay fixed-price.
(free.p2p-escrow-v11.set-price-agent "${priceAgent}")
(if (= (at "chain-id" (chain-data)) "1")
    [
${seed(["USDT", "USDC", "FLUX"])} ]
    [
${seed(["kb-USDC", "kb-ETH", "kb-USDT"])} ])
`;
  for (const c of ["USDT", "USDC", "FLUX", "kb-USDC", "kb-ETH", "kb-USDT"]) console.log(`  ${c.padEnd(8)} ${dec(c)} per KDA`);
}
const header = `;; UPGRADE of free.p2p-escrow-v11 on mainnet01 chains 1 and 2 (revision 4: market-price pools). Same module name, same
;; keyset, same tables plus three new ones (market-prices, pricing, price-authority). Upgrades over revision 3 (module hash
;; pIbMOO3bUcA-XA0xMpSw0jc0j9x6JrCmQPdJMw49FYg). Open pools and trades are unchanged; pools stay fixed-price until
;; their creator chooses market price.
;; New: market-price pools (set-pricing), the agent's price feed (set-market-price), governance prices
;; (set-market-price-gov), the creator's worst price and the taker's "worst-price" (transaction data).
;; Deploy like revision 3: keyset "gov-keyset" in the data (both governance keys, keys-all), both keys signing
;; unrestricted, gas limit 100000. The same file deploys on chain 1 and chain 2.
;; ${priceAgent ? `It also names the price agent ${priceAgent} and seeds the first prices (end of file).` : "No feed is enabled by this migration. Governance configures a dedicated key and seeds verified prices separately."}
`;
const tail = `
(create-table free.p2p-escrow-v11.market-prices)
(create-table free.p2p-escrow-v11.pricing)
(create-table free.p2p-escrow-v11.price-authority)
(enforce (contains (at "chain-id" (chain-data)) ["1" "2"]) "This upgrade is for chains 1 and 2 only")
${seeding}`;
const out = join(here, "upgrade-v11-rev4.pact");
writeFileSync(out, header + src + tail);
console.log(`wrote ${out}`);
