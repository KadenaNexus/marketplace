import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useWallet } from "@/hooks/useWallet";
import { useRefreshV11, useV11Config } from "@/hooks/useV11";
import { buildUpdatePoolTx, readPool } from "@/lib/v11";
import { sendV11 } from "@/lib/v11ui";
import { keepPoolPrice, type PoolListing } from "@/lib/poolsApi";
import { authProof } from "@/lib/session";
import { DEFAULT_EXPIRY_DAYS } from "@/lib/markets";
import { formatFiat } from "@/lib/utils";
import { AlertTriangle, CalendarClock, Loader2 } from "lucide-react";
import { toast } from "sonner";

const DAY = 86400000;
/** The pool expires within a day (or already has): time to renew. */
export const expiresSoon = (p: { expiresAt?: string }, now = Date.now()) => !!p.expiresAt && Date.parse(p.expiresAt) - now < DAY;

/**
 * The creator's price warning on their own pool card (server/priceGuard.js): how far the price is against them,
 * "Update price" (opens Manage) and, while the pool is paused, "Keep this price".
 */
export function PriceGuardNote({ pool: p, onManage }: { pool: PoolListing; onManage?: (p: PoolListing) => void }) {
  const { account } = useWallet();
  const refresh = useRefreshV11();
  const [busy, setBusy] = useState(false);
  // the market list is cached for a few seconds: show the confirmation at once instead of waiting for it
  const [keptPrice, setKeptPrice] = useState<number | null>(null);
  const g = p.priceGuard && keptPrice === p.price ? { ...p.priceGuard, hidden: false, kept: true } : p.priceGuard;
  if (!g) return null;
  const dir = p.side === "BUY" ? "above" : "below";
  const keep = async () => {
    if (!account) return toast.error("Connect your wallet");
    setBusy(true);
    try {
      const signedCmd = await authProof(account.account, account.publicKey);
      await keepPoolPrice(p.poolId, { wallet: account.account, publicKey: account.publicKey, signedCmd });
      setKeptPrice(p.price);
      toast.success("Price kept", { description: "Your offer shows in the market again for 24 hours, or until the price changes." });
      refresh();
    } catch (e) {
      toast.error("Could not confirm the price", { description: e instanceof Error ? e.message : undefined });
    } finally { setBusy(false); }
  };
  return (
    <div className="mt-2 space-y-2 rounded-lg border border-amber-500/50 bg-amber-500/10 p-2.5 text-sm" role="note">
      <p>
        <AlertTriangle className="mr-1 inline h-4 w-4 text-amber-600" aria-hidden="true" />
        {g.hidden ? <b>Paused: </b> : null}
        Your price is <b>{g.pct}% {dir} the market</b> ({formatFiat(g.market, p.currency)} {p.currency}), so {p.side === "BUY" ? "sellers" : "buyers"} gain at your expense.
        {g.hidden ? " It is not shown in the market until you update the price or keep it." : g.kept ? " You chose to keep it; it shows in the market for 24 hours." : ""}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" className="h-10" onClick={() => onManage?.(p)}>Update price</Button>
        {g.hidden && (
          <Button size="sm" variant="outline" className="h-10" disabled={busy} onClick={keep}>
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}Keep this price
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * One tap to keep a pool takeable for another day: the same limits, price, window and agent, with a new expiry.
 * Not offered while the price is flagged (renewing an off-market price would only extend the risk).
 */
export function RenewPoolButton({ pool: p }: { pool: PoolListing }) {
  const { account } = useWallet();
  const refresh = useRefreshV11();
  const { data: cfg, isPlaceholderData: cfgLoading } = useV11Config();
  const [busy, setBusy] = useState(false);
  if (p.priceGuard || p.state !== "OPEN") return null;
  const renew = async () => {
    if (!account) return toast.error("Connect your wallet");
    setBusy(true);
    try {
      // the pool as it is on the chain now, not the cached listing, so a just-saved edit is not written back over
      const live = await readPool(p.poolId);
      if (!live || live.state !== "OPEN") throw new Error("This pool is no longer open");
      // the contract accepts only the current release agent or none (same rule as Manage → Edit)
      const agent = cfgLoading || live.agent === (cfg?.agent ?? "") ? live.agent : "";
      const expiresAt = new Date(Date.now() + DEFAULT_EXPIRY_DAYS * DAY).toISOString();
      await sendV11("Renewing your pool", () => buildUpdatePoolTx(p.poolId, account.account, account.publicKey, { min: live.min, max: live.max, price: live.fixedPrice ?? live.price, payWindow: live.payWindow, expiresAt, agent }));
      toast.success("Renewed for 1 day");
      refresh();
    } catch (e) {
      toast.error("Renew failed", { description: e instanceof Error ? e.message : undefined });
    } finally { setBusy(false); }
  };
  return (
    <Button size="sm" variant="outline" className="h-10 gap-1" disabled={busy} onClick={renew}>
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CalendarClock className="h-4 w-4" />}Renew 1 day
    </Button>
  );
}
