/**
 * Price guard (server/priceGuard.js): which pools are flagged and hidden, the creator's warnings, "Keep this price",
 * and the priceGuard field on the pool routes. Needs a Postgres with server/schema.sql applied (CI does this).
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:5432/kadena_nexus node --test server/priceGuard.test.js
 * No chain and no CoinGecko: pools and the market price are injected.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import express from "express";
import { againstCreatorPct, priceGuardFor, driftNotice, priceGuardRound, marketRef, stepOf } from "./priceGuard.js";
import { registerPoolRoutes } from "./pools.js";
import { emailable } from "./tradeEmails.js";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/kadena_nexus" });
const ME = "k:" + "a".repeat(64), OTHER = "k:" + "b".repeat(64);
const MARKET = { prices: { USD: 0.0052, BRO: 0.5 }, change24h: {}, updatedAt: "2026-11-30T04:00:00Z", source: "test" };
const P = (o) => ({ poolId: "pgtest-pool-1793026722191-2c01g2", creator: ME, side: "BUY", available: 20000, locked: 0, min: 500, max: 20000, price: 0.009633, currency: "USDT", token: "", payWindow: 1800, agent: "", state: "OPEN", takes: 0, chain: "1", ...o });
const NOW = Date.parse("2026-11-30T04:40:00Z");
const chainPools = new Map();
let server, base;

const clean = async () => {
  await db.query("DELETE FROM pool_price_acks WHERE pool_id LIKE 'pgtest-%'");
  await db.query("DELETE FROM notifications WHERE offer_id LIKE 'pgtest-%'");
};
before(async () => {
  await clean();
  const app = express();
  app.use(express.json());
  const requireAuth = (req, from = "body") => { const w = (from === "query" ? req.query : req.body)?.wallet; return w ? { ok: true, wallet: w } : { ok: false, status: 400, error: "Missing wallet" }; };
  const sendAuthError = (res, a) => res.status(a.status).json({ error: a.error });
  registerPoolRoutes(app, {
    getPool: () => db, requireAuth, sendAuthError, getMarket: async () => MARKET,
    chain: async () => ({ pools: [...chainPools.values()], trades: [], config: { arbiter: OTHER, tRelease: 3600 }, configs: {} }),
    readPoolFn: async (id) => chainPools.get(id) ?? null, readTradeFn: async () => null,
  });
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await clean(); await db.end(); });

test("only the direction that costs the creator counts", () => {
  // last night's pool: buying at 0.009633 with the market at 0.0052 → 85% against the buyer
  assert.equal(Math.round(againstCreatorPct(P(), MARKET)), 85);
  assert.equal(againstCreatorPct(P({ price: 0.004 }), MARKET), null, "a BUY pool below market just isn't taken");
  assert.equal(Math.round(againstCreatorPct(P({ side: "SELL", price: 0.0026 }), MARKET)), 50, "SELL pool at half the market");
  assert.equal(againstCreatorPct(P({ side: "SELL", price: 0.01 }), MARKET), null);
  assert.equal(againstCreatorPct(P({ side: "SELL", price: 0 }), MARKET), null, "giveaways are left alone");
  assert.equal(againstCreatorPct(P(), null), null, "no market price, no flag");
  assert.equal(marketRef(P({ currency: "USDC" }), MARKET), 0.0052, "USDC uses the USD price");
  assert.equal(marketRef(P({ currency: "BRO", token: "bro" }), MARKET), 0.5, "a token pool uses that token's price");
  assert.equal(marketRef(P({ currency: "FLUX", token: "flux" }), MARKET), null, "unknown token price: no flag");
});

test("warn from 5%, hide from 10%, and a kept price shows again for 24 hours while unchanged", () => {
  assert.equal(priceGuardFor(P({ price: 0.0054 }), MARKET), null, "under 5%: nothing");
  const warn = priceGuardFor(P({ price: 0.00552 }), MARKET);
  assert.equal(warn.hidden, false); assert.ok(warn.pct >= 5 && warn.pct < 10);
  const far = priceGuardFor(P(), MARKET, null, NOW);
  assert.equal(far.hidden, true); assert.equal(far.kept, false); assert.equal(far.market, 0.0052);
  const ack = { price: "0.009633", acked_at: new Date(NOW - 3600000).toISOString() };
  assert.deepEqual(priceGuardFor(P(), MARKET, ack, NOW), { ...far, hidden: false, kept: true });
  assert.equal(priceGuardFor(P(), MARKET, { ...ack, acked_at: new Date(NOW - 25 * 3600000).toISOString() }, NOW).hidden, true, "a day later it is paused again");
  assert.equal(priceGuardFor(P({ price: 0.0099 }), MARKET, ack, NOW).hidden, true, "a new price needs a new confirmation");
});

test("the warning names the pool, the gap and what to do; it is emailed", () => {
  const n = driftNotice(P(), 85.2, 0.0052, true);
  assert.equal(n.wallet, ME); assert.equal(n.offer_id, P().poolId); assert.equal(n.urgent, true);
  assert.equal(n.kind, "price-drift-0.009633-80");
  assert.match(n.title, /paused/i);
  assert.match(n.body, /^#2C01G2 pays 0\.009633 USDT per KDA while the market is 0\.0052: 85% more than the market/);
  assert.match(n.body, /Keep this price/);
  assert.match(driftNotice(P({ side: "SELL", price: 0.004 }), 23, 0.0052, false).body, /below the market, so whoever buys from it gains/);
  assert.ok(n.kind.length <= 64);
  assert.ok(emailable(n.kind), "price warnings go by email too");
});

test("one round warns once per price and step, skips fine, expired and confirmed pools", async () => {
  const sent = [];
  const notifyFn = async (_db, n) => { const dup = sent.some((x) => x.offer_id === n.offer_id && x.kind === n.kind); if (!dup) sent.push(n); return { created: !dup }; };
  const pools = [
    P(), // 85% against: warned
    P({ poolId: "pgtest-fine", price: 0.0052 }),
    P({ poolId: "pgtest-expired", expiresAt: new Date(NOW - 1000).toISOString() }),
    P({ poolId: "pgtest-soldout", available: 100 }), // less than the minimum: nothing to take
    P({ poolId: "pgtest-kept", price: 0.008 }),
  ];
  await db.query("INSERT INTO pool_price_acks (pool_id, price, acked_at) VALUES ('pgtest-kept', 0.008, $1)", [new Date(NOW - 60000).toISOString()]);
  const getMarket = async () => MARKET;
  const r1 = await priceGuardRound(db, { pools, getMarket, now: NOW, notifyFn });
  assert.deepEqual(r1.warned, [P().poolId]);
  const r2 = await priceGuardRound(db, { pools, getMarket, now: NOW + 300000, notifyFn });
  assert.deepEqual(r2.warned, [], "same price, same step: nothing new");
  const worse = { ...MARKET, prices: { ...MARKET.prices, USD: 0.0035 } }; // now 175% against → next step (160)
  const r3 = await priceGuardRound(db, { pools, getMarket: async () => worse, now: NOW + 600000, notifyFn });
  // the pool fixed at 0.0052 is now 49% against its buyer too; the confirmed one stays quiet
  assert.deepEqual(r3.warned.sort(), [P().poolId, "pgtest-fine"].sort());
  assert.ok(sent.some((n) => n.kind === "price-drift-0.009633-160"));
  const r4 = await priceGuardRound(db, { pools, getMarket: async () => null, now: NOW, notifyFn });
  assert.equal(r4.skipped, "no market price");
});

test("routes: the market list and My pools carry priceGuard; only the creator can keep a price", async () => {
  chainPools.clear();
  chainPools.set(P().poolId, P());
  chainPools.set("pgtest-ok", P({ poolId: "pgtest-ok", price: 0.0051, creator: OTHER }));
  const list = await (await fetch(`${base}/api/pools`)).json();
  const mine = list.find((p) => p.poolId === P().poolId), ok = list.find((p) => p.poolId === "pgtest-ok");
  assert.equal(mine.priceGuard.hidden, true); assert.equal(ok.priceGuard, null);
  const of = await (await fetch(`${base}/api/pools/of/${ME}`)).json();
  assert.equal(of.find((p) => p.poolId === P().poolId).priceGuard.hidden, true);

  const post = (wallet, id = P().poolId) => fetch(`${base}/api/pools/${id}/price-ok`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ wallet, publicKey: "x", signedCmd: "x" }) });
  assert.equal((await post(OTHER)).status, 403);
  assert.equal((await post(ME, "pgtest-missing")).status, 404);
  const r = await post(ME);
  assert.equal(r.status, 200);
  const after = await (await fetch(`${base}/api/pools`)).json();
  const g = after.find((p) => p.poolId === P().poolId).priceGuard;
  assert.equal(g.hidden, false); assert.equal(g.kept, true);
  // the creator lowers the price on chain: the confirmation no longer applies to a new far-off price
  chainPools.set(P().poolId, P({ price: 0.0095 }));
  const again = await (await fetch(`${base}/api/pools`)).json();
  assert.equal(again.find((p) => p.poolId === P().poolId).priceGuard.hidden, true);
});

test("a kept price covers only the step it was kept at, and a lapsed keep is told again", async () => {
  const at = new Date(NOW - 3600000).toISOString();
  // kept at 12% (step 10): fine at 15%, paused again at 45% (step 40)
  const kept12 = { price: "0.0058", pct: 12, acked_at: at };
  assert.equal(stepOf(12), 10); assert.equal(stepOf(45), 40); assert.equal(stepOf(3), 5);
  const m15 = { ...MARKET, prices: { USD: 0.0058 / 1.15 } }, m45 = { ...MARKET, prices: { USD: 0.0058 / 1.45 } };
  assert.equal(priceGuardFor(P({ price: 0.0058 }), m15, kept12, NOW).hidden, false);
  assert.equal(priceGuardFor(P({ price: 0.0058 }), m45, kept12, NOW).hidden, true);
  // the keep ran out (25 h): same price and step as before, but a new notice because the kind names that keep
  const lapsed = { price: "0.009633", pct: 85, acked_at: new Date(NOW - 25 * 3600000).toISOString() };
  const k = driftNotice(P(), 85, 0.0052, true, lapsed).kind;
  assert.notEqual(k, driftNotice(P(), 85, 0.0052, true).kind);
  assert.match(k, /^price-drift-0\.009633-80-k[0-9a-z]+$/); assert.ok(k.length <= 64);
});

test("keeping a price records the gap at that moment", async () => {
  chainPools.set(P().poolId, P());
  const r = await fetch(`${base}/api/pools/${P().poolId}/price-ok`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ wallet: ME, publicKey: "x", signedCmd: "x" }) });
  assert.equal(r.status, 200);
  const row = (await db.query("SELECT pct FROM pool_price_acks WHERE pool_id = $1", [P().poolId])).rows[0];
  assert.equal(Math.round(row.pct), 85);
});
