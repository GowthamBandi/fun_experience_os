/**
 * Refund plumbing shared by cancellation, discretionary refunds, event
 * cancellation and orphaned captures (ADR-0005 "Refunds").
 *
 * A refund is committed in two steps:
 *  1. In a Firestore transaction the refund document becomes `approved`, the
 *     ledger reversal is posted and the payment's `refundedMinor` grows. From
 *     this moment the money is owed back and can never be settled out.
 *  2. `executeRefund()` calls the provider with idempotency key = refundId and
 *     moves the refund to `processing` (or `completed`). A provider outage
 *     leaves it `approved`; the scheduled sweeper retries it.
 */

import type { Transaction } from "firebase-admin/firestore";
import { Timestamp, serverNow } from "../platform/firestore";
import { writeAudit } from "../platform/audit";
import { notify } from "../platform/notify";
import { refundLines, refundSplit, postLedger } from "./ledger";
import { getPaymentProvider } from "./provider";
import { getPayment, getRefund, paymentRef, raiseRiskAlert, refundRef } from "./shared";
import type { PaymentDoc, PaymentStatus, RefundDoc, RefundReason } from "./types";
import { db } from "../platform/firestore";
import { C } from "./config";
import { logError, logWarn } from "../platform/log";
import { nextRetry, providerRefundKey } from "./refundRetry";

/**
 * Posts the ledger reversal for a refund of `amountMinor` against `payment`
 * (whose refundedMinor is `refundedBefore`), of which `chargesPart` returns
 * customer charges. Returns the payment patch; the caller writes it (it may
 * be combined with other payment changes).
 */
export function postRefundLedger(
  tx: Transaction,
  refundId: string,
  payment: PaymentDoc,
  refundedBefore: number,
  amountMinor: number,
  chargesPart = 0
): { refundedMinor: number; chargesRefundedMinor: number; status: PaymentStatus } {
  const remaining = payment.amountMinor - refundedBefore;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > remaining) {
    throw new Error(`Refund ${refundId} of ${amountMinor} exceeds refundable ${remaining}`);
  }
  const charges = payment.chargesMinor ?? 0;
  const chargesBefore = payment.chargesRefundedMinor ?? 0;
  const ticketPaid = payment.amountMinor - charges;
  const ticketBefore = refundedBefore - chargesBefore;
  const ticketPart = amountMinor - chargesPart;
  if (!Number.isSafeInteger(chargesPart) || chargesPart < 0 || chargesPart > charges - chargesBefore || ticketPart > ticketPaid - ticketBefore) {
    throw new Error(`Refund ${refundId}: charges part ${chargesPart} doesn't fit payment ${payment.id}`);
  }
  const { commissionReversal } = refundSplit(ticketPaid, payment.commissionMinor ?? 0, ticketBefore, ticketPart);
  postLedger(
    tx,
    `ref_${refundId}`,
    "refund",
    { orgId: payment.orgId, eventId: payment.eventId, bookingId: payment.bookingId, paymentId: payment.id, refundId },
    refundLines(amountMinor, commissionReversal, chargesPart),
    { txnGrossMinor: ticketPart, txnCommissionMinor: commissionReversal }
  );
  const refundedMinor = refundedBefore + amountMinor;
  return {
    refundedMinor,
    chargesRefundedMinor: chargesBefore + chargesPart,
    status: refundedMinor >= payment.amountMinor ? "refunded" : "partially-refunded",
  };
}

/**
 * How a refund of what's left on [payment] splits, for a customer
 * cancellation at [percent] (refundable charges only) or a full return
 * ([percent] 100 with `allCharges`, when the organizer or Chozo cancels).
 */
export function refundShare(payment: PaymentDoc, percent: number, allCharges: boolean): { amountMinor: number; chargesMinor: number } {
  const charges = payment.chargesMinor ?? 0;
  const chargesBefore = payment.chargesRefundedMinor ?? 0;
  const ticketLeft = payment.amountMinor - charges - ((payment.refundedMinor ?? 0) - chargesBefore);
  const chargesLeft = allCharges ? charges - chargesBefore : Math.max(0, (payment.refundableChargesMinor ?? 0) - chargesBefore);
  const ticket = Math.floor((Math.max(0, ticketLeft) * percent) / 100);
  const chargesMinor = Math.floor((chargesLeft * percent) / 100);
  return { amountMinor: ticket + chargesMinor, chargesMinor };
}

/** Builds a new refund document (not yet written). */
export function newRefundDoc(
  id: string,
  p: PaymentDoc,
  a: {
    amountMinor: number;
    /** Of amountMinor, customer charges returned. */
    chargesMinor?: number;
    status: RefundDoc["status"];
    reason: RefundReason;
    requestedBy: string;
    note?: string | null;
    providerPaymentId?: string | null;
    ledgerPosted: boolean;
    approvals?: string[];
    decidedBy?: string | null;
  }
): RefundDoc {
  const now = serverNow();
  return {
    id,
    bookingId: p.bookingId,
    paymentId: p.id,
    orgId: p.orgId,
    eventId: p.eventId,
    customerUid: p.customerUid,
    amountMinor: a.amountMinor,
    chargesMinor: a.chargesMinor ?? 0,
    currency: p.currency,
    status: a.status,
    reason: a.reason,
    note: a.note ?? null,
    requestedBy: a.requestedBy,
    approvals: a.approvals ?? [],
    decidedBy: a.decidedBy ?? null,
    providerPaymentId: a.providerPaymentId ?? p.providerPaymentId,
    providerRefundId: null,
    ledgerPosted: a.ledgerPosted,
    executingUntil: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Approves an existing/new refund of `amountMinor` on `payment` inside `tx`:
 * ledger reversal + payment.refundedMinor. Caller has read `payment` in `tx`.
 */
export function approveRefundInTx(
  tx: Transaction,
  refund: RefundDoc,
  payment: PaymentDoc,
  opts: { create: boolean; decidedBy?: string | null }
): RefundDoc {
  const patch = postRefundLedger(tx, refund.id, payment, payment.refundedMinor ?? 0, refund.amountMinor, refund.chargesMinor ?? 0);
  const now = serverNow();
  tx.update(paymentRef(payment.id), {
    refundedMinor: patch.refundedMinor,
    chargesRefundedMinor: patch.chargesRefundedMinor,
    status: patch.status,
    updatedAt: now,
  });
  const approved: RefundDoc = {
    ...refund,
    status: "approved",
    ledgerPosted: true,
    decidedBy: opts.decidedBy ?? refund.decidedBy,
    updatedAt: now,
  };
  if (opts.create) tx.create(refundRef(refund.id), approved);
  else tx.update(refundRef(refund.id), { status: "approved", ledgerPosted: true, decidedBy: approved.decidedBy, updatedAt: now });
  return approved;
}

const LEASE_MS = 60_000;

/**
 * Sends an `approved` refund to the provider (idempotency key = refundId).
 * Never throws: a provider failure leaves the refund `approved` for retry.
 */
export async function executeRefund(refundId: string): Promise<RefundDoc["status"] | null> {
  const leased = await db().runTransaction(async (tx) => {
    const r = await getRefund(refundId, tx);
    if (!r || r.status !== "approved" || r.providerRefundId) return null;
    const now = serverNow();
    if (r.executingUntil && r.executingUntil.toMillis() > now.toMillis()) return null;
    const p = await getPayment(r.paymentId, tx);
    // Any earlier attempt may have reached the provider even though we never
    // heard back (timeout, crash): count it before sending.
    const attemptedBefore = (r.attempts ?? 0) > 0 || !!r.lastError || (r.sendRound ?? 0) > 0;
    tx.update(refundRef(refundId), { executingUntil: Timestamp.fromMillis(now.toMillis() + LEASE_MS), attempts: (r.attempts ?? 0) + 1 });
    return { r, providerPaymentId: r.providerPaymentId ?? p?.providerPaymentId ?? null, attemptedBefore, attempt: (r.attempts ?? 0) + 1 };
  });
  if (!leased) return (await getRefund(refundId))?.status ?? null;
  const { r, providerPaymentId, attemptedBefore, attempt } = leased;

  if (!providerPaymentId) {
    logWarn({ event: "refund.stuck", reason: "no-provider-payment", refundId, orgId: r.orgId });
    return attemptFailed(r, attempt, "no-provider-payment");
  }

  try {
    const provider = getPaymentProvider();
    // A retry first looks for the refund the provider may already have made,
    // so a lost reply can never turn into a second refund, whether or not the
    // provider honours the idempotency key.
    // A refund the provider already failed doesn't count: an admin re-send makes a new one.
    const made = attemptedBefore
      ? (await provider.listRefunds(providerPaymentId)).find((x) => x.notes.refundId === refundId && x.status !== "failed")
      : undefined;
    const out = made ?? await provider.refund({
      providerPaymentId,
      amountMinor: r.amountMinor,
      refundId: providerRefundKey(refundId, r.sendRound),
      notes: { refundId, bookingId: r.bookingId, paymentId: r.paymentId },
    });
    return await db().runTransaction(async (tx) => {
      const cur = await getRefund(refundId, tx);
      if (!cur) return null;
      if (cur.status !== "approved") {
        // A webhook overtook us; just remember the provider id.
        if (!cur.providerRefundId) tx.update(refundRef(refundId), { providerRefundId: out.providerRefundId });
        return cur.status;
      }
      const status = out.status === "processed" ? "completed" : out.status === "failed" ? "failed" : "processing";
      tx.update(refundRef(refundId), {
        status,
        providerRefundId: out.providerRefundId,
        executingUntil: null,
        nextAttemptAt: null,
        lastError: null,
        updatedAt: serverNow(),
      });
      writeAudit(tx, {
        action: "refund.sent-to-provider",
        actorUid: "system",
        actorRole: "system",
        resourceType: "refund",
        resourceId: refundId,
        orgId: cur.orgId,
        after: { status, providerRefundId: out.providerRefundId, amountMinor: cur.amountMinor },
        source: "system",
      });
      if (status === "failed") failedRefundAlert(tx, cur);
      if (status === "completed") {
        // Instant refunds come back processed; tell the customer now (same
        // dedupe id as the webhook path, which can't also fire: it only acts
        // on approved/processing refunds).
        notify(tx, {
          recipientUid: cur.customerUid,
          kind: "refund-update",
          title: "Refund sent",
          body: `Your refund of ₹${(cur.amountMinor / 100).toFixed(2)} has been processed by the bank.`,
          dedupeKey: `${refundId}-completed`,
          link: { type: "booking", id: cur.bookingId },
        });
      }
      return status;
    });
  } catch (e) {
    const message = String((e as Error)?.message ?? e).slice(0, 300);
    // Money is owed and not yet sent: ERROR so it pages if it persists.
    logError({ event: "refund.provider-error", refundId, orgId: r.orgId, amountMinor: r.amountMinor, error: message });
    return attemptFailed(r, attempt, message);
  }
}

/**
 * Records a failed attempt: retried later with backoff, or, after the last
 * one, parked as `needs-attention` for an admin (out of the sweeper's query,
 * so it never holds up newer refunds).
 */
async function attemptFailed(r: RefundDoc, attempt: number, message: string): Promise<RefundDoc["status"]> {
  const retry = nextRetry(attempt, Date.now());
  return db().runTransaction(async (tx) => {
    const cur = await getRefund(r.id, tx);
    if (!cur || cur.status !== "approved") return cur?.status ?? "approved";
    if (retry) {
      tx.update(refundRef(r.id), { executingUntil: null, lastError: message, nextAttemptAt: Timestamp.fromMillis(retry), updatedAt: serverNow() });
      return "approved";
    }
    tx.update(refundRef(r.id), { status: "needs-attention", executingUntil: null, lastError: message, nextAttemptAt: null, updatedAt: serverNow() });
    raiseRiskAlert(tx, `refund-needs-attention_${r.id}`, {
      kind: "refund-needs-attention",
      severity: "high",
      orgId: r.orgId,
      summary: `A refund could not be sent after ${attempt} tries. Re-send it or settle it by hand.`,
      detail: { refundId: r.id, amountMinor: r.amountMinor, bookingId: r.bookingId, lastError: message },
    });
    writeAudit(tx, {
      action: "refund.needs-attention", actorUid: "system", actorRole: "system", resourceType: "refund",
      resourceId: r.id, orgId: r.orgId, after: { attempts: attempt, lastError: message }, source: "scheduler",
    });
    logError({ event: "refund.needs-attention", refundId: r.id, orgId: r.orgId, amountMinor: r.amountMinor });
    return "needs-attention";
  });
}

function failedRefundAlert(tx: Transaction, r: RefundDoc) {
  raiseRiskAlert(tx, `refund-failed_${r.id}`, {
    kind: "refund-failed",
    severity: "high",
    orgId: r.orgId,
    summary: "A refund failed at the payment provider and needs manual action.",
    detail: { refundId: r.id, amountMinor: r.amountMinor, bookingId: r.bookingId },
  });
}

/** `refund.processed` / `refund.failed` from the provider. Idempotent. */
export async function completeRefundFromProvider(
  refundId: string,
  providerRefundId: string | null,
  outcome: "processed" | "failed"
): Promise<"completed" | "failed" | "ignored"> {
  return db().runTransaction(async (tx) => {
    const r = await getRefund(refundId, tx);
    if (!r) return "ignored";
    // needs-attention: an attempt we never heard back from did go through.
    if (r.status !== "approved" && r.status !== "processing" && r.status !== "needs-attention") return "ignored";
    // A late message about an earlier provider refund that an admin has since replaced.
    if (r.providerRefundId && providerRefundId && r.providerRefundId !== providerRefundId) return "ignored";
    const status = outcome === "processed" ? "completed" : "failed";
    const now = serverNow();
    tx.update(refundRef(refundId), {
      status,
      providerRefundId: r.providerRefundId ?? providerRefundId,
      executingUntil: null,
      nextAttemptAt: null,
      completedAt: status === "completed" ? now : null,
      updatedAt: now,
    });
    writeAudit(tx, {
      action: `refund.${status}`,
      actorUid: "razorpay",
      actorRole: "system",
      resourceType: "refund",
      resourceId: refundId,
      orgId: r.orgId,
      after: { status, amountMinor: r.amountMinor },
      source: "webhook",
    });
    if (status === "completed") {
      notify(tx, {
        recipientUid: r.customerUid,
        kind: "refund-update",
        title: "Refund sent",
        body: `Your refund of ₹${(r.amountMinor / 100).toFixed(2)} has been processed by the bank.`,
        dedupeKey: `${refundId}-completed`,
        link: { type: "booking", id: r.bookingId },
      });
    } else {
      failedRefundAlert(tx, r);
    }
    return status;
  });
}

/**
 * Finds refunds stuck in `approved` (provider call failed) and retries them.
 * Bounded: reads at most `scan` candidates and calls the provider for at most
 * `limit`, least-recently-touched first (each attempt bumps `updatedAt`), so a
 * refund that can never succeed doesn't starve the others. Sorting happens in
 * memory to avoid a composite index; the `scan` window only matters beyond
 * 200 simultaneously stuck refunds, which is itself an incident.
 */
export async function retryApprovedRefunds(
  limit = 50,
  scan = 200,
  opts: { deadlineMs?: number; now?: () => number } = {}
): Promise<{ retried: number; due: number; stoppedForTime: boolean }> {
  const clock = opts.now ?? Date.now;
  const snap = await db().collection(C.refunds).where("status", "==", "approved").limit(scan).get();
  const now = clock();
  const due = snap.docs
    .map((d) => d.data() as RefundDoc)
    .filter((r) => !r.providerRefundId && !(r.executingUntil && r.executingUntil.toMillis() > now))
    .filter((r) => !r.nextAttemptAt || r.nextAttemptAt.toMillis() <= now)
    .sort((a, b) => (a.updatedAt?.toMillis?.() ?? 0) - (b.updatedAt?.toMillis?.() ?? 0))
    .slice(0, limit);
  let n = 0;
  for (const r of due) {
    // Time budget: each attempt can take up to the provider timeout (15 s)
    // during an outage. Never START one past the deadline, so the scheduled
    // function finishes (and records its summary) before its own timeout.
    // What's left is retried by the next run, least-recently-touched first.
    if (opts.deadlineMs !== undefined && clock() >= opts.deadlineMs) {
      return { retried: n, due: due.length, stoppedForTime: true };
    }
    await executeRefund(r.id);
    n++;
  }
  return { retried: n, due: due.length, stoppedForTime: false };
}

/** Worst-case duration of one provider call (provider.ts AbortSignal timeout) plus its transactions. */
export const REFUND_ATTEMPT_WORST_MS = 30_000; // 15 s provider timeout + up to 3 transactions with contention retries
