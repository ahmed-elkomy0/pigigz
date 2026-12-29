# PiGigz Mainnet runbook

State verified 2026-12-27: Mainnet app `listing_eligible`,
`outgoing_wallet_id = null`, `process_transaction = false`, live
Mainnet deployment has `realPayments=false`, `realPayouts=false`,
marketplace empty. Code is Mainnet-ready; money stays OFF until every
step below is done deliberately, in order.

## Hard rules

- **Never Generate a new outgoing wallet.** Apply for the outgoing
  wallet using the earlier/existing wallet ("apply with earlier
  wallet"). Generating creates a different wallet and strands funds.
- No seed/API key ever passes through chat. Keys go straight into
  Vercel env vars by Ahmed.
- Listing submission only after Ahmed sees fresh screenshots/video
  from this app and approves them.
- Testnet first for every money change. Mainnet keys alone do NOT
  enable money (see gate below).

## Money gate (code, since 2026-12-27)

On the Mainnet deployment (`PI_NETWORK=mainnet`), real payments and
payouts require ALL of:

1. `PI_NETWORK=mainnet`
2. `PI_NETWORK_API_KEY` (Mainnet app server key)
3. `PI_WALLET_SEED` (outgoing/app wallet seed, payouts only)
4. `PIGIGZ_MAINNET_MONEY=1` — the deliberate final switch

Without (4), `getPaymentConfig` reports `realPayments=false` and the
Pi API/submit handlers refuse, even if keys are present. Simulation
orders are impossible on Mainnet regardless of env
(`PIGIGZ_ALLOW_SIMULATION` is ignored there and must never be set in
any production env).

## Console steps remaining (Ahmed, Pi Developer Portal)

1. PiGigz **Testnet** app: confirm the A2U prerequisite. 5 payouts to
   5 unique Testnet wallets were confirmed on-chain 2026-12-17, but
   the console Submit was still disabled then. Recheck in the portal;
   if still locked, send one more payout to a **6th distinct** Testnet
   recipient through the app's normal payout flow, then recheck.
2. PiGigz **Mainnet** app: apply for the outgoing wallet with the
   earlier wallet (never Generate). Wait for approval;
   `outgoing_wallet_id` must become non-null.
3. Set Mainnet Vercel env vars (Production): `PI_NETWORK=mainnet`,
   `PI_NETWORK_API_KEY`, `PI_WALLET_SEED`, Turso vars already set.
   Leave `PIGIGZ_MAINNET_MONEY` unset.
4. Deploy, verify live: `getPaymentConfig` → `network:"mainnet"`,
   `realPayments:false`. Browse/order UI shows "payments not enabled".
5. Fund the app wallet with a small Mainnet amount for payout fees/
   float. Escrow in = buyer payments; payouts/refunds out of the same
   wallet; keep float ≥ largest expected payout + fees.
6. Set `PIGIGZ_MAINNET_MONEY=1`, redeploy, verify
   `realPayments:true, realPayouts:true` live.
7. One small real end-to-end order (Ahmed buyer + trusted seller):
   pay → deliver → approve → payout lands → receipts show txids.
   Then one dispute → refund cycle with a tiny amount.
8. Only then: fresh screenshots/video → Ahmed approves → submit
   listing.

## Refund runbook (state machine, since 2026-12-27)

A refund is owed exactly when `orders.refund_status` is non-null:

- `pending` — set automatically when admin resolves a dispute to the
  buyer, or a paid payment intent could not be fulfilled (offer
  already settled). Amount = `refund_amount_pi` (full escrow),
  destination snapshotted from the buyer's wallet on file.
- Admin executes from the order card ("تنفيذ الاسترداد دلوقتي" /
  Execute refund) or `executeRefund` action. It creates the A2U
  payment to the buyer uid, submits on-chain with memo = refund id,
  completes on Pi. Safe to click repeatedly: atomic claim + unique
  refund id/txid + on-chain memo adoption mean it can never pay twice.
- `failed` — read `refund_error` on the order. Common:
  `buyer_wallet_unknown` (buyer has no wallet saved → ask buyer to
  save it in Wallet tab, or admin sets it via `setRefundDestination`
  after verifying with the buyer out-of-band; audited),
  `payout_pending_seed` (payouts not enabled yet — refund stays
  pending, nothing is lost), `pi_ongoing_payment` (buyer has an
  unfinished Pi payment; they re-login to clear it, then retry).
- `completed` — `refund_txid` is the on-chain proof; buyer notified.

Never pay a refund manually from the wallet app: it bypasses the
state machine and can double-pay when the tracked refund later runs.
If a manual payment ever happens in an emergency, record its txid in
`refund_txid` and set `refund_status='completed'` before anyone
retries.

Daily check while money is live: orders with
`refund_status IN ('pending','failed')` or
`payout_status IN ('pending','failed')` on completed orders, and
`status='disputed'` older than 48h. Admin listOrders shows all.

## Payout safety notes

- Payout destination is snapshotted when first claimed; wallet edits
  are blocked while a payout is pending/submitted, checksum-validated,
  confirmation-gated, and audited in `wallet_address_changes`.
  Addresses Pi itself returns (`wallet_source='pi'`) are
  ownership-proven and override manual ones at login.
- Before submitting, the server searches the app wallet's recent
  chain transactions for the payout memo (Pi payment id) and adopts a
  landed tx instead of paying again.
- Commission 10%, first 3 completed orders per freelancer 0%
  (atomic counter `users.promo_free_used`).

## Payment-problems pass (2026-12-29)

Fixed in code (money still OFF on Mainnet): refund submit claim +
stale-claim reclaim (a refund stuck `submitted` with no id/txid is
retryable after 10 min; two admin clicks cannot both submit);
refund blocked once a seller payout exists and vice versa; atomic
offer claim (`offers.accepted_intent_id`) so two paid intents for one
job cannot both become orders — the loser is a tracked refund;
incomplete payments with an on-chain tx are never cancelled, and paid
money matching no intent becomes a tracked refund-pending order;
`failPayment` asks Pi before burying an intent; abandoned intents
expire after 30 min (no Pi payment id) instead of blocking an offer
forever; gig price/status rechecked at payment approval; exact amount
binding (1e-7 Pi, was 4dp rounding); promo claimed before completion
so a concurrent payout retry cannot pay the pre-promo net; chain
guard ignores failed txs and foreign memo txs, fee capped at
0.02 Pi, app-wallet-as-destination blocked; `money_events` audit
table; admin notified on disputes/refunds and sees them first in
Orders; rate-limit IP cannot be spoofed via x-forwarded-for.

Still needs Ahmed/Pi before money: outgoing wallet application
(earlier wallet, never Generate), Mainnet keys + `PIGIGZ_MAINNET_MONEY=1`
in that order, app-wallet float, one small real end-to-end order and
one dispute→refund cycle, listing media approval. Manual wallet
addresses remain unproven until Pi returns the address at login
(Pi-proven overwrites manual; an address Pi proved belongs to another
account is rejected).
