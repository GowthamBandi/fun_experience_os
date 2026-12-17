/**
 * Chargebacks (Razorpay payment disputes).
 *
 * When a customer disputes a payment with their bank:
 *  - the tickets / trip booking stay as they are;
 *  - the booking's earnings are held back from the organizer's payout
 *    (settlements skip a booking whose dispute `holdsPayout`);
 *  - a `paymentDisputes` case and a high risk alert open for an admin, who
 *    answers the dispute in the Razorpay dashboard.
 *
 * Won or closed: the hold lifts by itself. Lost: the hold stays until an
 * admin decides (decideDispute):
 *  - "recover": the organizer bears it. A refund-shaped ledger reversal is
 *    posted (txn `dsp_<id>`), so their payable shrinks, or is clawed back
 *    from the next payout when the booking was already paid out;
 *  - "cancel" (event bookings): recover, and cancel the booking: its unused
 *    tickets stop working and the seats go back on sale;
 *  - "absorb": Chozo bears it; the hold lifts and the organizer is paid.
 */
import type { Transaction } from "firebase-admin/firestore";
import { bookingRef, db, receiptRef, serverNow, sessionRef } from "../platform/firestore";
import { DomainError, notFound, precondition } from "../platform/errors";
import { writeAudit } from "../platform/audit";
import { logError } from "../platform/log";
import { EMPTY_OCCUPANCY, applyConfirmedReleased, occupancyProjection } from "../domain/capacity";
import type { BookingDoc, EventDoc } from "../bookings/reserveSeat";
import { postLedger, refundLines, refundSplit, type LedgerContext } from "./ledger";
import { paymentRef, providerPaymentRef, raiseRiskAlert, ticketRef, type ProviderPaymentClaim } from "./shared";
import type { PaymentDoc } from "./types";
import type { TicketDoc } from "./tickets";
import { C } from "./config";
import { tripPaymentRef } from "../trips/refs";
import type { TripPaymentDoc } from "../trips/bookings";

export const DISPUTES = "paymentDisputes";
export const disputeRef = (id: string) => db().collection(DISPUTES).doc(id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120) || "_");

export type DisputeStatus = "open" | "won" | "lost" | "closed";
export type DisputeDecision = "recover" | "cancel" | "absorb";

export interface DisputeDoc {
  id: string;
  providerDisputeId: string;
  kind: "event" | "trip";
  paymentId: string;
  providerPaymentId: string;
  orgId: string;
  bookingId: string;
  eventId: string | null;
  tripId: string | null;
  departureId: string | null;
  customerUid: string;
  amountMinor: number;
  currency: string;
  reasonCode: string | null;
  providerStatus: string;
  status: DisputeStatus;
  /** True while settlements must skip this booking: open, or lost and not decided yet. */
  holdsPayout: boolean;
  /** Some of the booking's earnings had already been paid out when the dispute arrived. */
  paidOutBefore: boolean;
  decision: { action: DisputeDecision; by: string; note: string; at: FirebaseFirestore.Timestamp; recoveredMinor: number } | null;
  createdAt: FirebaseFirestore.Timestamp;
  updatedAt: FirebaseFirestore.Timestamp;
}

/** The Razorpay dispute entity fields we use. */
export interface DisputeEntity {
  id?: unknown;
  payment_id?: unknown;
  amount?: unknown;
  currency?: unknown;
  reason_code?: unknown;
  status?: unknown;
}

const STATUS_BY_EVENT: Record<string, DisputeStatus> = {
  "payment.dispute.created": "open",
  "payment.dispute.under_review": "open",
  "payment.dispute.action_required": "open",
  "payment.dispute.won": "won",
  "payment.dispute.lost": "lost",
  "payment.dispute.closed": "closed",
};

export const isDisputeEvent = (event: string | undefined): boolean => !!event && event in STATUS_BY_EVENT;

/** Bookings of [orgId] whose earnings a dispute holds back (settlements.ts). */
export async function disputeHeldBookings(orgId: string): Promise<Set<string>> {
  const snap = await db().collection(DISPUTES).where("orgId", "==", orgId).where("holdsPayout", "==", true).get();
  return new Set(snap.docs.map((d) => String(d.data().bookingId ?? "")));
}

/** A Razorpay `payment.dispute.*` webhook. Idempotent; a later status never goes back to open. */
export async function handleDisputeEvent(event: string, entity: DisputeEntity): Promise<string> {
  const status = STATUS_BY_EVENT[event];
  const providerDisputeId = typeof entity.id === "string" ? entity.id : "";
  const providerPaymentId = typeof entity.payment_id === "string" ? entity.payment_id : "";
  if (!status || !providerDisputeId || !providerPaymentId) return "ignored:no-entity";

  const claimSnap = await providerPaymentRef(providerPaymentId).get();
  if (!claimSnap.exists) return "ignored:unknown-payment";
  const claim = claimSnap.data() as ProviderPaymentClaim;

  return db().runTransaction(async (tx) => {
    const ref = disputeRef(providerDisputeId);
    const cur = (await tx.get(ref)).data() as DisputeDoc | undefined;
    const now = serverNow();
    if (!cur) {
      const ctx = await paymentContext(tx, claim);
      if (!ctx) return "ignored:unknown-payment";
      const ledger = await db().collection(C.ledgerEntries).where("bookingId", "==", ctx.bookingId).get();
      const doc: DisputeDoc = {
        id: ref.id,
        providerDisputeId,
        kind: claim.kind,
        paymentId: claim.paymentId,
        providerPaymentId,
        orgId: ctx.orgId,
        bookingId: ctx.bookingId,
        eventId: ctx.eventId,
        tripId: ctx.tripId,
        departureId: ctx.departureId,
        customerUid: ctx.customerUid,
        amountMinor: Math.max(0, Math.trunc(Number(entity.amount) || 0)),
        currency: String(entity.currency ?? "INR"),
        reasonCode: typeof entity.reason_code === "string" ? entity.reason_code.slice(0, 80) : null,
        providerStatus: String(entity.status ?? status).slice(0, 40),
        status,
        holdsPayout: status === "open" || status === "lost",
        paidOutBefore: ledger.docs.some((d) => d.data().account === "organizer_payable" && d.data().direction === "credit" && d.data().settlementId != null),
        decision: null,
        createdAt: now,
        updatedAt: now,
      };
      tx.create(ref, doc);
      raiseRiskAlert(tx, `dispute_${ref.id}`, {
        kind: "payment-disputed",
        severity: "high",
        orgId: doc.orgId,
        summary: doc.paidOutBefore
          ? "A customer disputed a payment. The booking was already paid out: if the dispute is lost, the amount is taken from the next payout."
          : "A customer disputed a payment. The booking's earnings are held from the payout until it is resolved.",
        detail: { disputeId: ref.id, paymentId: doc.paymentId, bookingId: doc.bookingId, amountMinor: doc.amountMinor, reasonCode: doc.reasonCode },
      });
      audit(tx, doc, "payment.dispute-opened", { status, amountMinor: doc.amountMinor });
      logError({ event: "payment.disputed", disputeId: ref.id, orgId: doc.orgId, amountMinor: doc.amountMinor });
      if (status === "lost") lostAlert(tx, doc);
      return `dispute:${status}`;
    }
    // Ordering: open → won | lost | closed. A decided dispute is final.
    if (cur.decision || cur.status === status || (status === "open" && cur.status !== "open")) return `dispute:${cur.status}`;
    const holdsPayout = status === "lost";
    tx.update(ref, { status, providerStatus: String(entity.status ?? status).slice(0, 40), holdsPayout, updatedAt: now });
    audit(tx, cur, `payment.dispute-${status}`, { status, holdsPayout });
    if (status === "lost") lostAlert(tx, cur);
    return `dispute:${status}`;
  });
}

/** Admin: what happens after a lost dispute. Idempotent per (admin, requestId). */
export async function decideDispute(
  admin: { uid: string; roleId: string },
  input: { requestId: string; disputeId: string; action: DisputeDecision; note: string }
): Promise<{ disputeId: string; action: DisputeDecision; recoveredMinor: number }> {
  const receipt = receiptRef(`decideDispute_${admin.uid}_${input.requestId}`);
  return db().runTransaction(async (tx) => {
    const r = await tx.get(receipt);
    if (r.exists) return (r.data() as { result: { disputeId: string; action: DisputeDecision; recoveredMinor: number } }).result;
    const ref = disputeRef(input.disputeId);
    const d = (await tx.get(ref)).data() as DisputeDoc | undefined;
    if (!d) throw notFound("We couldn't find that dispute.");
    if (d.decision) throw new DomainError("CONFLICT", "This dispute has already been decided.", { nextStep: "Refresh to see the decision." });
    if (d.status !== "lost") {
      throw precondition("Only a lost dispute needs a decision.", d.status === "open" ? "Answer it in the Razorpay dashboard first." : undefined);
    }
    if (input.action === "cancel" && d.kind !== "event") {
      throw precondition("Trip bookings are cancelled from the trip's manifest.", "Choose recover, then cancel the trip booking there.");
    }
    const now = serverNow();

    // All reads before any write.
    let booking: BookingDoc | undefined;
    let event: EventDoc | undefined;
    let tickets: TicketDoc[] = [];
    if (input.action === "cancel") {
      booking = (await tx.get(bookingRef(d.bookingId))).data() as BookingDoc | undefined;
      event = (await tx.get(sessionRef(d.eventId!))).data() as EventDoc | undefined;
      const ids = booking?.ticketIds ?? [];
      tickets = ids.length ? (await tx.getAll(...ids.map((id) => ticketRef(id)))).filter((s) => s.exists).map((s) => s.data() as TicketDoc) : [];
    }
    let recoveredMinor = 0;
    if (input.action !== "absorb") recoveredMinor = await postDisputeReversal(tx, d);

    if (input.action === "cancel" && booking && booking.status === "confirmed") {
      for (const t of tickets) if (t.status === "valid") tx.update(ticketRef(t.ticketId), { status: "cancelled", updatedAt: now });
      tx.update(bookingRef(d.bookingId), { status: "cancelled", cancelledAt: now, cancelledBy: admin.uid, cancelReason: "chargeback", updatedAt: now });
      if (event) {
        const occ = applyConfirmedReleased({ ...EMPTY_OCCUPANCY, ...(event.occupancy ?? {}) }, booking.kind ?? "sellable", booking.spots);
        tx.update(sessionRef(d.eventId!), { ...occupancyProjection(event.capacity, occ), updatedAt: now });
      }
    }
    tx.update(ref, {
      holdsPayout: false,
      decision: { action: input.action, by: admin.uid, note: input.note, at: now, recoveredMinor },
      updatedAt: now,
    });
    writeAudit(tx, {
      action: "payment.dispute-decided",
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: "paymentDispute",
      resourceId: d.id,
      orgId: d.orgId,
      before: { status: d.status, holdsPayout: d.holdsPayout },
      after: { action: input.action, recoveredMinor },
      reason: input.note,
      requestId: input.requestId,
      source: "operations-console",
    });
    const result = { disputeId: d.id, action: input.action, recoveredMinor };
    tx.set(receipt, { action: "decideDispute", actorUid: admin.uid, result, createdAt: now });
    return result;
  });
}

/* ------------------------------------------------------------------ helpers */

interface PaymentCtx {
  orgId: string;
  bookingId: string;
  eventId: string | null;
  tripId: string | null;
  departureId: string | null;
  customerUid: string;
}

async function paymentContext(tx: Transaction, claim: ProviderPaymentClaim): Promise<PaymentCtx | null> {
  if (claim.kind === "event") {
    const p = (await tx.get(paymentRef(claim.paymentId))).data() as PaymentDoc | undefined;
    return p ? { orgId: p.orgId, bookingId: p.bookingId, eventId: p.eventId, tripId: null, departureId: null, customerUid: p.customerUid } : null;
  }
  const p = (await tx.get(tripPaymentRef(claim.paymentId))).data() as TripPaymentDoc | undefined;
  return p ? { orgId: p.orgId, bookingId: p.bookingId, eventId: null, tripId: p.tripId, departureId: p.departureId, customerUid: p.customerUid } : null;
}

/**
 * Posts the organizer's share of a lost dispute as a refund-shaped reversal
 * and records it on the payment (so it can't also be refunded). Returns the
 * amount reversed: at most what is still unrefunded on the payment.
 */
async function postDisputeReversal(tx: Transaction, d: DisputeDoc): Promise<number> {
  const ref = d.kind === "event" ? paymentRef(d.paymentId) : tripPaymentRef(d.paymentId);
  const pay = (await tx.get(ref)).data() as (PaymentDoc | TripPaymentDoc) | undefined;
  if (!pay) return 0;
  const refundedBefore = pay.refundedMinor ?? 0;
  const remaining = pay.amountMinor - refundedBefore;
  const amount = Math.min(d.amountMinor, remaining);
  if (amount <= 0) return 0;
  const charges = pay.chargesMinor ?? 0;
  const chargesBefore = pay.chargesRefundedMinor ?? 0;
  const chargesPart = Math.min(charges - chargesBefore, Math.floor(((charges - chargesBefore) * amount) / remaining));
  const ticketPaid = pay.amountMinor - charges;
  const ticketBefore = refundedBefore - chargesBefore;
  const ticketPart = amount - chargesPart;
  const { commissionReversal } = refundSplit(ticketPaid, pay.commissionMinor ?? 0, ticketBefore, ticketPart);
  const ctx: LedgerContext = {
    orgId: d.orgId, eventId: d.eventId, tripId: d.tripId, departureId: d.departureId,
    bookingId: d.bookingId, paymentId: d.paymentId, refundId: null,
  };
  postLedger(tx, `dsp_${d.id}`, "refund", ctx, refundLines(amount, commissionReversal, chargesPart), {
    txnGrossMinor: ticketPart, txnCommissionMinor: commissionReversal,
  });
  const refundedMinor = refundedBefore + amount;
  tx.update(ref, {
    refundedMinor,
    chargesRefundedMinor: chargesBefore + chargesPart,
    status: refundedMinor >= pay.amountMinor ? "refunded" : "partially-refunded",
    disputedMinor: amount,
    updatedAt: serverNow(),
  });
  return amount;
}

function lostAlert(tx: Transaction, d: DisputeDoc) {
  raiseRiskAlert(tx, `dispute-lost_${d.id}`, {
    kind: "payment-dispute-lost",
    severity: "high",
    orgId: d.orgId,
    summary: "A payment dispute was lost. Decide: recover from the organizer, cancel the booking, or absorb it.",
    detail: { disputeId: d.id, bookingId: d.bookingId, amountMinor: d.amountMinor },
  });
}

function audit(tx: Transaction, d: DisputeDoc, action: string, after: Record<string, unknown>) {
  writeAudit(tx, {
    action,
    actorUid: "razorpay",
    actorRole: "system",
    resourceType: "paymentDispute",
    resourceId: d.id,
    orgId: d.orgId,
    after,
    source: "webhook",
  });
}
