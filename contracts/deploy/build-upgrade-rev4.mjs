#!/usr/bin/env node
/**
 * Builds contracts/deploy/upgrade-v11-rev4.pact: the market-price upgrade of free.p2p-escrow-v11, with the first market
 * prices filled in from CoinGecko, the same reference the price feed uses (server/priceFeed.js referencePrices: KDA/USD
 * for USDT, USDC, kb-USDT, kb-USDC; via ETH/USD and FLUX/USD for kb-ETH and FLUX; BRO has no feed).
 *
 *   node contracts/deploy/build-upgrade-rev4.mjs
 *
 * The prices are only the starting point: the release agent keeps them current from the first minute after the
 * upgrade (at most 10% per update, every 30 s or more), so a file a few hours old is fine. Build it again if it is
 * more than a day old.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { referencePrices } from "../../server/priceFeed.js";

const here = dirname(fileURLToPath(import.meta.url));
const api = "https://api.coingecko.com/api/v3/simple/price?ids=kadena,ethereum,zelcash&vs_currencies=usd&include_last_updated_at=true";
// the release agent (config "agent" on chain 1 since 2026-10-22); chain 2 gets the same one so it can feed prices there
const AGENT = "k:0e9b8dc7443dfd5c83507ff4b2aad3df4ef3b32e7c0cb269ae9dae00b77f28b3";
const CHAIN1 = ["USDT", "USDC", "FLUX"];
const CHAIN2 = ["kb-USDC", "kb-ETH", "kb-USDT"];

const cg = await (await fetch(api, { signal: AbortSignal.timeout(15000) })).json();
const ref = referencePrices(cg);
const priceOf = (cur) => ref[cur];
const asOf = new Date(Number(cg?.kadena?.last_updated_at) * 1000).toISOString();
/** A Pact decimal with at most 12 places (the contract's limit), never 0. */
const pactDec = (n, cur) => {
  if (!(Number.isFinite(n) && n > 0)) throw new Error(`No price for ${cur} from ${api}`);
  const s = (Math.floor(n * 1e12) / 1e12).toFixed(12).replace(/0+$/, "").replace(/\.$/, ".0");
  if (Number(s) <= 0) throw new Error(`${cur} price rounds to zero`);
  return s;
};
const seed = (list) => list.map((c) => `    (free.p2p-escrow-v11.set-market-price-gov "${c}" ${pactDec(priceOf(c), c)})`).join("\n");

const src = readFileSync(join(here, "..", "p2p-escrow-v11.pact"), "utf8");
const header = `;; UPGRADE of free.p2p-escrow-v11 on mainnet01 chains 1 and 2 (revision 4: market-price pools). Same module name, same
;; keyset, same tables plus two new ones (market-prices, pricing). Upgrades over revision 3 (module hash
;; pIbMOO3bUcA-XA0xMpSw0jc0j9x6JrCmQPdJMw49FYg). Open pools and trades are unchanged; pools stay fixed-price until
;; their creator chooses market price.
;; New: market-price pools (set-pricing), the agent's price feed (set-market-price), governance prices
;; (set-market-price-gov), the creator's worst price and the taker's "worst-price" (transaction data).
;; Deploy like revision 3: keyset "gov-keyset" in the data (both governance keys, keys-all), both keys signing
;; unrestricted, gas limit 100000. The same file deploys on chain 1 and chain 2.
;; First market prices below: CoinGecko, ${asOf} (BRO has no reference price, so BRO pools stay fixed-price).
`;
const tail = `
(create-table free.p2p-escrow-v11.market-prices)
(create-table free.p2p-escrow-v11.pricing)

;; First market prices for this chain's currencies; the agent keeps them current from here.
;; Chain 2 gets the platform's agent too (until now it had none: its pools are instant swaps, which no agent
;; releases), so the same account can feed chain 2's prices.
(let ((chain (at "chain-id" (chain-data))))
  (enforce (contains chain ["1" "2"]) "This upgrade is for chains 1 and 2 only")
  (if (= chain "1")
    [
${seed(CHAIN1)} ]
    [ (free.p2p-escrow-v11.set-agent "${AGENT}")
${seed(CHAIN2)} ]))
`;
const out = join(here, "upgrade-v11-rev4.pact");
writeFileSync(out, header + src + tail);
console.log(`wrote ${out}`);
for (const c of [...CHAIN1, ...CHAIN2]) console.log(`  ${c.padEnd(8)} ${pactDec(priceOf(c), c)} per KDA`);
