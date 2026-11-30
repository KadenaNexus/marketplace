/**
 * Price guard for v11 pools: a pool keeps the exact price it was posted at, so when the market moves a forgotten
 * pool can become a gift to whoever takes it (a BUY pool paying far above market, or a SELL pool selling far below).
 * Nothing here changes the chain (only the creator can edit a pool); the Marketplace protects the creator by:
 *
 *   - telling the creator (bell, push and email) once the price is WARN_PCT or more against them, and again each time
 *     it gets clearly worse (5%, 10%, 20%, 40%, 80%, 160%) or after they change the price;
 *   - leaving the pool out of the public market list once it is HIDE_PCT or more against them, until they update the
 *     price or confirm they mean it ("Keep this price", valid for KEEP_HOURS while the price stays the same).
 *
 * Only the direction that costs the creator counts: a pool priced in the taker's disfavor is just not taken.
 * Giveaways (price 0) are left alone. USDT/USDC pools are compared with the USD price, Kadena-token pools with the
 * token's own KDA price on Mercatus (server/market.js). Without a market price nothing is flagged or hidden.
 *
 *   POST /api/pools/:poolId/price-ok   { wallet, publicKey, signedCmd }   the creator keeps the current price
 */
import { notify, tradeCode } from "./notifications.js";

const num = (k, d) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? n : d; };
export const WARN_PCT = () => num("PRICE_WARN_PCT", 5);
export const HIDE_PCT = () => num("PRICE_HIDE_PCT", 10);
export const KEEP_HOURS = () => num("PRICE_KEEP_HOURS", 24);
/** A warning is sent again when the gap reaches the next step. */
const STEPS = [5, 10, 20, 40, 80, 160, 320];

const STABLE = new Set(["USDT", "USDC"]);
/** The market price of one KDA in the pool's currency, or null when unknown (giveaways: always null). */
export function marketRef(p, market) {
  if (!market?.prices || !(p.price > 0)) return null;
  const ref = STABLE.has(p.currency) ? market.prices.USD : market.prices[p.currency];
  return Number.isFinite(ref) && ref > 0 ? ref : null;
}

/**
 * How far the pool's price is against its creator, in percent (> 0), or null when it is at or in favor of the
 * creator, or unknown. BUY pool: the creator pays `price` per KDA, so above market costs them. SELL pool: the creator
 * receives `price` per KDA, so below market costs them.
 */
export function againstCreatorPct(p, market) {
  const ref = marketRef(p, market);
  if (!ref) return null;
  const pct = p.side === "BUY" ? ((p.price - ref) / ref) * 100 : p.side === "SELL" ? ((ref - p.price) / ref) * 100 : 0;
  return pct > 0 ? pct : null;
}

/** A confirmation still counts: same price, within KEEP_HOURS. */
export function ackValid(p, ack, now = Date.now()) {
  if (!ack) return false;
  const at = new Date(ack.acked_at ?? ack.ackedAt).getTime();
  return Number(ack.price) === Number(p.price) && Number.isFinite(at) && now - at < KEEP_HOURS() * 3600000;
}

/**
 * What the site shows for a pool: null when the price is fine (or unknown), else
 * { pct, market, hidden, kept } — pct against the creator, rounded to 0.1; hidden = left out of the market list;
 * kept = the creator confirmed this price.
 */
export function priceGuardFor(p, market, ack, now = Date.now()) {
  const pct = againstCreatorPct(p, market);
  if (pct === null || pct < WARN_PCT()) return null;
  const kept = ackValid(p, ack, now);
  return { pct: Math.round(pct * 10) / 10, market: marketRef(p, market), hidden: pct >= HIDE_PCT() && !kept, kept };
}

/** Confirmations for these pools, by pool id. */
export async function loadAcks(db, ids) {
  if (!ids.length) return new Map();
  const r = await db.query("SELECT pool_id, price, acked_at FROM pool_price_acks WHERE pool_id = ANY($1)", [ids]).catch(() => ({ rows: [] }));
  return new Map(r.rows.map((x) => [x.pool_id, x]));
}

/** Add `priceGuard` to listed pools (null when the price is fine or the market price is unknown). */
export async function withPriceGuard(db, pools, getMarket, now = Date.now()) {
  let market = null;
  try { market = getMarket ? await getMarket() : null; } catch { market = null; }
  if (!market) return pools.map((p) => ({ ...p, priceGuard: null }));
  const acks = await loadAcks(db, pools.map((p) => p.poolId));
  return pools.map((p) => ({ ...p, priceGuard: p.state === "OPEN" ? priceGuardFor(p, market, acks.get(p.poolId), now) : null }));
}

const fmtPrice = (n) => Number(n).toLocaleString("en-US", { maximumSignificantDigits: 4 });

/** The notification for a pool whose price went against its creator. */
export function driftNotice(p, pct, ref, hidden) {
  const code = tradeCode(p.poolId), step = [...STEPS].reverse().find((s) => pct >= s) ?? STEPS[0];
  const pr = Number(p.price).toPrecision(8).replace(/\.?0+$/, "");
  const what = p.side === "BUY"
    ? `pays ${fmtPrice(p.price)} ${p.currency} per KDA while the market is ${fmtPrice(ref)}: ${Math.round(pct)}% more than the market, so whoever sells to it gains at your expense.`
    : `sells at ${fmtPrice(p.price)} ${p.currency} per KDA while the market is ${fmtPrice(ref)}: ${Math.round(pct)}% below the market, so whoever buys from it gains at your expense.`;
  return {
    wallet: p.creator, offer_id: p.poolId, kind: `price-drift-${pr}-${step}`.slice(0, 64), urgent: hidden,
    title: hidden ? "Your offer is paused: price far from market" : "Your offer's price is off the market",
    body: `${code ? `#${code} ` : ""}${what} ${hidden ? "It is no longer shown in the market. " : ""}Open My trades, then Manage, to update the price or close the offer${hidden ? ", or tap Keep this price if you mean it" : ""}.`,
    data: { poolId: p.poolId, pct: Math.round(pct * 10) / 10, market: ref, price: p.price, hidden },
  };
}

/**
 * One round: warn the creators of open, takeable pools whose price is WARN_PCT or more against them. Each pool is
 * warned once per price and step (the notification kind carries both), so a quiet market sends nothing new.
 */
export async function priceGuardRound(db, { pools, getMarket, now = Date.now(), notifyFn = notify }) {
  const market = getMarket ? await getMarket().catch(() => null) : null;
  if (!market) return { warned: [], skipped: "no market price" };
  const open = pools.filter((p) => p.state === "OPEN" && p.available > 0 && p.available >= p.min
    && !(p.expiresAt && Date.parse(p.expiresAt) <= now));
  const acks = await loadAcks(db, open.map((p) => p.poolId));
  const warned = [];
  for (const p of open) {
    const g = priceGuardFor(p, market, acks.get(p.poolId), now);
    if (!g || g.kept) continue;
    const r = await notifyFn(db, driftNotice(p, g.pct, g.market, g.hidden), { now }).catch((e) => { console.warn("[price-guard] notify:", e.message); return null; });
    if (r?.created) warned.push(p.poolId);
  }
  return { warned };
}

export function startPriceGuardWatcher(getPool, { fetchPools, getMarket, everyMs = 5 * 60 * 1000 }) {
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const r = await priceGuardRound(getPool(), { pools: await fetchPools(), getMarket });
      if (r.warned.length) console.log("[price-guard] warned:", r.warned.length);
    } catch (e) { console.warn("[price-guard]", e.message); }
    finally { busy = false; }
  };
  setTimeout(tick, 90 * 1000);
  return setInterval(tick, everyMs);
}

/** POST /api/pools/:poolId/price-ok: the creator keeps the current price (shown in the market again for KEEP_HOURS). */
export function registerPriceGuardRoutes(app, { getPool, requireAuth, sendAuthError, readPoolFn, parseRef }) {
  app.post("/api/pools/:poolId/price-ok", async (req, res) => {
    const a = requireAuth(req, "body");
    if (!a.ok) return sendAuthError(res, a);
    if (req.body?.wallet !== a.wallet) return res.status(400).json({ error: "Wallet must match authenticated wallet" });
    const id = req.params.poolId;
    const { id: bare } = parseRef(typeof id === "string" ? id : "");
    if (!bare || bare.length > 128) return res.status(400).json({ error: "Bad pool id" });
    let p;
    try { p = await readPoolFn(id); } catch { return res.status(503).json({ error: "Could not read the chain right now" }); }
    if (!p) return res.status(404).json({ error: "Pool not found" });
    if (p.creator !== a.wallet) return res.status(403).json({ error: "Only the creator of this pool can confirm its price" });
    if (p.state !== "OPEN") return res.status(400).json({ error: "This pool is closed" });
    await getPool().query(
      `INSERT INTO pool_price_acks (pool_id, price, acked_at) VALUES ($1, $2, now())
       ON CONFLICT (pool_id) DO UPDATE SET price = EXCLUDED.price, acked_at = now()`, [id, p.price]);
    return res.json({ ok: true, poolId: id, price: p.price, keepHours: KEEP_HOURS() });
  });
}
