/**
 * Append-only money ledger (ADR-0005 "Ledger").
 *
 * Every money movement writes balanced entries (Σ debits == Σ credits) in
 * integer paise, all sharing one `txnId`. Entry ids are `${txnId}_${n}` and
 * written with `create`, so a replayed movement can never post twice.
 *
 *   Capture: DR customer_payments / CR platform_charges + CR platform_commission + CR organizer_payable
 *   Refund : DR organizer_payable + DR platform_commission + DR platform_charges / CR customer_refunds
 *
 * `platform_charges` are what the customer pays on top of the ticket price
 * (platform fee etc., commerce/charges.ts). They belong to PULSE: they never
 * reach organizer_payable, so settlements don't see them. Commission is taken
 * from the ticket part only.
 */

import type { Transaction } from "firebase-admin/firestore";
import { db, serverNow } from "../platform/firestore";
import { C, CURRENCY } from "./config";

export type LedgerAccount =
  | "customer_payments"
  | "platform_commission"
  | "platform_charges"
  | "organizer_payable"
  | "customer_refunds";

export interface LedgerLine {
  account: LedgerAccount;
  direction: "debit" | "credit";
  amountMinor: number;
}

/**
 * What a movement belongs to: an event booking (`eventId`), or a trip booking
 * (`tripId` + `departureId`, with `eventId` null). Settlement eligibility is
 * decided per context (completed event / finished or cancelled departure).
 */
export interface LedgerContext {
  orgId: string;
  eventId: string | null;
  tripId?: string | null;
  departureId?: string | null;
  bookingId: string;
  paymentId: string;
  refundId?: string | null;
}

/** floor(amount × bps / 10000); the organizer gets the remainder. */
export function commissionFor(amountMinor: number, bps: number): number {
  return Math.floor((amountMinor * bps) / 10_000);
}

/** [amountMinor] is everything the customer paid; [chargesMinor] of it are PULSE's customer charges. */
export function captureLines(amountMinor: number, commissionMinor: number, chargesMinor = 0): LedgerLine[] {
  const lines: LedgerLine[] = [{ account: "customer_payments", direction: "debit", amountMinor }];
  if (chargesMinor > 0) lines.push({ account: "platform_charges", direction: "credit", amountMinor: chargesMinor });
  if (commissionMinor > 0) lines.push({ account: "platform_commission", direction: "credit", amountMinor: commissionMinor });
  lines.push({ account: "organizer_payable", direction: "credit", amountMinor: amountMinor - chargesMinor - commissionMinor });
  return lines;
}

/**
 * Proportional reversal of a refund of `refundMinor` against a payment of
 * `paymentMinor` whose commission was `commissionMinor`, given `refundedBefore`
 * already reversed. Cumulative flooring guarantees that a full refund (in any
 * number of parts) reverses exactly the original commission, to the paisa.
 */
export function refundSplit(paymentMinor: number, commissionMinor: number, refundedBefore: number, refundMinor: number) {
  const cum = (x: number) => (paymentMinor > 0 ? Math.floor((commissionMinor * x) / paymentMinor) : 0);
  const commissionReversal = cum(refundedBefore + refundMinor) - cum(refundedBefore);
  return { commissionReversal, organizerReversal: refundMinor - commissionReversal };
}

/** [refundMinor] is the whole refund; [chargesMinor] of it returns customer charges (PULSE's, not the organizer's). */
export function refundLines(refundMinor: number, commissionReversal: number, chargesMinor = 0): LedgerLine[] {
  const lines: LedgerLine[] = [];
  const organizer = refundMinor - chargesMinor - commissionReversal;
  if (organizer > 0 || chargesMinor === 0) lines.push({ account: "organizer_payable", direction: "debit", amountMinor: organizer });
  if (commissionReversal > 0) lines.push({ account: "platform_commission", direction: "debit", amountMinor: commissionReversal });
  if (chargesMinor > 0) lines.push({ account: "platform_charges", direction: "debit", amountMinor: chargesMinor });
  lines.push({ account: "customer_refunds", direction: "credit", amountMinor: refundMinor });
  return lines;
}

export function isBalanced(lines: Array<{ direction: string; amountMinor: number }>): boolean {
  let d = 0;
  let c = 0;
  for (const l of lines) {
    if (!Number.isSafeInteger(l.amountMinor) || l.amountMinor < 0) return false;
    if (l.direction === "debit") d += l.amountMinor;
    else c += l.amountMinor;
  }
  return d === c;
}

/** Posts a balanced transaction inside the caller's Firestore transaction. */
export function postLedger(
  tx: Transaction,
  txnId: string,
  kind: "capture" | "refund",
  ctx: LedgerContext,
  lines: LedgerLine[],
  meta: { txnGrossMinor: number; txnCommissionMinor: number }
): void {
  if (!isBalanced(lines)) throw new Error(`Unbalanced ledger transaction ${txnId}`);
  const now = serverNow();
  lines.forEach((l, i) => {
    tx.create(db().collection(C.ledgerEntries).doc(`${txnId}_${i}`), {
      txnId,
      kind,
      account: l.account,
      orgId: ctx.orgId,
      direction: l.direction,
      amountMinor: l.amountMinor,
      currency: CURRENCY,
      bookingId: ctx.bookingId,
      paymentId: ctx.paymentId,
      refundId: ctx.refundId ?? null,
      eventId: ctx.eventId,
      tripId: ctx.tripId ?? null,
      departureId: ctx.departureId ?? null,
      settlementId: null,
      // Gross and commission of the whole movement, for settlement statements.
      txnGrossMinor: meta.txnGrossMinor,
      txnCommissionMinor: meta.txnCommissionMinor,
      createdAt: now,
    });
  });
}
