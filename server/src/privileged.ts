import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";
import {
  Asset,
  Horizon,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

/**
 * Host-only Pi payment capabilities. The secrets live ONLY in server
 * environment variables, entered by the developer in the secret manager —
 * never in code, chat, the database, or any action response:
 *   PI_NETWORK_API_KEY — the app's Server API Key from the Pi Developer
 *     Portal, used as `Authorization: Key …` against the Pi Platform API.
 *   PI_WALLET_SEED — the app wallet's secret seed, used only here to sign
 *     the app_to_user payout transaction on the Pi blockchain.
 *   PI_NETWORK — "mainnet" or "testnet" (default): picks the Pi blockchain
 *     horizon + network passphrase, so one codebase deploys to both.
 * Action code never sees either value: it only gets booleans, parsed Pi
 * API responses, and transaction ids back.
 */
export const privileged = definePrivilegedContracts({
  piConfig: {
    request: z.object({}),
    response: z.object({
      paymentsEnabled: z.boolean(),
      payoutsEnabled: z.boolean(),
      network: z.enum(["testnet", "mainnet"]),
    }),
  },
  piApi: {
    request: z.object({
      path: z.string().min(1).max(300),
      method: z.enum(["GET", "POST"]),
      body: z.record(z.string(), z.unknown()).optional(),
    }),
    response: z.object({ data: z.record(z.string(), z.unknown()) }),
  },
  piSubmitPayout: {
    request: z.object({
      destination: z.string().min(40).max(64),
      amountPi: z.number().positive().max(100000),
      paymentId: z.string().min(1).max(128),
    }),
    response: z.object({ txid: z.string() }),
    timeoutMs: 60000,
  },
  /** Read-only on-chain proof for a payout: fetches the submitted tx from
   *  Horizon and checks it against the expected payout (source = app
   *  wallet, destination, amount, memo = payout id). Never submits. */
  verifyPayoutTx: {
    request: z.object({
      txid: z.string().min(1).max(128),
      destination: z.string().min(40).max(64),
      amountPi: z.number().positive().max(100000),
      paymentId: z.string().min(1).max(128),
    }),
    response: z.object({
      ok: z.boolean(),
      mismatches: z.array(z.string()),
      tx: z.object({
        found: z.boolean(),
        source: z.string().optional(),
        destination: z.string().optional(),
        amount: z.string().optional(),
        memo: z.string().optional(),
        memoType: z.string().optional(),
      }),
    }),
    timeoutMs: 30000,
  },
});

const PI_API_BASE = "https://api.minepi.com/v2";

function serverEnv(name: string): string | null {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : null;
}

/**
 * Pi blockchain API — network-aware via the PI_NETWORK env var so ONE
 * codebase deploys to both networks:
 *   PI_NETWORK=mainnet → Pi Mainnet (api.mainnet.minepi.com, "Pi Network")
 *   unset / anything else → Pi Testnet (default, keeps Testnet working)
 */
const PI_NETWORK = (serverEnv("PI_NETWORK") ?? "testnet").toLowerCase();
const IS_MAINNET = PI_NETWORK === "mainnet";
const PI_HORIZON_URL = IS_MAINNET
  ? "https://api.mainnet.minepi.com"
  : "https://api.testnet.minepi.com";
const PI_NETWORK_PASSPHRASE = IS_MAINNET ? "Pi Network" : "Pi Testnet";

/** Stellar amounts are strings with at most 7 decimal places. */
function stellarAmount(n: number): string {
  return n.toFixed(7).replace(/0+$/, "").replace(/\.$/, ".0");
}

/** Horizon answers 404 for an account that does not exist (yet). Exported
 *  for unit tests — the payout flow depends on this exact shape. */
export function isHorizonNotFound(e: unknown): boolean {
  const status =
    (e as { response?: { status?: unknown } })?.response?.status ??
    (e as { status?: unknown })?.status;
  if (status === 404) return true;
  const msg = e instanceof Error ? e.message : "";
  return /not found/i.test(msg);
}

/**
 * Stellar SDK v17 hides Horizon's result_codes behind a generic message —
 * surface them so the stored payoutError names the failure instead of
 * saying only "400 Bad Request". Exported for unit tests.
 */
export function stellarFailureDetail(e: unknown): string {
  const fallback = e instanceof Error ? e.message : "unknown error";
  const data = (e as { response?: { data?: unknown } })?.response?.data as
    | {
        extras?: {
          result_codes?: { transaction?: string; operations?: string[] };
        };
      }
    | undefined;
  const codes = data?.extras?.result_codes;
  if (!codes) return fallback;
  const ops = (codes.operations ?? []).join(",");
  const detail = `فشل إرسال الدفعة على الشبكة (${codes.transaction ?? "?"}${ops ? ` / ${ops}` : ""})`;
  return `${detail} — ${fallback}`.slice(0, 300);
}

/**
 * Pure on-chain payout check (exported for unit tests): does a Horizon
 * transaction match the payout it claims to be? All four fields must
 * match — source is the app wallet, destination the seller, amount the
 * net payout, memo the Pi payout id. Amounts compare numerically so
 * Horizon's "2.0000000" equals 2.
 */
export type PayoutTxRecord = {
  found: boolean;
  /** Horizon `successful` flag: a failed tx lists its operations but moved no money. */
  successful?: boolean;
  source?: string;
  destination?: string;
  amount?: string;
  memo?: string;
  memoType?: string;
};

export function matchPayoutTx(
  tx: PayoutTxRecord,
  expected: { source: string; destination: string; amountPi: number; memo: string },
): { ok: boolean; mismatches: string[] } {
  const mismatches: string[] = [];
  if (!tx.found) {
    // Stable codes (not sentences): the client maps each to a localized
    // line, so a chain mismatch reads right in either UI language.
    mismatches.push("tx_not_found");
    return { ok: false, mismatches };
  }
  // A failed on-chain tx still appears on Horizon with its operations,
  // but no Pi moved — it must never count as a paid payout/refund.
  if (tx.successful === false) mismatches.push("tx_failed");
  if (tx.source !== expected.source) mismatches.push("bad_source");
  if (tx.destination !== expected.destination)
    mismatches.push("bad_destination");
  const amount = tx.amount === undefined ? NaN : Number(tx.amount);
  if (!Number.isFinite(amount) || Math.abs(amount - expected.amountPi) > 1e-7)
    mismatches.push("bad_amount");
  if (tx.memoType !== "text" || tx.memo !== expected.memo)
    mismatches.push("bad_memo");
  return { ok: mismatches.length === 0, mismatches };
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  piConfig() {
    const apiKey = serverEnv("PI_NETWORK_API_KEY");
    const seed = serverEnv("PI_WALLET_SEED");
    // Mainnet money gate (2026-12-27): on Mainnet, keys alone never turn
    // real money on. The operator must ALSO set PIGIGZ_MAINNET_MONEY=1
    // as a deliberate, separate act after listing/outgoing-wallet steps.
    // Testnet is unaffected so A2U recipient testing keeps working.
    const mainnetGateOpen =
      !IS_MAINNET || serverEnv("PIGIGZ_MAINNET_MONEY") === "1";
    return {
      paymentsEnabled: !!apiKey && mainnetGateOpen,
      payoutsEnabled: !!(apiKey && seed) && mainnetGateOpen,
      network: IS_MAINNET ? ("mainnet" as const) : ("testnet" as const),
    };
  },

  async piApi({ path, method, body }) {
    if (IS_MAINNET && serverEnv("PIGIGZ_MAINNET_MONEY") !== "1")
      throw new Error("pi_payments_disabled");
    const apiKey = serverEnv("PI_NETWORK_API_KEY");
    if (!apiKey)
      throw new Error(
        "الدفع الحقيقي بـ Pi مش مفعّل على السيرفر: المطوّر لسه محطش PI_NETWORK_API_KEY في إعدادات أسرار السيرفر.",
      );
    const res = await fetch(`${PI_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Key ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const msg =
        typeof data.error_message === "string"
          ? data.error_message
          : typeof data.message === "string"
            ? data.message
            : `Pi API returned ${res.status}`;
      throw new Error(`Pi: ${msg}`);
    }
    return { data };
  },

  async piSubmitPayout({ destination, amountPi, paymentId }) {
    if (IS_MAINNET && serverEnv("PIGIGZ_MAINNET_MONEY") !== "1")
      throw new Error("pi_payments_disabled");
    const seed = serverEnv("PI_WALLET_SEED");
    if (!seed)
      throw new Error(
        "محفظة التطبيق مش مهيأة على السيرفر: المطوّر لسه محطش PI_WALLET_SEED في إعدادات أسرار السيرفر.",
      );
    const horizon = new Horizon.Server(PI_HORIZON_URL);
    const source = Keypair.fromSecret(seed);
    if (destination === source.publicKey())
      throw new Error("chain_tx_mismatch:destination_is_app_wallet");
    // Wallet-existence check (2026-12-01): a seller must create/activate
    // their Pi wallet on-chain BEFORE the payout is attempted — submitting
    // to a nonexistent account fails with a cryptic 400. Fail here with a
    // clear message instead; the retry resumes from the stored payout id
    // once the wallet exists, and nothing is submitted twice.
    try {
      await horizon.loadAccount(destination);
    } catch (e) {
      if (isHorizonNotFound(e)) {
        throw new Error(
          "محفظة الفريلانسر لسه مش مفعّلة على الشبكة — لازم يفتح محفظة Pi الأول وبعدين نعيد المحاولة.",
        );
      }
      throw e;
    }
    // Double-pay guard (2026-12-27): a previous attempt may have landed
    // on-chain while its response (or our DB write of the txid) was lost.
    // The payout memo is the Pi payment id, unique per order/refund, so
    // search the app wallet's recent transactions for that memo BEFORE
    // submitting anything. A matching tx is adopted, never duplicated;
    // a memo match with different destination/amount aborts loudly.
    // If the search itself fails we do not submit blind.
    {
      type TxPage = {
        records: Array<{
          hash?: string;
          memo?: string;
          memo_type?: string;
          source_account?: string;
          successful?: boolean;
        }>;
        next?: () => Promise<TxPage>;
      };
      let page = (await horizon
        .transactions()
        .forAccount(source.publicKey())
        .order("desc")
        .limit(200)
        .call()) as unknown as TxPage;
      for (let i = 0; i < 10 && page; i++) {
        for (const rec of page.records ?? []) {
          if (rec.memo_type !== "text" || rec.memo !== paymentId) continue;
          // Someone else's tx carrying our memo (the payment id is not a
          // secret) is not our payout and must not block it forever.
          if (rec.source_account !== source.publicKey() || !rec.hash) continue;
          // A failed tx moved no money: keep searching, submit fresh.
          if (rec.successful === false) continue;
          const ops = await horizon.operations().forTransaction(rec.hash).call();
          const payments = (
            (ops as unknown as { records?: unknown[] }).records ?? []
          ).filter((r) => {
            const o = r as { type?: string; asset_type?: string };
            return o.type === "payment" && o.asset_type === "native";
          }) as Array<{ from?: string; to?: string; amount?: string }>;
          const op = payments[0];
          if (
            payments.length !== 1 ||
            !op ||
            op.from !== source.publicKey() ||
            op.to !== destination ||
            Math.abs(Number(op.amount) - amountPi) > 1e-7
          )
            throw new Error("chain_tx_mismatch:existing_memo_tx_differs");
          return { txid: rec.hash };
        }
        page = page.next ? await page.next() : (null as unknown as TxPage);
      }
    }
    const account = await horizon.loadAccount(source.publicKey());
    let fee = "100000";
    try {
      // Cap the fee (stroops; 100000 = 0.01 Pi): a congestion spike must
      // not eat the escrow float. Above the cap the tx fails cleanly
      // with tx_insufficient_fee and the retry pays later, cheaper.
      fee = String(Math.min(await horizon.fetchBaseFee(), 200000));
    } catch {
      /* keep the default base fee */
    }
    const tx = new TransactionBuilder(account, {
      fee,
      networkPassphrase: PI_NETWORK_PASSPHRASE,
    })
      .addOperation(
        Operation.payment({
          destination,
          asset: Asset.native(),
          amount: stellarAmount(amountPi),
        }),
      )
      .addMemo(Memo.text(paymentId))
      .setTimeout(180)
      .build();
    tx.sign(source);
    let submitted: { hash: string };
    try {
      submitted = await horizon.submitTransaction(tx);
    } catch (e) {
      // Surface Horizon's result_codes (tx_failed / op_no_destination / …)
      // so the stored payoutError names the failure.
      throw new Error(stellarFailureDetail(e));
    }
    return { txid: submitted.hash };
  },

  async verifyPayoutTx({ txid, destination, amountPi, paymentId }) {
    const seed = serverEnv("PI_WALLET_SEED");
    if (!seed)
      throw new Error(
        "محفظة التطبيق مش مهيأة على السيرفر: المطوّر لسه محطش PI_WALLET_SEED في إعدادات أسرار السيرفر.",
      );
    const source = Keypair.fromSecret(seed).publicKey();
    const horizon = new Horizon.Server(PI_HORIZON_URL);
    let txRecord: {
      source_account?: string;
      memo?: string;
      memo_type?: string;
      successful?: boolean;
    };
    try {
      txRecord = await horizon.transactions().transaction(txid).call();
    } catch (e) {
      if (isHorizonNotFound(e))
        return {
          ok: false,
          mismatches: ["المعاملة مش موجودة على الشبكة"],
          tx: { found: false },
        };
      throw e;
    }
    // The payment operation carries from/to/amount; the tx record itself
    // carries source + memo. A payout tx has exactly one native payment.
    let op: { from?: string; to?: string; amount?: string } | null = null;
    try {
      const ops = await horizon.operations().forTransaction(txid).call();
      const records = (ops as unknown as { records?: unknown[] }).records ?? [];
      for (const r of records) {
        const rec = r as {
          type?: string;
          asset_type?: string;
          from?: string;
          to?: string;
          amount?: string;
        };
        if (rec.type === "payment" && rec.asset_type === "native") {
          if (op) {
            // More than one native payment: not a payout tx we made.
            op = { from: "multiple", to: "multiple", amount: "0" };
            break;
          }
          op = { from: rec.from, to: rec.to, amount: rec.amount };
        }
      }
    } catch {
      /* operations lookup failed — the matcher below reports the gap */
    }
    const tx: PayoutTxRecord = {
      found: true,
      successful: txRecord.successful,
      source:
        op && op.from !== source ? `op_from:${op.from ?? "none"}` : txRecord.source_account,
      destination: op?.to,
      amount: op?.amount,
      memo: txRecord.memo,
      memoType: txRecord.memo_type,
    };
    const { ok, mismatches } = matchPayoutTx(tx, {
      source,
      destination,
      amountPi,
      memo: paymentId,
    });
    return { ok, mismatches, tx };
  },
});
