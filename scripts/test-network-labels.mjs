// PiGigz network-label + commission-promo regression checks (2027-01-01).
// Pure-function, migration and static checks; no Pi, no money moves.
// Run: bun ./scripts/test-network-labels.mjs
import { readFileSync } from "node:fs";
import { Database } from "bun:sqlite";

const actions = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");
const app = readFileSync(new URL("../client/src/App.tsx", import.meta.url), "utf8");
const migration = readFileSync(
  new URL("../drizzle/0018_order_network_and_promo.sql", import.meta.url),
  "utf8",
);
let fails = 0;
const check = (name, ok) => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}`);
  if (!ok) fails++;
};

const { commissionSplit, moneyLabel, storedNetwork } = await import(
  "../server/src/actions.ts"
);

// Stored network wins; legacy/null rows are Testnet, never claimed Mainnet.
check("stored testnet", storedNetwork({ network: "testnet" }) === "testnet");
check("stored mainnet", storedNetwork({ network: "mainnet" }) === "mainnet");
check("legacy null is testnet", storedNetwork({ network: null }) === "testnet");
check("missing is testnet", storedNetwork({}) === "testnet");
check("testnet label explicit", moneyLabel(1, "testnet") === "1 Test Pi (Testnet)");
check("mainnet label pi", moneyLabel(1, "mainnet") === "1 π");

// Normal commission is 10% deducted from the escrowed amount; the promo
// path (server-side, first 3 completed) is what makes a full release right.
const split = commissionSplit(1);
check("1 Pi normal split 0.1/0.9", split.commissionPi === 0.1 && split.sellerNetPi === 0.9);
check("promo claim is atomic + capped at 3", /promoFreeUsed.*\+ 1/.test(actions) && /lt\(schema\.users\.promoFreeUsed, FIRST_FREE_ORDERS\)/.test(actions));
check("approve writes promo flag with completion", /commissionFreePromo: promo \? 1 : 0/.test(actions));
check("dispute release writes promo flag", /commissionFreePromo: 1/.test(actions));

// Migration: legacy orders become Testnet; only completed 0-commission
// full-net orders are marked promo (tonight's 1.0 -> 1.0 order included).
const db = new Database(":memory:");
db.exec(`
  CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT, commission_pi REAL, seller_net_pi REAL, amount_pi REAL);
  CREATE TABLE payment_intents (id INTEGER PRIMARY KEY);
  INSERT INTO orders VALUES
    (1, 'completed', 0, 1, 1),
    (2, 'completed', 0.1, 0.9, 1),
    (3, 'awaiting_delivery', 0.1, 0.9, 1),
    (4, 'cancelled', 0, 0, 1);
  INSERT INTO payment_intents VALUES (1);
`);
for (const stmt of migration.split("--> statement-breakpoint")) {
  const sql = stmt.replace(/^--.*$/gm, "").trim();
  if (sql) db.exec(sql);
}
const rows = db.query("SELECT id, network, commission_free_promo AS promo FROM orders ORDER BY id").all();
check("migration legacy network testnet", rows.every((r) => r.network === "testnet"));
check("migration promo only full-net completed", rows.map((r) => r.promo).join(",") === "1,0,0,0");
check(
  "migration intent network testnet",
  db.query("SELECT network FROM payment_intents WHERE id=1").get().network === "testnet",
);

// Network binding on every money exit/entry.
check("payout network guard", /Network binding: escrow paid on Testnet/.test(actions));
check("refund network guard", (actions.match(/network_mismatch/g) ?? []).length >= 4);
check("approve network guard", /storedNetwork\(intent\) !== cfg\.network/.test(actions));
check("wallet totals filtered by network", /Totals never mix Test Pi with real Pi/.test(actions));
check("stats volume filtered by network", /storedNetwork\(o\) === cfg\.network/.test(actions));
check("order shape carries network+promo", /network: z\.enum\(\["testnet", "mainnet"\]\),\n  commissionFreePromo: z\.boolean\(\)/.test(actions));
check("wallet history carries network+promo", /commissionFreePromo: promoOf\(o\)/.test(actions));

// Client: server network, not hostname; Test Pi formatting; EN/AR/ES copy.
check("client money network from server config", /paymentConfig\.data\?\.network/.test(app));
check("client fmtPi testnet", /network === "testnet" \? `\$\{amount\} Test Pi`/.test(app));
check("receipt shows network row", /t\.receiptNetwork/.test(app));
check("receipt shows commission row", /t\.receiptCommission/.test(app));
check("promo applied EN", app.includes("first-3-completed-orders promo applied"));
check("promo applied AR", app.includes("برومو أول 3 طلبات مكتملة"));
check("promo applied ES", app.includes("promoción de los primeros 3 pedidos completados"));
check("mismatch banner EN/AR/ES", app.includes("server is currently running on") && app.includes("السيرفر شغال دلوقتي على") && app.includes("el servidor está funcionando en"));
check("no app5122 anywhere in client", !app.includes("app5122"));
check("payment sheet not hardcoded Testnet", !app.includes("· Testnet</span>"));

if (fails) {
  console.log(`${fails} NETWORK-LABEL CHECKS FAILED`);
  process.exit(1);
}
console.log("ALL NETWORK-LABEL CHECKS PASSED");
