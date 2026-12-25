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
