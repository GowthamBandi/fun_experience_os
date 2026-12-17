/**
 * Refund retries and the admin's way out when they run out.
 *
 * A refund whose provider call fails is retried with growing gaps
 * (REFUND_RETRY_DELAYS_MS, about a day in all). After REFUND_MAX_ATTEMPTS it
 * becomes `needs-attention`: it leaves the sweeper's query, so newer refunds
 * are never held up, a risk alert opens and the "refund needs attention"
 * alert fires (refund.needs-attention log line).
 *
 * An admin then either re-sends it (a new provider refund with its own
 * idempotency key, after checking the provider holds no live one), or
 * records that the money was paid back another way (bank transfer, UPI) with
 * a reference. The same applies to a refund the provider itself failed.
 * Works for event refunds (`refunds`) and trip refunds (`tripRefunds`).
 */
import { db, receiptRef, serverNow } from "../platform/firestore";
import { DomainError, notFound } from "../platform/errors";
import { writeAudit } from "../platform/audit";
import { notify } from "../platform/notify";
import { getRefund, refundRef } from "./shared";

/** Wait after attempt n fails (index n-1): the first retry is the next sweep (every 5 min). Sum ≈ 23 h; the 8th failure gives up. */
export const REFUND_RETRY_DELAYS_MS = [0, 15, 45, 120, 240, 480, 480].map((m) => m * 60_000);
export const REFUND_MAX_ATTEMPTS = REFUND_RETRY_DELAYS_MS.length + 1;

/** When to try again after failed attempt [attempt] (1-based), or null: give up. */
export function nextRetry(attempt: number, nowMs: number): number | null {
  if (attempt >= REFUND_MAX_ATTEMPTS) return null;
  return nowMs + REFUND_RETRY_DELAYS_MS[Math.max(0, attempt - 1)]!;
}

/** Provider idempotency key: the refund id, plus the re-send round after an admin re-send. */
export function providerRefundKey(refundId: string, sendRound: number | null | undefined): string {
  return sendRound && sendRound > 0 ? `${refundId}-r${sendRound}` : refundId;
}

export type RefundKind = "event" | "trip";
export type RecoverAction = "resend" | "settle";

export interface RecoverRefundInput {
  requestId: string;
  kind: RefundKind;
  refundId: string;
  action: RecoverAction;
  note: string;
  /** settle only: the bank / UPI reference of the payment made outside the provider. */
  reference?: string | null;
}

export interface RecoverRefundResult {
  refundId: string;
  kind: RefundKind;
  status: string;
}

interface RecoverableRefund {
  id: string;
  status: string;
  orgId: string;
  bookingId: string;
  customerUid: string;
  amountMinor: number;
  sendRound?: number;
}

const RECOVERABLE = new Set(["needs-attention", "failed"]);

/**
 * Re-sends or settles a refund that is `needs-attention` or `failed`.
 * Idempotent per (admin, requestId). Sending happens after the commit, via
 * [send] (executeRefund / executeTripRefund), so a provider error just puts
 * the refund back on the retry schedule.
 */
export async function recoverRefund(
  admin: { uid: string; roleId: string },
  input: RecoverRefundInput,
  deps: { tripRefundRef: (id: string) => FirebaseFirestore.DocumentReference; send: (kind: RefundKind, id: string) => Promise<unknown> }
): Promise<RecoverRefundResult> {
  const receipt = receiptRef(`recoverRefund_${admin.uid}_${input.requestId}`);
  const ref = input.kind === "event" ? refundRef(input.refundId) : deps.tripRefundRef(input.refundId);
  const out = await db().runTransaction(async (tx) => {
    const rSnap = await tx.get(receipt);
    if (rSnap.exists) return { result: (rSnap.data() as { result: RecoverRefundResult }).result, sendNow: false };
    const r = (input.kind === "event"
      ? await getRefund(input.refundId, tx)
      : ((await tx.get(ref)).data() as RecoverableRefund | undefined)) as RecoverableRefund | null | undefined;
    if (!r) throw notFound("We couldn't find that refund.");
    if (!RECOVERABLE.has(r.status)) {
      throw new DomainError("CONFLICT", `This refund is ${r.status}; only a failed or stuck refund can be re-sent or settled.`, {
        nextStep: "Refresh to see its status.",
      });
    }
    const now = serverNow();
    let status: string;
    if (input.action === "resend") {
      status = "approved";
      tx.update(ref, {
        status,
        sendRound: (r.sendRound ?? 0) + 1,
        attempts: 0,
        nextAttemptAt: null,
        providerRefundId: null,
        updatedAt: now,
      });
    } else {
      const reference = (input.reference ?? "").trim();
      if (reference.length < 4) throw new DomainError("INVALID_INPUT", "Add the bank or UPI reference of the payment you made.");
      status = "completed";
      tx.update(ref, {
        status,
        nextAttemptAt: null,
        settledManually: { by: admin.uid, reference, note: input.note, at: now },
        completedAt: now,
        updatedAt: now,
      });
      notify(tx, {
        recipientUid: r.customerUid,
        kind: "refund-update",
        title: "Refund sent",
        body: `Your refund of ₹${(r.amountMinor / 100).toFixed(2)} was paid to you directly (reference ${reference}).`,
        dedupeKey: `${r.id}-completed`,
        link: { type: input.kind === "event" ? "booking" : "trip-booking", id: r.bookingId },
      });
    }
    writeAudit(tx, {
      action: input.action === "resend" ? "refund.resent" : "refund.settled-manually",
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: input.kind === "event" ? "refund" : "tripRefund",
      resourceId: r.id,
      orgId: r.orgId,
      before: { status: r.status },
      after: { status, ...(input.action === "settle" ? { reference: input.reference } : { sendRound: (r.sendRound ?? 0) + 1 }) },
      reason: input.note,
      requestId: input.requestId,
      source: "operations-console",
    });
    const result: RecoverRefundResult = { refundId: r.id, kind: input.kind, status };
    tx.set(receipt, { action: "recoverRefund", actorUid: admin.uid, result, createdAt: now });
    return { result, sendNow: input.action === "resend" };
  });
  if (out.sendNow) await deps.send(input.kind, input.refundId);
  return out.result;
}
