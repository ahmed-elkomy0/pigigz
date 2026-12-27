// PiGigz security regression checks (static, no Pi, no money moves).
import { readFileSync } from "node:fs";
const actions = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");
const entry = readFileSync(new URL("../server/src/vercel-entry.ts", import.meta.url), "utf8");
const schema = readFileSync(new URL("../server/src/schema.ts", import.meta.url), "utf8");
const client = readFileSync(new URL("../client/src/App.tsx", import.meta.url), "utf8");
let fails = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"}: ${name}`); if (!ok) fails++; };
const has = (s, re) => re.test(s);

// 1. Pi verification fail-closed: no unverified fallthrough.
check("no unverified identity fallthrough", !has(actions, /fall through with verified = false/));
check("identity taken from Pi /me", has(actions, /const piUid = me\.uid/));
// 2. Legacy ownerless rows not manageable.
check("loadOrderParty strict", !has(actions, /!order\.buyerPiUid \|\|/) && !has(actions, /!order\.sellerPiUid \|\|/));
check("no legacy gig/job/order manage", !has(actions, /(gig|order|req)\.(sellerPiUid|buyerPiUid) && \1\.(sellerPiUid|buyerPiUid) !==/));
// 3. Simulation locked by default.
check("simulation opt-in only", has(actions, /PIGIGZ_ALLOW_SIMULATION/) && has(actions, /assertSimulationAllowed/));
check("payout requires verified paid order", has(actions, /isVerifiedPaidOrder/));
// 4. listOrders authenticated + scoped.
check("listOrders requires auth", has(actions, /listOrders:[\s\S]{0,400}auth: piAuthShape/));
check("client passes auth to listOrders", (client.match(/api\.listOrders\(\{ auth:/g) || []).length >= 2);
// 5. Payment binding / replay.
check("metadata intent required", has(actions, /metaIntent == null/));
check("txid must match Pi record", has(actions, /payment\.transaction\?\.txid !== args\.txid/));
check("unique pi payment/tx in schema", (schema.match(/\.unique\(\)/g) || []).length >= 6);
// 6. Action allowlist incl constructor.
check("dispatch allowlist", has(entry, /ALLOWED_ACTIONS/) && has(entry, /Object\.prototype\.hasOwnProperty/));
// 7. Dispute state exists, payout blocked unless completed.
check("disputed status", has(actions, /"disputed"/) && has(actions, /disputeOrder:/));
if (fails) { console.log(`${fails} SECURITY CHECKS FAILED`); process.exit(1); }
console.log("ALL SECURITY CHECKS PASSED");

// --- Mainnet readiness sweep 2026-12-27 ---
const privileged = readFileSync(new URL("../server/src/privileged.ts", import.meta.url), "utf8");
check("mainnet money gate", has(privileged, /PIGIGZ_MAINNET_MONEY/) && has(privileged, /mainnetGateOpen/));
check("simulation never on mainnet", has(actions, /PI_NETWORK[\s\S]{0,120}mainnet[\s\S]{0,80}return false/));
check("chain memo double-pay guard", has(privileged, /existing_memo_tx_differs/) && has(privileged, /forAccount\(source\.publicKey\(\)\)/));
check("refund state machine", has(actions, /attemptRefund/) && has(actions, /executeRefund:/) && has(schema, /refundStatus/));
check("wallet checksum + confirm + audit", has(actions, /isValidPiWalletAddress/) && has(actions, /wallet_change_needs_confirmation/) && has(actions, /walletAddressChanges/));
check("payout destination snapshot", has(actions, /payoutDestination: destination/) && has(schema, /payoutDestination/));
check("atomic promo claim", has(actions, /claimPromoSlot/) && has(actions, /promoFreeUsed.*\+ 1/s));
check("rate limiting", has(entry, /checkRateLimit/) && has(entry, /429/));
check("paused gigs owner-only", has(actions, /g\.status === "paused" &&\s+viewer != null/));
check("incomplete resolver direction guard", has(actions, /payment\.direction !== "user_to_app"[\s\S]{0,120}already_done/));
check("dispute UI present", has(client, /disputeOrder/) && has(client, /resolveDispute/) && has(client, /executeRefund/));
check("payments-off UI honest", has(client, /paymentsOffBtn/) && !has(client, /Testnet simulation — real payments switch on automatically/));

// StrKey checksum: real keypair passes, one flipped char fails.
const { Keypair } = await import("@stellar/stellar-sdk");
const { isValidPiWalletAddress } = await import("../server/src/actions.ts");
const good = Keypair.random().publicKey();
check("strkey valid address passes", isValidPiWalletAddress(good) === true);
const flipped = good.slice(0, 10) + (good[10] === "A" ? "B" : "A") + good.slice(11);
check("strkey typo fails checksum", isValidPiWalletAddress(flipped) === false);
check("strkey garbage fails", isValidPiWalletAddress("G" + "A".repeat(55)) === false);
if (fails) { console.log(`${fails} SECURITY CHECKS FAILED (round 2)`); process.exit(1); }
console.log("ALL ROUND-2 SECURITY CHECKS PASSED");
