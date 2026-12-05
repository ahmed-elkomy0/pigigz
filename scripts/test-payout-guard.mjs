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
  ["tx not found", { found: false }, false, ["tx_not_found"]],
  [
    "wrong source",
    { ...goodTx, source: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
    false,
    ["bad_source"],
  ],
  [
    "wrong destination",
    { ...goodTx, destination: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
    false,
    ["bad_destination"],
  ],
  ["wrong amount", { ...goodTx, amount: "1.5000000" }, false, ["bad_amount"]],
  [
    "wrong memo",
    { ...goodTx, memo: "OTHERPAYMENTID1234567890" },
    false,
    ["bad_memo"],
  ],
  ["non-text memo", { ...goodTx, memoType: "hash" }, false, ["bad_memo"]],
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
// 6. Payout errors are stored as stable codes and localized by the UI
// language — the headline must never be Arabic in the English UI, Pi's
// recorded address must surface for the guard, and "Pi: Pi …" must never
// render (one rule: never add a prefix, strip a single leading "Pi: ").
const {
  PAYOUT_ERROR_CODES: serverCodes,
  payoutErrorCode,
  encodePayoutError,
} = await import("../server/src/actions.ts");
const {
  PAYOUT_ERROR_CODES: clientCodes,
  formatPayoutError,
  stripPiPrefix,
} = await import("../client/src/payoutErrors.ts");
if (JSON.stringify([...serverCodes]) !== JSON.stringify([...clientCodes])) {
  console.log("FAIL: server/client payout error code lists differ");
  process.exit(1);
}
console.log("PASS: server/client payout error code lists match");
if (
  payoutErrorCode("pi_wallet_not_visible", "to=GBUBNEJ3…") !==
  "pi_wallet_not_visible:to=GBUBNEJ3…"
) {
  console.log("FAIL: payoutErrorCode does not build code:detail");
  process.exit(1);
}
if (payoutErrorCode("seller_wallet_unknown") !== "seller_wallet_unknown") {
  console.log("FAIL: payoutErrorCode without detail is not the bare code");
  process.exit(1);
}
if (
  encodePayoutError(
    new Error("pi_wallet_not_visible:to=GBUBNEJ3…"),
  ) !== "pi_wallet_not_visible:to=GBUBNEJ3…"
) {
  console.log("FAIL: encodePayoutError does not pass a coded error through");
  process.exit(1);
}
if (
  encodePayoutError(
    new Error("You need to complete the ongoing payment first to create a new one"),
  ) !== "pi_ongoing_payment"
) {
  console.log("FAIL: encodePayoutError does not code the ongoing-payment error");
  process.exit(1);
}
if (
  encodePayoutError(new Error("Pi: Pi API returned 400")) !==
  "Pi: Pi API returned 400"
) {
  console.log("FAIL: encodePayoutError rewrote a raw Pi error");
  process.exit(1);
}
console.log("PASS: payout error codes encode on the server");
// Localized string records, copied from the App i18n — the test asserts
// the mapping produces exactly these headlines in each language.
const payoutStringsEn = {
  pi_wallet_not_visible:
    "Pi can't see the freelancer's wallet yet — wait a bit and try again.",
  seller_wallet_unknown:
    "The freelancer's wallet address is unknown — the freelancer needs to sign in again and approve the wallet-address permission, then retrying will complete the payout.",
  pi_no_payout_id: "Pi didn't return a payout id for the freelancer.",
  seller_no_pi_account:
    "The freelancer has no Pi account linked to this order, so automatic payout isn't available — the payout is done manually.",
  payout_pending_seed:
    "Payout pending: the developer hasn't set PI_WALLET_SEED in the server secrets yet, so the app can't pay the freelancer.",
  pi_complete_not_marked:
    "Pi returned the payout confirmation without marking it completed.",
  no_chain_tx:
    "There's no on-chain transaction for this payout — try the plain retry first.",
  chain_tx_mismatch:
    "The on-chain transaction doesn't match the payout — it wasn't recorded as completed.",
  pi_ongoing_payment:
    "An earlier payment on Pi is still unfinished — it has to be completed or cancelled first.",
  pi_payments_disabled:
    "Real Pi payments aren't enabled on the server: the developer hasn't set PI_NETWORK_API_KEY in the server secrets yet.",
  piStateLabel: "Pi payment state:",
  piRecordedToLabel: "Address on Pi's record:",
  piStateUnreadable: "and Pi's payment state couldn't be read",
  txMismatch: {
    tx_not_found: "The transaction isn't on the network",
    bad_source: "The source isn't the app wallet",
    bad_destination: "The destination isn't the freelancer's wallet",
    bad_amount: "The on-chain amount doesn't match the payout",
    bad_memo: "The memo doesn't match the payout id",
  },
};
const payoutStringsAr = {
  pi_wallet_not_visible:
    "Pi لسه مش شايف محفظة الفريلانسر — استنى شوية وحاول تاني.",
  seller_wallet_unknown:
    "عنوان محفظة الفريلانسر مش معروف — لازم الفريلانسر يسجّل دخول من جديد ويوافق على صلاحية عنوان المحفظة، وبعدين إعادة المحاولة هتكمل الدفع.",
  pi_no_payout_id: "Pi لم يرجع معرّف دفعة للفريلانسر.",
  seller_no_pi_account:
    "الفريلانسر ملوش حساب Pi مربوط بالطلب، فالدفع التلقائي مش متاح — الدفع بيتم يدويًا.",
  payout_pending_seed:
    "الدفعة معلّقة: المطوّر لسه محطش PI_WALLET_SEED في إعدادات أسرار السيرفر عشان التطبيق يقدر يدفع للفريلانسر.",
  pi_complete_not_marked:
    "Pi رجّع تأكيد الدفعة من غير ما يعلّمها مكتملة.",
  no_chain_tx:
    "مفيش معاملة على الشبكة للدفعة دي — جرّب إعادة المحاولة العادية الأول.",
  chain_tx_mismatch:
    "المعاملة على الشبكة مش مطابقة للدفعة — الدفع متسجّلش مكتمل.",
  pi_ongoing_payment:
    "في دفعة قديمة لسه مخلصتش عند Pi — لازم تتقفل الأول.",
  pi_payments_disabled:
    "الدفع الحقيقي بـ Pi مش مفعّل على السيرفر: المطوّر لسه محطش PI_NETWORK_API_KEY في إعدادات أسرار السيرفر.",
  piStateLabel: "حالة الدفعة عند Pi:",
  piRecordedToLabel: "العنوان المسجّل عند Pi:",
  piStateUnreadable: "وتعذّر قراءة حالة الدفعة من Pi",
  txMismatch: {
    tx_not_found: "المعاملة مش موجودة على الشبكة",
    bad_source: "المصدر مش محفظة التطبيق",
    bad_destination: "الوجهة مش محفظة الفريلانسر",
    bad_amount: "المبلغ على الشبكة مش مطابق للدفعة",
    bad_memo: "الملاحظة (memo) مش مطابقة لمعرّف الدفعة",
  },
};
function checkPayoutFormat(name, got, wantHeadline, wantDetail) {
  if (!got || got.headline !== wantHeadline || got.detail !== wantDetail) {
    console.log(`FAIL: formatPayoutError "${name}"`);
    console.log("  got:", JSON.stringify(got));
    console.log("  want:", JSON.stringify({ headline: wantHeadline, detail: wantDetail }));
    process.exit(1);
  }
  console.log(`PASS: formatPayoutError "${name}"`);
}
checkPayoutFormat(
  "guard EN (address prefix as detail)",
  formatPayoutError("pi_wallet_not_visible:to=GBUBNEJ3…", payoutStringsEn),
  "Pi can't see the freelancer's wallet yet — wait a bit and try again.",
  "Address on Pi's record: GBUBNEJ3…",
);
checkPayoutFormat(
  "guard AR (address prefix as detail)",
  formatPayoutError("pi_wallet_not_visible:to=GBUBNEJ3…", payoutStringsAr),
  "Pi لسه مش شايف محفظة الفريلانسر — استنى شوية وحاول تاني.",
  "العنوان المسجّل عند Pi: GBUBNEJ3…",
);
checkPayoutFormat(
  "seller wallet unknown EN",
  formatPayoutError("seller_wallet_unknown", payoutStringsEn),
  "The freelancer's wallet address is unknown — the freelancer needs to sign in again and approve the wallet-address permission, then retrying will complete the payout.",
  null,
);
checkPayoutFormat(
  "seller wallet unknown AR",
  formatPayoutError("seller_wallet_unknown", payoutStringsAr),
  "عنوان محفظة الفريلانسر مش معروف — لازم الفريلانسر يسجّل دخول من جديد ويوافق على صلاحية عنوان المحفظة، وبعدين إعادة المحاولة هتكمل الدفع.",
  null,
);
checkPayoutFormat(
  "ongoing payment EN",
  formatPayoutError("pi_ongoing_payment", payoutStringsEn),
  "An earlier payment on Pi is still unfinished — it has to be completed or cancelled first.",
  null,
);
checkPayoutFormat(
  "ongoing payment AR",
  formatPayoutError("pi_ongoing_payment", payoutStringsAr),
  "في دفعة قديمة لسه مخلصتش عند Pi — لازم تتقفل الأول.",
  null,
);
checkPayoutFormat(
  "complete-not-marked EN (state suffix localized)",
  formatPayoutError(
    "pi_complete_not_marked — حالة الدفعة عند Pi: approved=true tx_verified=false completed=false cancelled=false user_cancelled=false tx=85054999d16… ok=false to=GB4ALLD…",
    payoutStringsEn,
  ),
  "Pi returned the payout confirmation without marking it completed.",
  "Pi payment state: approved=true tx_verified=false completed=false cancelled=false user_cancelled=false tx=85054999d16… ok=false to=GB4ALLD…",
);
checkPayoutFormat(
  "chain mismatch EN (coded mismatch list)",
  formatPayoutError("chain_tx_mismatch:bad_source;bad_memo", payoutStringsEn),
  "The on-chain transaction doesn't match the payout — it wasn't recorded as completed.",
  "The source isn't the app wallet؛ The memo doesn't match the payout id",
);
checkPayoutFormat(
  "chain mismatch AR (coded mismatch list)",
  formatPayoutError("chain_tx_mismatch:bad_source;bad_memo", payoutStringsAr),
  "المعاملة على الشبكة مش مطابقة للدفعة — الدفع متسجّلش مكتمل.",
  "المصدر مش محفظة التطبيق؛ الملاحظة (memo) مش مطابقة لمعرّف الدفعة",
);
checkPayoutFormat(
  "raw Pi error EN (no double Pi prefix, state label localized)",
  formatPayoutError(
    "Pi: Pi API returned 400 — حالة الدفعة عند Pi: approved=true tx_verified=false completed=false cancelled=false user_cancelled=false tx=85054999d16… ok=false to=GB4ALLD…",
    payoutStringsEn,
  ),
  "Pi API returned 400",
  "Pi payment state: approved=true tx_verified=false completed=false cancelled=false user_cancelled=false tx=85054999d16… ok=false to=GB4ALLD…",
);
checkPayoutFormat(
  "raw Pi error AR (no double Pi prefix, state label kept)",
  formatPayoutError(
    "Pi: Pi API returned 400 — حالة الدفعة عند Pi: approved=true tx_verified=false completed=false cancelled=false user_cancelled=false tx=85054999d16… ok=false to=GB4ALLD…",
    payoutStringsAr,
  ),
  "Pi API returned 400",
  "حالة الدفعة عند Pi: approved=true tx_verified=false completed=false cancelled=false user_cancelled=false tx=85054999d16… ok=false to=GB4ALLD…",
);
checkPayoutFormat(
  "old Arabic row passes through verbatim",
  formatPayoutError(
    "عنوان محفظة الفريلانسر مش معروف — لازم الفريلانسر يسجّل دخول من جديد.",
    payoutStringsEn,
  ),
  "عنوان محفظة الفريلانسر مش معروف — لازم الفريلانسر يسجّل دخول من جديد.",
  null,
);
if (stripPiPrefix("Pi لسه مش شايف محفظة الفريلانسر") !== "Pi لسه مش شايف محفظة الفريلانسر") {
  console.log("FAIL: stripPiPrefix mangled a message that merely starts with Pi");
  process.exit(1);
}
if (stripPiPrefix("Pi API returned 400") !== "Pi API returned 400") {
  console.log("FAIL: stripPiPrefix mangled 'Pi API returned 400'");
  process.exit(1);
}
if (stripPiPrefix("Pi: Pi API returned 400") !== "Pi API returned 400") {
  console.log("FAIL: stripPiPrefix did not strip one leading 'Pi: '");
  process.exit(1);
}
console.log("PASS: no-double-Pi-prefix rule");
if (formatPayoutError(null, payoutStringsEn) !== null) {
  console.log("FAIL: formatPayoutError(null) is not null");
  process.exit(1);
}
console.log("PASS: payout error localization (both locales)");

console.log("ALL PAYOUT-GUARD CHECKS PASSED");
