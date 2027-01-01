import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

const COMMISSION_RATE = 0.1;

/** First-3-orders promo (2026-11-28): each freelancer's first 3 completed orders pay 0% commission. */
const FIRST_FREE_ORDERS = 3;

/* ------------------------------------------------------------------ */
/* Real Pi payments (Pi Platform API)                                  */
/*                                                                     */
/* All secret handling lives in server/src/privileged.ts: the server   */
/* API key (PI_NETWORK_API_KEY) and the app wallet seed                */
/* (PI_WALLET_SEED) are read there from server environment variables   */
/* the developer enters in the secret manager — action code here only  */
/* ever receives booleans, parsed Pi API responses, and txids.         */
/* When the API key is not configured, the marketplace keeps running   */
/* the clearly labeled Testnet simulation exactly as before, and real  */
/* payments switch on automatically once the developer sets the vars.  */
/* ------------------------------------------------------------------ */

type PiPlatformPayment = {
  identifier: string;
  user_uid: string;
  amount: number;
  memo: string;
  metadata?: Record<string, unknown> | null;
  from_address?: string;
  to_address?: string;
  direction: string;
  status: {
    developer_approved: boolean;
    transaction_verified: boolean;
    developer_completed: boolean;
    cancelled: boolean;
    user_cancelled: boolean;
  };
  transaction?: { txid: string; verified: boolean } | null;
};

export type PiNetwork = "testnet" | "mainnet";

async function piConfig(ctx: Ctx): Promise<{
  paymentsEnabled: boolean;
  payoutsEnabled: boolean;
  network: PiNetwork;
}> {
  return await ctx.executePrivileged(privileged.piConfig, {});
}

/** Calls the Pi Platform API (https://api.minepi.com/v2) via the privileged handler that holds the server API key. */
async function piApi(
  ctx: Ctx,
  path: string,
  init: { method?: "GET" | "POST"; body?: Record<string, unknown> } = {},
): Promise<Record<string, unknown>> {
  const { data } = await ctx.executePrivileged(privileged.piApi, {
    path,
    method: init.method ?? "GET",
    body: init.body,
  });
  return data;
}

async function getPiPayment(
  ctx: Ctx,
  paymentId: string,
): Promise<PiPlatformPayment> {
  const data = await piApi(ctx, `/payments/${encodeURIComponent(paymentId)}`);
  return data as unknown as PiPlatformPayment;
}

function roundPi(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Stored order/intent network; legacy rows predate the column and are
 *  Testnet (no Mainnet money had ever moved before it existed). */
export function storedNetwork(row: { network?: PiNetwork | null }): PiNetwork {
  return row.network === "mainnet" ? "mainnet" : "testnet";
}

/** Notification money label: Testnet money is never a bare π. */
export function moneyLabel(amount: number, network: PiNetwork): string {
  return network === "testnet" ? `${amount} Test Pi (Testnet)` : `${amount} π`;
}

/**
 * Exact money binding (2026-12-29): a Pi payment amount must equal the
 * intent amount to within one stroop (1e-7 Pi, float noise only). The
 * old roundPi-to-4dp comparison let a payment up to ~0.00005 Pi short
 * (or over) pass as "exact".
 */
export function amountsEqual(a: number, b: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-7;
}

/**
 * Commission split, single source of truth: 10% commission rounded to
 * 4dp, seller net = amount - commission, so commission + net always
 * equals the escrowed amount exactly (no Pi created or lost to rounding).
 */
export function commissionSplit(amountPi: number): {
  commissionPi: number;
  sellerNetPi: number;
} {
  const amount = roundPi(amountPi);
  const commissionPi = roundPi(amount * COMMISSION_RATE);
  return { commissionPi, sellerNetPi: roundPi(amount - commissionPi) };
}

/** Prices carry at most 4 decimal places so escrow math is exact. */
const pricePiShape = z
  .number()
  .min(0.1, "السعر الأدنى 0.1 Pi/Test Pi")
  .max(100000)
  .refine((n) => Math.abs(n * 10000 - Math.round(n * 10000)) < 1e-6, {
    message: "السعر بحد أقصى 4 أرقام عشرية",
  });

const categoryEnum = z.enum(schema.CATEGORIES);
const gigStatusEnum = z.enum(["active", "paused"]);
/**
 * Status a gig can carry in responses. The DB column also holds
 * "deleted" (soft delete), so response shapes must accept it even though
 * list endpoints filter deleted gigs out — otherwise the drizzle row type
 * ("active" | "paused" | "deleted") is not assignable to the shape.
 * The pause/reactivate REQUEST keeps gigStatusEnum (active/paused only);
 * deletion stays on deleteGig.
 */
const gigStatusResponseEnum = z.enum(["active", "paused", "deleted"]);
const orderStatusEnum = z.enum([
  "awaiting_delivery",
  "delivered",
  "completed",
  "cancelled",
  "disputed",
]);

/**
 * Simulation orders/payouts are LOCKED by default (security fix
 * 2026-12-25): they only run when the operator explicitly sets
 * PIGIGZ_ALLOW_SIMULATION=1 in the server env (local/Testnet demos).
 * Production never sets it, so an unpaid simulated order can never be
 * created there or reach a real payout.
 */
function simulationAllowed(): boolean {
  // Simulation is never allowed on Mainnet, whatever the env says.
  if (
    typeof process !== "undefined" &&
    (process.env?.PI_NETWORK ?? "").toLowerCase() === "mainnet"
  )
    return false;
  return (
    typeof process !== "undefined" &&
    process.env?.PIGIGZ_ALLOW_SIMULATION === "1"
  );
}

/**
 * Stellar/Pi StrKey validation with checksum (2026-12-27): a payout
 * address must be a real account id — version byte 0x30 ('G'), 32-byte
 * payload, CRC16-XModem checksum — not just G + 55 base32 chars. A
 * typo'd address that passes a regex would burn a freelancer's payout.
 */
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function isValidPiWalletAddress(addr: string): boolean {
  if (!/^G[A-Z2-7]{55}$/.test(addr)) return false;
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of addr) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) return false;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (bytes.length !== 35 || bytes[0] !== 0x30) return false;
  let crc = 0;
  for (let i = 0; i < 33; i++) {
    crc ^= (bytes[i] ?? 0) << 8;
    for (let j = 0; j < 8; j++)
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return bytes[33] === (crc & 0xff) && bytes[34] === ((crc >> 8) & 0xff);
}
async function assertSimulationAllowed(ctx: Ctx): Promise<void> {
  const cfg = await piConfig(ctx);
  if (cfg.paymentsEnabled || !simulationAllowed())
    throw new Error(
      "الدفع الحقيقي بـ Pi مش مفعّل على السيرفر لسه، والطلبات التجريبية مقفولة.",
    );
}
/** An order whose escrow payment Pi verified: the only kind that may pay out. */
function isVerifiedPaidOrder(order: {
  paymentStatus: string;
  piPaymentId: string | null;
  piTxid: string | null;
}): boolean {
  return (
    order.paymentStatus === "completed" &&
    Boolean(order.piPaymentId) &&
    Boolean(order.piTxid)
  );
}

/**
 * Identity as returned by the real Pi SDK on the client:
 * Pi.authenticate(["username", "payments", "wallet_address"]) ->
 * { accessToken, user: { uid, username, walletAddress? } }.
 * Every mutating action carries it, and the server re-checks it on each call
 * (see requirePiUser) instead of trusting a stored session.
 */
const piAuthShape = z.object({
  piUid: z.string().trim().min(1).max(128),
  username: z.string().trim().min(1).max(64),
  accessToken: z.string().trim().min(10).max(4096),
  walletAddress: z.string().trim().min(40).max(64).optional(),
});
type PiAuth = z.infer<typeof piAuthShape>;

const piUserShape = z.object({
  id: z.number(),
  piUid: z.string(),
  username: z.string(),
  verified: z.boolean(),
  gigCount: z.number(),
  boughtCount: z.number(),
  soldCount: z.number(),
});

/**
 * Verifies the Pi access token against the Pi Platform API (GET /v2/me with
 * the user's own token — this endpoint needs no app API key) and upserts the
 * local user row. FAIL-CLOSED (security fix 2026-12-25): any failure —
 * bad/expired token, uid/username mismatch, non-2xx, or Pi API unreachable —
 * rejects the call. Client-claimed identity is never accepted, so nobody can
 * impersonate another user (incl. the admin) by claiming their name.
 * Identity fields come from Pi's response, not the request body.
 */
async function requirePiUser(
  ctx: Ctx,
  auth: PiAuth,
): Promise<{ id: number; piUid: string; username: string; verified: boolean }> {
  let me: { uid?: string; username?: string; wallet_address?: string };
  try {
    const res = await fetch("https://api.minepi.com/v2/me", {
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok)
      throw new Error("توكن Pi غير صالح أو انتهى. سجّل خروج وادخل تاني من Pi Browser.");
    me = (await res.json()) as typeof me;
  } catch (e) {
    if (e instanceof Error && e.message.includes("توكن")) throw e;
    throw new Error("تعذّر التحقق من حساب Pi دلوقتي. حاول تاني بعد شوية.");
  }
  if (!me.uid || !me.username || me.uid !== auth.piUid || me.username !== auth.username)
    throw new Error("بيانات دخول Pi مش متطابقة. سجّل خروج وادخل تاني.");
  const piUid = me.uid;
  const username = me.username;
  const walletAddress =
    typeof me.wallet_address === "string" && me.wallet_address
      ? me.wallet_address
      : null;

  const db = ctx.db<typeof schema>();
  const existing = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.piUid, piUid))
    .limit(1);
  const now = new Date();
  if (existing[0]) {
    // A wallet address Pi itself returns is ownership-proven and wins
    // over a manually typed one; audit the change when it differs.
    const proven =
      walletAddress && isValidPiWalletAddress(walletAddress)
        ? walletAddress
        : null;
    await db
      .update(schema.users)
      .set({
        username,
        verified: 1,
        lastLoginAt: now,
        ...(proven
          ? {
              walletAddress: proven,
              walletSource: "pi" as const,
              walletUpdatedAt: now,
            }
          : {}),
      })
      .where(eq(schema.users.id, existing[0].id));
    if (proven && existing[0].walletAddress !== proven) {
      await db.insert(schema.walletAddressChanges).values({
        piUid,
        oldAddress: existing[0].walletAddress,
        newAddress: proven,
        source: "pi",
        createdAt: now,
      });
    }
    return { id: existing[0].id, piUid, username, verified: true };
  }
  const inserted = await db
    .insert(schema.users)
    .values({
      piUid,
      username,
      walletAddress:
        walletAddress && isValidPiWalletAddress(walletAddress)
          ? walletAddress
          : null,
      walletSource:
        walletAddress && isValidPiWalletAddress(walletAddress)
          ? ("pi" as const)
          : null,
      walletUpdatedAt:
        walletAddress && isValidPiWalletAddress(walletAddress) ? now : null,
      verified: 1,
      createdAt: now,
      lastLoginAt: now,
    })
    .returning({ id: schema.users.id });
  const row = inserted[0];
  if (!row) throw new Error("piLogin: insert returned no rows");
  return { id: row.id, piUid, username, verified: true };
}

/**
 * Loads an order and checks the caller is one of its two parties (buyer or
 * seller). Ownerless legacy orders (null uid) are manageable by NOBODY —
 * a null owner never matches a caller (IDOR fix 2026-12-25).
 */
async function loadOrderParty(
  ctx: Ctx,
  user: { piUid: string },
  orderId: number,
) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.id, orderId))
    .limit(1);
  const order = rows[0];
  if (!order) throw new Error("الطلب مش موجود");
  const isBuyer = order.buyerPiUid != null && order.buyerPiUid === user.piUid;
  const isSeller = order.sellerPiUid != null && order.sellerPiUid === user.piUid;
  if (!isBuyer && !isSeller)
    throw new Error("الشات والطلب ده متاحين لأطراف الطلب بس");
  return { order, isBuyer, isSeller };
}

/**
 * App owner / admin (Ahmed, Pi username ahmedd6131). Admin checks compare
 * the Pi identity's username from requirePiUser — a plain constant, not an
 * env var, because the admin is a single fixed owner identity, not a
 * secret; the privileged env config is reserved for secrets (API key,
 * wallet seed). If the admin ever changes, change this one line.
 */
const ADMIN_USERNAME = "ahmedd6131";
function isAdminUser(user: { username: string }): boolean {
  return user.username === ADMIN_USERNAME;
}

/**
 * Loads a suggestion thread and checks the caller may see it: the admin
 * sees every thread, a regular user only their own.
 */
async function loadSuggestionThread(
  ctx: Ctx,
  user: { piUid: string; username: string },
  threadId: number,
) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.suggestionThreads)
    .where(eq(schema.suggestionThreads.id, threadId))
    .limit(1);
  const thread = rows[0];
  if (!thread) throw new Error("الاقتراح مش موجود");
  const admin = isAdminUser(user);
  if (!admin && thread.ownerPiUid !== user.piUid)
    throw new Error("الاقتراح ده مش بتاعك");
  return { thread, admin };
}

/** Completed orders a freelancer needs before the verified badge shows. */
const VERIFIED_BADGE_MIN_COMPLETED = 3;

/**
 * Freelancer ranks (2026-11-28, approved by Ahmed): 5 game-style ranks,
 * computed LIVE from the seller's CURRENT completed-order count and CURRENT
 * average rating — BOTH conditions are required, and the rank DROPS as soon
 * as either falls below a rank's thresholds (no retention).
 *   برونزي Bronze: starting rank, no requirements
 *   فضي Silver: 3+ completed AND rating >= 4.0
 *   ذهبي Gold: 7+ AND rating >= 4.5
 *   بلاتيني Platinum: 15+ AND rating >= 4.7
 *   ماسي Diamond: 25+ AND rating >= 4.8
 */
const RANK_KINDS = ["bronze", "silver", "gold", "platinum", "diamond"] as const;
type RankKind = (typeof RANK_KINDS)[number];

function rankFor(completedOrders: number, avgRating: number | null): RankKind {
  if (avgRating == null) return "bronze";
  if (completedOrders >= 25 && avgRating >= 4.8) return "diamond";
  if (completedOrders >= 15 && avgRating >= 4.7) return "platinum";
  if (completedOrders >= 7 && avgRating >= 4.5) return "gold";
  if (completedOrders >= 3 && avgRating >= 4.0) return "silver";
  return "bronze";
}

type OrderRow = typeof schema.orders.$inferSelect;
type ReviewRow = typeof schema.reviews.$inferSelect;
type GigRow = typeof schema.gigs.$inferSelect;

type SellerStats = {
  avgRating: number | null;
  reviewCount: number;
  completedOrders: number;
  verified: boolean;
  rank: RankKind;
};

/**
 * One seller's stats from already-loaded rows: average rating across
 * their gigs' reviews (and order reviews), completed-order count, the
 * verified badge (3+ completed) and their live rank. Used by listGigs,
 * listOffers and getFreelancerProfile so cards and profiles always agree.
 */
function sellerStatsFor(
  piUid: string | null | undefined,
  orderRows: OrderRow[],
  reviewRows: ReviewRow[],
  gigRows: GigRow[],
): SellerStats {
  const empty: SellerStats = {
    avgRating: null,
    reviewCount: 0,
    completedOrders: 0,
    verified: false,
    rank: "bronze",
  };
  if (!piUid) return empty;
  const myOrders = orderRows.filter((o) => o.sellerPiUid === piUid);
  const completedOrders = myOrders.filter((o) => o.status === "completed").length;
  const gigIds = new Set(
    gigRows.filter((g) => g.sellerPiUid === piUid).map((g) => g.id),
  );
  const soldOrderIds = new Set(myOrders.map((o) => o.id));
  const myReviews = reviewRows.filter(
    (r) => (r.gigId != null && gigIds.has(r.gigId)) || soldOrderIds.has(r.orderId),
  );
  const avgRating = myReviews.length
    ? Math.round((myReviews.reduce((s, r) => s + r.rating, 0) / myReviews.length) * 10) /
      10
    : null;
  return {
    avgRating,
    reviewCount: myReviews.length,
    completedOrders,
    verified: completedOrders >= VERIFIED_BADGE_MIN_COMPLETED,
    rank: rankFor(completedOrders, avgRating),
  };
}

const NOTIFICATION_KINDS = [
  "new_order",
  "delivery",
  "order_approved",
  "new_offer",
  "suggestion_reply",
  "dispute",
  "refund",
] as const;
type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

type NotifyInput = {
  userPiUid: string | null | undefined;
  kind: NotificationKind;
  title: string;
  titleEn: string;
  body: string;
  bodyEn: string;
  refType?: "order" | "job_request" | "suggestion_thread" | null;
  refId?: number | null;
};

/**
 * Portfolio link / image-URL safety (2026-11-28, Ahmed: "اللينك يكون امان
 * مش اى لينك يتقبل"): a portfolio URL must be http(s), carry no embedded
 * credentials, point at no localhost/private IP, and belong to a trusted
 * portfolio/file host (or its subdomains). Anything else is rejected.
 */
const PORTFOLIO_LINK_HOSTS = [
  "behance.net",
  "dribbble.com",
  "artstation.com",
  "figma.com",
  "drive.google.com",
  "docs.google.com",
  "dropbox.com",
  "imgur.com",
  "pinterest.com",
  "linkedin.com",
  "github.com",
  "gitlab.com",
  "deviantart.com",
  "youtube.com",
  "youtu.be",
  "vimeo.com",
] as const;

function isPrivateOrLocalHost(host: string): boolean {
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "[::1]"
  )
    return true;
  // IPv6 literal.
  if (host.startsWith("[") && host.endsWith("]")) return true;
  // IPv4 literal — any bare IP is untrusted here (the allowlist below
  // rejects it too; this is explicit defense in depth).
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return true;
  return false;
}

function validatePortfolioUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (value === "") return { ok: true, url: "" };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: "الرابط مش صحيح" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "الرابط لازم يبدأ بـ http أو https" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "هذا الرابط غير مدعوم" };
  }
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) {
    return { ok: false, error: "هذا الرابط غير مدعوم" };
  }
  const allowed = PORTFOLIO_LINK_HOSTS.some(
    (h) => host === h || host.endsWith(`.${h}`),
  );
  if (!allowed) {
    return { ok: false, error: "هذا الرابط غير مدعوم" };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Max uploaded image size after client-side compression: ~700KB of image
 * bytes. Base64 inflates by 4/3, so the data URL is capped a little under
 * 940k chars. The client compresses (canvas, max 1024px, JPEG 0.8) before
 * sending, so a normal phone photo lands well under this.
 */
const MAX_IMAGE_DATA_URL_CHARS = 940_000;

function validateImageDataUrl(
  raw: string,
): { ok: true; dataUrl: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (value === "") return { ok: true, dataUrl: "" };
  // Only real image data URLs from the in-browser compressor: no http(s)
  // links here (Ahmed rejected the pasted-image-URL approach), and never
  // a data URL of another kind (HTML/SVG can carry script).
  if (!/^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return { ok: false, error: "الصورة مش صالحة — ارفع صورة من جهازك" };
  }
  if (value.length > MAX_IMAGE_DATA_URL_CHARS) {
    return { ok: false, error: "الصورة كبيرة، جرّب صورة أصغر" };
  }
  return { ok: true, dataUrl: value };
}

/** Validates a gig's custom category name (only used when category is "other"). */
function validateCustomCategory(
  category: string,
  raw: string,
): { ok: true; custom: string | null } | { ok: false; error: string } {
  if (category !== "other") return { ok: true, custom: null };
  const custom = raw.trim();
  if (!custom) return { ok: false, error: "اكتب اسم القسم المخصص" };
  if (custom.length > 40) return { ok: false, error: "اسم القسم طويل جدًا" };
  return { ok: true, custom };
}

/**
 * Inserts one in-app notification row. Never throws: a notification must
 * never break an order, a payout, an offer or a reply — failures are
 * swallowed and the main action still succeeds.
 */
async function notify(ctx: Ctx, input: NotifyInput): Promise<void> {
  if (!input.userPiUid) return;
  try {
    const db = ctx.db<typeof schema>();
    await db.insert(schema.notifications).values({
      userPiUid: input.userPiUid,
      kind: input.kind,
      title: input.title,
      titleEn: input.titleEn,
      body: input.body,
      bodyEn: input.bodyEn,
      refType: input.refType ?? null,
      refId: input.refId ?? null,
    });
  } catch {
    /* notifications are best-effort only */
  }
}

/**
 * Append-only money audit (2026-12-29): every payout/refund/dispute/orphan
 * outcome leaves a durable row (amount + ids, never secrets). Best-effort:
 * an audit failure must never break or duplicate a money movement.
 */
async function auditMoney(
  ctx: Ctx,
  input: {
    orderId?: number | null;
    kind: string;
    actorPiUid?: string | null;
    amountPi?: number | null;
    piPaymentId?: string | null;
    txid?: string | null;
    detail?: string | null;
  },
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    await db.insert(schema.moneyEvents).values({
      orderId: input.orderId ?? null,
      kind: input.kind,
      actorPiUid: input.actorPiUid ?? null,
      amountPi: input.amountPi ?? null,
      piPaymentId: input.piPaymentId ?? null,
      txid: input.txid ?? null,
      detail: input.detail ? input.detail.slice(0, 300) : null,
    });
  } catch {
    /* audit is best-effort only */
  }
  console.log(
    `[pigigz-money] ${input.kind} order=${input.orderId ?? "-"} amount=${input.amountPi ?? "-"} payment=${input.piPaymentId ?? "-"} tx=${input.txid ?? "-"}`,
  );
}

/** Notifies the admin account (disputes/refunds must not sit unseen). */
async function notifyAdmin(
  ctx: Ctx,
  input: { title: string; titleEn: string; body: string; bodyEn: string; refId?: number | null },
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select({ piUid: schema.users.piUid })
      .from(schema.users)
      .where(eq(schema.users.username, ADMIN_USERNAME))
      .limit(1);
    if (rows[0])
      await notify(ctx, {
        userPiUid: rows[0].piUid,
        kind: "dispute",
        title: input.title,
        titleEn: input.titleEn,
        body: input.body,
        bodyEn: input.bodyEn,
        refType: "order",
        refId: input.refId ?? null,
      });
  } catch {
    /* best-effort */
  }
}

function sanitizePaymentError(e: unknown): string {
  const msg = e instanceof Error ? e.message : "unknown error";
  // Error text is stored/shown, so keep it short; it never contains secrets
  // because our own errors never embed the API key or the wallet seed.
  return msg.slice(0, 300);
}

/**
 * Stable machine-readable payout-failure codes, stored in payoutError (and
 * thrown by the payout actions) instead of hardcoded Arabic sentences:
 * the client maps a code to a localized headline, so the error follows
 * the UI language. Format: `code` or `code:detail` (detail is a short
 * machine param, e.g. `to=GBUBNEJ3…`). Anything that is not a known code
 * is shown verbatim (old rows, raw Pi API text) — never blank.
 * Exported for unit tests.
 */
export const PAYOUT_ERROR_CODES = [
  "pi_wallet_not_visible",
  "seller_wallet_unknown",
  "pi_no_payout_id",
  "seller_no_pi_account",
  "payout_pending_seed",
  "pi_complete_not_marked",
  "no_chain_tx",
  "chain_tx_mismatch",
  "pi_ongoing_payment",
  "pi_payments_disabled",
  "network_mismatch",
] as const;
export type PayoutErrorCode = (typeof PAYOUT_ERROR_CODES)[number];

export function payoutErrorCode(code: PayoutErrorCode, detail?: string): string {
  return detail ? `${code}:${detail}` : code;
}

function isPayoutErrorCode(msg: string): boolean {
  return (PAYOUT_ERROR_CODES as readonly string[]).some(
    (code) =>
      msg === code || msg.startsWith(`${code}:`) || msg.startsWith(`${code} — `),
  );
}

/** Maps an attemptPayout failure to the stored payoutError string: coded
 *  failures pass through, Pi's one-unfinished-payment wording becomes a
 *  code (localized on the client), everything else stays verbatim. */
export function encodePayoutError(e: unknown): string {
  const msg = e instanceof Error ? e.message : "unknown error";
  if (isPayoutErrorCode(msg)) return msg.slice(0, 300);
  if (msg.includes("ongoing payment")) return "pi_ongoing_payment";
  return msg.slice(0, 300);
}

/** One-line summary of a Pi payment's recorded state, for payout errors.
 *  Exported for unit tests — the idempotent-complete path depends on it. */
export function piPaymentStateSummary(p: PiPlatformPayment): string {
  const s = p.status;
  const tx = p.transaction;
  return (
    `approved=${s.developer_approved} tx_verified=${s.transaction_verified} ` +
    `completed=${s.developer_completed} cancelled=${s.cancelled} ` +
    `user_cancelled=${s.user_cancelled} tx=${tx ? `${tx.txid.slice(0, 12)}… ok=${tx.verified}` : "none"} ` +
    `to=${p.to_address ? `${p.to_address.slice(0, 8)}…` : "none"}`
  );
}

/** Reads developer_completed off a Pi /complete response (null when unknown).
 *  Exported for unit tests. */
export function piCompleteMarkedDone(data: unknown): boolean | null {
  const status = (data as { status?: { developer_completed?: unknown } } | null)
    ?.status;
  if (!status || typeof status.developer_completed !== "boolean") return null;
  return status.developer_completed;
}

type PaymentIntentRow = typeof schema.paymentIntents.$inferSelect;

/**
 * Creates the real order for a payment intent whose Pi payment completed.
 * Idempotent: an intent that already produced an order returns that order
 * instead of creating a second one.
 */
async function fulfillIntent(
  ctx: Ctx,
  intent: PaymentIntentRow,
): Promise<{ orderId: number }> {
  const db = ctx.db<typeof schema>();
  if (intent.orderId != null) return { orderId: intent.orderId };
  if (!intent.piPaymentId)
    throw new Error("الدفعة لسه مفيهاش معرّف دفع من Pi");
  // Replay guard: one Pi payment can only ever produce one order
  // (unique index on orders.pi_payment_id backs this up in the DB).
  const existingOrder = await db
    .select({ id: schema.orders.id })
    .from(schema.orders)
    .where(eq(schema.orders.piPaymentId, intent.piPaymentId))
    .limit(1);
  if (existingOrder[0]) {
    // Re-link the intent (fulfillment landed, the link write was lost).
    await db
      .update(schema.paymentIntents)
      .set({ status: "completed", orderId: existingOrder[0].id })
      .where(eq(schema.paymentIntents.id, intent.id));
    return { orderId: existingOrder[0].id };
  }
  if (intent.status === "completed")
    throw new Error("الدفعة دي اتحوّلت لطلب قبل كده");

  const orderValues = {
    buyerName: intent.buyerName,
    buyerPiUid: intent.buyerPiUid,
    sellerPiUid: intent.sellerPiUid,
    brief: intent.brief,
    amountPi: intent.amountPi,
    commissionPi: intent.commissionPi,
    sellerNetPi: intent.sellerNetPi,
    network: storedNetwork(intent),
    paymentRef: intent.piPaymentId,
    piPaymentId: intent.piPaymentId,
    piTxid: intent.piTxid,
    paymentStatus: "completed" as const,
    paymentCompletedAt: new Date(),
  };

  // Insert with replay safety: a concurrent fulfillment of the SAME
  // payment hits the unique pi_payment_id index — return that order
  // instead of erroring a buyer who already paid.
  const insertOrder = async (
    values: Record<string, unknown>,
  ): Promise<number> => {
    try {
      const inserted = await db
        .insert(schema.orders)
        .values(values as never)
        .returning({ id: schema.orders.id });
      const row = inserted[0];
      if (!row) throw new Error("fulfillIntent: order insert returned no rows");
      return row.id;
    } catch (e) {
      const again = await db
        .select({ id: schema.orders.id })
        .from(schema.orders)
        .where(eq(schema.orders.piPaymentId, intent.piPaymentId ?? ""))
        .limit(1);
      if (again[0]) return again[0].id;
      throw e;
    }
  };

  let orderId: number;
  if (intent.kind === "gig") {
    if (intent.gigId == null) throw new Error("بيانات الدفعة ناقصة");
    const gigRows = await db
      .select()
      .from(schema.gigs)
      .where(eq(schema.gigs.id, intent.gigId))
      .limit(1);
    const gig = gigRows[0];
    if (!gig) throw new Error("الخدمة دي مش موجودة");
    orderId = await insertOrder({
      ...orderValues,
      gigId: gig.id,
      title: gig.title,
      source: "gig",
    });
    await notify(ctx, {
      userPiUid: intent.sellerPiUid,
      kind: "new_order",
      title: "طلب جديد على خدمتك",
      titleEn: "New order on your gig",
      body: `${intent.buyerName} طلب «${gig.title}» مقابل ${moneyLabel(intent.amountPi, storedNetwork(intent))}`,
      bodyEn: `${intent.buyerName} ordered “${gig.title}” for ${moneyLabel(intent.amountPi, storedNetwork(intent))}`,
      refType: "order",
      refId: orderId,
    });
  } else {
    if (intent.offerId == null) throw new Error("بيانات الدفعة ناقصة");
    const offerRows = await db
      .select()
      .from(schema.offers)
      .where(eq(schema.offers.id, intent.offerId))
      .limit(1);
    const offer = offerRows[0];
    if (!offer) throw new Error("العرض مش موجود");
    const reqRows = await db
      .select()
      .from(schema.jobRequests)
      .where(eq(schema.jobRequests.id, offer.jobRequestId))
      .limit(1);
    const req = reqRows[0];
    if (!req) throw new Error("طلب الشغل مش موجود");
    // Atomic offer claim (2026-12-29): exactly one paid intent wins the
    // offer. The old check-then-batch let two concurrent paid intents
    // both insert orders for one job (buyer charged twice, no refund).
    // acceptedIntentId makes a crash-after-claim resume for THIS intent.
    let wonClaim =
      offer.status === "accepted" && offer.acceptedIntentId === intent.id;
    if (!wonClaim && offer.status === "pending" && req.status === "open") {
      const claimed = await db
        .update(schema.offers)
        .set({ status: "accepted", acceptedIntentId: intent.id })
        .where(
          and(
            eq(schema.offers.id, offer.id),
            eq(schema.offers.status, "pending"),
          ),
        )
        .returning({ id: schema.offers.id });
      wonClaim = Boolean(claimed[0]);
    }
    if (!wonClaim) {
      // The buyer already PAID (Pi verified) but this offer/request was
      // settled by another intent meanwhile. Never throw the money away:
      // record a cancelled order carrying a tracked refund-pending state
      // so the admin refund flow owes the buyer exactly amountPi.
      const buyerRows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.piUid, intent.buyerPiUid))
        .limit(1);
      const refundOrderId = await insertOrder({
        ...orderValues,
        gigId: null,
        title: req.title,
        source: "job_request",
        jobRequestId: req.id,
        status: "cancelled",
        payoutStatus: "failed",
        payoutError: "refund_pending_admin",
        refundStatus: "pending",
        refundAmountPi: intent.amountPi,
        refundDestination: buyerRows[0]?.walletAddress ?? null,
        refundRequestedAt: new Date(),
      });
      await db
        .update(schema.paymentIntents)
        .set({ status: "completed", orderId: refundOrderId })
        .where(eq(schema.paymentIntents.id, intent.id));
      await auditMoney(ctx, {
        orderId: refundOrderId,
        kind: "refund_pending_duplicate_offer_payment",
        actorPiUid: intent.buyerPiUid,
        amountPi: intent.amountPi,
        piPaymentId: intent.piPaymentId,
        txid: intent.piTxid,
      });
      await notifyAdmin(ctx, {
        title: "استرداد مستحق: دفعة مكررة على عرض",
        titleEn: "Refund owed: duplicate offer payment",
        body: `الطلب #${refundOrderId} محتاج استرداد ${moneyLabel(intent.amountPi, storedNetwork(intent))} للعميل`,
        bodyEn: `Order #${refundOrderId} needs a ${moneyLabel(intent.amountPi, storedNetwork(intent))} buyer refund`,
        refId: refundOrderId,
      });
      ctx.invalidateQueries();
      return { orderId: refundOrderId };
    }
    orderId = await insertOrder({
      ...orderValues,
      gigId: null,
      title: req.title,
      source: "job_request",
      jobRequestId: req.id,
    });
    const allOffers = await db
      .select()
      .from(schema.offers)
      .where(eq(schema.offers.jobRequestId, req.id));
    const statements: BatchItem<"sqlite">[] = [
      ...allOffers
        .filter((o) => o.id !== offer.id && o.status === "pending")
        .map((o) =>
          db
            .update(schema.offers)
            .set({ status: "rejected" })
            .where(
              and(
                eq(schema.offers.id, o.id),
                eq(schema.offers.status, "pending"),
              ),
            ),
        ),
      db
        .update(schema.jobRequests)
        .set({ status: "awarded" })
        .where(
          and(
            eq(schema.jobRequests.id, req.id),
            eq(schema.jobRequests.status, "open"),
          ),
        ),
    ];
    const [first, ...rest] = statements;
    if (first) await db.batch([first, ...rest]);
    await notify(ctx, {
      userPiUid: intent.sellerPiUid,
      kind: "new_order",
      title: "طلب جديد على عرضك",
      titleEn: "New order on your offer",
      body: `${intent.buyerName} قبل عرضك على «${req.title}» مقابل ${moneyLabel(intent.amountPi, storedNetwork(intent))}`,
      bodyEn: `${intent.buyerName} accepted your offer on “${req.title}” for ${moneyLabel(intent.amountPi, storedNetwork(intent))}`,
      refType: "order",
      refId: orderId,
    });
  }

  await db
    .update(schema.paymentIntents)
    .set({ status: "completed", orderId })
    .where(eq(schema.paymentIntents.id, intent.id));
  await auditMoney(ctx, {
    orderId,
    kind: "escrow_paid",
    actorPiUid: intent.buyerPiUid,
    amountPi: intent.amountPi,
    piPaymentId: intent.piPaymentId,
    txid: intent.piTxid,
  });
  ctx.invalidateQueries();
  return { orderId };
}

/**
 * Cancels a Pi payment and reports whether it ended in a terminal state.
 * A payment that is already completed or cancelled counts as success, and
 * a cancel that throws is re-checked the same way — the caller never has
 * to depend on Pi's exact cancel error wording. Never throws.
 */
async function cancelPiPaymentQuietly(
  ctx: Ctx,
  paymentId: string,
): Promise<boolean> {
  const isTerminal = (p: PiPlatformPayment | null): boolean =>
    Boolean(p?.status.developer_completed || p?.status.cancelled);
  try {
    const current = await getPiPayment(ctx, paymentId).catch(() => null);
    if (isTerminal(current)) return true;
    await piApi(ctx, `/payments/${encodeURIComponent(paymentId)}/cancel`, {
      method: "POST",
    });
    return true;
  } catch {
    const current = await getPiPayment(ctx, paymentId).catch(() => null);
    return isTerminal(current);
  }
}

/**
 * Recovers a payout whose transaction is verifiably on-chain but Pi's
 * /complete keeps refusing it (e.g. Pi recorded a stale to_address for a
 * fresh wallet, so tx verification can never pass): verifies the tx on
 * Horizon (source = app wallet, destination = seller, amount = net,
 * memo = payout id), cancels the stuck Pi payment so the seller is not
 * blocked from future payments, and marks the payout completed.
 * NEVER submits a new transaction — a mismatched tx throws and nothing
 * is recorded as completed.
 */
async function recoverPayoutFromChainTx(
  ctx: Ctx,
  input: {
    orderId: number;
    payoutId: string | null;
    payoutTxid: string | null;
    sellerPiUid: string | null;
    sellerNetPi: number;
    payoutDestination?: string | null;
  },
): Promise<{ piCancelled: boolean }> {
  const { orderId, payoutId, payoutTxid, sellerPiUid, sellerNetPi } = input;
  if (!payoutId || !payoutTxid)
    throw new Error(payoutErrorCode("no_chain_tx"));
  const db = ctx.db<typeof schema>();
  const sellerRows = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.piUid, sellerPiUid ?? ""))
    .limit(1);
  // Snapshot taken at payout claim wins over the seller's current wallet:
  // a later wallet edit must not change what "correct" means for this tx.
  const destination =
    input.payoutDestination ?? sellerRows[0]?.walletAddress ?? null;
  if (!destination)
    throw new Error(payoutErrorCode("seller_wallet_unknown"));
  const verified = await ctx.executePrivileged(privileged.verifyPayoutTx, {
    txid: payoutTxid,
    destination,
    amountPi: sellerNetPi,
    paymentId: payoutId,
  });
  if (!verified.ok)
    throw new Error(
      payoutErrorCode("chain_tx_mismatch", verified.mismatches.join(";")),
    );
  const piCancelled = await cancelPiPaymentQuietly(ctx, payoutId);
  await db
    .update(schema.orders)
    .set({
      payoutStatus: "completed",
      payoutError: null,
      payoutCompletedAt: new Date(),
    })
    .where(eq(schema.orders.id, orderId));
  return { piCancelled };
}

/**
 * Runs (or resumes) the app_to_user payout for a completed order:
 * create the Pi payment (server key) → sign & submit on-chain (wallet
 * seed) → complete it (server key). Every step persists its identifiers
 * and status before moving on, and the deterministic idempotency key plus
 * the stored payout id guarantee a payout is never created twice —
 * retries resume from the stored state. Never throws: failures are
 * recorded on the order as payout_status = "failed" with the error.
 */
async function attemptPayout(ctx: Ctx, orderId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  try {
    const rows = await db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    const order = rows[0];
    if (!order || order.status !== "completed") return;
    if (order.payoutStatus === "completed") return;
    // Money can leave escrow exactly once: a refund owed/in-flight/done
    // on this order blocks any seller payout (and vice versa below).
    if (order.refundStatus) {
      await db
        .update(schema.orders)
        .set({
          payoutStatus: "failed",
          payoutError: "refund_pending_admin",
        })
        .where(eq(schema.orders.id, orderId));
      return;
    }
    if (!(order.sellerNetPi > 0) || order.sellerNetPi > order.amountPi + 1e-7) {
      await db
        .update(schema.orders)
        .set({ payoutStatus: "failed", payoutError: "invalid_seller_net" })
        .where(eq(schema.orders.id, orderId));
      return;
    }
    if (order.payoutStatus === "simulated" && simulationAllowed()) return;
    // Payout ONLY for a Pi-verified paid order (or an explicitly allowed
    // simulation). Simulated/unpaid/legacy orders can never reach payout.
    const simOrder = order.paymentStatus === "simulated" && simulationAllowed();
    if (!isVerifiedPaidOrder(order) && !simOrder) {
      await db
        .update(schema.orders)
        .set({
          payoutStatus: "failed",
          payoutError: payoutErrorCode("pi_payments_disabled"),
        })
        .where(eq(schema.orders.id, orderId));
      return;
    }
    if (!order.sellerPiUid) {
      await db
        .update(schema.orders)
        .set({
          payoutStatus: "failed",
          payoutError: payoutErrorCode("seller_no_pi_account"),
        })
        .where(eq(schema.orders.id, orderId));
      return;
    }

    const idempotencyKey = `pigigz-payout-order-${orderId}`;
    if (!order.payoutIdempotencyKey) {
      await db
        .update(schema.orders)
        .set({ payoutIdempotencyKey: idempotencyKey })
        .where(eq(schema.orders.id, orderId));
    }

    const cfg = await piConfig(ctx);
    // Network binding: escrow paid on Testnet must never release Mainnet
    // Pi (or vice versa) if the deployment env is flipped later.
    if (!simOrder && storedNetwork(order) !== cfg.network) {
      await db
        .update(schema.orders)
        .set({
          payoutStatus: "failed",
          payoutError: payoutErrorCode(
            "network_mismatch",
            `${storedNetwork(order)}!=${cfg.network}`,
          ),
        })
        .where(eq(schema.orders.id, orderId));
      return;
    }
    if (!cfg.paymentsEnabled) {
      if (!simOrder) {
        await db
          .update(schema.orders)
          .set({
            payoutStatus: "pending",
            payoutError: payoutErrorCode("payout_pending_seed"),
          })
          .where(eq(schema.orders.id, orderId));
        return;
      }
      // Explicitly allowed simulation only: release is instant/simulated.
      await db
        .update(schema.orders)
        .set({
          payoutStatus: "simulated",
          payoutError: null,
          payoutCompletedAt: new Date(),
        })
        .where(eq(schema.orders.id, orderId));
      return;
    }
    if (!cfg.payoutsEnabled) {
      await db
        .update(schema.orders)
        .set({
          payoutStatus: "pending",
          payoutError: payoutErrorCode("payout_pending_seed"),
        })
        .where(eq(schema.orders.id, orderId));
      return;
    }

    const sellerRows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.piUid, order.sellerPiUid))
      .limit(1);
    // Snapshot wins once a payout payment/tx exists (in-flight money
    // must never be redirected). Before anything is created, the
    // seller's CURRENT wallet wins — otherwise a wrong manual address
    // (pi_wallet_not_visible loop) could never be corrected by editing
    // the wallet and retrying.
    const destination =
      !order.payoutId && !order.payoutTxid
        ? (sellerRows[0]?.walletAddress ?? order.payoutDestination ?? null)
        : (order.payoutDestination ?? sellerRows[0]?.walletAddress ?? null);
    if (!destination || !isValidPiWalletAddress(destination)) {
      await db
        .update(schema.orders)
        .set({
          payoutStatus: "failed",
          payoutError: payoutErrorCode("seller_wallet_unknown"),
        })
        .where(eq(schema.orders.id, orderId));
      return;
    }

    // Step 1: create the A2U payment on the Pi Platform (once — the stored
    // payout id makes every retry resume instead of creating a duplicate).
    let payoutId = order.payoutId;
    if (!payoutId) {
      // Atomic claim: only one concurrent caller may create the payout.
      // A claim abandoned for >10min (creator crashed after claiming,
      // before storing the payout id) is reclaimable instead of stuck.
      // The destination snapshot is frozen here.
      const staleClaimBefore = new Date(Date.now() - 10 * 60 * 1000);
      const claimed = await db
        .update(schema.orders)
        .set({
          payoutStatus: "pending",
          payoutError: null,
          payoutDestination: destination,
          payoutSubmittedAt: new Date(),
        })
        .where(
          and(
            eq(schema.orders.id, orderId),
            isNull(schema.orders.payoutId),
            or(
              isNull(schema.orders.payoutStatus),
              eq(schema.orders.payoutStatus, "failed"),
              // Legacy simulated marker on a verified-paid order (prod,
              // simulation off) must not strand a real payout forever.
              eq(schema.orders.payoutStatus, "simulated"),
              and(
                eq(schema.orders.payoutStatus, "pending"),
                or(
                  isNull(schema.orders.payoutSubmittedAt),
                  lt(schema.orders.payoutSubmittedAt, staleClaimBefore),
                ),
              ),
            ),
          ),
        )
        .returning({ id: schema.orders.id });
      if (!claimed[0]) return; // another caller is creating/resuming it
      const created = await piApi(ctx, "/payments", {
        method: "POST",
        body: {
          payment: {
            amount: order.sellerNetPi,
            memo: `PiGigz payout for order #${orderId}`,
            metadata: { orderId, type: "freelancer_payout" },
            uid: order.sellerPiUid,
          },
        },
      });
      payoutId =
        typeof created.identifier === "string" ? created.identifier : null;
      if (!payoutId) throw new Error(payoutErrorCode("pi_no_payout_id"));
      await db
        .update(schema.orders)
        .set({
          payoutId,
          payoutStatus: "pending",
          payoutError: null,
          payoutDestination: destination,
        })
        .where(eq(schema.orders.id, orderId));
    }

    // Prevention (2026-12-05): Pi sometimes records an A2U payment before
    // it knows the seller's wallet (fresh wallet) — then /complete can
    // never verify the tx. When a payment was JUST created, check the
    // recorded to_address: a DEFINITE mismatch means the tx would be
    // doomed, so cancel it and clear the stored id (the retry creates a
    // fresh payment) instead of submitting. Only a definite mismatch
    // cancels — a missing to_address is left alone (Pi does not always
    // populate it), and the on-chain recovery below covers the fallout.
    if (!order.payoutId) {
      const createdPayment = await getPiPayment(ctx, payoutId).catch(
        () => null,
      );
      const recordedTo = createdPayment?.to_address ?? null;
      if (recordedTo && recordedTo !== destination) {
        await cancelPiPaymentQuietly(ctx, payoutId);
        await db
          .update(schema.orders)
          .set({ payoutId: null })
          .where(eq(schema.orders.id, orderId));
        throw new Error(
          payoutErrorCode(
            "pi_wallet_not_visible",
            `to=${recordedTo.slice(0, 8)}…`,
          ),
        );
      }
    }

    // Step 2: sign & submit the blockchain transaction from the app wallet
    // (privileged handler — the wallet seed never leaves it).
    let payoutTxid = order.payoutTxid;
    if (!payoutTxid) {
      // Atomic submit claim (stale submitted-without-txid >10min reclaimable).
      const staleBefore = new Date(Date.now() - 10 * 60 * 1000);
      const claimed = await db
        .update(schema.orders)
        .set({ payoutStatus: "submitted", payoutSubmittedAt: new Date() })
        .where(
          and(
            eq(schema.orders.id, orderId),
            isNull(schema.orders.payoutTxid),
            or(
              eq(schema.orders.payoutStatus, "pending"),
              eq(schema.orders.payoutStatus, "failed"),
              and(
                eq(schema.orders.payoutStatus, "submitted"),
                lt(schema.orders.payoutSubmittedAt, staleBefore),
              ),
            ),
          ),
        )
        .returning({ id: schema.orders.id });
      if (!claimed[0]) return; // another caller is submitting it
      const submitted = await ctx.executePrivileged(privileged.piSubmitPayout, {
        destination,
        amountPi: order.sellerNetPi,
        paymentId: payoutId,
      });
      payoutTxid = submitted.txid;
      await db
        .update(schema.orders)
        .set({
          payoutTxid,
          payoutStatus: "submitted",
          payoutError: null,
          payoutSubmittedAt: new Date(),
        })
        .where(eq(schema.orders.id, orderId));
    }

    const markPayoutCompleted = async () => {
      const marked = await db
        .update(schema.orders)
        .set({
          payoutStatus: "completed",
          payoutError: null,
          payoutCompletedAt: new Date(),
        })
        .where(
          and(
            eq(schema.orders.id, orderId),
            or(
              isNull(schema.orders.payoutStatus),
              ne(schema.orders.payoutStatus, "completed"),
            ),
          ),
        )
        .returning({ id: schema.orders.id });
      if (marked[0])
        await auditMoney(ctx, {
          orderId,
          kind: "payout_completed",
          actorPiUid: order.sellerPiUid,
          amountPi: order.sellerNetPi,
          piPaymentId: payoutId,
          txid: payoutTxid,
        });
    };

    // Step 3: complete the payment on the Pi Platform.
    // Idempotent: a payout whose tx already went out may already be
    // completed on Pi's side (first complete succeeded, response lost) —
    // check first when resuming, and after any failed complete ask Pi for
    // the payment's real state instead of failing on a bare error.
    if (order.payoutTxid) {
      const current = await getPiPayment(ctx, payoutId).catch(() => null);
      if (current?.status.developer_completed) {
        await markPayoutCompleted();
        ctx.invalidateQueries();
        return;
      }
    }
    try {
      const done = await piApi(ctx, `/payments/${encodeURIComponent(payoutId)}/complete`, {
        method: "POST",
        body: { txid: payoutTxid },
      });
      if (piCompleteMarkedDone(done) === false)
        throw new Error(payoutErrorCode("pi_complete_not_marked"));
    } catch (e) {
      const current = await getPiPayment(ctx, payoutId).catch(() => null);
      if (current?.status.developer_completed) {
        await markPayoutCompleted();
        ctx.invalidateQueries();
        return;
      }
      // Last resort (2026-12-05): Pi has the tx on record but refuses to
      // verify it (approved, OUR txid recorded, tx_verified=false) — the
      // Design signature. Confirm from the chain, cancel the stuck Pi
      // payment, and mark the payout completed. Never submits a second
      // transaction. Gated on Pi having recorded our txid: if Pi never saw
      // the tx, the failure may be transient and the plain retry stays
      // the path.
      if (
        payoutTxid &&
        current?.transaction?.txid === payoutTxid &&
        !current.status.transaction_verified
      ) {
        try {
          await recoverPayoutFromChainTx(ctx, {
            orderId,
            payoutId,
            payoutTxid,
            sellerPiUid: order.sellerPiUid,
            sellerNetPi: order.sellerNetPi,
            payoutDestination: order.payoutDestination,
          });
          ctx.invalidateQueries();
          return;
        } catch {
          /* recovery did not apply — keep the original Pi failure below */
        }
      }
      const state = current
        ? ` — حالة الدفعة عند Pi: ${piPaymentStateSummary(current)}`
        : " — وتعذّر قراءة حالة الدفعة من Pi";
      throw new Error(`${sanitizePaymentError(e)}${state}`);
    }
    await markPayoutCompleted();
  } catch (e) {
    try {
      await db
        .update(schema.orders)
        .set({ payoutStatus: "failed", payoutError: encodePayoutError(e) })
        .where(
          and(
            eq(schema.orders.id, orderId),
            or(
              isNull(schema.orders.payoutStatus),
              ne(schema.orders.payoutStatus, "completed"),
            ),
          ),
        );
    } catch {
      /* the order itself is already completed; the payout can be retried */
    }
  }
  ctx.invalidateQueries();
}

/**
 * Atomically claims one of the seller's first-3 commission-free slots.
 * The counter increment is conditional, so concurrent approvals can
 * never hand out a 4th free order.
 */
async function claimPromoSlot(
  ctx: Ctx,
  sellerPiUid: string | null,
): Promise<boolean> {
  if (!sellerPiUid) return false;
  const db = ctx.db<typeof schema>();
  const claimed = await db
    .update(schema.users)
    .set({ promoFreeUsed: sql`${schema.users.promoFreeUsed} + 1` })
    .where(
      and(
        eq(schema.users.piUid, sellerPiUid),
        lt(schema.users.promoFreeUsed, FIRST_FREE_ORDERS),
      ),
    )
    .returning({ id: schema.users.id });
  return Boolean(claimed[0]);
}
/** Releases a promo slot claimed for an approval that lost its race. */
async function releasePromoSlot(
  ctx: Ctx,
  sellerPiUid: string | null,
): Promise<void> {
  if (!sellerPiUid) return;
  const db = ctx.db<typeof schema>();
  await db
    .update(schema.users)
    .set({ promoFreeUsed: sql`${schema.users.promoFreeUsed} - 1` })
    .where(
      and(
        eq(schema.users.piUid, sellerPiUid),
        sql`${schema.users.promoFreeUsed} > 0`,
      ),
    );
}


/**
 * Executes a tracked refund (admin-triggered, payouts must be enabled):
 * create the A2U payment to the BUYER (uid-bound) -> submit on-chain
 * (memo = refund id; the privileged submitter adopts an already-landed
 * tx with that memo instead of paying twice) -> complete on Pi.
 * Idempotent resume from stored refund id/txid; atomic claim so two
 * admin clicks cannot double-pay. Never throws: failures are recorded
 * as refund_status="failed" with the error, ready to retry.
 */
async function attemptRefund(ctx: Ctx, orderId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  try {
    const rows = await db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    const order = rows[0];
    if (!order || !order.refundStatus || order.refundStatus === "completed")
      return;
    if (!isVerifiedPaidOrder(order))
      throw new Error("refund_not_verified_paid");
    if (!order.buyerPiUid) throw new Error("buyer_no_pi_account");
    // Money leaves escrow exactly once: if the seller was already paid
    // (or a payout tx is on-chain), a refund would double-pay the order.
    if (
      order.payoutStatus === "completed" ||
      order.payoutStatus === "simulated" ||
      order.payoutTxid
    )
      throw new Error("refund_after_payout_blocked");
    const amount = order.refundAmountPi ?? order.amountPi;
    if (!(amount > 0) || amount > order.amountPi + 1e-7)
      throw new Error("invalid_refund_amount");
    const cfg = await piConfig(ctx);
    if (storedNetwork(order) !== cfg.network)
      throw new Error(
        payoutErrorCode(
          "network_mismatch",
          `${storedNetwork(order)}!=${cfg.network}`,
        ),
      );
    if (!cfg.payoutsEnabled) throw new Error("payout_pending_seed");
    const buyerRows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.piUid, order.buyerPiUid))
      .limit(1);
    // Snapshot wins once a refund payment/tx exists; before that the
    // buyer's current wallet (or an admin-recorded destination) is used.
    const destination =
      order.refundDestination ?? buyerRows[0]?.walletAddress ?? null;
    if (!destination || !isValidPiWalletAddress(destination))
      throw new Error("buyer_wallet_unknown");
    if (order.refundDestination !== destination) {
      await db
        .update(schema.orders)
        .set({ refundDestination: destination })
        .where(eq(schema.orders.id, orderId));
    }
    const staleBefore = new Date(Date.now() - 10 * 60 * 1000);
    let refundId = order.refundId;
    let createdHere = false;
    if (!refundId) {
      // Atomic create claim, with stale reclaim (2026-12-29): a refund
      // stuck in "submitted" with no refund id (creator crashed) used
      // to be stuck forever; now it is reclaimable after 10 minutes.
      const claimed = await db
        .update(schema.orders)
        .set({
          refundStatus: "submitted",
          refundError: null,
          refundDestination: destination,
          refundSubmittedAt: new Date(),
        })
        .where(
          and(
            eq(schema.orders.id, orderId),
            isNull(schema.orders.refundId),
            or(
              eq(schema.orders.refundStatus, "pending"),
              eq(schema.orders.refundStatus, "failed"),
              and(
                eq(schema.orders.refundStatus, "submitted"),
                or(
                  isNull(schema.orders.refundSubmittedAt),
                  lt(schema.orders.refundSubmittedAt, staleBefore),
                ),
              ),
            ),
          ),
        )
        .returning({ id: schema.orders.id });
      if (!claimed[0]) return; // another admin click is executing it
      const created = await piApi(ctx, "/payments", {
        method: "POST",
        body: {
          payment: {
            amount,
            memo: `PiGigz refund for order #${orderId}`,
            metadata: { orderId, type: "buyer_refund" },
            uid: order.buyerPiUid,
          },
        },
      });
      refundId =
        typeof created.identifier === "string" ? created.identifier : null;
      if (!refundId) throw new Error(payoutErrorCode("pi_no_payout_id"));
      createdHere = true;
      await db
        .update(schema.orders)
        .set({
          refundId,
          refundStatus: "submitted",
          refundError: null,
          refundSubmittedAt: new Date(),
        })
        .where(eq(schema.orders.id, orderId));
      const createdPayment = await getPiPayment(ctx, refundId).catch(
        () => null,
      );
      const recordedTo = createdPayment?.to_address ?? null;
      if (recordedTo && recordedTo !== destination) {
        await cancelPiPaymentQuietly(ctx, refundId);
        await db
          .update(schema.orders)
          .set({ refundId: null, refundStatus: "failed" })
          .where(eq(schema.orders.id, orderId));
        throw new Error(
          payoutErrorCode("pi_wallet_not_visible", `to=${recordedTo.slice(0, 8)}…`),
        );
      }
    }
    let refundTxid = order.refundTxid;
    if (!refundTxid) {
      if (!createdHere) {
        // Atomic submit claim (2026-12-29): two concurrent retries of a
        // refund whose id exists but tx does not must not both submit
        // on-chain. Fresh "submitted" = another runner owns it; stale
        // (>10min, beyond function + tx timeouts) is reclaimable, and
        // the chain memo guard adopts a landed tx instead of re-paying.
        const claimed = await db
          .update(schema.orders)
          .set({ refundStatus: "submitted", refundSubmittedAt: new Date() })
          .where(
            and(
              eq(schema.orders.id, orderId),
              isNull(schema.orders.refundTxid),
              or(
                eq(schema.orders.refundStatus, "pending"),
                eq(schema.orders.refundStatus, "failed"),
                and(
                  eq(schema.orders.refundStatus, "submitted"),
                  or(
                    isNull(schema.orders.refundSubmittedAt),
                    lt(schema.orders.refundSubmittedAt, staleBefore),
                  ),
                ),
              ),
            ),
          )
          .returning({ id: schema.orders.id });
        if (!claimed[0]) return;
      }
      const submitted = await ctx.executePrivileged(privileged.piSubmitPayout, {
        destination,
        amountPi: amount,
        paymentId: refundId,
      });
      refundTxid = submitted.txid;
      await db
        .update(schema.orders)
        .set({
          refundTxid,
          refundStatus: "submitted",
          refundError: null,
          refundSubmittedAt: new Date(),
        })
        .where(eq(schema.orders.id, orderId));
    }
    const current = await getPiPayment(ctx, refundId).catch(() => null);
    if (!current?.status.developer_completed) {
      const done = await piApi(
        ctx,
        `/payments/${encodeURIComponent(refundId)}/complete`,
        { method: "POST", body: { txid: refundTxid } },
      );
      if (piCompleteMarkedDone(done) === false)
        throw new Error(payoutErrorCode("pi_complete_not_marked"));
    }
    const marked = await db
      .update(schema.orders)
      .set({
        refundStatus: "completed",
        refundError: null,
        refundCompletedAt: new Date(),
      })
      .where(
        and(
          eq(schema.orders.id, orderId),
          ne(schema.orders.refundStatus, "completed"),
        ),
      )
      .returning({ id: schema.orders.id });
    if (marked[0]) {
      await auditMoney(ctx, {
        orderId,
        kind: "refund_completed",
        actorPiUid: order.buyerPiUid,
        amountPi: amount,
        piPaymentId: refundId,
        txid: refundTxid,
      });
      await notify(ctx, {
        userPiUid: order.buyerPiUid,
        kind: "refund",
        title: "تم رد مبلغ طلبك",
        titleEn: "Your order was refunded",
        body: `${moneyLabel(amount, storedNetwork(order))} رجعت لمحفظتك عن الطلب #${orderId}`,
        bodyEn: `${moneyLabel(amount, storedNetwork(order))} was refunded to your wallet for order #${orderId}`,
        refType: "order",
        refId: orderId,
      });
    }
  } catch (e) {
    try {
      await db
        .update(schema.orders)
        .set({ refundStatus: "failed", refundError: encodePayoutError(e) })
        .where(
          and(
            eq(schema.orders.id, orderId),
            or(
              isNull(schema.orders.refundStatus),
              ne(schema.orders.refundStatus, "completed"),
            ),
          ),
        );
      await auditMoney(ctx, {
        orderId,
        kind: "refund_failed",
        detail: encodePayoutError(e),
      });
    } catch {
      /* refund stays tracked on the order and can be retried */
    }
  }
  ctx.invalidateQueries();
}

const gigShape = z.object({
  id: z.number(),
  sellerName: z.string(),
  sellerPiUid: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  category: categoryEnum,
  pricePi: z.number(),
  deliveryDays: z.number(),
  status: gigStatusResponseEnum,
  createdAt: z.string(),
  /** Optional uploaded cover image (base64 data URL); null shows the category CatTile. */
  coverImage: z.string().nullable(),
  /** Custom category name when category is "other"; null otherwise. */
  customCategory: z.string().nullable(),
  avgRating: z.number().nullable(),
  reviewCount: z.number(),
  orderCount: z.number(),
  /** Seller-wide stats, so cards show the freelancer at a glance. */
  sellerAvgRating: z.number().nullable(),
  sellerReviewCount: z.number(),
  sellerCompletedOrders: z.number(),
  sellerVerified: z.boolean(),
  sellerRank: z.enum(RANK_KINDS),
});

const orderShape = z.object({
  id: z.number(),
  gigId: z.number().nullable(),
  gigTitle: z.string(),
  source: z.enum(["gig", "job_request"]),
  jobRequestId: z.number().nullable(),
  messageCount: z.number(),
  sellerName: z.string(),
  sellerPiUid: z.string().nullable(),
  buyerName: z.string(),
  buyerPiUid: z.string().nullable(),
  brief: z.string(),
  amountPi: z.number(),
  commissionPi: z.number(),
  sellerNetPi: z.number(),
  network: z.enum(["testnet", "mainnet"]),
  commissionFreePromo: z.boolean(),
  status: orderStatusEnum,
  paymentRef: z.string(),
  paymentStatus: z.enum([
    "simulated",
    "pending",
    "approved",
    "completed",
    "failed",
    "cancelled",
  ]),
  payoutStatus: z
    .enum(["pending", "submitted", "completed", "failed", "simulated"])
    .nullable(),
  payoutError: z.string().nullable(),
  /** On-chain tx of the payout once submitted; the client shows the
   *  "confirm from the chain" recovery button only when this exists. */
  payoutTxid: z.string().nullable(),
  /** Blockchain txid of the buyer→app escrow payment (receipt). */
  piTxid: z.string().nullable(),
  /** Receipt times (ISO); null on rows created before they were stored —
   *  the client falls back to createdAt/completedAt for those. */
  paymentCompletedAt: z.string().nullable(),
  payoutSubmittedAt: z.string().nullable(),
  payoutCompletedAt: z.string().nullable(),
  deliveryNote: z.string().nullable(),
  refundStatus: z
    .enum(["pending", "submitted", "completed", "failed"])
    .nullable(),
  refundAmountPi: z.number().nullable(),
  refundTxid: z.string().nullable(),
  refundError: z.string().nullable(),
  createdAt: z.string(),
  deliveredAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  hasReview: z.boolean(),
});

const reviewShape = z.object({
  id: z.number(),
  orderId: z.number(),
  gigId: z.number().nullable(),
  buyerName: z.string(),
  buyerPiUid: z.string().nullable(),
  rating: z.number(),
  comment: z.string(),
  createdAt: z.string(),
});

const listGigsResponse = z.object({ gigs: z.array(gigShape) });
const okResponse = z.object({ ok: z.literal(true) });

/**
 * One gig row shaped for the client, with its own rating/order counts
 * plus the seller's live stats (rating, completed orders, verified badge,
 * rank). Shared by listGigs and listFavorites so cards always agree.
 */
function gigWithStats(
  g: GigRow,
  reviewRows: ReviewRow[],
  orderRows: OrderRow[],
  gigRows: GigRow[],
) {
  const rs = reviewRows.filter((r) => r.gigId === g.id);
  const os = orderRows.filter((o) => o.gigId === g.id);
  const seller = sellerStatsFor(g.sellerPiUid, orderRows, reviewRows, gigRows);
  return {
    id: g.id,
    sellerName: g.sellerName,
    sellerPiUid: g.sellerPiUid,
    title: g.title,
    description: g.description,
    category: g.category,
    pricePi: g.pricePi,
    deliveryDays: g.deliveryDays,
    status: g.status,
    createdAt: g.createdAt.toISOString(),
    coverImage: g.coverImage ?? null,
    customCategory: g.customCategory ?? null,
    avgRating: rs.length
      ? Math.round((rs.reduce((s, r) => s + r.rating, 0) / rs.length) * 10) / 10
      : null,
    reviewCount: rs.length,
    orderCount: os.filter((o) => o.status !== "cancelled").length,
    sellerAvgRating: seller.avgRating,
    sellerReviewCount: seller.reviewCount,
    sellerCompletedOrders: seller.completedOrders,
    sellerVerified: seller.verified,
    sellerRank: seller.rank,
  };
}

export const Actions = {
  piLogin: defineAction({
    description:
      "Registers or refreshes a Pi user after real Pi SDK authentication in Pi Browser, verifying the access token against the Pi Platform API when reachable, and returns the user's profile with their gig and order counts.",
    request: piAuthShape,
    response: piUserShape,
    async handler(ctx, args): Promise<z.infer<typeof piUserShape>> {
      const user = await requirePiUser(ctx, args);
      const db = ctx.db<typeof schema>();
      const [gigRows, orderRows] = await Promise.all([
        db.select().from(schema.gigs),
        db.select().from(schema.orders),
      ]);
      ctx.invalidateQueries();
      return {
        id: user.id,
        piUid: user.piUid,
        username: user.username,
        verified: user.verified,
        gigCount: gigRows.filter(
          (g) => g.sellerPiUid === user.piUid && g.status !== "deleted",
        ).length,
        boughtCount: orderRows.filter((o) => o.buyerPiUid === user.piUid).length,
        soldCount: orderRows.filter((o) => o.sellerPiUid === user.piUid).length,
      };
    },
  }),

  listGigs: defineAction({
    description:
      "Lists marketplace gigs, newest first, optionally filtered by category or a search query, with rating and order aggregates.",
    request: z.object({
      category: categoryEnum.nullable().default(null),
      query: z.string().trim().max(120).default(""),
      limit: z.number().int().positive().max(100).default(50),
      auth: piAuthShape.nullable().default(null),
    }),
    response: listGigsResponse,
    async handler(ctx, args): Promise<z.infer<typeof listGigsResponse>> {
      // Paused gigs are private to their owner; the public marketplace
      // only ever sees active gigs.
      const viewer = args.auth ? await requirePiUser(ctx, args.auth) : null;
      const db = ctx.db<typeof schema>();
      const [gigRows, reviewRows, orderRows] = await Promise.all([
        db.select().from(schema.gigs).orderBy(desc(schema.gigs.id)),
        db.select().from(schema.reviews),
        db.select().from(schema.orders),
      ]);
      const q = args.query.toLowerCase();
      const gigs = gigRows
        .filter(
          (g) =>
            g.status === "active" ||
            (g.status === "paused" &&
              viewer != null &&
              g.sellerPiUid === viewer.piUid),
        )
        .filter((g) => (args.category ? g.category === args.category : true))
        .filter(
          (g) =>
            !q ||
            g.title.toLowerCase().includes(q) ||
            g.description.toLowerCase().includes(q) ||
            g.sellerName.toLowerCase().includes(q),
        )
        .slice(0, args.limit)
        .map((g) => gigWithStats(g, reviewRows, orderRows, gigRows));
      return { gigs };
    },
  }),

  createGig: defineAction({
    description:
      "Publishes a new freelance service (gig) priced in Pi, owned by the authenticated Pi user; the seller name is the user's Pi username. Optional cover image (uploaded, compressed client-side, stored as a data URL). Category 'other' needs a custom category name.",
    request: z.object({
      auth: piAuthShape,
      title: z.string().trim().min(3, "العنوان قصير جدًا").max(90),
      description: z.string().trim().min(10, "اكتب وصفًا أوضح لخدمتك").max(1200),
      category: categoryEnum,
      pricePi: pricePiShape,
      deliveryDays: z.number().int().min(1).max(90),
      coverImage: z.string().trim().max(1000000).default(""),
      customCategory: z.string().trim().max(40).default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const cover = validateImageDataUrl(args.coverImage);
      if (!cover.ok) throw new Error(cover.error);
      const custom = validateCustomCategory(args.category, args.customCategory);
      if (!custom.ok) throw new Error(custom.error);
      const db = ctx.db<typeof schema>();
      const mine = await db.select({ id: schema.gigs.id }).from(schema.gigs)
        .where(and(eq(schema.gigs.sellerPiUid, user.piUid), ne(schema.gigs.status, "deleted")));
      if (mine.length >= 50)
        throw new Error("وصلت للحد الأقصى 50 خدمة — امسح أو وقّف خدمة قديمة الأول");
      const result = await db
        .insert(schema.gigs)
        .values({
          sellerName: user.username,
          sellerPiUid: user.piUid,
          title: args.title,
          description: args.description,
          category: args.category,
          pricePi: roundPi(args.pricePi),
          deliveryDays: args.deliveryDays,
          coverImage: cover.dataUrl ? cover.dataUrl : null,
          customCategory: custom.custom,
        })
        .returning({ id: schema.gigs.id });
      const inserted = result[0];
      if (!inserted) throw new Error("createGig: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  setGigStatus: defineAction({
    description:
      "Pauses or reactivates a gig; only the Pi user who owns the gig can change its status (pre-login legacy gigs can be managed by any signed-in user).",
    request: z.object({
      id: z.number().int().positive(),
      status: gigStatusEnum,
      auth: piAuthShape,
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.gigs)
        .where(eq(schema.gigs.id, args.id))
        .limit(1);
      const gig = rows[0];
      if (!gig) throw new Error("الخدمة دي مش موجودة");
      if (gig.sellerPiUid !== user.piUid)
        throw new Error("الخدمة دي مش بتاعتك، فمينفعش تغيّر حالتها");
      await db
        .update(schema.gigs)
        .set({ status: args.status })
        .where(eq(schema.gigs.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateGig: defineAction({
    description:
      "Edits a freelance service (gig) — title, description, category, Pi price and delivery days; only the Pi user who owns the gig can edit it. Optional cover image: a new upload replaces the old one, removeCoverImage clears it, sending neither keeps it. Category 'other' needs a custom category name.",
    request: z.object({
      auth: piAuthShape,
      id: z.number().int().positive(),
      title: z.string().trim().min(3, "العنوان قصير جدًا").max(90),
      description: z.string().trim().min(10, "اكتب وصفًا أوضح لخدمتك").max(1200),
      category: categoryEnum,
      pricePi: pricePiShape,
      deliveryDays: z.number().int().min(1).max(90),
      coverImage: z.string().trim().max(1000000).default(""),
      removeCoverImage: z.boolean().default(false),
      customCategory: z.string().trim().max(40).default(""),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const cover = validateImageDataUrl(args.coverImage);
      if (!cover.ok) throw new Error(cover.error);
      const custom = validateCustomCategory(args.category, args.customCategory);
      if (!custom.ok) throw new Error(custom.error);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.gigs)
        .where(eq(schema.gigs.id, args.id))
        .limit(1);
      const gig = rows[0];
      if (!gig) throw new Error("الخدمة دي مش موجودة");
      if (gig.status === "deleted") throw new Error("الخدمة دي اتمسحت خلاص");
      if (gig.sellerPiUid !== user.piUid)
        throw new Error("الخدمة دي مش بتاعتك، فمينفعش تعدّلها");
      await db
        .update(schema.gigs)
        .set({
          title: args.title,
          description: args.description,
          category: args.category,
          pricePi: roundPi(args.pricePi),
          deliveryDays: args.deliveryDays,
          coverImage: args.removeCoverImage
            ? null
            : cover.dataUrl
              ? cover.dataUrl
              : gig.coverImage,
          customCategory: custom.custom,
        })
        .where(eq(schema.gigs.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteGig: defineAction({
    description:
      "Deletes a freelance service (soft delete: hidden from the marketplace, the row stays so past orders and reviews keep working); only the Pi user who owns the gig can delete it.",
    request: z.object({
      auth: piAuthShape,
      id: z.number().int().positive(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.gigs)
        .where(eq(schema.gigs.id, args.id))
        .limit(1);
      const gig = rows[0];
      if (!gig) throw new Error("الخدمة دي مش موجودة");
      if (gig.sellerPiUid !== user.piUid)
        throw new Error("الخدمة دي مش بتاعتك، فمينفعش تمسحها");
      await db
        .update(schema.gigs)
        .set({ status: "deleted" })
        .where(eq(schema.gigs.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  createOrder: defineAction({
    description:
      "Simulation fallback, LOCKED unless PIGIGZ_ALLOW_SIMULATION=1 is set server-side (never in production): creates an order for the authenticated Pi buyer after the labeled Testnet payment simulation; the amount is held in escrow and the 10% commission and seller net are computed server-side. When PI_NETWORK_API_KEY is set, orders go through preparePayment → Pi.createPayment → approvePayment → completePayment instead.",
    request: z.object({
      auth: piAuthShape,
      gigId: z.number().int().positive(),
      brief: z.string().trim().min(5, "اشرح طلبك باختصار").max(1500),
    }),
    response: z.object({
      id: z.number(),
      paymentRef: z.string(),
      amountPi: z.number(),
      commissionPi: z.number(),
      sellerNetPi: z.number(),
      network: z.enum(["testnet", "mainnet"]),
    }),
    privileged: [privileged.piConfig],
    async handler(ctx, args) {
      await assertSimulationAllowed(ctx);
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const gigRows = await db
        .select()
        .from(schema.gigs)
        .where(eq(schema.gigs.id, args.gigId))
        .limit(1);
      const gig = gigRows[0];
      if (!gig) throw new Error("الخدمة دي مش موجودة");
      if (gig.status !== "active") throw new Error("الخدمة دي متوقفة مؤقتًا ومش متاحة للطلب");
      if (!gig.sellerPiUid) throw new Error("الخدمة دي قديمة ومش مربوطة بحساب Pi");
      if (gig.sellerPiUid === user.piUid)
        throw new Error("مينفعش تطلب خدمتك إنت");
      const amountPi = roundPi(gig.pricePi);
      const { commissionPi, sellerNetPi } = commissionSplit(amountPi);
      const paymentRef = `testnet-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
      const result = await db
        .insert(schema.orders)
        .values({
          gigId: gig.id,
          title: gig.title,
          source: "gig",
          buyerName: user.username,
          buyerPiUid: user.piUid,
          sellerPiUid: gig.sellerPiUid,
          brief: args.brief,
          amountPi,
          commissionPi,
          sellerNetPi,
          network: "testnet" as const,
          paymentRef,
          paymentCompletedAt: new Date(),
        })
        .returning({ id: schema.orders.id });
      const inserted = result[0];
      if (!inserted) throw new Error("createOrder: insert returned no rows");
      await notify(ctx, {
        userPiUid: gig.sellerPiUid,
        kind: "new_order",
        title: "طلب جديد على خدمتك",
        titleEn: "New order on your gig",
        body: `${user.username} طلب «${gig.title}» مقابل ${moneyLabel(amountPi, "testnet")}`,
        bodyEn: `${user.username} ordered “${gig.title}” for ${moneyLabel(amountPi, "testnet")}`,
        refType: "order",
        refId: inserted.id,
      });
      ctx.invalidateQueries();
      return { id: inserted.id, paymentRef, amountPi, commissionPi, sellerNetPi, network: "testnet" as const };
    },
  }),

  listOrders: defineAction({
    description:
      "Lists ONLY the signed-in user's own orders (as buyer or seller; admin sees all for disputes), newest first. Order briefs/identities are never public.",
    request: z.object({
      auth: piAuthShape,
      limit: z.number().int().positive().max(100).default(50),
    }),
    response: z.object({ orders: z.array(orderShape) }),
    async handler(ctx, args): Promise<{ orders: z.infer<typeof orderShape>[] }> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const [allOrderRows, gigRows, reviewRows, messageRows] = await Promise.all([
        db.select().from(schema.orders).orderBy(desc(schema.orders.id)),
        db.select().from(schema.gigs),
        db.select().from(schema.reviews),
        db.select().from(schema.messages),
      ]);
      const visible = allOrderRows.filter(
        (o) =>
          isAdminUser(user) ||
          o.buyerPiUid === user.piUid ||
          o.sellerPiUid === user.piUid,
      );
      // Admin: money-needing-attention first (refund owed, disputed,
      // payout failed) so a stuck refund can never fall off the page.
      if (isAdminUser(user)) {
        const rank = (o: (typeof visible)[number]) =>
          o.refundStatus === "pending" || o.refundStatus === "failed"
            ? 0
            : o.status === "disputed"
              ? 1
              : o.status === "completed" &&
                  (o.payoutStatus === "failed" ||
                    o.payoutStatus === "pending" ||
                    o.payoutStatus === "submitted")
                ? 2
                : 3;
        visible.sort((a, b) => rank(a) - rank(b) || b.id - a.id);
      }
      const orderRows = visible.slice(0, args.limit);
      const gigById = new Map(gigRows.map((g) => [g.id, g]));
      const reviewedOrderIds = new Set(reviewRows.map((r) => r.orderId));
      return {
        orders: orderRows.map((o) => {
          const gig = o.gigId != null ? gigById.get(o.gigId) : undefined;
          return {
            id: o.id,
            gigId: o.gigId,
            gigTitle: o.title ?? gig?.title ?? "خدمة محذوفة",
            source: o.source,
            jobRequestId: o.jobRequestId ?? null,
            messageCount: messageRows.filter((m) => m.orderId === o.id).length,
            sellerName: gig?.sellerName ?? "—",
            sellerPiUid: o.sellerPiUid ?? gig?.sellerPiUid ?? null,
            buyerName: o.buyerName,
            buyerPiUid: o.buyerPiUid,
            brief: o.brief,
            amountPi: o.amountPi,
            commissionPi: o.commissionPi,
            sellerNetPi: o.sellerNetPi,
            network: storedNetwork(o),
            commissionFreePromo:
              o.commissionFreePromo === 1 ||
              (o.status === "completed" &&
                o.commissionPi === 0 &&
                amountsEqual(o.sellerNetPi, o.amountPi)),
            status: o.status,
            paymentRef: o.paymentRef,
            paymentStatus: o.paymentStatus,
            payoutStatus: o.payoutStatus ?? null,
            payoutError: o.payoutError ?? null,
            payoutTxid: o.payoutTxid ?? null,
            piTxid: o.piTxid ?? null,
            paymentCompletedAt: o.paymentCompletedAt
              ? o.paymentCompletedAt.toISOString()
              : null,
            payoutSubmittedAt: o.payoutSubmittedAt
              ? o.payoutSubmittedAt.toISOString()
              : null,
            payoutCompletedAt: o.payoutCompletedAt
              ? o.payoutCompletedAt.toISOString()
              : null,
            deliveryNote: o.deliveryNote,
            refundStatus: o.refundStatus ?? null,
            refundAmountPi: o.refundAmountPi ?? null,
            refundTxid: o.refundTxid ?? null,
            refundError: o.refundError ?? null,
            createdAt: o.createdAt.toISOString(),
            deliveredAt: o.deliveredAt ? o.deliveredAt.toISOString() : null,
            completedAt: o.completedAt ? o.completedAt.toISOString() : null,
            hasReview: reviewedOrderIds.has(o.id),
          };
        }),
      };
    },
  }),

  deliverOrder: defineAction({
    description:
      "Marks an order as delivered by the freelancer who owns the gig, with a delivery note.",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
      deliveryNote: z.string().trim().min(1, "اكتب ملحوظة التسليم").max(1000),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, args.orderId))
        .limit(1);
      const order = rows[0];
      if (!order) throw new Error("الطلب مش موجود");
      if (order.sellerPiUid !== user.piUid)
        throw new Error("التسليم بيتم من حساب الفريلانسر صاحب الخدمة بس");
      if (order.status !== "awaiting_delivery")
        throw new Error("الطلب ده اتسلّم أو اتقفل قبل كده");
      // A freelancer cannot confirm delivery until their payout wallet is on
      // file — otherwise the buyer approves and the payout fails with no
      // destination address (seen 2026-11-26; again on the Test2 order
      // 2026-11-27: delivery was accepted with no seller wallet saved).
      const sellerRows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, user.id))
        .limit(1);
      if (!sellerRows[0]?.walletAddress)
        throw new Error(
          "لازم تحفظ عنوان محفظتك الأول من تبويب المحفظة عشان تقدر تسلّم الشغل",
        );
      const delivered = await db
        .update(schema.orders)
        .set({ status: "delivered", deliveryNote: args.deliveryNote, deliveredAt: new Date() })
        .where(and(eq(schema.orders.id, args.orderId), eq(schema.orders.status, "awaiting_delivery")))
        .returning({ id: schema.orders.id });
      if (!delivered[0]) throw new Error("الطلب ده اتسلّم أو اتقفل قبل كده");
      await notify(ctx, {
        userPiUid: order.buyerPiUid,
        kind: "delivery",
        title: "تم تسليم طلبك",
        titleEn: "Your order was delivered",
        body: `${user.username} سلّم «${order.title ?? "طلبك"}» — راجع التسليم واعتمده`,
        bodyEn: `${user.username} delivered “${order.title ?? "your order"}” — review it and approve`,
        refType: "order",
        refId: order.id,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  approveOrder: defineAction({
    description:
      "The Pi buyer who placed the order approves delivery, completing it and releasing the escrowed Pi to the freelancer via a server-side app_to_user Pi payout (idempotent; payout status is stored on the order). The usual commission is 10%, except the freelancer's first 3 completed orders, which pay 0% (first-3-orders promo).",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
    }),
    response: okResponse,
    privileged: [
      privileged.piConfig,
      privileged.piApi,
      privileged.piSubmitPayout,
      privileged.verifyPayoutTx,
    ],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, args.orderId))
        .limit(1);
      const order = rows[0];
      if (!order) throw new Error("الطلب مش موجود");
      if (order.buyerPiUid !== user.piUid)
        throw new Error("الاعتماد بيتم من حساب العميل صاحب الطلب بس");
      if (order.status !== "delivered")
        throw new Error("لازم الفريلانسر يسلّم الشغل الأول قبل الاعتماد");
      if (!isVerifiedPaidOrder(order) && !(order.paymentStatus === "simulated" && simulationAllowed()))
        throw new Error("الطلب ده مش مدفوع ومتأكد منه عند Pi، فمينفعش يتحرّر له دفع");
      // First-3-orders promo: count the seller's completed orders BEFORE
      // this approval — this order is still "delivered", so it isn't
      // counted, and cancelled or never-completed orders don't count
      // either. Fewer than 3 completed means 0% commission and the
      // freelancer gets the full escrowed amount; from the 4th on, the
      // stored 10% values stand.
      // First-3 promo claimed BEFORE completing, and the final
      // commission/net written in the SAME conditional update that
      // completes the order (2026-12-29): previously the net was
      // rewritten after completion, so a concurrent retryPayout could
      // pay the 90% net before the promo landed. A lost race releases
      // the slot again.
      const promo = await claimPromoSlot(ctx, order.sellerPiUid);
      const commissionPi = promo ? 0 : order.commissionPi;
      const sellerNetPi = promo ? order.amountPi : order.sellerNetPi;
      const approved = await db
        .update(schema.orders)
        .set({
          status: "completed",
          completedAt: new Date(),
          commissionPi,
          sellerNetPi,
          commissionFreePromo: promo ? 1 : 0,
        })
        .where(and(eq(schema.orders.id, args.orderId), eq(schema.orders.status, "delivered")))
        .returning({ id: schema.orders.id });
      if (!approved[0]) {
        if (promo) await releasePromoSlot(ctx, order.sellerPiUid);
        throw new Error("الطلب ده اتعتمد أو اتقفل قبل كده");
      }
      // Release the escrow: app_to_user payout to the freelancer (net of
      // the commission — 0% for the first 3 completed orders, 10% after).
      // Runs server-side only; failures are recorded on the order's payout
      // status and can be retried — the approval stands.
      await attemptPayout(ctx, args.orderId);
      await notify(ctx, {
        userPiUid: order.sellerPiUid,
        kind: "order_approved",
        title: "تم اعتماد طلبك",
        titleEn: "Your order was approved",
        body: `${user.username} اعتمد «${order.title ?? "طلبك"}» — ${moneyLabel(sellerNetPi, storedNetwork(order))} في طريقها لمحفظتك${promo ? " (عمولة صفر — برومو أول 3 طلبات)" : ""}`,
        bodyEn: `${user.username} approved “${order.title ?? "your order"}” — ${moneyLabel(sellerNetPi, storedNetwork(order))} is on its way to your wallet${promo ? " (0 commission — first-3-orders promo)" : ""}`,
        refType: "order",
        refId: order.id,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  retryPayout: defineAction({
    description:
      "Retries or resumes the app_to_user Pi payout of a completed order; either the order's buyer or its freelancer can trigger it, and the stored payout identifiers make it safe against duplicates.",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
    }),
    response: okResponse,
    privileged: [
      privileged.piConfig,
      privileged.piApi,
      privileged.piSubmitPayout,
      privileged.verifyPayoutTx,
    ],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const { order } = await loadOrderParty(ctx, user, args.orderId);
      if (order.status !== "completed")
        throw new Error("الدفع للفريلانسر بيتم بعد اكتمال الطلب بس");
      await attemptPayout(ctx, args.orderId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  recoverPayoutFromChain: defineAction({
    description:
      "Confirms a failed freelancer payout from its on-chain transaction when Pi's /complete keeps refusing it: verifies the tx on Horizon (source, destination, amount, memo), cancels the stuck Pi payment so the freelancer is not blocked from later payments, and marks the payout completed. Never submits a new transaction.",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.literal(true),
      piCancelled: z.boolean(),
    }),
    privileged: [
      privileged.piConfig,
      privileged.piApi,
      privileged.verifyPayoutTx,
    ],
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; piCancelled: boolean }> {
      const user = await requirePiUser(ctx, args.auth);
      const { order } = await loadOrderParty(ctx, user, args.orderId);
      if (order.status !== "completed")
        throw new Error("الدفع للفريلانسر بيتم بعد اكتمال الطلب بس");
      if (
        order.payoutStatus === "completed" ||
        order.payoutStatus === "simulated"
      )
        return { ok: true, piCancelled: false };
      const cfg = await piConfig(ctx);
      if (storedNetwork(order) !== cfg.network)
        throw new Error(payoutErrorCode("network_mismatch"));
      if (!cfg.paymentsEnabled)
        throw new Error(payoutErrorCode("pi_payments_disabled"));
      if (!cfg.payoutsEnabled)
        throw new Error(payoutErrorCode("payout_pending_seed"));
      const { piCancelled } = await recoverPayoutFromChainTx(ctx, {
        orderId: order.id,
        payoutId: order.payoutId,
        payoutTxid: order.payoutTxid,
        sellerPiUid: order.sellerPiUid,
        sellerNetPi: order.sellerNetPi,
        payoutDestination: order.payoutDestination,
      });
      ctx.invalidateQueries();
      return { ok: true, piCancelled };
    },
  }),

  cancelOrder: defineAction({
    description:
      "Cancels an order that has not been delivered yet; only the Pi buyer who placed it can cancel, and the escrowed Pi is marked refunded.",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, args.orderId))
        .limit(1);
      const order = rows[0];
      if (!order) throw new Error("الطلب مش موجود");
      if (order.buyerPiUid !== user.piUid)
        throw new Error("الإلغاء بيتم من حساب العميل صاحب الطلب بس");
      if (order.status !== "awaiting_delivery")
        throw new Error("الطلب ده مينفعش يتلغي دلوقتي");
      // Paid escrow is never silently "cancelled": it goes to disputed
      // (refund-pending) for admin resolution, payout stays blocked.
      const nextStatus = isVerifiedPaidOrder(order) ? "disputed" : "cancelled";
      const cancelled = await db
        .update(schema.orders)
        .set({ status: nextStatus })
        .where(and(eq(schema.orders.id, args.orderId), eq(schema.orders.status, "awaiting_delivery")))
        .returning({ id: schema.orders.id });
      if (!cancelled[0]) throw new Error("الطلب ده مينفعش يتلغي دلوقتي");
      if (nextStatus === "disputed") {
        await notifyAdmin(ctx, {
          title: "طلب إلغاء واسترداد محتاج حسم",
          titleEn: "Cancellation/refund request needs resolution",
          body: `الطلب #${order.id} (${moneyLabel(order.amountPi, storedNetwork(order))}) بقى في نزاع`,
          bodyEn: `Order #${order.id} (${moneyLabel(order.amountPi, storedNetwork(order))}) is now disputed`,
          refId: order.id,
        });
        await notify(ctx, {
          userPiUid: order.sellerPiUid,
          kind: "dispute",
          title: "العميل طلب إلغاء واسترداد",
          titleEn: "Buyer requested cancellation and refund",
          body: `الطلب #${order.id} بقى في نزاع والمبلغ محجوز لحد ما الإدارة تحسم`,
          bodyEn: `Order #${order.id} is disputed and escrow is held until admin resolves it`,
          refType: "order",
          refId: order.id,
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  disputeOrder: defineAction({
    description:
      "Either party of a paid order opens a dispute (e.g. buyer will not approve delivery, or seller did not deliver): escrow stays locked, payout blocked, until the admin resolves it.",
    request: z.object({ auth: piAuthShape, orderId: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const { order } = await loadOrderParty(ctx, user, args.orderId);
      if (order.status !== "awaiting_delivery" && order.status !== "delivered")
        throw new Error("الطلب ده مش في حالة تسمح بفتح نزاع");
      const disputed = await ctx.db<typeof schema>()
        .update(schema.orders)
        .set({ status: "disputed" })
        .where(and(eq(schema.orders.id, args.orderId), eq(schema.orders.status, order.status)))
        .returning({ id: schema.orders.id });
      if (!disputed[0]) throw new Error("حالة الطلب اتغيرت، حدّث الصفحة وحاول تاني");
      await auditMoney(ctx, {
        orderId: order.id,
        kind: "dispute_opened",
        actorPiUid: user.piUid,
        amountPi: order.amountPi,
        piPaymentId: order.piPaymentId,
        txid: order.piTxid,
      });
      await notifyAdmin(ctx, {
        title: "نزاع جديد محتاج حسم",
        titleEn: "New dispute needs resolution",
        body: `الطلب #${order.id} (${moneyLabel(order.amountPi, storedNetwork(order))}) في نزاع والمبلغ محجوز`,
        bodyEn: `Order #${order.id} (${moneyLabel(order.amountPi, storedNetwork(order))}) is disputed, escrow held`,
        refId: order.id,
      });
      await notify(ctx, {
        userPiUid: order.buyerPiUid === user.piUid ? order.sellerPiUid : order.buyerPiUid,
        kind: "dispute",
        title: "اتفتح نزاع على طلب",
        titleEn: "A dispute was opened on an order",
        body: `الطلب #${order.id} في نزاع والمبلغ محجوز لحد ما الإدارة تحسم`,
        bodyEn: `Order #${order.id} is disputed and escrow is held until admin resolves it`,
        refType: "order",
        refId: order.id,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  resolveDispute: defineAction({
    description:
      "Admin only: resolves a disputed order — release_to_seller completes it and runs the verified payout; refund_to_buyer cancels it and marks the refund pending (executed from the app wallet when payouts are enabled; never automatic here).",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
      outcome: z.enum(["release_to_seller", "refund_to_buyer"]),
    }),
    response: okResponse,
    privileged: [
      privileged.piConfig,
      privileged.piApi,
      privileged.piSubmitPayout,
      privileged.verifyPayoutTx,
    ],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      if (!isAdminUser(user)) throw new Error("حل النزاعات من صلاحيات الأدمن بس");
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.orders).where(eq(schema.orders.id, args.orderId)).limit(1);
      const order = rows[0];
      if (!order) throw new Error("الطلب مش موجود");
      if (order.status !== "disputed") throw new Error("الطلب ده مش في نزاع");
      if (args.outcome === "release_to_seller") {
        if (!isVerifiedPaidOrder(order)) throw new Error("الطلب ده مش مدفوع ومتأكد منه عند Pi");
        const promo = await claimPromoSlot(ctx, order.sellerPiUid);
        const done = await db.update(schema.orders)
          .set({
            status: "completed",
            completedAt: new Date(),
            ...(promo
              ? {
                  commissionPi: 0,
                  sellerNetPi: order.amountPi,
                  commissionFreePromo: 1,
                }
              : { commissionFreePromo: 0 }),
          })
          .where(and(eq(schema.orders.id, args.orderId), eq(schema.orders.status, "disputed")))
          .returning({ id: schema.orders.id });
        if (!done[0]) {
          if (promo) await releasePromoSlot(ctx, order.sellerPiUid);
          throw new Error("حالة الطلب اتغيرت");
        }
        await auditMoney(ctx, {
          orderId: order.id,
          kind: "dispute_released_to_seller",
          actorPiUid: user.piUid,
          amountPi: promo ? order.amountPi : order.sellerNetPi,
          piPaymentId: order.piPaymentId,
          txid: order.piTxid,
        });
        await attemptPayout(ctx, args.orderId);
      } else {
        const buyerRows = await db.select().from(schema.users)
          .where(eq(schema.users.piUid, order.buyerPiUid ?? "")).limit(1);
        // Only a Pi-verified paid order can owe a refund; an unpaid /
        // simulated disputed order is simply cancelled (no phantom
        // refund-pending that can never execute).
        const paid = isVerifiedPaidOrder(order);
        const done = await db.update(schema.orders)
          .set({
            status: "cancelled",
            payoutStatus: "failed",
            payoutError: paid ? "refund_pending_admin" : "dispute_cancelled_unpaid",
            refundStatus: paid ? "pending" : null,
            refundAmountPi: paid ? order.amountPi : null,
            refundDestination: paid
              ? (buyerRows[0]?.walletAddress ?? null)
              : null,
            refundRequestedAt: paid ? new Date() : null,
            refundError: null,
          })
          .where(and(eq(schema.orders.id, args.orderId), eq(schema.orders.status, "disputed")))
          .returning({ id: schema.orders.id });
        if (!done[0]) throw new Error("حالة الطلب اتغيرت");
        await auditMoney(ctx, {
          orderId: order.id,
          kind: paid ? "dispute_refund_pending" : "dispute_cancelled_unpaid",
          actorPiUid: user.piUid,
          amountPi: paid ? order.amountPi : null,
          piPaymentId: order.piPaymentId,
          txid: order.piTxid,
        });
        if (paid) await notify(ctx, {
          userPiUid: order.buyerPiUid,
          kind: "refund",
          title: "الاسترداد بتاعك قيد التنفيذ",
          titleEn: "Your refund is being processed",
          body: `${moneyLabel(order.amountPi, storedNetwork(order))} هترجع لمحفظتك عن الطلب #${order.id}`,
          bodyEn: `${moneyLabel(order.amountPi, storedNetwork(order))} will be refunded to your wallet for order #${order.id}`,
          refType: "order",
          refId: order.id,
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  executeRefund: defineAction({
    description:
      "Admin only: executes a tracked refund-pending order back to the buyer via app_to_user. Idempotent and double-pay-proof; does nothing until payouts are enabled (outgoing wallet + keys + Mainnet gate).",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
    }),
    response: okResponse,
    privileged: [
      privileged.piConfig,
      privileged.piApi,
      privileged.piSubmitPayout,
      privileged.verifyPayoutTx,
    ],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      if (!isAdminUser(user)) throw new Error("تنفيذ الاسترداد من صلاحيات الأدمن بس");
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.orders)
        .where(eq(schema.orders.id, args.orderId)).limit(1);
      const order = rows[0];
      if (!order) throw new Error("الطلب مش موجود");
      if (!order.refundStatus) throw new Error("الطلب ده مفيهوش استرداد مستحق");
      if (order.refundStatus === "completed") return { ok: true };
      await attemptRefund(ctx, args.orderId);
      ctx.invalidateQueries();
      // Surface the real outcome: a failed/stuck refund must not look
      // like success to the admin who clicked execute.
      const afterRows = await db.select().from(schema.orders)
        .where(eq(schema.orders.id, args.orderId)).limit(1);
      const after = afterRows[0];
      if (after && after.refundStatus !== "completed")
        throw new Error(
          after.refundError ??
            "الاسترداد لسه بيتنفذ — حدّث الصفحة بعد شوية",
        );
      return { ok: true };
    },
  }),

  setRefundDestination: defineAction({
    description:
      "Admin only: records the buyer's refund wallet when none is on file (checksum-validated, audited). Blocked once a refund transaction exists.",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
      walletAddress: z.string().trim().max(64),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      if (!isAdminUser(user)) throw new Error("تحديد محفظة الاسترداد من صلاحيات الأدمن بس");
      if (!isValidPiWalletAddress(args.walletAddress))
        throw new Error("عنوان المحفظة مش صحيح — راجع الحروف والرقم الأخير");
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.orders)
        .where(eq(schema.orders.id, args.orderId)).limit(1);
      const order = rows[0];
      if (!order) throw new Error("الطلب مش موجود");
      if (!order.refundStatus || order.refundStatus === "completed")
        throw new Error("الطلب ده مفيهوش استرداد قيد التنفيذ");
      if (order.refundTxid || order.refundId)
        throw new Error("دفعة الاسترداد اتعملت خلاص عند Pi، مينفعش تغيير المحفظة");
      const updated = await db.update(schema.orders)
        .set({ refundDestination: args.walletAddress, refundError: null })
        .where(and(
          eq(schema.orders.id, args.orderId),
          isNull(schema.orders.refundId),
          isNull(schema.orders.refundTxid),
        ))
        .returning({ id: schema.orders.id });
      if (!updated[0])
        throw new Error("دفعة الاسترداد اتعملت خلاص عند Pi، مينفعش تغيير المحفظة");
      await db.insert(schema.walletAddressChanges).values({
        piUid: order.buyerPiUid ?? `order:${order.id}`,
        oldAddress: order.refundDestination,
        newAddress: args.walletAddress,
        source: "admin_refund",
        createdAt: new Date(),
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addReview: defineAction({
    description:
      "Adds the Pi buyer's star rating and comment for their own completed order.",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
      rating: z.number().int().min(1).max(5),
      comment: z.string().trim().min(1, "اكتب تعليقك").max(600),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, args.orderId))
        .limit(1);
      const order = rows[0];
      if (!order) throw new Error("الطلب مش موجود");
      if (order.buyerPiUid !== user.piUid)
        throw new Error("التقييم بيتم من حساب العميل صاحب الطلب بس");
      if (order.status !== "completed")
        throw new Error("التقييم بيكون بعد اكتمال الطلب");
      const existing = await db
        .select()
        .from(schema.reviews)
        .where(eq(schema.reviews.orderId, args.orderId))
        .limit(1);
      if (existing[0]) throw new Error("إنت قيّمت الطلب ده قبل كده");
      const result = await db
        .insert(schema.reviews)
        .values({
          orderId: order.id,
          gigId: order.gigId,
          buyerName: user.username,
          buyerPiUid: user.piUid,
          rating: args.rating,
          comment: args.comment,
        })
        .returning({ id: schema.reviews.id });
      const inserted = result[0];
      if (!inserted) throw new Error("addReview: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  listReviews: defineAction({
    description: "Lists reviews for one gig, newest first.",
    request: z.object({ gigId: z.number().int().positive() }),
    response: z.object({ reviews: z.array(reviewShape) }),
    async handler(ctx, args): Promise<{ reviews: z.infer<typeof reviewShape>[] }> {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.reviews)
        .where(eq(schema.reviews.gigId, args.gigId))
        .orderBy(desc(schema.reviews.id))
        .limit(50);
      return {
        reviews: rows.map((r) => ({
          id: r.id,
          orderId: r.orderId,
          gigId: r.gigId,
          buyerName: r.buyerName,
          buyerPiUid: r.buyerPiUid,
          rating: r.rating,
          comment: r.comment,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  }),

  listMessages: defineAction({
    description:
      "Lists the chat messages of one order; only the order's buyer and freelancer (verified Pi identities) can read them.",
    request: z.object({ auth: piAuthShape, orderId: z.number().int().positive() }),
    response: z.object({
      messages: z.array(
        z.object({
          id: z.number(),
          senderPiUid: z.string(),
          senderName: z.string(),
          mine: z.boolean(),
          body: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      await loadOrderParty(ctx, user, args.orderId);
      const db = ctx.db<typeof schema>();
      const rows = (
        await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.orderId, args.orderId))
          .orderBy(desc(schema.messages.id))
          .limit(200)
      ).reverse();
      return {
        messages: rows.map((m) => ({
          id: m.id,
          senderPiUid: m.senderPiUid,
          senderName: m.senderName,
          mine: m.senderPiUid === user.piUid,
          body: m.body,
          createdAt: m.createdAt.toISOString(),
        })),
      };
    },
  }),

  sendMessage: defineAction({
    description:
      "Sends a text message in an order's chat; only the order's buyer or freelancer can post.",
    request: z.object({
      auth: piAuthShape,
      orderId: z.number().int().positive(),
      body: z.string().trim().min(1, "اكتب رسالتك").max(2000),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      await loadOrderParty(ctx, user, args.orderId);
      const db = ctx.db<typeof schema>();
      const result = await db
        .insert(schema.messages)
        .values({
          orderId: args.orderId,
          senderPiUid: user.piUid,
          senderName: user.username,
          body: args.body,
        })
        .returning({ id: schema.messages.id });
      const inserted = result[0];
      if (!inserted) throw new Error("sendMessage: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  /* ---------------------------------------------------------------- */
  /* Suggestions chat (2026-11-28)                                     */
  /*                                                                     */
  /* Any signed-in user — freelancer or customer — opens a thread with */
  /* a suggestion for the app or a problem to solve; the thread lands  */
  /* in the admin (Ahmed) inbox with an unread count, and both sides   */
  /* reply in the same thread. No push notifications or email — the    */
  /* inbox with unread counts is the delivery mechanism.               */
  /* ---------------------------------------------------------------- */

  sendSuggestion: defineAction({
    description:
      "Opens a new suggestions-chat thread with its first message: any signed-in user (freelancer or customer) sends a suggestion for the app or describes a problem; the thread lands in the admin inbox.",
    request: z.object({
      auth: piAuthShape,
      kind: z.enum(["suggestion", "problem"]),
      role: z.enum(["freelancer", "customer"]),
      body: z.string().trim().min(1, "اكتب اقتراحك أو المشكلة").max(2000),
    }),
    response: z.object({ threadId: z.number() }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const inserted = await db
        .insert(schema.suggestionThreads)
        .values({
          ownerPiUid: user.piUid,
          ownerName: user.username,
          ownerRole: args.role,
          kind: args.kind,
          status: "open",
          unreadAdmin: 1,
          unreadOwner: 0,
          lastMessageAt: now,
          createdAt: now,
        })
        .returning({ id: schema.suggestionThreads.id });
      const thread = inserted[0];
      if (!thread) throw new Error("sendSuggestion: insert returned no rows");
      await db.insert(schema.suggestionMessages).values({
        threadId: thread.id,
        senderPiUid: user.piUid,
        senderName: user.username,
        isAdmin: 0,
        body: args.body,
        createdAt: now,
      });
      ctx.invalidateQueries();
      return { threadId: thread.id };
    },
  }),

  listSuggestions: defineAction({
    description:
      "Lists suggestion threads, newest first: the admin sees every thread with its unread count for the inbox; a regular user sees only their own threads with their own unread counts.",
    request: z.object({ auth: piAuthShape }),
    response: z.object({
      isAdmin: z.boolean(),
      threads: z.array(
        z.object({
          id: z.number(),
          ownerName: z.string(),
          ownerRole: z.enum(["freelancer", "customer"]),
          kind: z.enum(["suggestion", "problem"]),
          status: z.enum(["open", "answered", "closed"]),
          unread: z.number(),
          lastBody: z.string(),
          lastMessageAt: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const admin = isAdminUser(user);
      const db = ctx.db<typeof schema>();
      const rows = admin
        ? await db
            .select()
            .from(schema.suggestionThreads)
            .orderBy(
              desc(schema.suggestionThreads.lastMessageAt),
              desc(schema.suggestionThreads.id),
            )
            .limit(200)
        : await db
            .select()
            .from(schema.suggestionThreads)
            .where(eq(schema.suggestionThreads.ownerPiUid, user.piUid))
            .orderBy(
              desc(schema.suggestionThreads.lastMessageAt),
              desc(schema.suggestionThreads.id),
            )
            .limit(200);
      // Last-message preview per thread (the inbox is small; one lookup each).
      const threads = await Promise.all(
        rows.map(async (t) => {
          const last = await db
            .select()
            .from(schema.suggestionMessages)
            .where(eq(schema.suggestionMessages.threadId, t.id))
            .orderBy(desc(schema.suggestionMessages.id))
            .limit(1);
          return {
            id: t.id,
            ownerName: t.ownerName,
            ownerRole: t.ownerRole,
            kind: t.kind,
            status: t.status,
            unread: admin ? t.unreadAdmin : t.unreadOwner,
            lastBody: last[0]?.body ?? "",
            lastMessageAt: t.lastMessageAt.toISOString(),
            createdAt: t.createdAt.toISOString(),
          };
        }),
      );
      return { isAdmin: admin, threads };
    },
  }),

  getSuggestionThread: defineAction({
    description:
      "Returns one suggestion thread with all its messages; the admin can open any thread, a regular user only their own.",
    request: z.object({
      auth: piAuthShape,
      threadId: z.number().int().positive(),
    }),
    response: z.object({
      isAdmin: z.boolean(),
      thread: z.object({
        id: z.number(),
        ownerName: z.string(),
        ownerRole: z.enum(["freelancer", "customer"]),
        kind: z.enum(["suggestion", "problem"]),
        status: z.enum(["open", "answered", "closed"]),
        unread: z.number(),
        createdAt: z.string(),
        lastMessageAt: z.string(),
      }),
      messages: z.array(
        z.object({
          id: z.number(),
          senderPiUid: z.string(),
          senderName: z.string(),
          isAdmin: z.boolean(),
          mine: z.boolean(),
          body: z.string(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const { thread, admin } = await loadSuggestionThread(
        ctx,
        user,
        args.threadId,
      );
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.suggestionMessages)
        .where(eq(schema.suggestionMessages.threadId, args.threadId))
        .orderBy(schema.suggestionMessages.id)
        .limit(200);
      return {
        isAdmin: admin,
        thread: {
          id: thread.id,
          ownerName: thread.ownerName,
          ownerRole: thread.ownerRole,
          kind: thread.kind,
          status: thread.status,
          unread: admin ? thread.unreadAdmin : thread.unreadOwner,
          createdAt: thread.createdAt.toISOString(),
          lastMessageAt: thread.lastMessageAt.toISOString(),
        },
        messages: rows.map((m) => ({
          id: m.id,
          senderPiUid: m.senderPiUid,
          senderName: m.senderName,
          isAdmin: m.isAdmin === 1,
          mine: m.senderPiUid === user.piUid,
          body: m.body,
          createdAt: m.createdAt.toISOString(),
        })),
      };
    },
  }),

  replySuggestion: defineAction({
    description:
      "Appends a message to a suggestion thread: the admin replies to any thread, the owner follows up in their own. An admin reply marks the thread 'answered' and notifies the owner (unread); an owner reply reopens an 'answered' thread to 'open' and notifies the admin. Replying to a closed thread reopens it.",
    request: z.object({
      auth: piAuthShape,
      threadId: z.number().int().positive(),
      body: z.string().trim().min(1, "اكتب رسالتك").max(2000),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const { thread, admin } = await loadSuggestionThread(
        ctx,
        user,
        args.threadId,
      );
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const inserted = await db
        .insert(schema.suggestionMessages)
        .values({
          threadId: args.threadId,
          senderPiUid: user.piUid,
          senderName: user.username,
          isAdmin: admin ? 1 : 0,
          body: args.body,
          createdAt: now,
        })
        .returning({ id: schema.suggestionMessages.id });
      const message = inserted[0];
      if (!message) throw new Error("replySuggestion: insert returned no rows");
      await db
        .update(schema.suggestionThreads)
        .set({
          status: admin ? "answered" : "open",
          unreadAdmin: admin
            ? thread.unreadAdmin
            : sql`${schema.suggestionThreads.unreadAdmin} + 1`,
          unreadOwner: admin
            ? sql`${schema.suggestionThreads.unreadOwner} + 1`
            : thread.unreadOwner,
          lastMessageAt: now,
        })
        .where(eq(schema.suggestionThreads.id, args.threadId));
      if (admin) {
        await notify(ctx, {
          userPiUid: thread.ownerPiUid,
          kind: "suggestion_reply",
          title: "رد جديد على اقتراحك",
          titleEn: "New reply to your suggestion",
          body: "أدمن PiGigz رد على رسالتك",
          bodyEn: "The PiGigz admin replied to your message",
          refType: "suggestion_thread",
          refId: args.threadId,
        });
      }
      ctx.invalidateQueries();
      return { id: message.id };
    },
  }),

  markSuggestionRead: defineAction({
    description:
      "Clears the unread count of a suggestion thread for the caller: the admin clears their inbox badge, the owner clears theirs.",
    request: z.object({
      auth: piAuthShape,
      threadId: z.number().int().positive(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const { admin } = await loadSuggestionThread(ctx, user, args.threadId);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.suggestionThreads)
        .set(admin ? { unreadAdmin: 0 } : { unreadOwner: 0 })
        .where(eq(schema.suggestionThreads.id, args.threadId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  closeSuggestion: defineAction({
    description:
      "Closes a resolved suggestion thread; admin only. A later reply from either side reopens it.",
    request: z.object({
      auth: piAuthShape,
      threadId: z.number().int().positive(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const { admin } = await loadSuggestionThread(ctx, user, args.threadId);
      if (!admin) throw new Error("قفل الاقتراحات من صلاحيات الأدمن بس");
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.suggestionThreads)
        .set({ status: "closed" })
        .where(eq(schema.suggestionThreads.id, args.threadId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listNotifications: defineAction({
    description:
      "Lists the signed-in user's in-app notifications, newest first, with the unread count.",
    request: z.object({
      auth: piAuthShape,
      limit: z.number().int().positive().max(100).default(50),
    }),
    response: z.object({
      notifications: z.array(
        z.object({
          id: z.number(),
          kind: z.enum(NOTIFICATION_KINDS),
          title: z.string(),
          titleEn: z.string().nullable(),
          body: z.string(),
          bodyEn: z.string().nullable(),
          refType: z.enum(["order", "job_request", "suggestion_thread"]).nullable(),
          refId: z.number().nullable(),
          network: z.enum(["testnet", "mainnet"]),
          read: z.boolean(),
          createdAt: z.string(),
        }),
      ),
      unreadCount: z.number(),
    }),
    privileged: [privileged.piConfig],
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const cfg = await piConfig(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.userPiUid, user.piUid))
        .orderBy(desc(schema.notifications.id))
        .limit(args.limit);
      const orderIds = rows
        .filter((n) => n.refType === "order" && n.refId != null)
        .map((n) => n.refId as number);
      const orderRows = orderIds.length
        ? await db
            .select()
            .from(schema.orders)
            .where(inArray(schema.orders.id, orderIds))
        : [];
      const networkByOrder = new Map(
        orderRows.map((o) => [o.id, storedNetwork(o)]),
      );
      return {
        notifications: rows.map((n) => ({
          id: n.id,
          kind: n.kind,
          title: n.title,
          titleEn: n.titleEn,
          body: n.body,
          bodyEn: n.bodyEn,
          refType: n.refType,
          refId: n.refId,
          network:
            n.refType === "order" && n.refId != null
              ? (networkByOrder.get(n.refId) ?? cfg.network)
              : cfg.network,
          read: n.read === 1,
          createdAt: n.createdAt.toISOString(),
        })),
        unreadCount: (
          await db
            .select({ id: schema.notifications.id })
            .from(schema.notifications)
            .where(
              and(
                eq(schema.notifications.userPiUid, user.piUid),
                eq(schema.notifications.read, 0),
              ),
            )
        ).length,
      };
    },
  }),

  markNotificationRead: defineAction({
    description:
      "Marks one of the signed-in user's notifications as read; another user's notification is untouched.",
    request: z.object({
      auth: piAuthShape,
      id: z.number().int().positive(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.notifications)
        .set({ read: 1 })
        .where(
          and(
            eq(schema.notifications.id, args.id),
            eq(schema.notifications.userPiUid, user.piUid),
          ),
        );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  markAllNotificationsRead: defineAction({
    description:
      "Marks all of the signed-in user's notifications as read.",
    request: z.object({ auth: piAuthShape }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.notifications)
        .set({ read: 1 })
        .where(
          and(
            eq(schema.notifications.userPiUid, user.piUid),
            eq(schema.notifications.read, 0),
          ),
        );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  toggleFavorite: defineAction({
    description:
      "Saves a gig to the signed-in user's favorites, or removes it if it is already saved; returns the new saved state.",
    request: z.object({
      auth: piAuthShape,
      gigId: z.number().int().positive(),
    }),
    response: z.object({ saved: z.boolean() }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const gig = await db
        .select()
        .from(schema.gigs)
        .where(eq(schema.gigs.id, args.gigId))
        .limit(1);
      if (!gig[0] || gig[0].status === "deleted")
        throw new Error("الخدمة مش موجودة");
      const existing = await db
        .select()
        .from(schema.favorites)
        .where(
          and(
            eq(schema.favorites.userPiUid, user.piUid),
            eq(schema.favorites.gigId, args.gigId),
          ),
        )
        .limit(1);
      if (existing[0]) {
        await db
          .delete(schema.favorites)
          .where(eq(schema.favorites.id, existing[0].id));
        ctx.invalidateQueries();
        return { saved: false };
      }
      await db
        .insert(schema.favorites)
        .values({ userPiUid: user.piUid, gigId: args.gigId });
      ctx.invalidateQueries();
      return { saved: true };
    },
  }),

  listFavorites: defineAction({
    description:
      "Lists the signed-in user's saved gigs, newest saved first, with the same seller stats as listGigs; deleted gigs are skipped.",
    request: z.object({
      auth: piAuthShape,
      limit: z.number().int().positive().max(100).default(50),
    }),
    response: z.object({ favorites: z.array(gigShape) }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const [favRows, gigRows, reviewRows, orderRows] = await Promise.all([
        db
          .select()
          .from(schema.favorites)
          .where(eq(schema.favorites.userPiUid, user.piUid))
          .orderBy(desc(schema.favorites.id)),
        db.select().from(schema.gigs).orderBy(desc(schema.gigs.id)),
        db.select().from(schema.reviews),
        db.select().from(schema.orders),
      ]);
      const gigById = new Map(gigRows.map((g) => [g.id, g]));
      // The limit applies AFTER skipping deleted gigs, so a deleted favorite
      // never eats a visible slot.
      const favorites = favRows
        .map((f) => gigById.get(f.gigId))
        .filter((g): g is GigRow => g != null && g.status !== "deleted")
        .map((g) => gigWithStats(g, reviewRows, orderRows, gigRows))
        .slice(0, args.limit);
      return { favorites };
    },
  }),

  getFreelancerProfile: defineAction({
    description:
      "Returns a freelancer's public profile by Pi uid: bio, portfolio gallery, their gigs, rating aggregates, completed order count, recent reviews, and whether they earned the verified badge.",
    request: z.object({ piUid: z.string().trim().min(1).max(128) }),
    response: z.object({
      found: z.boolean(),
      username: z.string().nullable(),
      piVerified: z.boolean(),
      bio: z.string().nullable(),
      city: z.enum(schema.CITY_KEYS).nullable(),
      joinedAt: z.string().nullable(),
      completedCount: z.number(),
      totalOrderCount: z.number(),
      avgRating: z.number().nullable(),
      reviewCount: z.number(),
      verifiedBadge: z.boolean(),
      /** Live rank from current completed count + current avg rating. */
      rank: z.enum(RANK_KINDS),
      gigs: z.array(gigShape),
      portfolio: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          description: z.string(),
          linkUrl: z.string().nullable(),
          imageUrl: z.string().nullable(),
          category: categoryEnum.nullable(),
          createdAt: z.string(),
        }),
      ),
      reviews: z.array(reviewShape),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [userRows, gigRows, orderRows, reviewRows, portfolioRows] =
        await Promise.all([
          db
            .select()
            .from(schema.users)
            .where(eq(schema.users.piUid, args.piUid))
            .limit(1),
          db
            .select()
            .from(schema.gigs)
            .where(eq(schema.gigs.sellerPiUid, args.piUid))
            .orderBy(desc(schema.gigs.id)),
          db.select().from(schema.orders),
          db.select().from(schema.reviews),
          db
            .select()
            .from(schema.portfolioItems)
            .where(eq(schema.portfolioItems.ownerPiUid, args.piUid))
            .orderBy(desc(schema.portfolioItems.id)),
        ]);
      const gigIds = new Set(gigRows.map((g) => g.id));
      const mySoldOrderIds = new Set(
        orderRows.filter((o) => o.sellerPiUid === args.piUid).map((o) => o.id),
      );
      const myReviews = reviewRows
        .filter(
          (r) =>
            (r.gigId != null && gigIds.has(r.gigId)) || mySoldOrderIds.has(r.orderId),
        )
        .sort((a, b) => b.id - a.id);
      const myOrders = orderRows.filter((o) => o.sellerPiUid === args.piUid);
      const completed = myOrders.filter((o) => o.status === "completed");
      const seller = sellerStatsFor(args.piUid, orderRows, reviewRows, gigRows);
      const u = userRows[0];
      return {
        found: !!u || gigRows.length > 0,
        username: u?.username ?? gigRows[0]?.sellerName ?? null,
        piVerified: u ? u.verified === 1 : false,
        bio: u?.bio ?? null,
        city: u?.city ?? null,
        joinedAt: u ? u.createdAt.toISOString() : null,
        completedCount: completed.length,
        totalOrderCount: myOrders.filter((o) => o.status !== "cancelled").length,
        avgRating: seller.avgRating,
        reviewCount: seller.reviewCount,
        verifiedBadge: seller.verified,
        rank: seller.rank,
        gigs: gigRows
          .filter((g) => g.status !== "deleted")
          .map((g) => {
          const rs = myReviews.filter((r) => r.gigId === g.id);
          const os = orderRows.filter((o) => o.gigId === g.id);
          return {
            id: g.id,
            sellerName: g.sellerName,
            sellerPiUid: g.sellerPiUid,
            title: g.title,
            description: g.description,
            category: g.category,
            pricePi: g.pricePi,
            deliveryDays: g.deliveryDays,
            status: g.status,
            createdAt: g.createdAt.toISOString(),
            coverImage: g.coverImage ?? null,
            customCategory: g.customCategory ?? null,
            avgRating: rs.length
              ? Math.round((rs.reduce((s, r) => s + r.rating, 0) / rs.length) * 10) / 10
              : null,
            reviewCount: rs.length,
            orderCount: os.filter((o) => o.status !== "cancelled").length,
            sellerAvgRating: seller.avgRating,
            sellerReviewCount: seller.reviewCount,
            sellerCompletedOrders: seller.completedOrders,
            sellerVerified: seller.verified,
            sellerRank: seller.rank,
            };
          }),
        portfolio: portfolioRows.map((p) => ({
          id: p.id,
          title: p.title,
          description: p.description,
          linkUrl: p.linkUrl,
          imageUrl: p.imageUrl,
          category: p.category ?? null,
          createdAt: p.createdAt.toISOString(),
        })),
        reviews: myReviews.slice(0, 20).map((r) => ({
          id: r.id,
          orderId: r.orderId,
          gigId: r.gigId,
          buyerName: r.buyerName,
          buyerPiUid: r.buyerPiUid,
          rating: r.rating,
          comment: r.comment,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  }),

  updateProfile: defineAction({
    description:
      "Updates the signed-in Pi user's public freelancer bio and the city they picked for the explore map.",
    request: z.object({
      auth: piAuthShape,
      bio: z.string().trim().max(600),
      city: z.enum(schema.CITY_KEYS).nullable().default(null),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.users)
        .set({ bio: args.bio || null, city: args.city })
        .where(eq(schema.users.id, user.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addPortfolioItem: defineAction({
    description:
      "Adds a work sample to the signed-in freelancer's portfolio gallery (title, description, optional external link and category, plus an optional image uploaded from the device — compressed client-side and stored as a base64 data URL). The link must pass the trusted-host allowlist; the image must be a real image data URL.",
    request: z.object({
      auth: piAuthShape,
      title: z.string().trim().min(2, "عنوان العمل قصير جدًا").max(90),
      description: z.string().trim().min(5, "اكتب وصفًا مختصرًا للعمل").max(500),
      linkUrl: z.string().trim().max(500).default(""),
      imageDataUrl: z.string().trim().max(1000000).default(""),
      category: categoryEnum.nullable().default(null),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const link = validatePortfolioUrl(args.linkUrl);
      if (!link.ok) throw new Error(link.error);
      const image = validateImageDataUrl(args.imageDataUrl);
      if (!image.ok) throw new Error(image.error);
      const db = ctx.db<typeof schema>();
      const mine = await db.select({ id: schema.portfolioItems.id })
        .from(schema.portfolioItems)
        .where(eq(schema.portfolioItems.ownerPiUid, user.piUid));
      if (mine.length >= 50)
        throw new Error("وصلت للحد الأقصى 50 عمل في معرضك");
      const result = await db
        .insert(schema.portfolioItems)
        .values({
          ownerPiUid: user.piUid,
          title: args.title,
          description: args.description,
          linkUrl: link.url ? link.url : null,
          imageUrl: image.dataUrl ? image.dataUrl : null,
          category: args.category,
        })
        .returning({ id: schema.portfolioItems.id });
      const inserted = result[0];
      if (!inserted) throw new Error("addPortfolioItem: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  updatePortfolioItem: defineAction({
    description:
      "Edits one of the signed-in freelancer's own portfolio items (title, description, link, category, and uploaded image). Owner only; the link must pass the trusted-host allowlist. A new image upload replaces the old one, removeImage clears it, sending neither keeps it.",
    request: z.object({
      auth: piAuthShape,
      id: z.number().int().positive(),
      title: z.string().trim().min(2, "عنوان العمل قصير جدًا").max(90),
      description: z.string().trim().min(5, "اكتب وصفًا مختصرًا للعمل").max(500),
      linkUrl: z.string().trim().max(500).default(""),
      imageDataUrl: z.string().trim().max(1000000).default(""),
      removeImage: z.boolean().default(false),
      category: categoryEnum.nullable().default(null),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const link = validatePortfolioUrl(args.linkUrl);
      if (!link.ok) throw new Error(link.error);
      const image = validateImageDataUrl(args.imageDataUrl);
      if (!image.ok) throw new Error(image.error);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.portfolioItems)
        .where(eq(schema.portfolioItems.id, args.id))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("العمل ده مش موجود");
      if (item.ownerPiUid !== user.piUid)
        throw new Error("العمل ده مش بتاعك");
      await db
        .update(schema.portfolioItems)
        .set({
          title: args.title,
          description: args.description,
          linkUrl: link.url ? link.url : null,
          imageUrl: args.removeImage
            ? null
            : image.dataUrl
              ? image.dataUrl
              : item.imageUrl,
          category: args.category,
        })
        .where(eq(schema.portfolioItems.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listPortfolioItems: defineAction({
    description:
      "Lists one freelancer's public portfolio samples by Pi uid, newest first.",
    request: z.object({ piUid: z.string().trim().min(1).max(128) }),
    response: z.object({
      items: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          description: z.string(),
          linkUrl: z.string().nullable(),
          imageUrl: z.string().nullable(),
          category: categoryEnum.nullable(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.portfolioItems)
        .where(eq(schema.portfolioItems.ownerPiUid, args.piUid))
        .orderBy(desc(schema.portfolioItems.id));
      return {
        items: rows.map((p) => ({
          id: p.id,
          title: p.title,
          description: p.description,
          linkUrl: p.linkUrl,
          imageUrl: p.imageUrl,
          category: p.category ?? null,
          createdAt: p.createdAt.toISOString(),
        })),
      };
    },
  }),

  deletePortfolioItem: defineAction({
    description: "Deletes one of the signed-in freelancer's own portfolio items.",
    request: z.object({ auth: piAuthShape, id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.portfolioItems)
        .where(eq(schema.portfolioItems.id, args.id))
        .limit(1);
      const item = rows[0];
      if (!item) throw new Error("العمل ده مش موجود");
      if (item.ownerPiUid !== user.piUid)
        throw new Error("العمل ده مش بتاعك");
      await db
        .delete(schema.portfolioItems)
        .where(eq(schema.portfolioItems.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listJobRequests: defineAction({
    description:
      "Lists client job requests (reverse marketplace), newest first, with the count of offers on each.",
    request: z.object({
      status: z.enum(["open", "awarded", "cancelled"]).nullable().default(null),
      limit: z.number().int().positive().max(100).default(50),
    }),
    response: z.object({
      requests: z.array(
        z.object({
          id: z.number(),
          buyerName: z.string(),
          buyerPiUid: z.string().nullable(),
          title: z.string(),
          description: z.string(),
          category: categoryEnum,
          budgetPi: z.number(),
          durationDays: z.number(),
          status: z.enum(["open", "awarded", "cancelled"]),
          offerCount: z.number(),
          createdAt: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [reqRows, offerRows] = await Promise.all([
        args.status
          ? db
              .select()
              .from(schema.jobRequests)
              .where(eq(schema.jobRequests.status, args.status))
              .orderBy(desc(schema.jobRequests.id))
              .limit(args.limit)
          : db
              .select()
              .from(schema.jobRequests)
              .orderBy(desc(schema.jobRequests.id))
              .limit(args.limit),
        db.select().from(schema.offers),
      ]);
      return {
        requests: reqRows
          .map((r) => ({
            id: r.id,
            buyerName: r.buyerName,
            buyerPiUid: r.buyerPiUid,
            title: r.title,
            description: r.description,
            category: r.category,
            budgetPi: r.budgetPi,
            durationDays: r.durationDays,
            status: r.status,
            offerCount: offerRows.filter((o) => o.jobRequestId === r.id).length,
            createdAt: r.createdAt.toISOString(),
          })),
      };
    },
  }),

  createJobRequest: defineAction({
    description:
      "Publishes a client job request with a Pi budget and duration, open for freelancer offers.",
    request: z.object({
      auth: piAuthShape,
      title: z.string().trim().min(3, "العنوان قصير جدًا").max(90),
      description: z.string().trim().min(10, "اكتب وصفًا أوضح لطلب الشغل").max(1500),
      category: categoryEnum,
      budgetPi: z.number().min(0.1, "الميزانية الأدنى 0.1 Pi/Test Pi").max(100000),
      durationDays: z.number().int().min(1).max(180),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const result = await db
        .insert(schema.jobRequests)
        .values({
          buyerName: user.username,
          buyerPiUid: user.piUid,
          title: args.title,
          description: args.description,
          category: args.category,
          budgetPi: roundPi(args.budgetPi),
          durationDays: args.durationDays,
        })
        .returning({ id: schema.jobRequests.id });
      const inserted = result[0];
      if (!inserted) throw new Error("createJobRequest: insert returned no rows");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  cancelJobRequest: defineAction({
    description:
      "Cancels an open job request; only its owner client can cancel, and only while it is still open.",
    request: z.object({ auth: piAuthShape, id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.jobRequests)
        .where(eq(schema.jobRequests.id, args.id))
        .limit(1);
      const req = rows[0];
      if (!req) throw new Error("طلب الشغل مش موجود");
      if (req.buyerPiUid !== user.piUid)
        throw new Error("طلب الشغل ده مش بتاعك");
      if (req.status !== "open") throw new Error("الطلب ده مش مفتوح دلوقتي");
      await db
        .update(schema.jobRequests)
        .set({ status: "cancelled" })
        .where(eq(schema.jobRequests.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  listOffers: defineAction({
    description: "Lists the offers submitted on one job request, newest first, with each seller's stats and rank.",
    request: z.object({ jobRequestId: z.number().int().positive() }),
    response: z.object({
      offers: z.array(
        z.object({
          id: z.number(),
          jobRequestId: z.number(),
          sellerName: z.string(),
          sellerPiUid: z.string().nullable(),
          pricePi: z.number(),
          deliveryDays: z.number(),
          message: z.string(),
          status: z.enum(["pending", "accepted", "rejected"]),
          createdAt: z.string(),
          /** Seller-wide stats, so offer cards show the freelancer at a glance. */
          sellerAvgRating: z.number().nullable(),
          sellerReviewCount: z.number(),
          sellerCompletedOrders: z.number(),
          sellerVerified: z.boolean(),
          sellerRank: z.enum(RANK_KINDS),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [rows, orderRows, reviewRows, gigRows] = await Promise.all([
        db
          .select()
          .from(schema.offers)
          .where(eq(schema.offers.jobRequestId, args.jobRequestId))
          .orderBy(desc(schema.offers.id))
          .limit(100),
        db.select().from(schema.orders),
        db.select().from(schema.reviews),
        db.select().from(schema.gigs),
      ]);
      return {
        offers: rows.map((o) => {
          const seller = sellerStatsFor(o.sellerPiUid, orderRows, reviewRows, gigRows);
          return {
            id: o.id,
            jobRequestId: o.jobRequestId,
            sellerName: o.sellerName,
            sellerPiUid: o.sellerPiUid,
            pricePi: o.pricePi,
            deliveryDays: o.deliveryDays,
            message: o.message,
            status: o.status,
            createdAt: o.createdAt.toISOString(),
            sellerAvgRating: seller.avgRating,
            sellerReviewCount: seller.reviewCount,
            sellerCompletedOrders: seller.completedOrders,
            sellerVerified: seller.verified,
            sellerRank: seller.rank,
          };
        }),
      };
    },
  }),

  createOffer: defineAction({
    description:
      "Submits a freelancer's priced offer (Pi price and delivery days) on an open job request.",
    request: z.object({
      auth: piAuthShape,
      jobRequestId: z.number().int().positive(),
      pricePi: pricePiShape,
      deliveryDays: z.number().int().min(1).max(180),
      message: z.string().trim().min(5, "اكتب رسالة مختصرة للعميل").max(800),
    }),
    response: z.object({ id: z.number() }),
    privileged: [privileged.piConfig],
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const cfg = await piConfig(ctx);
      const db = ctx.db<typeof schema>();
      const reqRows = await db
        .select()
        .from(schema.jobRequests)
        .where(eq(schema.jobRequests.id, args.jobRequestId))
        .limit(1);
      const req = reqRows[0];
      if (!req) throw new Error("طلب الشغل مش موجود");
      if (req.status !== "open") throw new Error("طلب الشغل ده اتقفل ومش بيقبل عروض");
      if (!req.buyerPiUid) throw new Error("طلب الشغل ده قديم ومش مربوط بحساب Pi");
      if (req.buyerPiUid === user.piUid)
        throw new Error("مينفعش تقدّم عرض على طلب الشغل بتاعك");
      const dup = await db.select({ id: schema.offers.id }).from(schema.offers)
        .where(and(
          eq(schema.offers.jobRequestId, req.id),
          eq(schema.offers.sellerPiUid, user.piUid),
          eq(schema.offers.status, "pending"),
        ))
        .limit(1);
      if (dup[0])
        throw new Error("إنت مقدّم عرض على الطلب ده خلاص — عرض واحد لكل فريلانسر");
      const result = await db
        .insert(schema.offers)
        .values({
          jobRequestId: req.id,
          sellerName: user.username,
          sellerPiUid: user.piUid,
          pricePi: roundPi(args.pricePi),
          deliveryDays: args.deliveryDays,
          message: args.message,
          status: "pending",
        })
        .returning({ id: schema.offers.id });
      const inserted = result[0];
      if (!inserted) throw new Error("createOffer: insert returned no rows");
      await notify(ctx, {
        userPiUid: req.buyerPiUid,
        kind: "new_offer",
        title: "عرض جديد على طلب شغلك",
        titleEn: "New offer on your job request",
        body: `${user.username} قدّم عرض بـ ${moneyLabel(roundPi(args.pricePi), cfg.network)} على «${req.title}»`,
        bodyEn: `${user.username} offered ${moneyLabel(roundPi(args.pricePi), cfg.network)} on “${req.title}”`,
        refType: "job_request",
        refId: req.id,
      });
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  acceptOffer: defineAction({
    description:
      "Simulation fallback, LOCKED unless PIGIGZ_ALLOW_SIMULATION=1 is set server-side (never in production): the job request's owner accepts an offer after the labeled Testnet payment simulation, creating an escrow order at the offer price with the same 10% commission, marking the request awarded and the other offers rejected. When PI_NETWORK_API_KEY is set, acceptance goes through the real Pi payment actions instead.",
    request: z.object({ auth: piAuthShape, offerId: z.number().int().positive() }),
    response: z.object({
      orderId: z.number(),
      paymentRef: z.string(),
      amountPi: z.number(),
      commissionPi: z.number(),
      sellerNetPi: z.number(),
      network: z.enum(["testnet", "mainnet"]),
    }),
    privileged: [privileged.piConfig],
    async handler(ctx, args) {
      await assertSimulationAllowed(ctx);
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const offerRows = await db
        .select()
        .from(schema.offers)
        .where(eq(schema.offers.id, args.offerId))
        .limit(1);
      const offer = offerRows[0];
      if (!offer) throw new Error("العرض مش موجود");
      if (offer.status !== "pending") throw new Error("العرض ده اتحسم قبل كده");
      const reqRows = await db
        .select()
        .from(schema.jobRequests)
        .where(eq(schema.jobRequests.id, offer.jobRequestId))
        .limit(1);
      const req = reqRows[0];
      if (!req) throw new Error("طلب الشغل مش موجود");
      if (req.buyerPiUid !== user.piUid)
        throw new Error("قبول العرض بيتم من حساب العميل صاحب طلب الشغل بس");
      if (req.status !== "open") throw new Error("طلب الشغل ده اتقفل قبل كده");
      if (!offer.sellerPiUid) throw new Error("العرض ده قديم ومش مربوط بحساب Pi");
      const amountPi = roundPi(offer.pricePi);
      const { commissionPi, sellerNetPi } = commissionSplit(amountPi);
      const paymentRef = `testnet-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
      const claimedOffer = await db
        .update(schema.offers)
        .set({ status: "accepted" })
        .where(and(
          eq(schema.offers.id, offer.id),
          eq(schema.offers.status, "pending"),
        ))
        .returning({ id: schema.offers.id });
      if (!claimedOffer[0]) throw new Error("العرض ده اتحسم قبل كده");
      const allOffers = await db
        .select()
        .from(schema.offers)
        .where(eq(schema.offers.jobRequestId, req.id));
      const statements: BatchItem<"sqlite">[] = [
        db
          .insert(schema.orders)
          .values({
            gigId: null,
            title: req.title,
            source: "job_request",
            jobRequestId: req.id,
            buyerName: user.username,
            buyerPiUid: user.piUid,
            sellerPiUid: offer.sellerPiUid,
            brief: req.description,
            amountPi,
            commissionPi,
            sellerNetPi,
            network: "testnet" as const,
            paymentRef,
            paymentCompletedAt: new Date(),
          })
          .returning({ id: schema.orders.id }),
        ...allOffers
          .filter((o) => o.id !== offer.id && o.status === "pending")
          .map((o) =>
            db
              .update(schema.offers)
              .set({ status: "rejected" })
              .where(eq(schema.offers.id, o.id)),
          ),
        db
          .update(schema.jobRequests)
          .set({ status: "awarded" })
          .where(eq(schema.jobRequests.id, req.id)),
      ];
      const [first, ...rest] = statements;
      if (!first) throw new Error("acceptOffer: no statements");
      const results = await db.batch([first, ...rest]);
      const inserted = (results[0] as { id: number }[])[0];
      if (!inserted) throw new Error("acceptOffer: order insert returned no rows");
      await notify(ctx, {
        userPiUid: offer.sellerPiUid,
        kind: "new_order",
        title: "طلب جديد على عرضك",
        titleEn: "New order on your offer",
        body: `${user.username} قبل عرضك على «${req.title}» مقابل ${moneyLabel(amountPi, "testnet")}`,
        bodyEn: `${user.username} accepted your offer on “${req.title}” for ${moneyLabel(amountPi, "testnet")}`,
        refType: "order",
        refId: inserted.id,
      });
      ctx.invalidateQueries();
      return {
        orderId: inserted.id,
        paymentRef,
        amountPi,
        commissionPi,
        sellerNetPi,
        network: "testnet" as const,
      };
    },
  }),

  getWallet: defineAction({
    description:
      "Returns the signed-in user's wallet dashboard for the server's current network: as a freelancer their released earnings, commission deducted, escrow pending and completed/pending counts; as a client their spending and order counts. History keeps every network, each entry labeled with its own network and commission/promo state.",
    request: z.object({ auth: piAuthShape }),
    response: z.object({
      network: z.enum(["testnet", "mainnet"]),
      earnedPi: z.number(),
      commissionPaidPi: z.number(),
      pendingNetPi: z.number(),
      pendingGrossPi: z.number(),
      payoutPendingPi: z.number(),
      soldCompleted: z.number(),
      soldPending: z.number(),
      spentPi: z.number(),
      escrowPi: z.number(),
      boughtCompleted: z.number(),
      boughtPending: z.number(),
      walletAddress: z.string().nullable(),
      walletSource: z.enum(["pi", "manual"]).nullable(),
      /** Payment receipts, newest first: escrow payments the user made as
       *  buyer and payouts released to them as freelancer, each with its
       *  amount, time, blockchain txid (null when simulated) and status. */
      history: z.array(
        z.object({
          kind: z.enum(["escrow", "payout"]),
          orderId: z.number(),
          title: z.string(),
          amountPi: z.number(),
          network: z.enum(["testnet", "mainnet"]),
          commissionPi: z.number(),
          commissionFreePromo: z.boolean(),
          status: z.string(),
          txid: z.string().nullable(),
          at: z.string(),
        }),
      ),
    }),
    privileged: [privileged.piConfig],
    async handler(ctx, args) {
      const user = await requirePiUser(ctx, args.auth);
      const cfg = await piConfig(ctx);
      const db = ctx.db<typeof schema>();
      const userRows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, user.id))
        .limit(1);
      const orderRows = await db.select().from(schema.orders);
      const allSold = orderRows.filter((o) => o.sellerPiUid === user.piUid);
      const allBought = orderRows.filter((o) => o.buyerPiUid === user.piUid);
      // Totals never mix Test Pi with real Pi: they cover only the
      // server's current network. History below keeps both, labeled.
      const sold = allSold.filter((o) => storedNetwork(o) === cfg.network);
      const bought = allBought.filter((o) => storedNetwork(o) === cfg.network);
      const soldDone = sold.filter((o) => o.status === "completed");
      const soldPending = sold.filter(
        (o) =>
          o.status === "awaiting_delivery" ||
          o.status === "delivered" ||
          o.status === "disputed",
      );
      const boughtDone = bought.filter((o) => o.status === "completed");
      const boughtPending = bought.filter(
        (o) =>
          o.status === "awaiting_delivery" ||
          o.status === "delivered" ||
          o.status === "disputed",
      );
      const gigRows = await db.select().from(schema.gigs);
      const gigTitle = (o: (typeof orderRows)[number]) =>
        o.title ??
        gigRows.find((g) => g.id === o.gigId)?.title ??
        "خدمة محذوفة";
      const promoOf = (o: (typeof orderRows)[number]) =>
        o.commissionFreePromo === 1 ||
        (o.status === "completed" &&
          o.commissionPi === 0 &&
          amountsEqual(o.sellerNetPi, o.amountPi));
      const history = [
        ...allBought.map((o) => ({
          kind: "escrow" as const,
          orderId: o.id,
          title: gigTitle(o),
          amountPi: o.amountPi,
          network: storedNetwork(o),
          commissionPi: o.commissionPi,
          commissionFreePromo: promoOf(o),
          status: o.paymentStatus as string,
          txid: o.piTxid ?? null,
          at: (o.paymentCompletedAt ?? o.createdAt).toISOString(),
        })),
        ...allSold
          .filter((o) => o.status === "completed" && o.payoutStatus)
          .map((o) => ({
            kind: "payout" as const,
            orderId: o.id,
            title: gigTitle(o),
            amountPi: o.sellerNetPi,
            network: storedNetwork(o),
            commissionPi: o.commissionPi,
            commissionFreePromo: promoOf(o),
            status: o.payoutStatus as string,
            txid: o.payoutTxid ?? null,
            at: (
              o.payoutCompletedAt ??
              o.payoutSubmittedAt ??
              o.completedAt ??
              o.createdAt
            ).toISOString(),
          })),
      ]
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 50);
      return {
        network: cfg.network,
        history,
        earnedPi: roundPi(soldDone.reduce((s, o) => s + o.sellerNetPi, 0)),
        payoutPendingPi: roundPi(
          soldDone
            .filter(
              (o) =>
                o.payoutStatus === "pending" ||
                o.payoutStatus === "submitted" ||
                o.payoutStatus === "failed",
            )
            .reduce((s, o) => s + o.sellerNetPi, 0),
        ),
        commissionPaidPi: roundPi(soldDone.reduce((s, o) => s + o.commissionPi, 0)),
        pendingNetPi: roundPi(soldPending.reduce((s, o) => s + o.sellerNetPi, 0)),
        pendingGrossPi: roundPi(soldPending.reduce((s, o) => s + o.amountPi, 0)),
        soldCompleted: soldDone.length,
        soldPending: soldPending.length,
        spentPi: roundPi(boughtDone.reduce((s, o) => s + o.amountPi, 0)),
        escrowPi: roundPi(boughtPending.reduce((s, o) => s + o.amountPi, 0)),
        boughtCompleted: boughtDone.length,
        boughtPending: boughtPending.length,
        walletAddress: userRows[0]?.walletAddress ?? null,
        walletSource: userRows[0]?.walletSource ?? null,
      };
    },
  }),

  setWalletAddress: defineAction({
    description:
      "Saves the signed-in user's own Pi wallet address for app_to_user payouts, for when Pi did not return it via the wallet_address scope. Checksum-validated; changing an existing address needs explicit confirmation, is audited, and is blocked while a payout is in flight.",
    request: z.object({
      auth: piAuthShape,
      walletAddress: z.string().trim().max(64),
      confirmed: z.boolean().default(false),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      if (!isValidPiWalletAddress(args.walletAddress))
        throw new Error(
          "عنوان المحفظة مش صحيح — لازم يبدأ بـ G ويكون 56 حرف وآخر حروف سليمة، انسخه من محفظة Pi زي ما هو",
        );
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.users)
        .where(eq(schema.users.id, user.id)).limit(1);
      const current = rows[0]?.walletAddress ?? null;
      if (current === args.walletAddress) return { ok: true };
      // An address Pi itself proved belongs to a DIFFERENT account can
      // never be claimed manually here (payout/refund redirection).
      const provenOther = await db.select({ id: schema.users.id })
        .from(schema.users)
        .where(and(
          eq(schema.users.walletAddress, args.walletAddress),
          eq(schema.users.walletSource, "pi"),
          ne(schema.users.piUid, user.piUid),
        ))
        .limit(1);
      if (provenOther[0])
        throw new Error("عنوان المحفظة ده مربوط بحساب Pi تاني ومينفعش يتحفظ هنا");
      if (current && !args.confirmed)
        throw new Error("wallet_change_needs_confirmation");
      const inFlight = await db.select({ id: schema.orders.id })
        .from(schema.orders)
        .where(and(
          eq(schema.orders.sellerPiUid, user.piUid),
          eq(schema.orders.status, "completed"),
          or(
            eq(schema.orders.payoutStatus, "pending"),
            eq(schema.orders.payoutStatus, "submitted"),
          ),
        ))
        .limit(1);
      if (inFlight[0])
        throw new Error(
          "في دفعة مستحقة بتتنفذ دلوقتي — تغيير المحفظة مقفول لحد ما تخلص عشان الفلوس متروحش مكان غلط",
        );
      const now = new Date();
      await db
        .update(schema.users)
        .set({
          walletAddress: args.walletAddress,
          walletSource: "manual",
          walletUpdatedAt: now,
        })
        .where(eq(schema.users.id, user.id));
      await db.insert(schema.walletAddressChanges).values({
        piUid: user.piUid,
        oldAddress: current,
        newAddress: args.walletAddress,
        source: "manual",
        createdAt: now,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  removeWalletAddress: defineAction({
    description:
      "Clears the signed-in user's saved payout wallet address. The user can save a (single) wallet again afterwards.",
    request: z.object({ auth: piAuthShape }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.users)
        .where(eq(schema.users.id, user.id)).limit(1);
      const inFlight = await db.select({ id: schema.orders.id })
        .from(schema.orders)
        .where(and(
          eq(schema.orders.sellerPiUid, user.piUid),
          eq(schema.orders.status, "completed"),
          or(
            eq(schema.orders.payoutStatus, "pending"),
            eq(schema.orders.payoutStatus, "submitted"),
          ),
        ))
        .limit(1);
      if (inFlight[0])
        throw new Error(
          "في دفعة مستحقة بتتنفذ دلوقتي — شيل المحفظة مقفول لحد ما تخلص",
        );
      const now = new Date();
      await db
        .update(schema.users)
        .set({ walletAddress: null, walletSource: null, walletUpdatedAt: now })
        .where(eq(schema.users.id, user.id));
      await db.insert(schema.walletAddressChanges).values({
        piUid: user.piUid,
        oldAddress: rows[0]?.walletAddress ?? null,
        newAddress: null,
        source: "remove",
        createdAt: now,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getPaymentConfig: defineAction({
    description:
      "Tells the client whether real Pi payments are active on the server (the developer configured PI_NETWORK_API_KEY, and PI_WALLET_SEED for payouts) without ever exposing the secret values; when inactive, the UI keeps the labeled Testnet simulation.",
    request: z.object({}),
    response: z.object({
      realPayments: z.boolean(),
      realPayouts: z.boolean(),
      network: z.enum(["testnet", "mainnet"]),
    }),
    privileged: [privileged.piConfig],
    async handler(ctx): Promise<{
      realPayments: boolean;
      realPayouts: boolean;
      network: "testnet" | "mainnet";
    }> {
      const cfg = await piConfig(ctx);
      return {
        realPayments: cfg.paymentsEnabled,
        realPayouts: cfg.payoutsEnabled,
        network: cfg.network,
      };
    },
  }),

  preparePayment: defineAction({
    description:
      "Creates a server-side payment intent before a real user_to_app Pi payment: validates the gig or offer, computes the amount, 10% commission and seller net server-side, and returns the amount, memo and metadata the client passes to Pi.createPayment.",
    request: z.object({
      auth: piAuthShape,
      kind: z.enum(["gig", "offer"]),
      gigId: z.number().int().positive().nullable().default(null),
      offerId: z.number().int().positive().nullable().default(null),
      brief: z.string().trim().max(1500).default(""),
    }),
    response: z.object({
      intentId: z.number(),
      amountPi: z.number(),
      commissionPi: z.number(),
      sellerNetPi: z.number(),
      network: z.enum(["testnet", "mainnet"]),
      memo: z.string(),
    }),
    privileged: [privileged.piConfig],
    async handler(ctx, args) {
      const cfg = await piConfig(ctx);
      if (!cfg.paymentsEnabled)
        throw new Error(
          "الدفع الحقيقي بـ Pi مش مفعّل على السيرفر لسه — المطوّر محتاج يحط PI_NETWORK_API_KEY في إعدادات أسرار السيرفر.",
        );
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      let amountPi = 0;
      let sellerPiUid: string | null = null;
      let gigId: number | null = null;
      let offerId: number | null = null;
      let brief = "";
      let memoTitle = "";
      if (args.kind === "gig") {
        if (args.gigId == null) throw new Error("اختار الخدمة الأول");
        if (args.brief.trim().length < 5) throw new Error("اشرح طلبك باختصار");
        const gigRows = await db
          .select()
          .from(schema.gigs)
          .where(eq(schema.gigs.id, args.gigId))
          .limit(1);
        const gig = gigRows[0];
        if (!gig) throw new Error("الخدمة دي مش موجودة");
        if (gig.status !== "active")
          throw new Error("الخدمة دي متوقفة مؤقتًا ومش متاحة للطلب");
        if (!gig.sellerPiUid) throw new Error("الخدمة دي قديمة ومش مربوطة بحساب Pi");
        if (gig.sellerPiUid === user.piUid)
          throw new Error("مينفعش تطلب خدمتك إنت");
        amountPi = roundPi(gig.pricePi);
        sellerPiUid = gig.sellerPiUid;
        gigId = gig.id;
        brief = args.brief.trim();
        memoTitle = gig.title;
      } else {
        if (args.offerId == null) throw new Error("اختار العرض الأول");
        const offerRows = await db
          .select()
          .from(schema.offers)
          .where(eq(schema.offers.id, args.offerId))
          .limit(1);
        const offer = offerRows[0];
        if (!offer) throw new Error("العرض مش موجود");
        if (offer.status !== "pending") throw new Error("العرض ده اتحسم قبل كده");
        const reqRows = await db
          .select()
          .from(schema.jobRequests)
          .where(eq(schema.jobRequests.id, offer.jobRequestId))
          .limit(1);
        const req = reqRows[0];
        if (!req) throw new Error("طلب الشغل مش موجود");
        if (req.buyerPiUid !== user.piUid)
          throw new Error("قبول العرض بيتم من حساب العميل صاحب طلب الشغل بس");
        if (req.status !== "open") throw new Error("طلب الشغل ده اتقفل قبل كده");
        if (!offer.sellerPiUid) throw new Error("العرض ده قديم ومش مربوط بحساب Pi");
        amountPi = roundPi(offer.pricePi);
        sellerPiUid = offer.sellerPiUid;
        offerId = offer.id;
        brief = req.description;
        memoTitle = req.title;
      }
      if (amountPi < 0.1) throw new Error("المبلغ أقل من الحد الأدنى للدفع 0.1 Pi/Test Pi");
      // Stale-intent expiry (2026-12-29): an intent abandoned before any
      // Pi payment existed (app closed, sheet dismissed without callback)
      // used to block its offer forever. After 30 minutes with no Pi
      // payment id, it is cancelled and a fresh intent may start. An
      // intent WITH a Pi payment id is never expired here — money may
      // have moved; the incomplete-payment resolver owns it.
      const staleIntentBefore = new Date(Date.now() - 30 * 60 * 1000);
      if (offerId != null) {
        await db
          .update(schema.paymentIntents)
          .set({ status: "cancelled" })
          .where(and(
            eq(schema.paymentIntents.offerId, offerId),
            eq(schema.paymentIntents.status, "awaiting_payment"),
            isNull(schema.paymentIntents.piPaymentId),
            lt(schema.paymentIntents.createdAt, staleIntentBefore),
          ));
        const active = await db.select({ id: schema.paymentIntents.id })
          .from(schema.paymentIntents)
          .where(and(
            eq(schema.paymentIntents.offerId, offerId),
            or(
              eq(schema.paymentIntents.status, "awaiting_payment"),
              eq(schema.paymentIntents.status, "approved"),
            ),
          ))
          .limit(1);
        if (active[0])
          throw new Error("في دفعة شغالة على العرض ده خلاص — كمّلها أو استنى لما تنتهي");
      }
      if (gigId != null) {
        // Idempotent prepare (double-tap / retry): the same buyer, gig,
        // brief and amount with a fresh awaiting intent returns THAT
        // intent instead of minting a second payable one.
        const dup = await db.select().from(schema.paymentIntents)
          .where(and(
            eq(schema.paymentIntents.buyerPiUid, user.piUid),
            eq(schema.paymentIntents.gigId, gigId),
            eq(schema.paymentIntents.status, "awaiting_payment"),
            isNull(schema.paymentIntents.piPaymentId),
          ))
          .orderBy(desc(schema.paymentIntents.id))
          .limit(5);
        const same = dup.find(
          (d) =>
            d.brief === brief &&
            amountsEqual(d.amountPi, amountPi) &&
            storedNetwork(d) === cfg.network &&
            d.createdAt > staleIntentBefore,
        );
        if (same)
          return {
            intentId: same.id,
            amountPi: same.amountPi,
            commissionPi: same.commissionPi,
            sellerNetPi: same.sellerNetPi,
            network: cfg.network,
            memo: `PiGigz: ${memoTitle}`.slice(0, 120),
          };
      }
      const { commissionPi, sellerNetPi } = commissionSplit(amountPi);
      let inserted: { id: number }[];
      try {
        inserted = await db
        .insert(schema.paymentIntents)
        .values({
          kind: args.kind,
          buyerPiUid: user.piUid,
          buyerName: user.username,
          gigId,
          offerId,
          brief,
          amountPi,
          commissionPi,
          sellerNetPi,
          network: cfg.network,
          sellerPiUid,
        })
        .returning({ id: schema.paymentIntents.id });
      } catch {
        // Unique active-offer index: a concurrent prepare won.
        throw new Error("في دفعة شغالة على العرض ده خلاص — كمّلها أو استنى لما تنتهي");
      }
      const row = inserted[0];
      if (!row) throw new Error("preparePayment: insert returned no rows");
      return {
        intentId: row.id,
        amountPi,
        commissionPi,
        sellerNetPi,
        network: cfg.network,
        memo: `PiGigz: ${memoTitle}`.slice(0, 120),
      };
    },
  }),

  approvePayment: defineAction({
    description:
      "Server approval step of a real user_to_app Pi payment (called from Pi.createPayment's onReadyForServerApproval): verifies the payment's amount, buyer identity and intent metadata against the Pi Platform API, then calls POST /v2/payments/{id}/approve with the server API key.",
    request: z.object({
      auth: piAuthShape,
      intentId: z.number().int().positive(),
      paymentId: z.string().trim().min(1).max(128),
    }),
    response: okResponse,
    privileged: [privileged.piConfig, privileged.piApi],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      // Timeout fix (2026-11-26): the three reads below are independent —
      // verify the user token (Pi v2/me, up to 8s), load the payment intent
      // from the DB, and fetch the payment from Pi (up to 15s). Running them
      // one after another, then POST /approve (up to 15s), cost up to ~38s
      // against the 60s function limit and the call died before answering
      // (client saw only the generic SDK error). Run them together instead.
      const db = ctx.db<typeof schema>();
      const [user, rows, payment] = await Promise.all([
        requirePiUser(ctx, args.auth),
        db
          .select()
          .from(schema.paymentIntents)
          .where(eq(schema.paymentIntents.id, args.intentId))
          .limit(1),
        getPiPayment(ctx, args.paymentId),
      ]);
      const intent = rows[0];
      if (!intent) throw new Error("نية الدفع مش موجودة");
      if (intent.buyerPiUid !== user.piUid)
        throw new Error("الدفعة دي مش بتاعة حسابك");
      if (intent.status === "completed")
        throw new Error("الدفعة دي اكتملت واتحوّلت لطلب قبل كده");
      if (intent.piPaymentId && intent.piPaymentId !== args.paymentId)
        throw new Error("معرّف الدفعة مش متطابق مع نية الدفع");
      const cfg = await piConfig(ctx);
      if (!cfg.paymentsEnabled || storedNetwork(intent) !== cfg.network)
        throw new Error("network_mismatch");

      if (payment.direction !== "user_to_app")
        throw new Error("اتجاه الدفعة مش من العميل للتطبيق");
      if (payment.user_uid !== user.piUid)
        throw new Error("هوية الدافع في Pi مش متطابقة مع حسابك");
      if (!amountsEqual(payment.amount, intent.amountPi))
        throw new Error("مبلغ الدفعة في Pi مش متطابق مع مبلغ الطلب");
      const metaIntent = payment.metadata?.intentId;
      if (metaIntent == null || Number(metaIntent) !== intent.id)
        throw new Error("بيانات الدفعة في Pi مش متطابقة مع الطلب");
      if (payment.status.cancelled || payment.status.user_cancelled)
        throw new Error("الدفعة اتلغت من محفظة Pi");
      // Gig terms recheck at approval (money has not moved yet): if the
      // seller paused/deleted the gig or changed its price after the
      // intent was prepared, refuse approval so the buyer is not charged
      // stale terms — they re-prepare at current terms instead.
      if (intent.kind === "gig" && intent.gigId != null) {
        const gigRows = await db.select().from(schema.gigs)
          .where(eq(schema.gigs.id, intent.gigId)).limit(1);
        const gig = gigRows[0];
        if (
          !gig ||
          gig.status !== "active" ||
          gig.sellerPiUid !== intent.sellerPiUid ||
          !amountsEqual(roundPi(gig.pricePi), intent.amountPi)
        )
          throw new Error("شروط الخدمة اتغيرت بعد تجهيز الدفعة — الغي وابدأ طلب جديد بالسعر الحالي");
      }
      // Replay: this Pi payment must not belong to any other intent/order.
      const [otherIntent, otherOrder] = await Promise.all([
        db.select({ id: schema.paymentIntents.id }).from(schema.paymentIntents)
          .where(and(eq(schema.paymentIntents.piPaymentId, args.paymentId), ne(schema.paymentIntents.id, intent.id))).limit(1),
        db.select({ id: schema.orders.id }).from(schema.orders)
          .where(eq(schema.orders.piPaymentId, args.paymentId)).limit(1),
      ]);
      if (otherIntent[0] || otherOrder[0])
        throw new Error("الدفعة دي مستخدمة في طلب تاني قبل كده");
      // Atomic claim of the payment id on this intent.
      const claimed = await db
        .update(schema.paymentIntents)
        .set({ piPaymentId: args.paymentId })
        .where(and(eq(schema.paymentIntents.id, intent.id),
          or(isNull(schema.paymentIntents.piPaymentId), eq(schema.paymentIntents.piPaymentId, args.paymentId))))
        .returning({ id: schema.paymentIntents.id });
      if (!claimed[0]) throw new Error("معرّف الدفعة مش متطابق مع نية الدفع");

      if (!payment.status.developer_approved) {
        await piApi(ctx, `/payments/${encodeURIComponent(args.paymentId)}/approve`, {
          method: "POST",
        });
      }
      await db
        .update(schema.paymentIntents)
        .set({ status: "approved", piPaymentId: args.paymentId })
        .where(eq(schema.paymentIntents.id, intent.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  completePayment: defineAction({
    description:
      "Server completion step of a real user_to_app Pi payment (called from Pi.createPayment's onReadyForServerCompletion): verifies the payment and its txid, calls POST /v2/payments/{id}/complete with the server API key, then creates the escrow order exactly once from the payment intent.",
    request: z.object({
      auth: piAuthShape,
      intentId: z.number().int().positive(),
      paymentId: z.string().trim().min(1).max(128),
      txid: z.string().trim().min(8).max(128),
    }),
    response: z.object({
      orderId: z.number(),
      paymentRef: z.string(),
      amountPi: z.number(),
      commissionPi: z.number(),
      sellerNetPi: z.number(),
      network: z.enum(["testnet", "mainnet"]),
    }),
    privileged: [privileged.piConfig, privileged.piApi],
    async handler(ctx, args) {
      // Timeout fix (2026-11-26): same as approvePayment — verify the user
      // token, load the payment intent, and fetch the payment from Pi in
      // parallel instead of one after another, so the call answers well
      // inside the 60s function limit.
      const db = ctx.db<typeof schema>();
      const [user, rows, payment] = await Promise.all([
        requirePiUser(ctx, args.auth),
        db
          .select()
          .from(schema.paymentIntents)
          .where(eq(schema.paymentIntents.id, args.intentId))
          .limit(1),
        getPiPayment(ctx, args.paymentId),
      ]);
      const intent = rows[0];
      if (!intent) throw new Error("نية الدفع مش موجودة");
      if (intent.buyerPiUid !== user.piUid)
        throw new Error("الدفعة دي مش بتاعة حسابك");
      if (intent.orderId != null) {
        // Already fulfilled (double callback / retry): return the same order.
        return {
          orderId: intent.orderId,
          paymentRef: intent.piPaymentId ?? args.paymentId,
          amountPi: intent.amountPi,
          commissionPi: intent.commissionPi,
          sellerNetPi: intent.sellerNetPi,
          network: storedNetwork(intent),
        };
      }
      const cfg = await piConfig(ctx);
      if (!cfg.paymentsEnabled || storedNetwork(intent) !== cfg.network)
        throw new Error("network_mismatch");
      if (intent.piPaymentId && intent.piPaymentId !== args.paymentId)
        throw new Error("معرّف الدفعة مش متطابق مع نية الدفع");

      if (payment.direction !== "user_to_app")
        throw new Error("اتجاه الدفعة مش من العميل للتطبيق");
      if (payment.user_uid !== user.piUid)
        throw new Error("هوية الدافع في Pi مش متطابقة مع حسابك");
      if (!amountsEqual(payment.amount, intent.amountPi))
        throw new Error("مبلغ الدفعة في Pi مش متطابق مع مبلغ الطلب");
      const metaIntent = payment.metadata?.intentId;
      if (metaIntent == null || Number(metaIntent) !== intent.id)
        throw new Error("بيانات الدفعة في Pi مش متطابقة مع الطلب");
      if (payment.status.cancelled || payment.status.user_cancelled)
        throw new Error("الدفعة اتلغت من محفظة Pi");
      if (!payment.status.developer_approved && !payment.status.developer_completed)
        throw new Error("الدفعة لسه متوافقش عليها من السيرفر");
      if (payment.transaction?.txid !== args.txid)
        throw new Error("رقم عملية البلوكتشين مش متطابق مع الدفعة");
      const otherIntent = await db.select({ id: schema.paymentIntents.id }).from(schema.paymentIntents)
        .where(and(or(eq(schema.paymentIntents.piPaymentId, args.paymentId), eq(schema.paymentIntents.piTxid, args.txid)), ne(schema.paymentIntents.id, intent.id))).limit(1);
      if (otherIntent[0])
        throw new Error("الدفعة دي مستخدمة في طلب تاني قبل كده");
      // An order already carrying this payment id is THIS intent's order
      // (fulfillment landed, the intent link write was lost): fulfillIntent
      // returns and re-links it instead of stranding a paid buyer.

      if (!payment.status.developer_completed) {
        await piApi(ctx, `/payments/${encodeURIComponent(args.paymentId)}/complete`, {
          method: "POST",
          body: { txid: args.txid },
        });
        const after = await getPiPayment(ctx, args.paymentId);
        if (!after.status.developer_completed || after.transaction?.txid !== args.txid)
          throw new Error("Pi لم يؤكد اكتمال الدفعة بعد");
      }
      const freshRows = await db
        .select()
        .from(schema.paymentIntents)
        .where(eq(schema.paymentIntents.id, intent.id))
        .limit(1);
      const fresh = freshRows[0] ?? intent;
      const ready: PaymentIntentRow = {
        ...fresh,
        status: "approved",
        piPaymentId: args.paymentId,
        piTxid: args.txid,
      };
      await db
        .update(schema.paymentIntents)
        .set({ piTxid: args.txid })
        .where(eq(schema.paymentIntents.id, intent.id));
      const { orderId } = await fulfillIntent(ctx, ready);
      ctx.invalidateQueries();
      return {
        orderId,
        paymentRef: args.paymentId,
        amountPi: intent.amountPi,
        commissionPi: intent.commissionPi,
        sellerNetPi: intent.sellerNetPi,
        network: storedNetwork(intent),
      };
    },
  }),

  failPayment: defineAction({
    description:
      "Marks a payment intent failed or cancelled when Pi.createPayment is cancelled or errors on the client; an intent whose Pi payment was server-approved or has a transaction is left untouched so the incomplete-payment resolver can still finish it (money may have moved).",
    request: z.object({
      auth: piAuthShape,
      intentId: z.number().int().positive(),
      paymentId: z.string().trim().max(128).nullable().default(null),
      reason: z.enum(["cancelled", "error"]),
    }),
    response: okResponse,
    privileged: [privileged.piApi],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const user = await requirePiUser(ctx, args.auth);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.paymentIntents)
        .where(eq(schema.paymentIntents.id, args.intentId))
        .limit(1);
      const intent = rows[0];
      if (!intent) throw new Error("نية الدفع مش موجودة");
      if (intent.buyerPiUid !== user.piUid)
        throw new Error("الدفعة دي مش بتاعة حسابك");
      if (intent.status !== "awaiting_payment") return { ok: true };
      // If a Pi payment exists for this intent, ask Pi before burying
      // it (2026-12-29): a spurious client onError after approval/tx
      // used to mark the intent failed, freeing the offer for a second
      // payment while the first still completed at login — double charge.
      const paymentId = args.paymentId || intent.piPaymentId;
      if (paymentId) {
        const payment = await getPiPayment(ctx, paymentId).catch(() => null);
        if (!payment) return { ok: true }; // unknown state: leave for resolver
        if (
          payment.status.developer_approved ||
          payment.status.developer_completed ||
          payment.transaction?.txid
        )
          return { ok: true };
      }
      await db
        .update(schema.paymentIntents)
        .set({
          status: args.reason === "cancelled" ? "cancelled" : "failed",
        })
        .where(
          and(
            eq(schema.paymentIntents.id, intent.id),
            eq(schema.paymentIntents.status, "awaiting_payment"),
          ),
        );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  resolveIncompletePayment: defineAction({
    description:
      "Resolves an incomplete Pi payment reported by Pi.authenticate's onIncompletePaymentFound: completes it on the Pi Platform when it was approved and has a transaction (creating its escrow order if it maps to a payment intent, or a tracked refund-pending order if the money cannot be matched to an intent — paid money is never cancelled away or orphaned), otherwise cancels it server-side.",
    request: z.object({
      auth: piAuthShape,
      paymentId: z.string().trim().min(1).max(128),
    }),
    response: z.object({
      ok: z.literal(true),
      resolution: z.enum(["completed", "cancelled", "already_done", "not_configured"]),
      orderId: z.number().nullable(),
    }),
    privileged: [privileged.piConfig, privileged.piApi],
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: true;
      resolution: "completed" | "cancelled" | "already_done" | "not_configured";
      orderId: number | null;
    }> {
      const user = await requirePiUser(ctx, args.auth);
      const cfg = await piConfig(ctx);
      if (!cfg.paymentsEnabled)
        return { ok: true, resolution: "not_configured", orderId: null };
      const payment = await getPiPayment(ctx, args.paymentId);
      if (payment.user_uid !== user.piUid)
        throw new Error("الدفعة المعلّقة دي مش بتاعة حسابك");
      // Only buyer->app payments are resolved here. An app_to_user payout
      // must never be cancelled/completed through this path.
      if (payment.direction !== "user_to_app")
        return { ok: true, resolution: "already_done", orderId: null };
      if (payment.status.cancelled || payment.status.user_cancelled)
        return { ok: true, resolution: "already_done", orderId: null };

      const db = ctx.db<typeof schema>();
      // Find the intent by stored payment id, else by the metadata
      // intent id (approval may have crashed before claiming the id).
      let intentRows = await db
        .select()
        .from(schema.paymentIntents)
        .where(eq(schema.paymentIntents.piPaymentId, args.paymentId))
        .limit(1);
      if (!intentRows[0] && payment.metadata?.intentId != null) {
        const metaId = Number(payment.metadata.intentId);
        if (Number.isInteger(metaId) && metaId > 0)
          intentRows = await db
            .select()
            .from(schema.paymentIntents)
            .where(eq(schema.paymentIntents.id, metaId))
            .limit(1);
      }
      const intent = intentRows[0];
      if (intent && storedNetwork(intent) !== cfg.network)
        throw new Error("network_mismatch");
      const intentMatches =
        intent != null &&
        storedNetwork(intent) === cfg.network &&
        intent.buyerPiUid === user.piUid &&
        amountsEqual(payment.amount, intent.amountPi) &&
        Number(payment.metadata?.intentId) === intent.id &&
        (!intent.piPaymentId || intent.piPaymentId === args.paymentId);
      const txid = payment.transaction?.txid ?? null;

      // Paid money with no matching intent: track it as a refund owed
      // to the buyer instead of orphaning it in the app wallet.
      const orphanRefundOrder = async (): Promise<number> => {
        const existing = await db
          .select({ id: schema.orders.id })
          .from(schema.orders)
          .where(eq(schema.orders.piPaymentId, args.paymentId))
          .limit(1);
        if (existing[0]) return existing[0].id;
        const buyerRows = await db
          .select()
          .from(schema.users)
          .where(eq(schema.users.piUid, user.piUid))
          .limit(1);
        const amount = roundPi(payment.amount);
        try {
          const inserted = await db
            .insert(schema.orders)
            .values({
              gigId: null,
              title: "دفعة بدون طلب مطابق",
              source: "gig",
              buyerName: user.username,
              buyerPiUid: user.piUid,
              sellerPiUid: null,
              brief: "Incomplete Pi payment with no matching intent — refund owed",
              amountPi: amount,
              commissionPi: 0,
              sellerNetPi: 0,
              network: cfg.network,
              status: "cancelled",
              paymentRef: args.paymentId,
              piPaymentId: args.paymentId,
              piTxid: txid,
              paymentStatus: "completed",
              paymentCompletedAt: new Date(),
              payoutStatus: "failed",
              payoutError: "refund_pending_admin",
              refundStatus: "pending",
              refundAmountPi: amount,
              refundDestination: buyerRows[0]?.walletAddress ?? null,
              refundRequestedAt: new Date(),
            })
            .returning({ id: schema.orders.id });
          const row = inserted[0];
          if (!row) throw new Error("orphan refund insert returned no rows");
          await auditMoney(ctx, {
            orderId: row.id,
            kind: "orphan_payment_refund_pending",
            actorPiUid: user.piUid,
            amountPi: amount,
            piPaymentId: args.paymentId,
            txid,
          });
          await notifyAdmin(ctx, {
            title: "استرداد مستحق: دفعة بدون طلب",
            titleEn: "Refund owed: payment with no order",
            body: `الطلب #${row.id} محتاج استرداد ${moneyLabel(amount, cfg.network)} للعميل ${user.username}`,
            bodyEn: `Order #${row.id} needs a ${moneyLabel(amount, cfg.network)} refund to ${user.username}`,
            refId: row.id,
          });
          return row.id;
        } catch (e) {
          const again = await db
            .select({ id: schema.orders.id })
            .from(schema.orders)
            .where(eq(schema.orders.piPaymentId, args.paymentId))
            .limit(1);
          if (again[0]) return again[0].id;
          throw e;
        }
      };

      if (payment.status.developer_completed) {
        if (intentMatches && txid) {
          const ready: PaymentIntentRow = {
            ...intent,
            piPaymentId: args.paymentId,
            piTxid: txid,
          };
          const done = await fulfillIntent(ctx, ready);
          ctx.invalidateQueries();
          return { ok: true, resolution: "completed", orderId: done.orderId };
        }
        if (txid) {
          const orderId = await orphanRefundOrder();
          ctx.invalidateQueries();
          return { ok: true, resolution: "completed", orderId };
        }
        return { ok: true, resolution: "already_done", orderId: null };
      }

      if (txid) {
        // Money already moved on-chain: NEVER cancel this payment.
        // Approve (if needed) + complete it on Pi, then fulfill the
        // matching intent or track a refund.
        if (!payment.status.developer_approved)
          await piApi(ctx, `/payments/${encodeURIComponent(args.paymentId)}/approve`, {
            method: "POST",
          });
        try {
          const done = await piApi(ctx, `/payments/${encodeURIComponent(args.paymentId)}/complete`, {
            method: "POST",
            body: { txid },
          });
          if (piCompleteMarkedDone(done) === false)
            throw new Error(payoutErrorCode("pi_complete_not_marked"));
        } catch (e) {
          const current = await getPiPayment(ctx, args.paymentId).catch(() => null);
          if (!current?.status.developer_completed) {
            const state = current
              ? ` — حالة الدفعة عند Pi: ${piPaymentStateSummary(current)}`
              : " — وتعذّر قراءة حالة الدفعة من Pi";
            throw new Error(`${sanitizePaymentError(e)}${state}`);
          }
        }
        let orderId: number;
        if (intentMatches) {
          const ready: PaymentIntentRow = {
            ...intent,
            piPaymentId: args.paymentId,
            piTxid: txid,
          };
          orderId = (await fulfillIntent(ctx, ready)).orderId;
        } else {
          orderId = await orphanRefundOrder();
        }
        ctx.invalidateQueries();
        return { ok: true, resolution: "completed", orderId };
      }

      // No transaction: no money moved, safe to cancel at Pi and free
      // the intent/offer for a fresh attempt.
      await piApi(ctx, `/payments/${encodeURIComponent(args.paymentId)}/cancel`, {
        method: "POST",
      });
      if (intent && intent.status !== "completed") {
        await db
          .update(schema.paymentIntents)
          .set({ status: "cancelled" })
          .where(eq(schema.paymentIntents.id, intent.id));
      }
      ctx.invalidateQueries();
      return { ok: true, resolution: "cancelled", orderId: null };
    },
  }),

  getStats: defineAction({
    description:
      "Returns marketplace totals for the server's current network: active gigs, orders, completed orders, completed volume, and commission earned (Test Pi and real Pi are never summed together).",
    request: z.object({}),
    response: z.object({
      gigCount: z.number(),
      orderCount: z.number(),
      completedCount: z.number(),
      volumePi: z.number(),
      commissionPi: z.number(),
      network: z.enum(["testnet", "mainnet"]),
    }),
    privileged: [privileged.piConfig],
    async handler(ctx) {
      const cfg = await piConfig(ctx);
      const db = ctx.db<typeof schema>();
      const [gigRows, orderRows] = await Promise.all([
        db.select().from(schema.gigs),
        db.select().from(schema.orders),
      ]);
      const completed = orderRows.filter(
        (o) =>
          o.status === "completed" &&
          isVerifiedPaidOrder(o) &&
          storedNetwork(o) === cfg.network,
      );
      return {
        gigCount: gigRows.filter((g) => g.status === "active").length,
        orderCount: orderRows.filter((o) => o.status !== "cancelled").length,
        completedCount: completed.length,
        volumePi: roundPi(completed.reduce((s, o) => s + o.amountPi, 0)),
        commissionPi: roundPi(completed.reduce((s, o) => s + o.commissionPi, 0)),
        network: cfg.network,
      };
    },
  }),
} satisfies ActionsModule;
