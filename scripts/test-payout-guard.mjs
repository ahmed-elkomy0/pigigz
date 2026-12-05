// PiGigz payout guard test — verifies the wallet-existence check + the
// result_codes surfacing WITHOUT moving any Pi (no real submission happens:
// the nonexistent destination fails the check first).
// Run: bun ./scripts/test-payout-guard.mjs  (from pigigz-push-staging)
import { Keypair } from "@stellar/stellar-sdk";
import {
  isHorizonNotFound,
  privilegedHandlers,
  stellarFailureDetail,
} from "../server/src/privileged.ts";

// 1. A brand-new random wallet does not exist on Testnet Horizon.
const fresh = Keypair.random();
process.env.PI_WALLET_SEED = Keypair.random().secret(); // any valid seed; never submits
const submitEntry = privilegedHandlers.entries.find(
  (e) => e.contract.name === "piSubmitPayout",
);
if (!submitEntry) throw new Error("piSubmitPayout handler entry not found");
try {
  await submitEntry.handler({
    destination: fresh.publicKey(),
    amountPi: 2,
    paymentId: "test-guard",
  });
  console.log("FAIL: payout to a nonexistent wallet did NOT throw");
  process.exit(1);
} catch (e) {
  const msg = e instanceof Error ? e.message : String(e);
  console.log("nonexistent-destination error:", msg);
  if (!msg.includes("مش مفعّلة على الشبكة")) {
    console.log("FAIL: error is not the clear Arabic message");
    process.exit(1);
  }
  console.log("PASS: clear Arabic error, no submission attempted");
}

// 2. isHorizonNotFound recognises the real Horizon 404 shape.
const { Horizon } = await import("@stellar/stellar-sdk");
const horizon = new Horizon.Server("https://api.testnet.minepi.com");
try {
  await horizon.loadAccount(fresh.publicKey());
  console.log("FAIL: fresh wallet unexpectedly exists");
  process.exit(1);
} catch (e) {
  console.log("PASS: Horizon 404 detected by helper:", isHorizonNotFound(e));
  if (!isHorizonNotFound(e)) process.exit(1);
}
// ...and an existing account loads fine.
await horizon.loadAccount("GD5Z3JB7OX6Y43GFBAZTFDLZSTDZN7EVTOS2YY3664MPFS6BC2L2ICN5");
console.log("PASS: existing app wallet loads fine");

// 3. result_codes surface in the failure detail.
const fakeSdkError = new Error("Request failed with status code 400");
fakeSdkError.response = {
  status: 400,
  data: {
    extras: {
      result_codes: { transaction: "tx_failed", operations: ["op_no_destination"] },
    },
  },
};
const detail = stellarFailureDetail(fakeSdkError);
console.log("result_codes detail:", detail);
if (!detail.includes("tx_failed") || !detail.includes("op_no_destination")) {
  console.log("FAIL: result_codes missing from detail");
  process.exit(1);
}
console.log("PASS: result_codes surfaced");

// 4. Idempotent-complete helpers (payout Step 3 + incomplete-payment
// resolver): a /complete whose response was lost must not keep a payout
// "failed" — the payment's fetched state decides.
const {
  piPaymentStateSummary,
  piCompleteMarkedDone,
} = await import("../server/src/actions.ts");
if (piCompleteMarkedDone({ status: { developer_completed: true } }) !== true) {
  console.log("FAIL: piCompleteMarkedDone misses a completed payment");
  process.exit(1);
}
if (piCompleteMarkedDone({ status: { developer_completed: false } }) !== false) {
  console.log("FAIL: piCompleteMarkedDone misses an uncompleted payment");
  process.exit(1);
}
if (piCompleteMarkedDone({}) !== null || piCompleteMarkedDone(null) !== null) {
  console.log("FAIL: piCompleteMarkedDone should return null for an unknown shape");
  process.exit(1);
}
console.log("PASS: piCompleteMarkedDone reads the /complete response");
const summary = piPaymentStateSummary({
  identifier: "test-pay",
  user_uid: "u1",
  amount: 2,
  memo: "x",
  direction: "app_to_user",
  status: {
    developer_approved: true,
    transaction_verified: false,
    developer_completed: false,
    cancelled: false,
    user_cancelled: false,
  },
  transaction: { txid: "abcdef0123456789", verified: false },
});
console.log("payment state summary:", summary);
for (const bit of ["approved=true", "tx_verified=false", "completed=false", "tx=abcdef012345"]) {
  if (!summary.includes(bit)) {
    console.log(`FAIL: state summary missing "${bit}"`);
    process.exit(1);
  }
}
console.log("PASS: piPaymentStateSummary names the real Pi state");

// 5. On-chain payout proof (pure matcher, stubbed Horizon records — no
// live Pi): source/destination/amount/memo must ALL match the payout.
const { matchPayoutTx } = await import("../server/src/privileged.ts");
const expectedTx = {
  source: "GD5Z3JB7OX6Y43GFBAZTFDLZSTDZN7EVTOS2YY3664MPFS6BC2L2ICN5",
  destination: "GB4ALLD22UTKMZFLI5IUPRQJAY3HAJX52H6VR2MXA7H553PVELXF5REL",
  amountPi: 2,
  memo: "SKAFGlXYiODz1Pgn7GA9YE75Kxep",
};
const goodTx = {
  found: true,
  source: expectedTx.source,
  destination: expectedTx.destination,
  amount: "2.0000000",
  memo: "SKAFGlXYiODz1Pgn7GA9YE75Kxep",
  memoType: "text",
};
const txCases = [
  ["exact match (Horizon amount string)", goodTx, true, []],
  ["amount as short decimal", { ...goodTx, amount: "2.0" }, true, []],
  [
    "tx not found",
    { found: false },
    false,
    ["المعاملة مش موجودة على الشبكة"],
  ],
  [
    "wrong source",
    { ...goodTx, source: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
    false,
    ["المصدر مش محفظة التطبيق"],
  ],
  [
    "wrong destination",
    { ...goodTx, destination: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
    false,
    ["الوجهة مش محفظة الفريلانسر"],
  ],
  [
    "wrong amount",
    { ...goodTx, amount: "1.5000000" },
    false,
    ["المبلغ على الشبكة"],
  ],
  [
    "wrong memo",
    { ...goodTx, memo: "OTHERPAYMENTID1234567890" },
    false,
    ["الملاحظة (memo)"],
  ],
  [
    "non-text memo",
    { ...goodTx, memoType: "hash" },
    false,
    ["الملاحظة (memo)"],
  ],
];
for (const [name, tx, wantOk, wantBits] of txCases) {
  const res = matchPayoutTx(tx, expectedTx);
  if (res.ok !== wantOk) {
    console.log(`FAIL: matchPayoutTx "${name}" ok=${res.ok}, want ${wantOk}`);
    process.exit(1);
  }
  for (const bit of wantBits) {
    if (!res.mismatches.join(" ").includes(bit)) {
      console.log(`FAIL: matchPayoutTx "${name}" mismatches missing "${bit}"`);
      process.exit(1);
    }
  }
  console.log(`PASS: matchPayoutTx "${name}"`);
}
console.log("ALL PAYOUT-GUARD CHECKS PASSED");
