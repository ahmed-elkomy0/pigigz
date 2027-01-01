import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const CATEGORIES = [
  "design",
  "code",
  "video",
  "translation",
  "writing",
  "marketing",
  "other",
] as const;

/**
 * Cities a freelancer can pick as their location for the explore map.
 * Keys only live here; display names and coordinates live in the client.
 * The user picks their own city — no location is ever inferred.
 */
export const CITY_KEYS = [
  "cairo",
  "giza",
  "alexandria",
  "mansoura",
  "tanta",
  "zagazig",
  "ismailia",
  "portsaid",
  "suez",
  "faiyum",
  "benisuef",
  "minya",
  "asyut",
  "sohag",
  "qena",
  "luxor",
  "aswan",
  "hurghada",
  "sharm",
  "damietta",
  "riyadh",
  "jeddah",
  "mecca",
  "medina",
  "dammam",
  "dubai",
  "abudhabi",
  "sharjah",
  "doha",
  "kuwait",
  "manama",
  "muscat",
  "amman",
  "irbid",
  "beirut",
  "damascus",
  "aleppo",
  "baghdad",
  "basra",
  "erbil",
  "ramallah",
  "gaza",
  "tunis",
  "algiers",
  "oran",
  "casablanca",
  "rabat",
  "marrakech",
  "tripoli",
  "khartoum",
  "sanaa",
  "aden",
  "nouakchott",
] as const;

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  piUid: text("pi_uid").notNull().unique(),
  username: text("username").notNull(),
  /** Pi wallet address, captured when the user grants the wallet_address scope at login. Needed as the on-chain destination for app_to_user payouts. */
  walletAddress: text("wallet_address"),
  /** "pi" = returned by Pi itself (ownership-proven), "manual" = typed by the user (checksum-validated, confirmed, audited). */
  walletSource: text("wallet_source", { enum: ["pi", "manual"] }),
  walletUpdatedAt: integer("wallet_updated_at", { mode: "timestamp_ms" }),
  /** Atomic counter of first-3-orders promo slots claimed (race-proof). */
  promoFreeUsed: integer("promo_free_used").notNull().default(0),
  bio: text("bio"),
  city: text("city", { enum: CITY_KEYS }),
  verified: integer("verified").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  lastLoginAt: integer("last_login_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const gigs = sqliteTable("gigs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sellerName: text("seller_name").notNull(),
  sellerPiUid: text("seller_pi_uid"),
  title: text("title").notNull(),
  description: text("description").notNull(),
  category: text("category", { enum: CATEGORIES }).notNull(),
  pricePi: real("price_pi").notNull(),
  deliveryDays: integer("delivery_days").notNull(),
  /** Optional cover image the freelancer uploads when publishing/editing the gig, stored as a base64 data URL (no external storage). */
  coverImage: text("cover_image"),
  /** Custom category name the freelancer types when category is "other" (e.g. "تعليق صوتي"); null for the 6 fixed categories. */
  customCategory: text("custom_category"),
  status: text("status", { enum: ["active", "paused", "deleted"] })
    .notNull()
    .default("active"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const orders = sqliteTable("orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  gigId: integer("gig_id").references(() => gigs.id),
  title: text("title"),
  source: text("source", { enum: ["gig", "job_request"] })
    .notNull()
    .default("gig"),
  jobRequestId: integer("job_request_id").references(() => jobRequests.id),
  buyerName: text("buyer_name").notNull(),
  buyerPiUid: text("buyer_pi_uid"),
  sellerPiUid: text("seller_pi_uid"),
  brief: text("brief").notNull(),
  amountPi: real("amount_pi").notNull(),
  commissionPi: real("commission_pi").notNull(),
  sellerNetPi: real("seller_net_pi").notNull(),
  /** Network this order's money actually moved on. Stored per order so a
   *  receipt never derives Testnet/Mainnet from the current hostname or
   *  server env (the Mainnet domain can be running Testnet payments). */
  network: text("network", { enum: ["testnet", "mainnet"] }),
  /** 1 when the first-3-orders promo waived commission on this order. */
  commissionFreePromo: integer("commission_free_promo").notNull().default(0),
  status: text("status", {
    enum: ["awaiting_delivery", "delivered", "completed", "cancelled", "disputed"],
  })
    .notNull()
    .default("awaiting_delivery"),
  paymentRef: text("payment_ref").notNull(),
  /** Pi Platform payment identifier of the buyer→app (user_to_app) payment. */
  piPaymentId: text("pi_payment_id").unique(),
  /** Blockchain txid of the completed user_to_app payment. */
  piTxid: text("pi_txid").unique(),
  /**
   * Lifecycle of the user_to_app payment: simulated (no server API key
   * configured, Testnet simulation), pending, approved, completed, failed,
   * cancelled.
   */
  paymentStatus: text("payment_status", {
    enum: ["simulated", "pending", "approved", "completed", "failed", "cancelled"],
  })
    .notNull()
    .default("simulated"),
  /** Pi Platform payment identifier of the app→freelancer (app_to_user) payout. */
  payoutId: text("payout_id").unique(),
  /** Blockchain txid of the submitted app_to_user payout transaction. */
  payoutTxid: text("payout_txid").unique(),
  /**
   * Lifecycle of the app_to_user payout: pending (created, not yet sent),
   * submitted (transaction sent, awaiting completion), completed, failed,
   * simulated (instant release while server payout secrets are not set).
   */
  payoutStatus: text("payout_status", {
    enum: ["pending", "submitted", "completed", "failed", "simulated"],
  }),
  /** Deterministic per-order key so a payout is never created twice. */
  payoutIdempotencyKey: text("payout_idempotency_key"),
  /** Last payout error (sanitized; never contains any secret). */
  payoutError: text("payout_error"),
  /** When the buyer→app escrow payment completed (receipt time). */
  paymentCompletedAt: integer("payment_completed_at", { mode: "timestamp_ms" }),
  /** When the app→freelancer payout transaction was submitted on-chain. */
  payoutSubmittedAt: integer("payout_submitted_at", { mode: "timestamp_ms" }),
  /** When the payout completed (or was simulated-released) — receipt time. */
  payoutCompletedAt: integer("payout_completed_at", { mode: "timestamp_ms" }),
  deliveryNote: text("delivery_note"),
  /** Seller wallet snapshot taken when the payout is first claimed; later wallet edits never redirect an in-flight payout. */
  payoutDestination: text("payout_destination"),
  /**
   * Refund state machine (2026-12-27): null = no refund owed. "pending"
   * is set the moment a dispute resolves to the buyer (or a paid intent
   * cannot be fulfilled) and only executeRefund (admin, payouts enabled)
   * moves it pending -> submitted -> completed, with unique refund
   * id/txid so it can never be paid twice or silently lost.
   */
  refundStatus: text("refund_status", {
    enum: ["pending", "submitted", "completed", "failed"],
  }),
  refundId: text("refund_id").unique(),
  refundTxid: text("refund_txid").unique(),
  refundAmountPi: real("refund_amount_pi"),
  refundDestination: text("refund_destination"),
  refundError: text("refund_error"),
  refundRequestedAt: integer("refund_requested_at", { mode: "timestamp_ms" }),
  refundCompletedAt: integer("refund_completed_at", { mode: "timestamp_ms" }),
  /** Claim timestamp for the in-flight refund attempt (stale-claim reclaim). */
  refundSubmittedAt: integer("refund_submitted_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
});

/**
 * A buyer's intent to pay, created server-side BEFORE Pi.createPayment runs
 * on the client. The server verifies the Pi payment against this row
 * (amount, buyer uid, metadata intent id) before approving/completing it,
 * and only a completed payment creates the real order — exactly once,
 * because the intent flips to "completed" with the order id stored on it.
 */
export const paymentIntents = sqliteTable("payment_intents", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["gig", "offer"] }).notNull(),
  buyerPiUid: text("buyer_pi_uid").notNull(),
  buyerName: text("buyer_name").notNull(),
  gigId: integer("gig_id").references(() => gigs.id),
  offerId: integer("offer_id").references(() => offers.id),
  brief: text("brief").notNull(),
  amountPi: real("amount_pi").notNull(),
  commissionPi: real("commission_pi").notNull(),
  sellerNetPi: real("seller_net_pi").notNull(),
  /** Network quoted at prepare time; approval/completion must match it. */
  network: text("network", { enum: ["testnet", "mainnet"] }),
  sellerPiUid: text("seller_pi_uid"),
  piPaymentId: text("pi_payment_id").unique(),
  piTxid: text("pi_txid").unique(),
  status: text("status", {
    enum: ["awaiting_payment", "approved", "completed", "failed", "cancelled"],
  })
    .notNull()
    .default("awaiting_payment"),
  orderId: integer("order_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id")
    .notNull()
    .references(() => orders.id),
  senderPiUid: text("sender_pi_uid").notNull(),
  senderName: text("sender_name").notNull(),
  body: text("body").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const jobRequests = sqliteTable("job_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  buyerName: text("buyer_name").notNull(),
  buyerPiUid: text("buyer_pi_uid"),
  title: text("title").notNull(),
  description: text("description").notNull(),
  category: text("category", { enum: CATEGORIES }).notNull(),
  budgetPi: real("budget_pi").notNull(),
  durationDays: integer("duration_days").notNull(),
  status: text("status", { enum: ["open", "awarded", "cancelled"] })
    .notNull()
    .default("open"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const offers = sqliteTable("offers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  jobRequestId: integer("job_request_id")
    .notNull()
    .references(() => jobRequests.id),
  sellerName: text("seller_name").notNull(),
  sellerPiUid: text("seller_pi_uid"),
  pricePi: real("price_pi").notNull(),
  deliveryDays: integer("delivery_days").notNull(),
  message: text("message").notNull(),
  status: text("status", { enum: ["pending", "accepted", "rejected"] })
    .notNull()
    .default("pending"),
  /** Payment intent that atomically claimed this offer (fulfillment mutex). */
  acceptedIntentId: integer("accepted_intent_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const portfolioItems = sqliteTable("portfolio_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ownerPiUid: text("owner_pi_uid").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  linkUrl: text("link_url"),
  /** Uploaded image for the sample, stored as a base64 data URL (real upload from the freelancer's device, compressed client-side; no external storage, no pasted image URL). */
  imageUrl: text("image_url"),
  category: text("category", { enum: CATEGORIES }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const reviews = sqliteTable("reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id")
    .notNull()
    .unique()
    .references(() => orders.id),
  gigId: integer("gig_id").references(() => gigs.id),
  buyerName: text("buyer_name").notNull(),
  buyerPiUid: text("buyer_pi_uid"),
  rating: integer("rating").notNull(),
  comment: text("comment").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * Suggestions chat (2026-11-28): any signed-in user — freelancer or
 * customer — can send the app owner a suggestion for the app or describe
 * a problem, and the owner (admin) replies in the same thread.
 * One thread = one topic: each send opens a NEW thread with its first
 * message (instead of appending to a single per-user thread), so kind,
 * status and closing stay meaningful per topic and the admin inbox lists
 * topics, newest first.
 */
export const suggestionThreads = sqliteTable("suggestion_threads", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ownerPiUid: text("owner_pi_uid").notNull(),
  ownerName: text("owner_name").notNull(),
  /** Role the sender picked when opening the thread — informational only. */
  ownerRole: text("owner_role", { enum: ["freelancer", "customer"] }).notNull(),
  kind: text("kind", { enum: ["suggestion", "problem"] }).notNull(),
  status: text("status", { enum: ["open", "answered", "closed"] })
    .notNull()
    .default("open"),
  /** Unread-message counters, kept on the thread so the inbox badge is a plain read. */
  unreadAdmin: integer("unread_admin").notNull().default(0),
  unreadOwner: integer("unread_owner").notNull().default(0),
  /** Updated on every new message; the inbox orders by this, newest first. */
  lastMessageAt: integer("last_message_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const suggestionMessages = sqliteTable("suggestion_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  threadId: integer("thread_id")
    .notNull()
    .references(() => suggestionThreads.id),
  senderPiUid: text("sender_pi_uid").notNull(),
  senderName: text("sender_name").notNull(),
  /** 1 when the message is from the admin (Ahmed), 0 for the thread owner. */
  isAdmin: integer("is_admin").notNull().default(0),
  body: text("body").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * In-app notifications (2026-11-28): one row per event for one user —
 * new order on your gig, delivery submitted on your order, order
 * approved/completed, new offer on your job request, admin reply to your
 * suggestion. In-app only (no push). title/body are stored in both
 * languages so the client renders the user's language.
 */
export const notifications = sqliteTable("notifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userPiUid: text("user_pi_uid").notNull(),
  kind: text("kind", {
    enum: [
      "new_order",
      "delivery",
      "order_approved",
      "new_offer",
      "suggestion_reply",
      "dispute",
      "refund",
    ],
  }).notNull(),
  title: text("title").notNull(),
  titleEn: text("title_en"),
  body: text("body").notNull(),
  bodyEn: text("body_en"),
  refType: text("ref_type", {
    enum: ["order", "job_request", "suggestion_thread"],
  }),
  refId: integer("ref_id"),
  read: integer("read").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * Saved gigs / favorites (2026-11-29, Ahmed: "حلوه دي"): a client taps the
 * heart on a gig they like and it lands in their favorites list, so they
 * can come back to it later instead of searching again. One row per
 * (user, gig) — the unique index in migration 0012 enforces that.
 */
export const favorites = sqliteTable("favorites", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userPiUid: text("user_pi_uid").notNull(),
  gigId: integer("gig_id")
    .notNull()
    .references(() => gigs.id),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Append-only audit of every payout-wallet change (manual, Pi-proven, removal). */
export const walletAddressChanges = sqliteTable("wallet_address_changes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  piUid: text("pi_uid").notNull(),
  oldAddress: text("old_address"),
  newAddress: text("new_address"),
  source: text("source").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/** Append-only audit of money events (payout/refund/dispute/orphan). */
export const moneyEvents = sqliteTable("money_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id"),
  kind: text("kind").notNull(),
  actorPiUid: text("actor_pi_uid"),
  amountPi: real("amount_pi"),
  piPaymentId: text("pi_payment_id"),
  txid: text("txid"),
  detail: text("detail"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
