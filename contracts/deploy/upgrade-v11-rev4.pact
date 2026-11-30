;; UPGRADE of free.p2p-escrow-v11 on mainnet01 chains 1 and 2 (revision 4: market-price pools). Same module name, same
;; keyset, same tables plus three new ones (market-prices, pricing, price-authority). Upgrades over revision 3 (module hash
;; pIbMOO3bUcA-XA0xMpSw0jc0j9x6JrCmQPdJMw49FYg). Open pools and trades are unchanged; pools stay fixed-price until
;; their creator chooses market price.
;; New: market-price pools (set-pricing), the agent's price feed (set-market-price), governance prices
;; (set-market-price-gov), the creator's worst price and the taker's "worst-price" (transaction data).
;; Deploy like revision 3: keyset "gov-keyset" in the data (both governance keys, keys-all), both keys signing
;; unrestricted, gas limit 100000. The same file deploys on chain 1 and chain 2.
;; No feed is enabled by this migration. Governance configures a dedicated key and seeds verified prices separately.
;; Kadena P2P Marketplace escrow, version 11.
;;
;; What changed from v10
;;   - An offer is a pool with a minimum and maximum per trade. Sellers lock the whole pool when
;;     posting, so a buyer's take creates a trade that is already funded: no accept step, no
;;     deposit step, no T1. Several buyers can trade against one offer at the same time.
;;   - Instant settlement for payments in a Kadena token (kb-USDC, BRO, ...): take-and-settle
;;     swaps token for KDA in one transaction.
;;   - Each offer chooses its payment window; each trade snapshots price, window, fee and agent.
;;   - Buyer cancel, expiry, top-up, withdraw, dispute with a split, agent release, pause, fee
;;     (basis points, capped at 1%, 0 at launch), and events for every step.
;;   - Reputation is kept here; the site combines it with v10 history. No dependency on v10, so
;;     the same code deploys on any chain.
;;
;; Market price (revision 4)
;;   - A pool can follow the market instead of keeping a fixed price: "market price plus or minus a margin". The
;;     price is worked out when a trade starts (take) and saved in the trade, so both sides know the exact amount
;;     for the whole payment window.
;;   - The market price per currency is written on chain by the platform's agent (the same account that releases
;;     auto-release trades), at most once per MIN_UPDATE_S and by at most MAX_JUMP_BPS per update. A take is refused
;;     when the price is older than PRICE_FRESH_S. Governance can set a price directly (first price, recovery).
;;   - The pool's creator can set a worst price (a SELL pool never sells below it, a BUY pool never pays above it),
;;     and the taker can send "worst-price" in the transaction data (never pay more / receive less than that).
;;   - Pools without a pricing row keep their fixed price, exactly as before.
;;
;; Money paths (the only places KDA moves)
;;   create-offer (SELL)  creator        -> offer vault
;;   top-up (SELL)        creator        -> offer vault
;;   withdraw (SELL)      offer vault    -> creator            (only the unsold part)
;;   close-offer (SELL)   offer vault    -> creator            (the unsold part)
;;   take (SELL)          offer vault    -> trade vault        (or straight to the taker for a giveaway)
;;   take (BUY)           taker          -> trade vault
;;   take-and-settle      offer vault    -> buyer (+ fee)      and token buyer -> seller, atomically
;;   release / resolve    trade vault    -> buyer (+ fee) and/or seller
;;   cancel / timeout     trade vault    -> offer vault (if the offer is still open) or seller
;; Every vault is a principal account guarded by a capability only this module can acquire.

(namespace 'free)

(define-keyset "free.p2p-escrow-v11-gov" (read-keyset "gov-keyset"))

(module p2p-escrow-v11 GOVERNANCE

  (defcap GOVERNANCE ()
    (enforce-guard (keyset-ref-guard "free.p2p-escrow-v11-gov")))

  ;; ---------------------------------------------------------------- constants

  (defconst EPOCH:time (time "1970-01-01T00:00:00Z"))
  (defconst FEE_MAX_BPS:integer 100)          ; the fee can never exceed 1%
  (defconst PAY_WINDOW_MIN:integer 900)       ; 15 minutes
  (defconst PAY_WINDOW_MAX:integer 86400)     ; 24 hours
  (defconst MIN_AMOUNT:decimal 0.000001)
  ;; After the payment window the buyer has this long to mark paid or open a dispute before the seller can take
  ;; the KDA back, so a buyer who paid but was late to tap "I paid" is not refunded away by a fast seller.
  (defconst GRACE_S:integer 1800)
  ;; Free takes of one pool per UTC day, so throwaway keys cannot lock a seller's whole pool for free.
  (defconst FREE_PER_POOL:integer 3)
  ;; The station pays a free-take trade's later steps only while they are timely: a dispute after "I paid" up to a
  ;; day past the release window, everything else within the payment window and its grace period.
  (defconst LATE_DISPUTE_S:integer 86400)
  ;; Market price: a take refuses a price older than this; the agent updates a currency at most this often and by at
  ;; most this much per update (a bad data point cannot move a price far; a real move takes several updates).
  (defconst PRICE_FRESH_S:integer 300)
  (defconst MIN_UPDATE_S:integer 30)
  (defconst MAX_JUMP_BPS:integer 1000)        ; 10% per update
  ;; ...and at most this far from the hour's anchor (the price at the start of the current hour of updates), so a
  ;; misused agent key cannot walk a price far by many small steps; a larger move needs governance (or the next hour).
  (defconst MAX_BAND_BPS:integer 2500)        ; 25% per hour
  (defconst ANCHOR_S:integer 3600)
  (defconst MARGIN_MAX_BPS:integer 5000)      ; a market-price pool's margin: -50% to +50%

  ;; --------------------------------------------------------------- capabilities

  ;; Proves the caller controls a k: account. Signers list (ACCOUNT_AUTH "k:...").
  (defcap ACCOUNT_AUTH (account:string)
    (enforce-guard (at "guard" (coin.details account))))

  ;; Vault guards. Only this module's functions can acquire these, so only the code below
  ;; can move KDA out of a vault.
  (defcap OFFER_VAULT (id:string) true)
  (defcap TRADE_VAULT (id:string) true)
  ;; Marks a helper as module-internal: it can only run inside a public function that acquired INTERNAL.
  (defcap INTERNAL () true)
  (defun require-OFFER_VAULT (id:string) (require-capability (OFFER_VAULT id)))
  (defun require-TRADE_VAULT (id:string) (require-capability (TRADE_VAULT id)))
  (defun offer-vault-guard:guard (id:string) (create-user-guard (require-OFFER_VAULT id)))
  (defun trade-vault-guard:guard (id:string) (create-user-guard (require-TRADE_VAULT id)))
  (defun offer-vault:string (id:string) (create-principal (offer-vault-guard id)))
  (defun trade-vault:string (id:string) (create-principal (trade-vault-guard id)))

  ;; Events, for explorers, the site's live feed and agents.
  (defcap OFFER_EVENT (id:string action:string creator:string amount:decimal) @event true)
  (defcap TRADE_EVENT (id:string offer:string state:string seller:string buyer:string amount:decimal) @event true)
  (defcap MARKET_PRICE (currency:string price:decimal) @event true)
  (defcap PRICING_EVENT (id:string mode:string margin-bps:integer limit:decimal) @event true)

  ;; ------------------------------------------------------------------ schemas

  (defschema config-row
    arbiter:string
    t-release:integer          ; seconds the seller has to release after mark-paid
    fee-bps:integer            ; platform fee in basis points, 0 = none
    fee-account:string
    paused:bool
    agent:string)              ; the platform's release agent ("" = none); the only account an offer may name as agent

  (defschema offer
    creator:string
    side:string                ; SELL = creator sells KDA (pool is locked); BUY = creator buys KDA
    available:decimal          ; KDA not yet taken (SELL: sitting in the offer vault)
    locked:decimal             ; KDA in open trades of this offer
    min:decimal
    max:decimal
    price:decimal              ; per KDA, in `currency`; 0 = giveaway (SELL, no token)
    currency:string            ; "USDT", "USDC", "kb-USDC", "BRO", ...
    token:string               ; "" = paid outside Kadena; else the token module name, settled instantly
    pay-window:integer         ; seconds a buyer has to pay and mark paid
    expires-at:time            ; EPOCH = never
    agent:string               ; "" or the platform's release agent (config "agent"), allowed to release this offer's trades
    state:string               ; OPEN | CLOSED
    created-at:time
    takes:integer)

  (defschema trade
    offer:string
    seller:string              ; KDA holder
    buyer:string               ; payer
    amount:decimal             ; KDA
    price:decimal
    currency:string
    token:string
    pay-amount:decimal         ; amount * price, what the buyer owes
    fee:decimal                ; KDA kept by the platform on completion (snapshot)
    pay-window:integer
    agent:string
    state:string               ; FUNDED | PAID | DISPUTED | COMPLETED | SPLIT | REFUNDED | CANCELLED
    funded-at:time
    paid-at:time
    closed-at:time)

  (defschema reputation-row
    totalTrades:integer
    successfulTrades:integer
    disputesCount:integer
    cancelsCount:integer
    volumeKda:decimal)

  ;; Kadena tokens an instant-swap offer may use (module name -> approved), set by governance. An offer naming any
  ;; other module cannot be created, and an existing one cannot be taken once its token is no longer approved.
  (defschema token-row approved:bool)

  ;; Free takes: the gas station account that may pay for a buyer's take (and that trade's later buyer steps), and
  ;; its limits. Key "global". No row, or station "", means no free takes.
  (defschema sponsor-row
    station:string             ; principal account of free.p2p-escrow-v11-gas
    daily:integer              ; free takes per UTC day, all buyers together
    per-buyer:integer          ; free takes per buyer per UTC day
    max-amount:decimal)        ; largest slice a free take may lock (KDA)

  ;; Market price of one KDA per currency ("USDT", "USDC", "BRO", "kb-ETH", ...), in that currency.
  (defschema price-row
    price:decimal
    at:time
    anchor:decimal             ; the price the current hour's updates are measured from
    anchor-at:time
    reference:decimal)

  ;; How a pool is priced. No row = FIXED (the offer's own price).
  (defschema pricing-row
    mode:string                ; FIXED | MARKET
    margin-bps:integer         ; MARKET: market price × (1 + margin), -5000 to 5000
    limit:decimal)             ; MARKET: worst price for the creator (SELL: lowest, BUY: highest); 0 = none

  (defschema count-row count:integer)          ; "day:YYYY-MM-DD" and "buyer:<account>:YYYY-MM-DD"
  (defschema sponsored-trade-row sponsored:bool)

  (deftable config:{config-row})
  (deftable offers:{offer})
  (deftable trades:{trade})
  (deftable reputation:{reputation-row})
  (deftable tokens:{token-row})
  (deftable sponsorship:{sponsor-row})
  (deftable sponsor-counts:{count-row})
  (deftable sponsored-trades:{sponsored-trade-row})
  (deftable market-prices:{price-row})
  (defschema price-authority-row account:string)
  (deftable price-authority:{price-authority-row})
  (deftable pricing:{pricing-row})

  ;; --------------------------------------------------------------- governance

  (defun init-config (arbiter:string fee-account:string)
    (with-capability (GOVERNANCE)
      (enforce (> (length arbiter) 0) "Arbiter required")
      (insert config "global"
        { "arbiter": arbiter, "t-release": 3600, "fee-bps": 0, "fee-account": fee-account, "paused": false, "agent": "" })))

  ;; The release agent: a server account that releases a trade once the payment is seen arriving (USDT/USDC).
  ;; Offers can only name this account (or none), so nobody can name an account of their own: on a BUY offer the
  ;; creator is the payer, and their own "agent" could release the seller's KDA without paying. Revoking or rotating
  ;; it takes effect at once, open trades included: an agent can only release while it is still the platform's agent
  ;; (a trade taken with an older agent is then released by its seller, or through a dispute).
  (defun set-agent (agent:string)
    (with-capability (GOVERNANCE)
      (enforce (or (= (length agent) 0) (and (= (take 2 agent) "k:") (= (length agent) 66))) "Agent must be a k: account or empty")
      (enforce (or (= agent "") (!= agent (get-price-agent))) "Release agent cannot be the price agent")
      (enforce (!= agent (get-arbiter)) "The agent cannot be the arbiter")
      (update config "global" { "agent": agent })))

  ;; The arbiter can be a k: account or a w: multi-signature account (for example two of three keys), which must
  ;; already exist on this chain.
  (defun set-arbiter (arbiter:string)
    (with-capability (GOVERNANCE)
      (enforce (contains (take 2 arbiter) ["k:" "w:"]) "Arbiter must be a k: or w: (multi-signature) account")
      (coin.details arbiter)
      (enforce (!= arbiter (get-price-agent)) "Arbiter cannot be the price agent")
      (enforce (!= arbiter (get-agent)) "The arbiter cannot be the agent")
      (update config "global" { "arbiter": arbiter })))

  (defun set-release-window (seconds:integer)
    (with-capability (GOVERNANCE)
      (enforce (and (>= seconds 900) (<= seconds 86400)) "Release window must be 15 min to 24 h")
      (update config "global" { "t-release": seconds })))

  ;; The fee applies to trades taken after the change; open trades keep their snapshot.
  (defun set-fee (bps:integer account:string)
    (with-capability (GOVERNANCE)
      (enforce (and (>= bps 0) (<= bps FEE_MAX_BPS)) "Fee must be 0 to 100 basis points")
      (enforce (> (length account) 0) "Fee account required")
      (coin.details account) ; must exist on this chain, or every release with a fee would fail
      (update config "global" { "fee-bps": bps, "fee-account": account })))

  ;; Pause stops new offers, top-ups and takes. Releases, refunds, cancels, withdrawals and
  ;; dispute resolution keep working, so nobody's KDA can be stuck by a pause.
  (defun set-paused (paused:bool)
    (with-capability (GOVERNANCE)
      (update config "global" { "paused": paused })))

  ;; Approve (or withdraw approval of) a token module for instant swaps on this chain.
  (defun set-token (module-name:string approved:bool)
    (with-capability (GOVERNANCE)
      (enforce (> (length module-name) 0) "Token module required")
      (write tokens module-name { "approved": approved })))

  ;; Free takes. station "" turns them off. Limits keep the station's cost and any abuse small.
  (defun set-sponsorship (station:string daily:integer per-buyer:integer max-amount:decimal)
    (with-capability (GOVERNANCE)
      (enforce (or (= station "") (> (length station) 2)) "Invalid station account")
      (enforce (and (>= daily 0) (<= daily 10000)) "daily must be 0 to 10000")
      (enforce (and (>= per-buyer 0) (<= per-buyer 100)) "per-buyer must be 0 to 100")
      (enforce (>= max-amount 0.0) "max-amount must not be negative")
      (write sponsorship "global" { "station": station, "daily": daily, "per-buyer": per-buyer, "max-amount": max-amount })))

  ;; ---------------------------------------------------------- market prices

  (defun valid-price-value (price:decimal)
    (enforce (> price 0.0) "Price must be positive")
    (enforce (= price (floor price 12)) "Price has more than 12 decimals"))

  ;; The agent's feed. Several currencies are updated with several calls in one transaction.
  (defun get-price-agent:string ()
    (with-default-read price-authority "global" { "account": "" } { "account" := account } account))

  (defun set-price-agent (account:string)
    (with-capability (GOVERNANCE)
      (enforce (or (= account "") (and (= (take 2 account) "k:") (= (length account) 66))) "Price agent must be a k: account or empty")
      (enforce (or (= account "") (and (!= account (get-agent)) (!= account (get-arbiter)))) "Price agent must be independent")
      (write price-authority "global" { "account": account })))

  (defun set-market-price (currency:string price:decimal)
    (let ((agent (get-price-agent)))
      (enforce (> (length agent) 0) "No price agent")
      (with-capability (ACCOUNT_AUTH agent)
        (valid-price-value price)
        (with-default-read market-prices currency { "price": 0.0, "at": EPOCH, "anchor": 0.0, "anchor-at": EPOCH, "reference": 0.0 }
          { "price" := last, "at" := updated, "anchor" := anchor, "anchor-at" := anchor-at, "reference" := reference }
          (enforce (> last 0.0) (format "No {} price yet: governance sets the first one" [currency]))
          (enforce (>= (diff-time (now) updated) (dec MIN_UPDATE_S)) "Price updated too recently")
          (let* ((jump (/ (* (abs (- price last)) 10000.0) last))
                 (roll (or (<= anchor 0.0) (>= (diff-time (now) anchor-at) (dec ANCHOR_S))))
                 (base (if roll last anchor))
                 (base-at (if roll (now) anchor-at))
                 (band (/ (* (abs (- price base)) 10000.0) base)))
            (enforce (<= (abs (- price reference)) (* reference 0.5)) "Price exceeds governance reference band")
            (enforce (<= jump (dec MAX_JUMP_BPS)) "Price moved more than allowed in one update")
            (enforce (<= band (dec MAX_BAND_BPS)) "Price moved more than allowed in an hour: governance can set it")
            (update market-prices currency { "price": price, "at": (now), "anchor": base, "anchor-at": base-at })))
        (emit-event (MARKET_PRICE currency price))
        price)))

  ;; Governance: the first price of a currency, or a correction. No jump limit.
  (defun set-market-price-gov (currency:string price:decimal)
    (with-capability (GOVERNANCE)
      (enforce (> (length currency) 0) "Currency required")
      (valid-price-value price)
      (write market-prices currency { "price": price, "at": (now), "anchor": price, "anchor-at": (now), "reference": price })
      (emit-event (MARKET_PRICE currency price))
      price))

  (defun get-market-price:object (currency:string)
    (read market-prices currency))

  ;; The market price of one KDA in `currency`, refused when it is not fresh.
  (defun market-price:decimal (currency:string)
    (with-default-read market-prices currency { "price": 0.0, "at": EPOCH } { "price" := p, "at" := updated }
      (enforce (> p 0.0) (format "No market price for {}" [currency]))
      (enforce (<= (diff-time (now) updated) (dec PRICE_FRESH_S)) (format "The {} market price is out of date" [currency]))
      p))

  (defun get-pricing:object (id:string)
    (with-default-read pricing id { "mode": "FIXED", "margin-bps": 0, "limit": 0.0 }
      { "mode" := mode, "margin-bps" := m, "limit" := l }
      { "mode": mode, "margin-bps": m, "limit": l }))

  ;; The price a take of this offer gets now: the fixed price, or market × (1 + margin) within the creator's limit.
  (defun effective-price:decimal (id:string)
    (with-read offers id { "price" := fixed, "currency" := currency, "side" := side }
      (let ((pr (get-pricing id)))
        (if (= (at "mode" pr) "FIXED")
          fixed
          (let* ((m (market-price currency))
                 (p (floor (* m (+ 1.0 (/ (dec (at "margin-bps" pr)) 10000.0))) 12))
                 (limit (at "limit" pr)))
            (enforce (> p 0.0) "Market price rounds to zero")
            (if (> limit 0.0)
              (if (= side "SELL")
                (enforce (>= p limit) "The market price is below this offer's lowest price")
                (enforce (<= p limit) "The market price is above this offer's highest price"))
              true)
            p)))))

  ;; The taker's own limit, optional, from the transaction data: "worst-price". Taking from a SELL offer the taker
  ;; pays, so the price must not be above it; taking from a BUY offer the taker receives, so not below it.
  (defun taker-worst-price:decimal ()
    (if (contains "worst-price" (read-msg))
      (let ((w (read-decimal "worst-price"))) (enforce (> w 0.0) "Worst price must be positive") w)
      0.0))
  (defun check-worst-price (side:string price:decimal)
    (let ((w (taker-worst-price)))
      (if (> w 0.0)
        (if (= side "SELL")
          (enforce (<= price w) "The price is above your limit")
          (enforce (>= price w) "The price is below your limit"))
        true)))

  (defun check-settlement-limit (id:string side:string amount:decimal due:decimal)
    (let* ((pr (get-pricing id))
           (limit (if (= (at "mode" pr) "MARKET") (at "limit" pr) 0.0))
           (worst (taker-worst-price)))
      (enforce (or (= limit 0.0) (if (= side "SELL") (>= due (* amount limit)) (<= due (* amount limit)))) "Rounded payment crosses the creator limit")
      (enforce (or (= worst 0.0) (if (= side "SELL") (<= due (* amount worst)) (>= due (* amount worst)))) "Rounded payment crosses your limit")))

  (defun get-config () (read config "global"))
  (defun get-arbiter:string () (at "arbiter" (read config "global")))
  (defun get-agent:string () (at "agent" (read config "global")))
  (defun valid-agent (agent:string)
    (enforce (or (= (length agent) 0) (= agent (get-agent))) "Agent must be the platform's release agent or none"))
  (defun not-paused () (enforce (not (at "paused" (read config "global"))) "Marketplace is paused"))
  (defun now:time () (at "block-time" (chain-data)))
  (defun token-approved:bool (module-name:string)
    (with-default-read tokens module-name { "approved": false } { "approved" := ok } ok))
  (defun get-sponsorship ()
    (with-default-read sponsorship "global" { "station": "", "daily": 0, "per-buyer": 0, "max-amount": 0.0 }
      { "station" := s, "daily" := d, "per-buyer" := p, "max-amount" := m }
      { "station": s, "daily": d, "per-buyer": p, "max-amount": m }))
  (defun utc-day:string () (format-time "%F" (now)))
  (defun sponsor-count:integer (key:string)
    (with-default-read sponsor-counts key { "count": 0 } { "count" := c } c))
  (defun free-takes-left:object (buyer:string)
    @doc "How many free takes are left today, overall and for this buyer."
    (let ((sp (get-sponsorship)) (day (utc-day)))
      { "station": (at "station" sp), "max-amount": (at "max-amount" sp)
      , "today": (- (at "daily" sp) (sponsor-count (+ "day:" day)))
      , "buyer": (- (at "per-buyer" sp) (sponsor-count (format "buyer:{}:{}" [buyer day]))) }))
  (defun is-sponsored-trade:bool (trade-id:string)
    (with-default-read sponsored-trades trade-id { "sponsored": false } { "sponsored" := s } s))
  ;; Is the gas payer of this transaction the free-take station?
  (defun station-pays:bool ()
    (let ((station (at "station" (get-sponsorship))))
      (and (!= station "") (= (at "sender" (chain-data)) station))))
  ;; A buyer who has no account on this chain yet (new wallet, or KDA only on other chains): the account is created
  ;; from the guard in the transaction data ("taker-guard"), which must match the k: address.
  (defun account-exists:bool (account:string)
    (try false (let ((d (coin.details account))) true)))
  (defun account-guard:guard (account:string)
    (if (account-exists account)
      (at "guard" (coin.details account))
      (let ((g (read-keyset "taker-guard")))
        (enforce (validate-principal g account) "taker-guard does not match the account")
        g)))

  ;; ---------------------------------------------------------------- helpers

  (defun valid-amount (amount:decimal what:string)
    (enforce (>= amount MIN_AMOUNT) (format "{} must be at least {}" [what MIN_AMOUNT]))
    (enforce (= amount (floor amount 12)) (format "{} has more than 12 decimals" [what])))

  (defun valid-account (account:string)
    (enforce (= (take 2 account) "k:") "Only k: accounts are supported")
    (enforce (= (length account) 66) "Invalid k: account"))

  (defun valid-range (min:decimal max:decimal)
    (enforce (>= min MIN_AMOUNT) "Minimum per trade too small")
    (enforce (>= max min) "Maximum must be at least the minimum"))

  (defun valid-window (seconds:integer)
    (enforce (and (>= seconds PAY_WINDOW_MIN) (<= seconds PAY_WINDOW_MAX)) "Payment window must be 15 min to 24 h"))

  (defun fee-for:decimal (amount:decimal)
    (with-read config "global" { "fee-bps" := bps }
      (if (= bps 0) 0.0 (floor (/ (* amount bps) 10000.0) 12))))

  (defun pay-amount-for:decimal (amount:decimal price:decimal)
    (round (* amount price) 6))

  (defun bump (wallet:string success:bool dispute:bool cancel:bool volume:decimal)
    (require-capability (INTERNAL))
    (with-default-read reputation wallet
      { "totalTrades": 0, "successfulTrades": 0, "disputesCount": 0, "cancelsCount": 0, "volumeKda": 0.0 }
      { "totalTrades" := total, "successfulTrades" := ok, "disputesCount" := disputes, "cancelsCount" := cancels, "volumeKda" := vol }
      (write reputation wallet
        { "totalTrades": (+ total 1)
        , "successfulTrades": (if success (+ ok 1) ok)
        , "disputesCount": (if dispute (+ disputes 1) disputes)
        , "cancelsCount": (if cancel (+ cancels 1) cancels)
        , "volumeKda": (+ vol volume) })))

  (defun get-reputation (wallet:string)
    (with-default-read reputation wallet
      { "totalTrades": 0, "successfulTrades": 0, "disputesCount": 0, "cancelsCount": 0, "volumeKda": 0.0 }
      { "totalTrades" := total, "successfulTrades" := ok, "disputesCount" := disputes, "cancelsCount" := cancels, "volumeKda" := vol }
      { "totalTrades": total, "successfulTrades": ok, "disputesCount": disputes, "cancelsCount": cancels, "volumeKda": vol }))

  ;; Pays `amount` KDA from a trade vault to `to`, keeping `fee` for the platform.
  (defun pay-from-trade (id:string to:string amount:decimal fee:decimal)
    (require-capability (INTERNAL))
    (with-capability (TRADE_VAULT id)
      (with-read config "global" { "fee-account" := fee-account }
        (let ((vault (trade-vault id))
              (net   (- amount fee)))
          (if (or (= fee 0.0) (= to fee-account))
            ;; one transfer (a managed TRANSFER to the same receiver cannot be installed twice in one tx)
            (let ((x 0))
              (install-capability (coin.TRANSFER vault to amount))
              (coin.transfer vault to amount))
            (let ((x 0))
              (install-capability (coin.TRANSFER vault to net))
              (coin.transfer vault to net)
              (install-capability (coin.TRANSFER vault fee-account fee))
              (coin.transfer vault fee-account fee)))))))

  ;; Returns `amount` KDA from a trade vault to its offer's pool (if still open) or to the seller.
  ;; Either way an open offer gets the amount back as available: a SELL pool holds it again, and a BUY
  ;; offer can be taken again for it (the seller of a BUY trade always gets their KDA back).
  (defun return-from-trade (trade-id:string offer-id:string seller:string amount:decimal)
    (require-capability (INTERNAL))
    (with-read offers offer-id { "state" := ostate, "available" := available, "locked" := locked, "side" := side }
      (with-capability (TRADE_VAULT trade-id)
        (let ((vault (trade-vault trade-id)))
          (if (and (= ostate "OPEN") (= side "SELL"))
            (let ((pool (offer-vault offer-id)))
              (install-capability (coin.TRANSFER vault pool amount))
              (coin.transfer-create vault pool (offer-vault-guard offer-id) amount)
              (update offers offer-id { "available": (+ available amount), "locked": (- locked amount) }))
            (let ((x 0))
              (install-capability (coin.TRANSFER vault seller amount))
              (coin.transfer vault seller amount)
              (update offers offer-id
                (if (= ostate "OPEN")
                  { "available": (+ available amount), "locked": (- locked amount) }
                  { "available": available, "locked": (- locked amount) }))))))))

  (defun settle-locked (offer-id:string amount:decimal)
    (require-capability (INTERNAL))
    (with-read offers offer-id { "locked" := locked }
      (update offers offer-id { "locked": (- locked amount) })))

  ;; ------------------------------------------------------------------ offers

  (defun create-offer (id:string creator:string side:string total:decimal min:decimal max:decimal
                       price:decimal currency:string token:string pay-window:integer
                       expires-at:time agent:string)
    (not-paused)
    (with-capability (ACCOUNT_AUTH creator)
      (enforce (and (> (length id) 0) (<= (length id) 128)) "Invalid offer id")
      (with-default-read offers id { "creator": "" } { "creator" := existing }
        (enforce (= (length existing) 0) "Offer exists"))
      (valid-account creator)
      (enforce (contains side ["SELL" "BUY"]) "Side must be SELL or BUY")
      (valid-amount total "Total")
      (valid-range min max)
      (enforce (<= max total) "Maximum per trade cannot exceed the total")
      (enforce (>= price 0.0) "Price cannot be negative")
      (enforce (= price (floor price 12)) "Price has more than 12 decimals")
      (enforce (> (length currency) 0) "Currency required")
      (enforce (or (> price 0.0) (and (= side "SELL") (= (length token) 0))) "A free giveaway must be a SELL offer paid outside Kadena")
      (enforce (or (= (length token) 0) (= side "SELL")) "Instant token settlement is for SELL offers")
      (enforce (or (= (length token) 0) (token-approved token)) "This token is not approved for instant swaps")
      (valid-window pay-window)
      (enforce (or (= expires-at EPOCH) (> expires-at (now))) "Expiry must be in the future")
      (enforce (!= creator (get-arbiter)) "The arbiter cannot trade")
      (enforce (!= creator (get-agent)) "The release agent cannot trade")
      (valid-agent agent)
      (if (= side "SELL")
        (let ((vault (offer-vault id)))
          (coin.transfer-create creator vault (offer-vault-guard id) total))
        "BUY offer: the KDA holder locks at take")
      (insert offers id
        { "creator": creator, "side": side, "available": total, "locked": 0.0, "min": min, "max": max
        , "price": price, "currency": currency, "token": token, "pay-window": pay-window
        , "expires-at": expires-at, "agent": agent, "state": "OPEN", "created-at": (now), "takes": 0 })
      (emit-event (OFFER_EVENT id "CREATED" creator total))
      id))

  (defun top-up (id:string amount:decimal)
    (not-paused)
    (with-read offers id { "creator" := creator, "side" := side, "available" := available, "state" := state, "max" := max }
      (with-capability (ACCOUNT_AUTH creator)
        (enforce (= state "OPEN") "Offer is closed")
        (valid-amount amount "Amount")
        (if (= side "SELL")
          (coin.transfer-create creator (offer-vault id) (offer-vault-guard id) amount)
          "BUY offer: nothing to lock")
        (update offers id { "available": (+ available amount) })
        (emit-event (OFFER_EVENT id "TOP_UP" creator amount))
        id)))

  ;; The unsold part can always be taken back; open trades keep their own vaults.
  (defun withdraw (id:string amount:decimal)
    (with-read offers id { "creator" := creator, "side" := side, "available" := available }
      (with-capability (ACCOUNT_AUTH creator)
        (valid-amount amount "Amount")
        (enforce (<= amount available) "More than the unsold amount")
        (if (= side "SELL")
          (with-capability (OFFER_VAULT id)
            (let ((vault (offer-vault id)))
              (install-capability (coin.TRANSFER vault creator amount))
              (coin.transfer vault creator amount)))
          "BUY offer: nothing locked")
        (update offers id { "available": (- available amount) })
        (emit-event (OFFER_EVENT id "WITHDRAW" creator amount))
        id)))

  ;; Changes apply to future takes only; open trades keep their snapshots.
  (defun update-offer (id:string min:decimal max:decimal price:decimal pay-window:integer expires-at:time agent:string)
    (with-read offers id { "creator" := creator, "state" := state, "token" := token, "side" := side }
      (with-capability (ACCOUNT_AUTH creator)
        (enforce (= state "OPEN") "Offer is closed")
        (valid-range min max)
        (enforce (>= price 0.0) "Price cannot be negative")
        (enforce (= price (floor price 12)) "Price has more than 12 decimals")
        (enforce (or (> price 0.0) (and (= side "SELL") (= (length token) 0))) "A free giveaway must be a SELL offer paid outside Kadena")
        (enforce (or (> price 0.0) (= "FIXED" (at "mode" (get-pricing id)))) "Switch to FIXED before setting a giveaway price")
        (valid-window pay-window)
        (enforce (or (= expires-at EPOCH) (> expires-at (now))) "Expiry must be in the future")
        (valid-agent agent)
        (update offers id { "min": min, "max": max, "price": price, "pay-window": pay-window, "expires-at": expires-at, "agent": agent })
        (emit-event (OFFER_EVENT id "UPDATED" creator 0.0))
        id)))

  ;; How the pool is priced from now on. FIXED: the offer's price (update-offer changes it). MARKET: the market price
  ;; plus `margin-bps` (-5000 to 5000), never worse for the creator than `limit` (0 = no limit). Open trades keep
  ;; the price they started with. Create a market-price pool with create-offer and set-pricing in one transaction.
  (defun set-pricing (id:string mode:string margin-bps:integer limit:decimal)
    (with-read offers id { "creator" := creator, "state" := state, "price" := price, "currency" := currency }
      (with-capability (ACCOUNT_AUTH creator)
        (enforce (= state "OPEN") "Offer is closed")
        (enforce (contains mode ["FIXED" "MARKET"]) "Pricing must be FIXED or MARKET")
        (enforce (and (>= margin-bps (- MARGIN_MAX_BPS)) (<= margin-bps MARGIN_MAX_BPS)) "Margin must be -50% to +50%")
        (enforce (>= limit 0.0) "Limit cannot be negative")
        (enforce (= limit (floor limit 12)) "Limit has more than 12 decimals")
        (if (= mode "MARKET")
          (let ((x 0))
            (enforce (> price 0.0) "A giveaway cannot follow the market")
            (market-price currency))   ; this currency has a fresh market price
          (enforce (and (= margin-bps 0) (= limit 0.0)) "A fixed price has no margin or limit"))
        (write pricing id { "mode": mode, "margin-bps": margin-bps, "limit": limit })
        (emit-event (PRICING_EVENT id mode margin-bps limit))
        id)))

  ;; Closing returns the unsold KDA. Open trades continue and settle on their own.
  (defun close-offer (id:string)
    (with-read offers id { "creator" := creator, "side" := side, "available" := available, "state" := state }
      (with-capability (ACCOUNT_AUTH creator)
        (enforce (= state "OPEN") "Offer is already closed")
        (if (and (= side "SELL") (> available 0.0))
          (with-capability (OFFER_VAULT id)
            (let ((vault (offer-vault id)))
              (install-capability (coin.TRANSFER vault creator available))
              (coin.transfer vault creator available)))
          "nothing to return")
        (update offers id { "state": "CLOSED", "available": 0.0 })
        (emit-event (OFFER_EVENT id "CLOSED" creator available))
        id)))

  ;; ------------------------------------------------------------------- takes

  (defun check-take (offer-id:string taker:string amount:decimal)
    (with-read offers offer-id
      { "creator" := creator, "state" := state, "available" := available, "min" := min, "max" := max, "expires-at" := expires-at }
      (enforce (= state "OPEN") "Offer is closed")
      (enforce (or (= expires-at EPOCH) (< (now) expires-at)) "Offer has expired")
      (enforce (!= taker creator) "Cannot take your own offer")
      (enforce (!= taker (get-arbiter)) "The arbiter cannot trade")
      (enforce (!= taker (get-agent)) "The release agent cannot trade")
      (enforce (!= taker (at "agent" (read offers offer-id))) "The offer's agent cannot take it")
      (valid-account taker)
      (valid-amount amount "Amount")
      (enforce (>= amount min) "Below the minimum for this offer")
      (enforce (<= amount max) "Above the maximum for this offer")
      (enforce (<= amount available) "Not enough left in this offer")
      ;; a market-price offer needs a fresh price within the creator's limit (also checked by the gas station first)
      (if (> (at "price" (read offers offer-id)) 0.0) (effective-price offer-id) 0.0)))

  (defun new-trade-id (trade-id:string)
    (enforce (and (> (length trade-id) 0) (<= (length trade-id) 128)) "Invalid trade id")
    (with-default-read trades trade-id { "offer": "" } { "offer" := existing }
      (enforce (= (length existing) 0) "Trade exists")))

  ;; Checks and counts a free take. The station itself refuses to pay unless (sponsor-take-ok) passes, so a free
  ;; take that fails here costs the station nothing it had not already agreed to.
  (defun sponsor-take (trade-id:string offer-id:string taker:string amount:decimal)
    (require-capability (INTERNAL))
    (sponsor-take-ok offer-id taker amount)
    (let* ((day (utc-day)) (dk (+ "day:" day)) (bk (format "buyer:{}:{}" [taker day])) (pk (format "pool:{}:{}" [offer-id day])))
      (write sponsor-counts dk { "count": (+ 1 (sponsor-count dk)) })
      (write sponsor-counts bk { "count": (+ 1 (sponsor-count bk)) })
      (write sponsor-counts pk { "count": (+ 1 (sponsor-count pk)) })
      (write sponsored-trades trade-id { "sponsored": true })))

  ;; Read-only: may the station pay for this take? Used by the station before paying and by sponsor-take.
  (defun sponsor-take-ok:bool (offer-id:string taker:string amount:decimal)
    (let ((sp (get-sponsorship)) (left (free-takes-left taker)))
      (enforce (!= (at "station" sp) "") "Free takes are off")
      (with-read offers offer-id { "side" := side, "token" := token, "price" := price }
        (enforce (= side "SELL") "Free takes are for SELL offers")
        (enforce (= (length token) 0) "Free takes are not for instant swaps")
        (enforce (> price 0.0) "Free takes are not for giveaways"))
      (enforce (<= amount (at "max-amount" sp)) "Above the largest free take")
      (enforce (> (at "today" left) 0) "No free takes left today")
      (enforce (> (at "buyer" left) 0) "No free takes left today for this buyer")
      (enforce (< (sponsor-count (format "pool:{}:{}" [offer-id (utc-day)])) FREE_PER_POOL) "No free takes left today on this pool")
      true))

  ;; Read-only: may the station pay for this buyer step (mark-paid, cancel, open-dispute) on a free-take trade?
  (defun sponsor-step-ok:bool (which:string trade-id:string)
    (enforce (!= (at "station" (get-sponsorship)) "") "Free takes are off")
    (enforce (is-sponsored-trade trade-id) "Only trades taken for free")
    (with-read trades trade-id { "state" := state, "funded-at" := funded-at, "paid-at" := paid-at, "pay-window" := window }
      (enforce (contains which ["mark-paid" "cancel" "open-dispute"]) "Unknown step")
      (let ((in-grace (<= (now) (add-time funded-at (+ window GRACE_S)))))
        (if (= which "mark-paid")
          (enforce (and (= state "FUNDED") in-grace) "Cannot mark paid now")
          (if (= which "cancel")
            (enforce (and (= state "FUNDED") in-grace) "Cannot cancel now")
            (enforce (or (and (= state "FUNDED") in-grace)
                         (and (= state "PAID") (<= (now) (add-time paid-at (+ (at "t-release" (read config "global")) LATE_DISPUTE_S)))))
                     "Cannot dispute now"))))
      true))

  ;; Take a slice of an offer. SELL: the KDA moves from the pool to the trade's vault, so the
  ;; trade starts FUNDED (a free giveaway goes straight to the taker). BUY: the taker locks the
  ;; KDA themselves in the same transaction.
  ;; A buyer with no account on this chain yet gets one, created from "taker-guard" in the transaction data.
  ;; When the free-take gas station pays for the transaction, the take must fit its limits (see sponsor-take).
  (defun take-offer (trade-id:string offer-id:string taker:string amount:decimal)
    (with-capability (INTERNAL)
    (not-paused)
    (new-trade-id trade-id)
    (check-take offer-id taker amount)
    (if (account-exists taker) "account exists" (coin.create-account taker (account-guard taker)))
    (if (station-pays) (sponsor-take trade-id offer-id taker amount) "buyer pays gas")
    (with-capability (ACCOUNT_AUTH taker)
      (with-read offers offer-id
        { "creator" := creator, "side" := side, "available" := available, "locked" := locked
        , "price" := price, "currency" := currency, "token" := token, "pay-window" := pay-window
        , "agent" := agent, "takes" := takes }
        (enforce (= (length token) 0) "This offer settles instantly: use take-and-settle")
        (let* ((agent    (if (= agent (get-agent)) agent "")) ; a revoked agent never reaches a new trade
               (sell     (= side "SELL"))
               (seller   (if sell creator taker))
               (buyer    (if sell taker creator))
               (giveaway (= price 0.0))
               (price    (if giveaway 0.0 (effective-price offer-id))) ; fixed, or the market price now
               (checked  (check-worst-price side price))
               (fee      (if giveaway 0.0 (fee-for amount)))
               (vault    (trade-vault trade-id)))
          (check-settlement-limit offer-id side amount (pay-amount-for amount price))
          (if sell
            (with-capability (OFFER_VAULT offer-id)
              (let ((pool (offer-vault offer-id)))
                (if giveaway
                  (let ((net (- amount fee)))
                    (install-capability (coin.TRANSFER pool taker net))
                    (coin.transfer pool taker net)
                    (if (> fee 0.0)
                      (with-read config "global" { "fee-account" := fee-account }
                        (install-capability (coin.TRANSFER pool fee-account fee))
                        (coin.transfer pool fee-account fee))
                      "no fee"))
                  (let ((x 0))
                    (install-capability (coin.TRANSFER pool vault amount))
                    (coin.transfer-create pool vault (trade-vault-guard trade-id) amount)))))
            (coin.transfer-create taker vault (trade-vault-guard trade-id) amount))
          (insert trades trade-id
            { "offer": offer-id, "seller": seller, "buyer": buyer, "amount": amount
            , "price": price, "currency": currency, "token": token
            , "pay-amount": (pay-amount-for amount price), "fee": fee, "pay-window": pay-window, "agent": agent
            , "state": (if giveaway "COMPLETED" "FUNDED")
            , "funded-at": (now), "paid-at": EPOCH, "closed-at": (if giveaway (now) EPOCH) })
          (update offers offer-id
            { "available": (- available amount), "locked": (if giveaway locked (+ locked amount)), "takes": (+ takes 1) })
          (if giveaway
            (let ((y 0))
              (bump seller true false false amount)
              (bump buyer true false false amount))
            "funded")
          (emit-event (TRADE_EVENT trade-id offer-id (if giveaway "COMPLETED" "FUNDED") seller buyer amount))
          trade-id)))))

  ;; Instant swap: the buyer pays amount * price of the token (rounded up to the token's precision, "due") and receives
  ;; the KDA in one transaction. `pay` is the most the buyer agrees to pay: it must cover what is due, and only what is
  ;; due is transferred (a market-price pool's price is set at this moment, so the buyer signs a little headroom).
  ;; The buyer signs the token's TRANSFER capability (buyer -> seller, pay).
  ;; The token module is outside code chosen by the seller, so INTERNAL is not held while it runs: a token that
  ;; calls back into this module cannot reach the money-moving helpers.
  (defun take-and-settle (trade-id:string offer-id:string taker:string amount:decimal token:module{fungible-v2} pay:decimal)
    (not-paused)
    (new-trade-id trade-id)
    (check-take offer-id taker amount)
    (with-capability (ACCOUNT_AUTH taker)
      (with-read offers offer-id
        { "creator" := creator, "side" := side, "available" := available
        , "price" := price, "currency" := currency, "token" := token-name, "pay-window" := pay-window
        , "agent" := agent, "takes" := takes }
        (enforce (= side "SELL") "Instant settlement is for SELL offers")
        (enforce (> (length token-name) 0) "This offer is paid outside Kadena: use take-offer")
        (enforce (= (format "{}" [token]) token-name) "Wrong token module for this offer")
        (enforce (token-approved token-name) "This token is no longer approved for instant swaps")
        (let* ((agent (if (= agent (get-agent)) agent ""))
               (price (effective-price offer-id))             ; fixed, or the market price now
               (checked (check-worst-price side price))
               (fee  (fee-for amount))
               (prec (token::precision))
               ;; rounded up, in the seller's favor (the client pays the same rounded-up amount for a fixed price)
               (due  (ceiling (* amount price) prec))
               (net  (- amount fee))
               (pool (offer-vault offer-id)))
          (check-settlement-limit offer-id side amount due)
          (enforce (> due 0.0) "Payment rounds to zero")
          (enforce (= pay (floor pay prec)) "Payment has too many decimals for this token")
          (enforce (>= pay due) (format "Payment must be at least {} {}" [due currency]))
          ;; the trade and the pool's new balance are written before the token transfer runs, so a token that calls
          ;; back into this module sees the pool as it will be
          (insert trades trade-id
            { "offer": offer-id, "seller": creator, "buyer": taker, "amount": amount
            , "price": price, "currency": currency, "token": token-name
            , "pay-amount": due, "fee": fee, "pay-window": pay-window, "agent": agent
            , "state": "COMPLETED", "funded-at": (now), "paid-at": (now), "closed-at": (now) })
          (update offers offer-id { "available": (- available amount), "takes": (+ takes 1) })
          ;; token: buyer -> seller, what is due (at most `pay`)
          (token::transfer taker creator due)
          ;; KDA: pool -> buyer (and fee)
          (with-capability (OFFER_VAULT offer-id)
            (with-read config "global" { "fee-account" := fee-account }
              (if (or (= fee 0.0) (= taker fee-account))
                (let ((x 0))
                  (install-capability (coin.TRANSFER pool taker amount))
                  (coin.transfer pool taker amount))
                (let ((x 0))
                  (install-capability (coin.TRANSFER pool taker net))
                  (coin.transfer pool taker net)
                  (install-capability (coin.TRANSFER pool fee-account fee))
                  (coin.transfer pool fee-account fee)))))
          (with-capability (INTERNAL)
            (bump creator true false false amount)
            (bump taker true false false amount))
          (emit-event (TRADE_EVENT trade-id offer-id "COMPLETED" creator taker amount))
          trade-id))))

  ;; ------------------------------------------------------------------- trades

  (defun mark-paid (trade-id:string)
    (with-read trades trade-id { "offer" := offer, "buyer" := buyer, "seller" := seller, "state" := state, "funded-at" := funded-at, "pay-window" := window, "amount" := amount }
      (with-capability (ACCOUNT_AUTH buyer)
        (enforce (= state "FUNDED") "Trade is not waiting for payment")
        (enforce (<= (now) (add-time funded-at (+ window GRACE_S))) "Payment window and grace period have passed")
        (enforce (or (not (station-pays)) (sponsor-step-ok "mark-paid" trade-id)) "Not a free-take trade")
        (update trades trade-id { "state": "PAID", "paid-at": (now) })
        (emit-event (TRADE_EVENT trade-id offer "PAID" seller buyer amount))
        trade-id)))

  ;; The seller (any time while FUNDED or PAID) or the offer's agent sends the KDA to the buyer.
  ;; An agent can do nothing else: no refund, no other recipient, no other amount, and only while it is still
  ;; the platform's agent (revoking it in config stops it on open trades too).
  (defun release (trade-id:string)
    (with-capability (INTERNAL)
    (with-read trades trade-id
      { "offer" := offer, "seller" := seller, "buyer" := buyer, "amount" := amount, "fee" := fee, "state" := state, "agent" := agent }
      (enforce (contains state ["FUNDED" "PAID"]) "Trade cannot be released from this state")
      (enforce-one "Only the seller or the offer's agent can release"
        [ (with-capability (ACCOUNT_AUTH seller) true)
          (and (enforce (> (length agent) 0) "No agent")
               (and (enforce (= agent (get-agent)) "This trade's agent has been revoked")
                    (with-capability (ACCOUNT_AUTH agent) true))) ])
      (pay-from-trade trade-id buyer amount fee)
      (settle-locked offer amount)
      (update trades trade-id { "state": "COMPLETED", "closed-at": (now) })
      (bump seller true false false amount)
      (bump buyer true false false amount)
      (emit-event (TRADE_EVENT trade-id offer "COMPLETED" seller buyer amount))
      trade-id)))

  ;; The buyer backs out before paying. The KDA goes back to the pool.
  (defun cancel (trade-id:string)
    (with-capability (INTERNAL)
    (with-read trades trade-id { "offer" := offer, "seller" := seller, "buyer" := buyer, "amount" := amount, "state" := state }
      (with-capability (ACCOUNT_AUTH buyer)
        (enforce (= state "FUNDED") "Only an unpaid trade can be cancelled")
        (enforce (or (not (station-pays)) (sponsor-step-ok "cancel" trade-id)) "Not a free-take trade")
        (return-from-trade trade-id offer seller amount)
        (update trades trade-id { "state": "CANCELLED", "closed-at": (now) })
        (bump buyer false false true 0.0)
        (emit-event (TRADE_EVENT trade-id offer "CANCELLED" seller buyer amount))
        trade-id))))

  ;; The buyer never marked paid within the window and the grace period after it: the seller takes the KDA back.
  (defun timeout-refund (trade-id:string)
    (with-capability (INTERNAL)
    (with-read trades trade-id
      { "offer" := offer, "seller" := seller, "buyer" := buyer, "amount" := amount, "state" := state, "funded-at" := funded-at, "pay-window" := window }
      (with-capability (ACCOUNT_AUTH seller)
        (enforce (= state "FUNDED") "Trade is not waiting for payment")
        (enforce (> (now) (add-time funded-at (+ window GRACE_S))) "Payment window and grace period have not passed yet")
        (return-from-trade trade-id offer seller amount)
        (update trades trade-id { "state": "REFUNDED", "closed-at": (now) })
        (bump buyer false false true 0.0)
        (emit-event (TRADE_EVENT trade-id offer "REFUNDED" seller buyer amount))
        trade-id))))

  ;; Buyer: any time before completion (for example "I paid but the seller is silent").
  ;; Seller: as soon as the buyer has marked paid (for example "nothing arrived"). The config's t-release is not a
  ;; gate here; the site uses it to show when a seller is late to release.
  (defun open-dispute (trade-id:string)
    (with-read trades trade-id
      { "offer" := offer, "seller" := seller, "buyer" := buyer, "amount" := amount, "state" := state }
      (enforce (contains state ["FUNDED" "PAID"]) "Trade cannot be disputed from this state")
      (enforce (or (not (station-pays)) (sponsor-step-ok "open-dispute" trade-id)) "Not a free-take trade")
      (enforce-one "Only the buyer, or the seller after mark-paid, can dispute"
        [ (with-capability (ACCOUNT_AUTH buyer) true)
          (and (enforce (= state "PAID") "Seller can dispute after mark-paid") (with-capability (ACCOUNT_AUTH seller) true)) ])
      (update trades trade-id { "state": "DISPUTED" })
      (emit-event (TRADE_EVENT trade-id offer "DISPUTED" seller buyer amount))
      trade-id))

  ;; The arbiter settles a dispute: `to-buyer` KDA to the buyer, the rest back to the seller.
  ;; The arbiter has no power over a trade that is not disputed.
  (defun resolve (trade-id:string to-buyer:decimal)
    (with-capability (INTERNAL)
    (with-read trades trade-id
      { "offer" := offer, "seller" := seller, "buyer" := buyer, "amount" := amount, "fee" := fee, "state" := state }
      (with-capability (ACCOUNT_AUTH (get-arbiter))
        (enforce (= state "DISPUTED") "Trade is not disputed")
        (enforce (and (>= to-buyer 0.0) (<= to-buyer amount)) "Split must be between 0 and the trade amount")
        (enforce (= to-buyer (floor to-buyer 12)) "Split has more than 12 decimals")
        (let* ((to-seller  (- amount to-buyer))
               (fee-part   (if (= to-buyer amount) fee (if (= to-buyer 0.0) 0.0 (floor (/ (* fee to-buyer) amount) 12))))
               (new-state  (if (= to-buyer amount) "COMPLETED" (if (= to-buyer 0.0) "REFUNDED" "SPLIT")))
               ;; If the fee account is the seller, its fee goes with the seller's share in one transfer
               ;; (two managed TRANSFERs to the same receiver cannot be installed in one transaction).
               (merge      (= seller (at "fee-account" (read config "global"))))
               (buyer-gets (if merge (- to-buyer fee-part) to-buyer))
               (buyer-fee  (if merge 0.0 fee-part))
               (seller-gets (if merge (+ to-seller fee-part) to-seller)))
          (if (> buyer-gets 0.0) (pay-from-trade trade-id buyer buyer-gets buyer-fee) "nothing to buyer")
          (if (> seller-gets 0.0)
            (with-capability (TRADE_VAULT trade-id)
              (let ((vault (trade-vault trade-id)))
                (install-capability (coin.TRANSFER vault seller seller-gets))
                (coin.transfer vault seller seller-gets)))
            "nothing to seller")
          (settle-locked offer amount)
          (update trades trade-id { "state": new-state, "closed-at": (now) })
          (bump seller false true false 0.0)
          (bump buyer false true false 0.0)
          (emit-event (TRADE_EVENT trade-id offer new-state seller buyer to-buyer))
          new-state)))))

  ;; ------------------------------------------------------------------- reads

  (defun get-offer (id:string) (read offers id))
  (defun get-trade (id:string) (read trades id))
  (defun list-offer-ids ()
    (fold-db offers (lambda (k obj) (= (at "state" obj) "OPEN")) (lambda (k obj) k)))
  (defun list-trade-ids ()
    (fold-db trades (lambda (k obj) true) (lambda (k obj) k)))
  (defun list-active-trade-ids ()
    (fold-db trades (lambda (k obj) (contains (at "state" obj) ["FUNDED" "PAID" "DISPUTED"])) (lambda (k obj) k)))
)

(create-table free.p2p-escrow-v11.market-prices)
(create-table free.p2p-escrow-v11.pricing)
(create-table free.p2p-escrow-v11.price-authority)
(enforce (contains (at "chain-id" (chain-data)) ["1" "2"]) "This upgrade is for chains 1 and 2 only")
