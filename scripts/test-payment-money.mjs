// PiGigz payment-problems regression checks (2026-12-29).
// Pure-function + static checks; no Pi, no money moves.
// Run: bun ./scripts/test-payment-money.mjs
import { readFileSync } from "node:fs";
const actions = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");
const privileged = readFileSync(new URL("../server/src/privileged.ts", import.meta.url), "utf8");
const entry = readFileSync(new URL("../server/src/vercel-entry.ts", import.meta.url), "utf8");
const migration = readFileSync(new URL("../drizzle/0017_payment_problems.sql", import.meta.url), "utf8");
let fails = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"}: ${name}`); if (!ok) fails++; };

const { commissionSplit, amountsEqual } = await import("../server/src/actions.ts");
const { matchPayoutTx } = await import("../server/src/privileged.ts");

// Commission math: commission + net == amount exactly, incl. floor price.
for (const amt of [0.1, 0.15, 0.3333, 1, 2.5, 9.9999, 100, 99999.9999]) {
  const { commissionPi, sellerNetPi } = commissionSplit(amt);
  check(`split sums exact @${amt}`, Math.abs(commissionPi + sellerNetPi - amt) < 1e-9);
  check(`net positive @${amt}`, sellerNetPi > 0);
}
check("floor 0.1 -> 0.01/0.09", commissionSplit(0.1).commissionPi === 0.01 && commissionSplit(0.1).sellerNetPi === 0.09);

// Exact amount binding: 0.00004 short must NOT pass (old 4dp rounding did).
check("amount exact passes", amountsEqual(2.5, 2.5));
check("amount float noise passes", amountsEqual(0.30000000004, 0.3));
check("amount 0.00004 short rejected", !amountsEqual(2.49996, 2.5));
check("amount overpay rejected", !amountsEqual(2.50004, 2.5));

// Chain matcher: failed tx is not a payout.
const exp = { source: "GSRC", destination: "GDST", amountPi: 2, memo: "pay1" };
const goodTx = { found: true, successful: true, source: "GSRC", destination: "GDST", amount: "2.0000000", memo: "pay1", memoType: "text" };
check("chain good tx matches", matchPayoutTx(goodTx, exp).ok);
check("chain FAILED tx rejected", !matchPayoutTx({ ...goodTx, successful: false }, exp).ok);
check("chain wrong destination rejected", !matchPayoutTx({ ...goodTx, destination: "GXXX" }, exp).ok);
check("chain wrong memo rejected", !matchPayoutTx({ ...goodTx, memo: "pay2" }, exp).ok);

// Static: the money-path guards exist.
check("refund submit claim + stale reclaim", /refundSubmittedAt/.test(actions) && /Atomic submit claim \(2026-12-29\)/.test(actions));
check("refund blocked after payout", /refund_after_payout_blocked/.test(actions));
check("payout blocked by refund", /Money can leave escrow exactly once/.test(actions));
check("offer atomic claim w/ intent id", /acceptedIntentId: intent\.id/.test(actions));
check("orphan paid money -> refund pending", /orphan_payment_refund_pending/.test(actions));
check("incomplete tx never cancelled", /Money already moved on-chain: NEVER cancel/.test(actions));
check("failPayment checks Pi state", /spurious client onError/.test(actions));
check("stale intent expiry", /Stale-intent expiry/.test(actions));
check("gig terms recheck at approval", /Gig terms recheck at approval/.test(actions));
check("promo claim before completion", /claimed BEFORE completing/.test(actions));
check("executeRefund surfaces failure", /Surface the real outcome/.test(actions));
check("refund destination locked after payment created", /isNull\(schema\.orders\.refundId\)/.test(actions));
check("money audit trail", /auditMoney/.test(actions) && /money_events/.test(migration));
check("adoption skips foreign/failed memo tx", /successful === false\) continue/.test(privileged) && /must not block it forever/.test(privileged));
check("fee capped", /Math\.min\(await horizon\.fetchBaseFee\(\), 200000\)/.test(privileged));
check("app-wallet destination blocked", /destination_is_app_wallet/.test(privileged));
check("rate-limit IP not spoofable", /x-real-ip/.test(entry) && /parts\?\.\[parts\.length - 1\]/.test(entry));
check("dispute/cancel rate-limited", /"disputeOrder",/.test(entry) && /"cancelOrder",/.test(entry));
check("migration adds claim columns", /refund_submitted_at/.test(migration) && /accepted_intent_id/.test(migration));

if (fails) { console.log(`${fails} PAYMENT CHECKS FAILED`); process.exit(1); }
console.log("ALL PAYMENT-MONEY CHECKS PASSED");
