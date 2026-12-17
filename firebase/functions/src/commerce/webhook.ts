/**
 * Razorpay webhook (ADR-0005 step 3).
 *
 *  - 400 when `X-Razorpay-Signature` is not HMAC_SHA256(webhook_secret, rawBody).
 *  - Deduplicated by `x-razorpay-event-id` into `paymentEvents/{id}`; a
 *    duplicate always answers 200 and changes nothing.
 *  - Handles payment.captured, payment.failed, refund.processed, refund.failed,
 *    and payment.dispute.* (chargebacks, commerce/disputes.ts).
 *  - Answers 500 on an internal failure so Razorpay retries (every handler is
 *    idempotent, so a retry is always safe).
 */

import { createHash } from "node:crypto";
import { logError, logInfo, logWarn } from "../platform/log";
import { handleDisputeEvent, isDisputeEvent, type DisputeEntity } from "./disputes";
import { db, serverNow } from "../platform/firestore";
import { C } from "./config";
import { verifyWebhookSignature } from "./provider";
import { markPaymentFailed, resolvePaymentId, settleCapturedPayment } from "./payments";
import { completeRefundFromProvider } from "./refundCore";
import { completeTripRefund, markTripPaymentFailed, resolveTripPaymentId, resolveTripRefundId, settleTripCapture } from "../trips/bookings";

export interface WebhookRequest {
  method?: string;
  rawBody?: Buffer;
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
}

export interface WebhookResponse {
  status(code: number): WebhookResponse;
  json(body: unknown): unknown;
  send(body?: unknown): unknown;
}

function header(req: WebhookRequest, name: string): string | undefined {
  const v = req.headers[name] ?? req.headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

type Entity = Record<string, unknown> & { notes?: Record<string, unknown> };

export async function handleRazorpayWebhook(req: WebhookRequest, res: WebhookResponse): Promise<void> {
  if (req.method && req.method !== "POST") {
    res.status(405).json({ ok: false });
    return;
  }
  const raw = req.rawBody;
  if (!verifyWebhookSignature(raw, header(req, "x-razorpay-signature"))) {
    // Security signal: forged/misconfigured sender. Never log the body or
    // the presented signature.
    logWarn({
      event: "security.webhook-signature-rejected",
      provider: "razorpay",
      signaturePresent: !!header(req, "x-razorpay-signature"),
      bytes: raw?.length ?? 0,
    });
    res.status(400).json({ ok: false, error: "invalid-signature" });
    return;
  }

  let body: { event?: string; payload?: Record<string, { entity?: Entity }> };
  try {
    body = JSON.parse(raw!.toString("utf8"));
  } catch {
    res.status(400).json({ ok: false, error: "invalid-body" });
    return;
  }

  const eventId =
    (header(req, "x-razorpay-event-id") ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128) ||
    `sha256_${createHash("sha256").update(raw!).digest("hex")}`;
  const dedupeRef = db().collection(C.paymentEvents).doc(eventId);

  if ((await dedupeRef.get()).exists) {
    res.status(200).json({ ok: true, duplicate: true });
    return;
  }

  let outcome: string;
  try {
    outcome = await dispatch(body);
  } catch (e) {
    logError({ event: "webhook.handler-failed", provider: "razorpay", providerEventId: eventId, type: body.event ?? null, error: String((e as Error)?.message ?? e).slice(0, 300) });
    res.status(500).json({ ok: false });
    return;
  }

  try {
    await dedupeRef.create({ eventId, type: body.event ?? null, outcome, receivedAt: serverNow() });
  } catch {
    // A concurrent delivery recorded it first — both were idempotent.
    res.status(200).json({ ok: true, duplicate: true });
    return;
  }
  res.status(200).json({ ok: true, outcome });
}

async function dispatch(body: { event?: string; payload?: Record<string, { entity?: Entity }> }): Promise<string> {
  if (isDisputeEvent(body.event)) {
    const dispute = body.payload?.dispute?.entity;
    return dispute ? handleDisputeEvent(body.event!, dispute as DisputeEntity) : "ignored:no-entity";
  }
  const payment = body.payload?.payment?.entity;
  const refund = body.payload?.refund?.entity;
  // Counted for the payment failure-rate alert (create-log-metrics.sh).
  if (body.event === "payment.captured" || body.event === "payment.failed") {
    logInfo({ event: body.event, method: typeof payment?.method === "string" ? payment.method : null });
  }
  switch (body.event) {
    case "payment.captured": {
      if (!payment) return "ignored:no-entity";
      const paymentId = await resolvePaymentId(payment);
      if (!paymentId) {
        // Trip payments live in their own collection (trips/bookings.ts).
        const tripPaymentId = await resolveTripPaymentId(payment);
        if (!tripPaymentId) return "ignored:unknown-payment";
        const trip = await settleTripCapture({
          paymentId: tripPaymentId,
          providerOrderId: typeof payment.order_id === "string" ? payment.order_id : null,
          providerPaymentId: String(payment.id ?? ""),
          amountMinor: Number(payment.amount),
          currency: String(payment.currency ?? ""),
          source: "webhook",
        });
        return `trip:${trip.outcome}`;
      }
      const out = await settleCapturedPayment({
        paymentId,
        providerOrderId: typeof payment.order_id === "string" ? payment.order_id : null,
        providerPaymentId: String(payment.id ?? ""),
        amountMinor: Number(payment.amount),
        currency: String(payment.currency ?? ""),
        source: "webhook",
      });
      return out.outcome;
    }
    case "payment.failed": {
      if (!payment) return "ignored:no-entity";
      const paymentId = await resolvePaymentId(payment);
      if (!paymentId) {
        const tripPaymentId = await resolveTripPaymentId(payment);
        if (!tripPaymentId) return "ignored:unknown-payment";
        return (await markTripPaymentFailed(tripPaymentId, String(payment.error_description ?? "failed"))) ? "trip:failed" : "ignored:not-open";
      }
      const changed = await markPaymentFailed(paymentId, String(payment.id ?? ""), String(payment.error_description ?? "failed"));
      return changed ? "failed" : "ignored:not-open";
    }
    case "refund.processed":
    case "refund.failed": {
      if (!refund) return "ignored:no-entity";
      const refundId = await resolveRefundId(refund);
      if (!refundId) {
        const tripRefundId = await resolveTripRefundId(refund);
        if (!tripRefundId) return "ignored:unknown-refund";
        return `trip:${await completeTripRefund(tripRefundId, body.event === "refund.processed" ? "processed" : "failed", typeof refund.id === "string" ? refund.id : null)}`;
      }
      return completeRefundFromProvider(
        refundId,
        typeof refund.id === "string" ? refund.id : null,
        body.event === "refund.processed" ? "processed" : "failed"
      );
    }
    default:
      return "ignored:event-type";
  }
}

async function resolveRefundId(entity: Entity): Promise<string | null> {
  const notes = (entity.notes ?? {}) as Record<string, unknown>;
  if (typeof notes.refundId === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(notes.refundId)) {
    const s = await db().collection(C.refunds).doc(notes.refundId).get();
    if (s.exists) return s.id;
  }
  if (typeof entity.id === "string") {
    const q = await db().collection(C.refunds).where("providerRefundId", "==", entity.id).limit(1).get();
    if (!q.empty) return q.docs[0]!.id;
  }
  return null;
}
