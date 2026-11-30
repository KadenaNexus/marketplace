/**
 * Market-price feed (server/priceFeed.js): the step and refresh rules, and one round against a fake chain node.
 *   node --test server/priceFeed.test.js
 * No database, no network: the chain node and the market are injected.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPriceFeed, median, nextPrice, pactDecimal } from "./priceFeed.js";

const T0 = Date.parse("2026-12-01T10:00:00Z");

test("median and Pact decimals", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
  assert.equal(pactDecimal(0.00522514), "0.00522514");
  assert.equal(pactDecimal(2), "2.0");
  assert.equal(pactDecimal(0.0000000000001), null, "rounds to zero at 12 places");
  assert.equal(pactDecimal(0.000002278576359), "0.000002278576");
});

test("each write steps at most 9% toward the target, waits for a real move or the refresh", () => {
  const on = { price: 0.005, atMs: T0 };
  assert.equal(nextPrice(on, 0.006, T0 + 20000), null, "too soon after the last write");
  assert.equal(nextPrice(on, 0.006, T0 + 60000), "0.00545", "a 20% move is cut to 9%");
  assert.equal(nextPrice(on, 0.00505, T0 + 60000), "0.00505", "a 1% move is written");
  assert.equal(nextPrice(on, 0.005005, T0 + 60000), null, "0.1% waits");
  assert.equal(nextPrice(on, 0.005005, T0 + 130000), "0.005", "but the price is refreshed before it goes stale");
  assert.equal(nextPrice(null, 0.005, T0), null, "no first price from the feed (governance sets it)");
  assert.equal(nextPrice(on, null, T0 + 60000), null, "no market reading, nothing written");
});

/** A fake chain node: /local answers the agent and prices per chain, /send records the transaction. */
function fakeNode(chains) {
  const sent = [];
  const fetchFn = async (url, opts) => {
    const c = url.match(/\/chain\/(\d+)\//)[1];
    if (url.includes("/local")) {
      const ch = chains[c];
      if (!ch) return { ok: true, json: async () => ({ result: { status: "failure", error: { message: "Cannot resolve free.p2p-escrow-v11.get-market-price" } } }) };
      return { ok: true, json: async () => ({ result: { status: "success", data: { agent: ch.agent, prices: ch.list.map((cur) => ch.prices[cur] ? { price: ch.prices[cur].price, at: { timep: new Date(ch.prices[cur].atMs).toISOString() } } : {}) } } }) };
    }
    sent.push({ chain: c, body: JSON.parse(opts.body) });
    return { ok: true, text: async () => "{}" };
  };
  return { fetchFn, sent };
}

test("a round signs one transaction per chain with only the prices that need writing", async () => {
  const agent = "k:" + "e".repeat(64);
  const config = { enabled: true, agent, publicKey: "e".repeat(64), sign: () => "sig", networkId: "mainnet01" };
  const chains = {
    "1": { agent, list: ["USDT", "BRO"], prices: { USDT: { price: 0.005, atMs: T0 - 60000 }, BRO: { price: 0.0000023, atMs: T0 - 60000 } } },
    "2": { agent: "", list: ["kb-USDC"], prices: {} },
  };
  const { fetchFn, sent } = fakeNode(chains);
  let t = T0;
  const market = { prices: { USD: 0.0052, BRO: 0.0000023 }, updatedAt: new Date(T0).toISOString() };
  const feed = createPriceFeed({ getMarket: async () => market, config, fetchFn, apis: ["https://node"], contract: "free.p2p-escrow-v11",
    currencies: { "1": ["USDT", "BRO"], "2": ["kb-USDC"] }, now: () => t, log: { warn() {} } });
  const r = await feed.round();
  assert.deepEqual(r["1"], { USDT: "0.0052" }, "BRO did not move: left alone");
  assert.equal(r["2"], "the contract names another agent");
  assert.equal(sent.length, 1);
  const cmd = JSON.parse(sent[0].body.cmds[0].cmd);
  assert.equal(cmd.payload.exec.code, '(free.p2p-escrow-v11.set-market-price "USDT" 0.0052)');
  assert.equal(cmd.meta.sender, agent);
  assert.deepEqual(cmd.signers[0].clist, [{ name: "coin.GAS", args: [] }, { name: "free.p2p-escrow-v11.ACCOUNT_AUTH", args: [agent] }]);
  assert.equal(cmd.meta.chainId, "1");

  // a source that stopped updating (market module keeps its last price): no new readings, so nothing new is pushed
  t = T0 + 11 * 60 * 1000;
  chains["1"].prices.USDT = { price: 0.0052, atMs: T0 };
  const stale = createPriceFeed({ getMarket: async () => market, config, fetchFn, apis: ["https://node"], contract: "free.p2p-escrow-v11",
    currencies: { "1": ["USDT"] }, now: () => t });
  assert.deepEqual(await stale.round(), { "1": "up to date" });
});

test("before the upgrade, and without an agent key, nothing is sent", async () => {
  const { fetchFn, sent } = fakeNode({});
  const config = { enabled: true, agent: "k:" + "e".repeat(64), publicKey: "e".repeat(64), sign: () => "sig" };
  const feed = createPriceFeed({ getMarket: async () => ({ prices: { USD: 0.005 }, updatedAt: new Date().toISOString() }), config, fetchFn, apis: ["https://node"], currencies: { "1": ["USDT"] } });
  assert.deepEqual(await feed.round(), { "1": "no price feed in the contract yet" });
  const off = createPriceFeed({ getMarket: async () => null, config: { enabled: false }, fetchFn, apis: ["https://node"] });
  assert.deepEqual(await off.round(), { skipped: "no agent key" });
  assert.equal(sent.length, 0);
});
