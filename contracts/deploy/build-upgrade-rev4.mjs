#!/usr/bin/env node
/**
 * Builds the revision 4 migration. Governance seeds fresh prices after deployment.
 * Run: node contracts/deploy/build-upgrade-rev4.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "..", "p2p-escrow-v11.pact"), "utf8");
const header = `;; UPGRADE of free.p2p-escrow-v11 on mainnet01 chains 1 and 2 (revision 4: market-price pools). Same module name, same
;; keyset, same tables plus three new ones (market-prices, pricing, price-authority). Upgrades over revision 3 (module hash
;; pIbMOO3bUcA-XA0xMpSw0jc0j9x6JrCmQPdJMw49FYg). Open pools and trades are unchanged; pools stay fixed-price until
;; their creator chooses market price.
;; New: market-price pools (set-pricing), the agent's price feed (set-market-price), governance prices
;; (set-market-price-gov), the creator's worst price and the taker's "worst-price" (transaction data).
;; Deploy like revision 3: keyset "gov-keyset" in the data (both governance keys, keys-all), both keys signing
;; unrestricted, gas limit 100000. The same file deploys on chain 1 and chain 2.
;; No feed is enabled by this migration. Governance configures a dedicated key and seeds verified prices separately.
`;
const tail = `
(create-table free.p2p-escrow-v11.market-prices)
(create-table free.p2p-escrow-v11.pricing)
(create-table free.p2p-escrow-v11.price-authority)
(enforce (contains (at "chain-id" (chain-data)) ["1" "2"]) "This upgrade is for chains 1 and 2 only")
`;
const out = join(here, "upgrade-v11-rev4.pact");
writeFileSync(out, header + src + tail);
console.log(`wrote ${out}`);
