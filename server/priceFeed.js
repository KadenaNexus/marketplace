/**
 * Market-price feed for escrow v11 (revision 4, contracts/p2p-escrow-v11.pact): the dedicated price agent writes the KDA
 * price of every pool currency on chain, so market-price pools can be taken at the market price of that moment.
 *
 * Every FEED_INTERVAL (60 s) for each chain:
 *   - the reference price per currency comes from CoinGecko, never from a DEX pool someone could push: USDT, USDC,
 *     kb-USDT and kb-USDC are the KDA/USD price; kb-ETH and FLUX are KDA/USD divided by ETH/USD or FLUX/USD. A reading
 *     whose CoinGecko quote is more than 5 minutes old is ignored. BRO has no reference price, so it gets no feed
 *     (BRO pools stay fixed-price). The Mercatus price (server/market.js) is only a cross-check: when it disagrees
 *     with the reference by more than DEX_MISMATCH_BPS, that currency is not written;
 *   - the target is the median of the last 5 minutes of readings, so one odd reading does not reach the chain;
 *   - the on-chain price moves toward the target by at most STEP_BPS (the contract refuses more than 10% per update,
 *     at most one update per currency every 30 s, and more than 25% from the hour's anchor). A target outside the
 *     hour's band is not written at all: the chain price then goes stale and market-price takes stop until the
 *     market settles or governance sets the price, instead of trading at a price the feed knows is wrong;
 *   - a currency is written when it moved by CHANGE_BPS or more, or when the on-chain price is older than REFRESH_S
 *     (the contract refuses takes on a price older than 5 minutes), all of one chain's currencies in one transaction
 *     signed by the agent (capabilities coin.GAS and ACCOUNT_AUTH(agent); the agent pays the gas, about 0.00003 KDA).
 * Nothing is sent while the contract has no price feed yet (before the upgrade) or names another agent on that chain.
 *
 * Env: PRICE_FEED_SECRET (dedicated price key; unset = off), PRICE_FEED=off to stop it,
 *      PRICE_FEED_INTERVAL_MS (default 60000).
 */
import { hash as blakeHash } from "@kadena/cryptography-utils";
import { autoReleaseConfig } from "./autoRelease.js";
import { chainConfig } from "./chain.js";
import { CURRENCIES } from "../shared/v11-chains.js";

export const WINDOW_MS = 5 * 60 * 1000;
export const STEP_BPS = 900;          // below the contract's 1000 (10%) per update
export const CHANGE_BPS = 20;         // 0.2%: smaller moves wait for the refresh
export const REFRESH_S = 120;         // well inside the contract's 5-minute freshness
export const MIN_GAP_S = 35;          // the contract allows one update per currency every 30 s
export const STALE_MARKET_MS = 5 * 60 * 1000; // a market price this old is not used (the chain price then goes stale and market-price takes stop)
export const BAND_BPS = 2400;         // inside the contract's 2500 (25%) from the hour's anchor
export const ANCHOR_S = 3600;
export const DEX_MISMATCH_BPS = 500;  // 5%
export const REFERENCE_BPS = 4900;    // inside the contract's 50% from the governance reference
/** Currencies with a feed: every pool currency with a CoinGecko reference (not BRO). */
export const FED = ["USDT", "USDC", "kb-USDT", "kb-USDC", "kb-ETH", "FLUX"];
const COINGECKO = () => process.env.PRICE_FEED_REFERENCE_URL || "https://api.coingecko.com/api/v3/simple/price?ids=kadena,ethereum,zelcash&vs_currencies=usd&include_last_updated_at=true";

/**
 * Reference prices of one KDA per currency from a CoinGecko answer ({ kadena: { usd, last_updated_at }, ethereum,
 * zelcash }); a currency whose quotes are older than STALE_MARKET_MS (or missing) is left out.
 */
export function referencePrices(cg, nowMs = Date.now()) {
  const q = (id) => {
    const v = Number(cg?.[id]?.usd), t = Number(cg?.[id]?.last_updated_at) * 1000;
    return Number.isFinite(v) && v > 0 && Number.isFinite(t) && t <= nowMs + 30000 && nowMs - t <= STALE_MARKET_MS ? v : null;
  };
  const kda = q("kadena"), eth = q("ethereum"), flux = q("zelcash");
  const out = {};
  if (kda) for (const c of ["USDT", "USDC", "kb-USDT", "kb-USDC"]) out[c] = kda;
  if (kda && eth) out["kb-ETH"] = kda / eth;
  if (kda && flux) out.FLUX = kda / flux;
  return out;
}
const STABLE = new Set(["USDT", "USDC"]);

/** Fed currencies per chain (the site's table), priced per KDA. */
export function feedCurrencies() {
  const by = {};
  for (const c of CURRENCIES) if (FED.includes(c.symbol)) (by[c.chain] ||= []).push(c.symbol);
  return by;
}

/** Market price of one KDA in `currency` from server/market.js's shape. */
export const marketValue = (market, currency) => {
  const v = STABLE.has(currency) ? market?.prices?.USD : market?.prices?.[currency];
  return Number.isFinite(v) && v > 0 ? v : null;
};

/** Median of numbers (the middle one, or the mean of the two middle ones). */
export function median(xs) {
  const s = [...xs].sort((a, b) => a - b), n = s.length;
  if (!n) return null;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** A Pact decimal literal with at most 12 places (the contract's limit), or null when it rounds to 0. */
export function pactDecimal(n) {
  const f = Math.floor(n * 1e12) / 1e12;
  if (!(f > 0)) return null;
  const s = f.toFixed(12).replace(/0+$/, "");
  return s.endsWith(".") ? `${s}0` : s;
}

/**
 * The price to write for one currency, or null to leave it: step from the on-chain price toward the target by at most
 * STEP_BPS; write when the move is at least CHANGE_BPS, or the on-chain price is older than REFRESH_S, and never
 * sooner than MIN_GAP_S after the last write.
 */
export function nextPrice(onChain, target, nowMs) {
  if (!(target > 0)) return null;
  if (!onChain) return null; // no price on chain yet: governance sets the first one (contracts/DEPLOY-v11.md)
  const ageS = (nowMs - onChain.atMs) / 1000;
  if (ageS < MIN_GAP_S) return null;
  // the hour's band, as the contract keeps it: a new hour measures from the price on chain
  const roll = !(onChain.anchor > 0) || !Number.isFinite(onChain.anchorAtMs) || (nowMs - onChain.anchorAtMs) / 1000 >= ANCHOR_S;
  const base = roll ? onChain.price : onChain.anchor;
  if (Math.abs(target - base) / base * 10000 > BAND_BPS) return null; // outside the band: let it go stale (see above)
  // the governance reference: a price more than 50% from it is refused by the contract, and since all of a chain's
  // updates share one transaction, one refused currency would hold back the others. Leave it stale instead.
  if (!(onChain.reference > 0) || Math.abs(target - onChain.reference) / onChain.reference * 10000 > REFERENCE_BPS) return null;
  const max = onChain.price * (1 + STEP_BPS / 10000), min = onChain.price * (1 - STEP_BPS / 10000);
  const p = Math.min(max, Math.max(min, target));
  const moved = Math.abs(p - onChain.price) / onChain.price * 10000;
  if (moved < CHANGE_BPS && ageS < REFRESH_S) return null;
  return pactDecimal(moved < CHANGE_BPS ? onChain.price : p);
}

export function createPriceFeed({
  getMarket,
  /** CoinGecko's answer for kadena, ethereum and zelcash (the reference) */
  getReference = null,
  config = autoReleaseConfig({ ...process.env, AUTO_RELEASE_SECRET: process.env.PRICE_FEED_SECRET || "" }),
  fetchFn = (...a) => globalThis.fetch(...a),
  apis = chainConfig().apis,
  contract = chainConfig().contract,
  currencies = feedCurrencies(),
  now = () => Date.now(),
  log = console,
} = {}) {
  const readings = new Map(); // currency -> [{ t, v }]
  const reference = getReference || (async () => {
    const r = await fetchFn(COINGECKO(), { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`CoinGecko HTTP ${r.status}`);
    return r.json();
  });
  const mismatched = new Set();
  const chainUrl = (base, c, path) => `${base.replace(/\/$/, "")}/chainweb/0.0/${config.networkId || "mainnet01"}/chain/${c}/pact/api/v1/${path}`;
  const timed = (url, opts) => fetchFn(url, { ...opts, signal: AbortSignal.timeout(10000) });
  const status = {}; // chain -> { lastSentAt, lastError, prices }

  /** One reading per currency from the reference; the DEX price (market.js) only as a cross-check. */
  function record(ref, market) {
    const t = now();
    mismatched.clear();
    for (const list of Object.values(currencies)) for (const c of list) {
      const arr = (readings.get(c) || []).filter((x) => t - x.t <= WINDOW_MS);
      const v = ref[c];
      const dex = ["kb-ETH", "FLUX", "kb-USDC"].includes(c) ? marketValue(market, c) : null;
      if (v && ["kb-ETH", "FLUX", "kb-USDC"].includes(c) && (!dex || Math.abs(dex - v) / v * 10000 > DEX_MISMATCH_BPS)) mismatched.add(c);
      if (v) arr.push({ t, v });
      readings.set(c, arr);
    }
  }
  const target = (c) => (mismatched.has(c) ? null : median((readings.get(c) || []).map((x) => x.v)));

  /** The chain's agent and its current prices: { agent, prices: { USDT: { price, atMs } } }, or null before the upgrade. */
  async function readChain(c) {
    const list = currencies[c] || [];
    const code = `{"agent": (${contract}.get-price-agent), "prices": [${list.map((cur) => `(try {} (${contract}.get-market-price ${JSON.stringify(cur)}))`).join(" ")}]}`;
    const ct = Math.floor(now() / 1000);
    const cmd = JSON.stringify({ networkId: config.networkId || "mainnet01", payload: { exec: { code, data: {} } }, signers: [], meta: { chainId: String(c), sender: "", gasLimit: 150000, gasPrice: 1e-8, ttl: 600, creationTime: ct }, nonce: `feed-read-${ct}-${Math.random()}` });
    const body = JSON.stringify({ cmd, hash: blakeHash(cmd), sigs: [] });
    let last;
    for (const base of apis) {
      try {
        const r = await timed(`${chainUrl(base, c, "local")}?preflight=false&signatureVerification=false`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        if (d.result?.status !== "success") {
          const msg = String(d.result?.error?.message || "");
          if (/get-market-price|Cannot resolve|not found/i.test(msg)) return null; // no feed in this contract yet
          throw new Error(`Pact error: ${msg.slice(0, 200)}`);
        }
        const prices = {};
        list.forEach((cur, i) => {
          const row = d.result.data.prices[i];
          const p = row?.price == null ? NaN : Number(typeof row.price === "object" ? row.price.decimal ?? row.price.int : row.price);
          const at = row?.at && Date.parse(row.at.timep || row.at.time || row.at);
          const a = row?.anchor == null ? NaN : Number(typeof row.anchor === "object" ? row.anchor.decimal ?? row.anchor.int : row.anchor);
          const aAt = row?.["anchor-at"] && Date.parse(row["anchor-at"].timep || row["anchor-at"].time || row["anchor-at"]);
          const ref = row?.reference == null ? NaN : Number(typeof row.reference === "object" ? row.reference.decimal ?? row.reference.int : row.reference);
          if (p > 0 && Number.isFinite(at)) prices[cur] = { price: p, atMs: at, anchor: a, anchorAtMs: aAt, reference: ref };
        });
        return { agent: String(d.result.data.agent ?? ""), prices };
      } catch (e) { last = e; }
    }
    throw new Error(`Chain ${c} read failed: ${last?.message}`);
  }

  /** One transaction with all of a chain's updates, signed by the agent. */
  function buildTx(c, updates) {
    const ms = now(), creationTime = Math.floor(ms / 1000) - 30;
    const code = updates.map(([cur, p]) => `(${contract}.set-market-price ${JSON.stringify(cur)} ${p})`).join("\n");
    const cmd = JSON.stringify({
      networkId: config.networkId || "mainnet01",
      payload: { exec: { code, data: {} } },
      signers: [{ pubKey: config.publicKey, clist: [{ name: "coin.GAS", args: [] }, { name: `${contract}.ACCOUNT_AUTH`, args: [config.agent] }] }],
      meta: { chainId: String(c), sender: config.agent, gasLimit: 1500 + 1000 * updates.length, gasPrice: 1e-8, ttl: 300, creationTime },
      nonce: `price-feed:${c}:${ms}`,
    });
    const hash = blakeHash(cmd);
    return { hash, body: JSON.stringify({ cmds: [{ hash, sigs: [{ sig: config.sign(hash) }], cmd }] }) };
  }

  async function send(c, tx) {
    let lastErr = "";
    for (const base of apis) {
      try {
        const r = await timed(chainUrl(base, c, "send"), { method: "POST", headers: { "Content-Type": "application/json" }, body: tx.body });
        if (r.ok && (await r.json()).requestKeys?.[0] === tx.hash) return true;
        lastErr = `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`;
      } catch (e) { lastErr = String(e.message || e); }
    }
    throw new Error(lastErr || "no node took the transaction");
  }

  /** One round: read the market, then update each chain that needs it. Returns what was sent per chain. */
  async function round() {
    if (!config.enabled) return { skipped: "no agent key" };
    const [ref, market] = await Promise.all([reference().catch((e) => { log.warn?.("[price-feed] reference:", e.message); return null; }), getMarket ? getMarket().catch(() => null) : null]);
    if (!ref) return { skipped: "reference unavailable" };
    const current = referencePrices(ref, now());
    record(current, market);
    const out = {};
    for (const c of Object.keys(currencies)) {
      try {
        const onChain = await readChain(c);
        if (!onChain) { out[c] = "no price feed in the contract yet"; continue; }
        if (onChain.agent !== config.agent) { out[c] = "the contract names another agent"; continue; }
        const updates = [];
        for (const cur of currencies[c]) {
          const p = nextPrice(onChain.prices[cur], current[cur] ? target(cur) : null, now());
          if (p) updates.push([cur, p]);
        }
        if (!updates.length) { out[c] = mismatched.size ? `held back (DEX and reference disagree: ${[...mismatched].join(", ")})` : "up to date"; continue; }
        const tx = buildTx(c, updates);
        await send(c, tx);
        status[c] = { lastSentAt: new Date(now()).toISOString(), requestKey: tx.hash, submittedPrices: Object.fromEntries(updates), lastError: null };
        out[c] = Object.fromEntries(updates);
      } catch (e) {
        status[c] = { ...(status[c] || {}), lastError: String(e.message || e).slice(0, 200) };
        out[c] = `error: ${status[c].lastError}`;
      }
    }
    return out;
  }

  return { round, status: () => ({ enabled: !!config.enabled, agent: config.agent || "", chains: status, heldBack: [...mismatched] }), _target: target, _record: record };
}

export function startPriceFeed(feed, everyMs = Number(process.env.PRICE_FEED_INTERVAL_MS || 60000)) {
  if (process.env.PRICE_FEED === "off") { console.log("[price-feed] off (PRICE_FEED=off)"); return null; }
  let busy = false, lastLog = "";
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const r = await feed.round();
      const line = JSON.stringify(r);
      // log what was sent and any change of state, not the same "up to date" every minute
      if (line !== lastLog && !/^\{"1":"up to date","2":"up to date"\}$/.test(line)) console.log("[price-feed]", line);
      lastLog = line;
    } catch (e) { console.warn("[price-feed]", e.message); }
    finally { busy = false; }
  };
  setTimeout(tick, 20 * 1000);
  return setInterval(tick, Math.max(30000, everyMs));
}

export function registerPriceFeedRoutes(app, feed) {
  // public: whether the feed runs and when each chain was last updated (no key material)
  app.get("/api/v11/price-feed", (_req, res) => { res.set("Cache-Control", "no-store"); res.json(feed.status()); });
}
