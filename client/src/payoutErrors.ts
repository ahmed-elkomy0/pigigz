// Pure payout-error formatting: turns a stored payoutError string into a
// localized headline + an optional detail line, following the UI language.
// The server stores stable codes (`code` or `code:detail`) for the payout
// failures it knows; anything else (old rows, raw Pi API text) is shown
// verbatim. No React, no imports — unit-testable from the payout-guard
// harness (bun ./scripts/test-payout-guard.mjs).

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

export type TxMismatchCode =
  | "tx_not_found"
  | "bad_source"
  | "bad_destination"
  | "bad_amount"
  | "bad_memo";

/** Localized strings for one payout error, taken from the UI i18n (t.*).
 *  The formatter never invents wording — every headline comes from here. */
export interface PayoutErrorStrings {
  pi_wallet_not_visible: string;
  seller_wallet_unknown: string;
  pi_no_payout_id: string;
  seller_no_pi_account: string;
  payout_pending_seed: string;
  pi_complete_not_marked: string;
  no_chain_tx: string;
  chain_tx_mismatch: string;
  pi_ongoing_payment: string;
  pi_payments_disabled: string;
  network_mismatch: string;
  piStateLabel: string;
  piRecordedToLabel: string;
  piStateUnreadable: string;
  txMismatch: Record<TxMismatchCode, string>;
}

export interface FormattedPayoutError {
  headline: string;
  detail: string | null;
}

// Suffixes the server appends to a stored payout error after a failed
// /complete (kept verbatim in the DB since the idempotent-complete fix).
const PI_STATE_SUFFIX = " — حالة الدفعة عند Pi: ";
const PI_STATE_UNREADABLE_SUFFIX = " — وتعذّر قراءة حالة الدفعة من Pi";

/** One rule, everywhere payout errors render: never add a prefix, and
 *  strip a single leading "Pi: " from stored text — Pi's own API errors
 *  already carry it ("Pi: Pi API returned 400"), so keeping it would
 *  render "Pi: Pi …". A message that merely starts with "Pi" ("Pi API
 *  returned 400", "Pi لسه…") is left untouched. */
export function stripPiPrefix(text: string): string {
  return text.startsWith("Pi: ") ? text.slice(4) : text;
}

function splitPiState(
  text: string,
  strings: PayoutErrorStrings,
): { main: string; detail: string | null } {
  const idx = text.indexOf(PI_STATE_SUFFIX);
  if (idx >= 0) {
    return {
      main: text.slice(0, idx),
      detail: `${strings.piStateLabel} ${text.slice(idx + PI_STATE_SUFFIX.length)}`,
    };
  }
  if (text.endsWith(PI_STATE_UNREADABLE_SUFFIX)) {
    return {
      main: text.slice(0, text.length - PI_STATE_UNREADABLE_SUFFIX.length),
      detail: strings.piStateUnreadable,
    };
  }
  return { main: text, detail: null };
}

function formatCoded(
  code: PayoutErrorCode,
  tail: string,
  strings: PayoutErrorStrings,
): FormattedPayoutError {
  const headline = strings[code];
  if (!tail) return { headline, detail: null };
  if (tail.startsWith(":")) {
    const detailText = tail.slice(1);
    // The guard's diagnostic: `to=<first 8 chars>…` — the address Pi
    // has on record for the seller. Never a full wallet address.
    if (detailText.startsWith("to=")) {
      const { main, detail } = splitPiState(detailText, strings);
      const addrLine = `${strings.piRecordedToLabel} ${main.slice(3)}`;
      return { headline, detail: detail ? `${addrLine} · ${detail}` : addrLine };
    }
    if (code === "chain_tx_mismatch") {
      const lines = detailText
        .split(";")
        .map((b) => b.trim())
        .filter(Boolean)
        .map((b) => strings.txMismatch[b as TxMismatchCode] ?? b);
      return { headline, detail: lines.join("؛ ") };
    }
    const { main, detail } = splitPiState(detailText, strings);
    return {
      headline,
      detail: detail ? (main ? `${main} · ${detail}` : detail) : main || null,
    };
  }
  // Tail is the Pi-state suffix the server appends after a failed
  // /complete (" — حالة الدفعة عند Pi: …" / " — وتعذّر …").
  const { detail } = splitPiState(tail, strings);
  return { headline, detail };
}

export function formatPayoutError(
  raw: string | null | undefined,
  strings: PayoutErrorStrings,
): FormattedPayoutError | null {
  if (!raw) return null;
  // Coded failure: `code`, `code:detail`, or `code` + the Pi-state suffix.
  for (const code of PAYOUT_ERROR_CODES) {
    if (raw === code) return { headline: strings[code], detail: null };
    if (raw.startsWith(`${code}:`))
      return formatCoded(code, raw.slice(code.length), strings);
    if (raw.startsWith(`${code} — `))
      return formatCoded(code, raw.slice(code.length), strings);
  }
  // Anything else (old rows, raw Pi API text) is shown as-is, minus a
  // leading "Pi: " and with the Pi-state label localized.
  const { main, detail } = splitPiState(stripPiPrefix(raw), strings);
  return { headline: main, detail };
}
