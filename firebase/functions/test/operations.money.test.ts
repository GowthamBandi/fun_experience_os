/**
 * Money that goes wrong after the fact: refund retries that run out,
 * re-sending / settling them by hand, chargebacks, payments stuck after the
 * customer paid, seat-count drift, and reading past fixed list limits.
 */
import {
  adminCtx,
  book,
  call,
  callCode,
  commerce,
  db,
  deliverWebhook,
  expectBalanced,
  getDoc,
  ledgerWhere,
  newCustomer,
  order,
  phoneCtx,
  reserve,
  rid,
  uniq,
  world,
} from "./commerce-helpers";
import { Timestamp } from "firebase-admin/firestore";
import { emulatorProvider } from "../src/commerce/provider";
import { executeRefund, retryApprovedRefunds } from "../src/commerce/refundCore";
import { REFUND_MAX_ATTEMPTS, REFUND_RETRY_DELAYS_MS, nextRetry, providerRefundKey } from "../src/commerce/refundRetry";
import { disputeHeldBookings, disputeRef } from "../src/commerce/disputes";
import { checkOccupancyDrift, checkStuckPayments } from "../src/commerce/moneyChecks";
import { allDocs } from "../src/platform/paging";

jest.setTimeout(180_000);

type Refund = { status: string; attempts?: number; nextAttemptAt?: Timestamp | null; sendRound?: number; providerRefundId: string | null; settledManually?: { reference: string } | null };

async function cancelledWithStuckRefund() {
  const { orgId, eventId } = await world({ policy: "flexible", startsInHours: 48 });
  const uid = await newCustomer();
  const b = await book(uid, eventId);
  emulatorProvider().failNext = 1;
  const out = await call<{ refund: { refundId: string; status: string } }>(commerce.cancelBooking, { requestId: rid(), bookingId: b.bookingId }, phoneCtx(uid));
  expect(out.refund.status).toBe("approved");
  return { orgId, eventId, uid, booking: b, refundId: out.refund.refundId };
}

/** Fails every remaining attempt until the refund gives up. */
async function exhaust(refundId: string) {
  const r = (await getDoc<Refund>(`refunds/${refundId}`))!;
  const left = REFUND_MAX_ATTEMPTS - (r.attempts ?? 0);
  emulatorProvider().failNext = left;
  for (let i = 0; i < left; i++) await executeRefund(refundId);
  emulatorProvider().failNext = 0;
}

describe("refund retry schedule", () => {
  test("8 tries over about a day: next sweep first, then growing gaps, then give up", () => {
    expect(REFUND_MAX_ATTEMPTS).toBe(8);
    const total = REFUND_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(20 * 3_600_000);
    expect(total).toBeLessThan(26 * 3_600_000);
    expect(nextRetry(1, 1_000)).toBe(1_000);
    expect(nextRetry(2, 0)).toBe(15 * 60_000);
    expect(nextRetry(7, 0)).toBe(480 * 60_000);
    expect(nextRetry(8, 0)).toBeNull();
    expect(providerRefundKey("ref_1", 0)).toBe("ref_1");
    expect(providerRefundKey("ref_1", 2)).toBe("ref_1-r2");
  });

  test("a failing refund backs off, gives up after 8 tries, alerts, and no longer blocks the sweeper", async () => {
    const { refundId } = await cancelledWithStuckRefund();
    // Second attempt fails too: it now waits 15 minutes, so the sweeper skips it.
    emulatorProvider().failNext = 1;
    await executeRefund(refundId);
    emulatorProvider().failNext = 0;
    const waiting = (await getDoc<Refund>(`refunds/${refundId}`))!;
    expect(waiting.status).toBe("approved");
    expect(waiting.nextAttemptAt!.toMillis()).toBeGreaterThan(Date.now() + 10 * 60_000);
    await retryApprovedRefunds();
    expect((await getDoc<Refund>(`refunds/${refundId}`))!.attempts).toBe(2);

    await exhaust(refundId);
    const parked = (await getDoc<Refund>(`refunds/${refundId}`))!;
    expect(parked).toMatchObject({ status: "needs-attention", attempts: 8 });
    expect(await getDoc(`riskAlerts/refund-needs-attention_${refundId}`)).toMatchObject({ kind: "refund-needs-attention", status: "open" });

    // A newer stuck refund is still retried; the parked one isn't touched.
    const newer = await cancelledWithStuckRefund();
    await retryApprovedRefunds();
    expect((await getDoc<Refund>(`refunds/${newer.refundId}`))!.status).toBe("processing");
    expect((await getDoc<Refund>(`refunds/${refundId}`))!).toMatchObject({ status: "needs-attention", attempts: 8 });
  });
});

describe("recoverRefund (admin)", () => {
  test("re-send: a new provider refund with its own key, and the customer gets their money", async () => {
    const { refundId, booking } = await cancelledWithStuckRefund();
    await exhaust(refundId);
    const out = await call<{ status: string }>(
      commerce.recoverRefund,
      { requestId: rid(), kind: "event", refundId, action: "resend", note: "Razorpay is back" },
      adminCtx(uniq("admin"))
    );
    expect(out.status).toBe("approved");
    const r = (await getDoc<Refund>(`refunds/${refundId}`))!;
    expect(r).toMatchObject({ status: "processing", sendRound: 1 });
    const made = emulatorProvider().refundsFor(booking.providerPaymentId!);
    expect(made).toHaveLength(1);
    expect(made[0]!.notes.refundId).toBe(refundId);
    const audit = await db().collection("auditEvents").where("resourceId", "==", refundId).where("action", "==", "refund.resent").get();
    expect(audit.size).toBe(1);
  });

  test("settle by hand needs a reference; then the refund is completed and the customer told", async () => {
    const { refundId, uid } = await cancelledWithStuckRefund();
    await exhaust(refundId);
    const admin = adminCtx(uniq("admin"));
    expect(await callCode(commerce.recoverRefund, { requestId: rid(), kind: "event", refundId, action: "settle", note: "Paid by UPI" }, admin)).toBe("INVALID_INPUT");
    await call(commerce.recoverRefund, { requestId: rid(), kind: "event", refundId, action: "settle", note: "Paid by UPI", reference: "UPI-4471-889" }, admin);
    const r = (await getDoc<Refund>(`refunds/${refundId}`))!;
    expect(r.status).toBe("completed");
    expect(r.settledManually!.reference).toBe("UPI-4471-889");
    const n = await db().collection("userNotifications").where("recipientUid", "==", uid).where("kind", "==", "refund-update").get();
    expect(n.docs.some((d) => String(d.data().body).includes("UPI-4471-889"))).toBe(true);
    // Nothing left to recover.
    expect(await callCode(commerce.recoverRefund, { requestId: rid(), kind: "event", refundId, action: "resend", note: "again" }, admin)).toBe("CONFLICT");
  });

  test("only admins, and only a failed or stuck refund", async () => {
    const { refundId, uid } = await cancelledWithStuckRefund();
    expect(await callCode(commerce.recoverRefund, { requestId: rid(), kind: "event", refundId, action: "resend", note: "please" }, phoneCtx(uid))).toBe("NOT_PERMITTED");
    expect(await callCode(commerce.recoverRefund, { requestId: rid(), kind: "event", refundId, action: "resend", note: "too early" }, adminCtx(uniq("admin")))).toBe("CONFLICT");
  });
});

/* ------------------------------------------------------------- disputes */

function disputeEvent(event: string, p: { disputeId: string; providerPaymentId: string; amount: number }) {
  return {
    entity: "event",
    event,
    payload: { dispute: { entity: { id: p.disputeId, entity: "dispute", payment_id: p.providerPaymentId, amount: p.amount, currency: "INR", reason_code: "fraudulent", status: event.split(".").pop() } } },
  };
}

type Dispute = { status: string; holdsPayout: boolean; bookingId: string; orgId: string; decision: { action: string; recoveredMinor: number } | null };

describe("chargebacks", () => {
  async function disputed() {
    const { orgId, eventId } = await world({ priceMinor: 50_000 });
    const uid = await newCustomer();
    const b = await book(uid, eventId);
    const disputeId = uniq("disp");
    const res = await deliverWebhook(disputeEvent("payment.dispute.created", { disputeId, providerPaymentId: b.providerPaymentId!, amount: 50_000 }));
    expect(res.statusCode).toBe(200);
    return { orgId, eventId, uid, b, disputeId };
  }

  test("a new dispute holds the booking's payout, keeps the tickets and opens a case", async () => {
    const { orgId, b, disputeId } = await disputed();
    const d = (await getDoc<Dispute>(`paymentDisputes/${disputeRef(disputeId).id}`))!;
    expect(d).toMatchObject({ status: "open", holdsPayout: true, bookingId: b.bookingId, decision: null });
    expect((await disputeHeldBookings(orgId)).has(b.bookingId)).toBe(true);
    expect((await getDoc<{ status: string }>(`bookings/${b.bookingId}`))!.status).toBe("confirmed");
    expect((await getDoc<{ status: string }>(`tickets/${b.ticketIds[0]}`))!.status).toBe("valid");
    expect(await getDoc(`riskAlerts/dispute_${disputeRef(disputeId).id}`)).toMatchObject({ kind: "payment-disputed" });
  });

  test("won: the hold lifts by itself; a late 'open' never re-opens it", async () => {
    const { orgId, b, disputeId } = await disputed();
    await deliverWebhook(disputeEvent("payment.dispute.won", { disputeId, providerPaymentId: b.providerPaymentId!, amount: 50_000 }));
    await deliverWebhook(disputeEvent("payment.dispute.under_review", { disputeId, providerPaymentId: b.providerPaymentId!, amount: 50_000 }));
    expect((await getDoc<Dispute>(`paymentDisputes/${disputeRef(disputeId).id}`))!).toMatchObject({ status: "won", holdsPayout: false });
    expect((await disputeHeldBookings(orgId)).has(b.bookingId)).toBe(false);
  });

  test("lost → recover: the organizer's share is reversed in the ledger and can't be refunded again", async () => {
    const { b, disputeId } = await disputed();
    const admin = adminCtx(uniq("admin"));
    expect(await callCode(commerce.decideDispute, { requestId: rid(), disputeId: disputeRef(disputeId).id, action: "recover", note: "Bank sided with customer" }, admin)).toBe("PRECONDITION");
    await deliverWebhook(disputeEvent("payment.dispute.lost", { disputeId, providerPaymentId: b.providerPaymentId!, amount: 50_000 }));
    const out = await call<{ recoveredMinor: number }>(commerce.decideDispute, { requestId: rid(), disputeId: disputeRef(disputeId).id, action: "recover", note: "Bank sided with customer" }, admin);
    expect(out.recoveredMinor).toBe(50_000);
    const entries = (await ledgerWhere("txnId", `dsp_${disputeRef(disputeId).id}`));
    expect(entries.length).toBeGreaterThan(0);
    expectBalanced(entries);
    const pay = (await getDoc<{ refundedMinor: number; status: string }>(`payments/${b.paymentId}`))!;
    expect(pay.refundedMinor).toBe(out.recoveredMinor);
    expect((await getDoc<Dispute>(`paymentDisputes/${disputeRef(disputeId).id}`))!).toMatchObject({ holdsPayout: false, decision: { action: "recover" } });
    expect(await callCode(commerce.decideDispute, { requestId: rid(), disputeId: disputeRef(disputeId).id, action: "absorb", note: "changed mind" }, admin)).toBe("CONFLICT");
  });

  test("lost → cancel: tickets stop working and the seat goes back on sale", async () => {
    const { eventId, b, disputeId } = await disputed();
    await deliverWebhook(disputeEvent("payment.dispute.lost", { disputeId, providerPaymentId: b.providerPaymentId!, amount: 50_000 }));
    const before = (await getDoc<{ occupancy: { confirmedPaidBookings: number } }>(`events/${eventId}`))!.occupancy.confirmedPaidBookings;
    await call(commerce.decideDispute, { requestId: rid(), disputeId: disputeRef(disputeId).id, action: "cancel", note: "Chargeback lost" }, adminCtx(uniq("admin")));
    expect((await getDoc<{ status: string; cancelReason: string }>(`bookings/${b.bookingId}`))!).toMatchObject({ status: "cancelled", cancelReason: "chargeback" });
    expect((await getDoc<{ status: string }>(`tickets/${b.ticketIds[0]}`))!.status).toBe("cancelled");
    expect((await getDoc<{ occupancy: { confirmedPaidBookings: number } }>(`events/${eventId}`))!.occupancy.confirmedPaidBookings).toBe(before - 1);
  });

  test("a dispute for a payment we don't know is ignored", async () => {
    const res = await deliverWebhook(disputeEvent("payment.dispute.created", { disputeId: uniq("disp"), providerPaymentId: "pay_unknown123", amount: 100 }));
    expect(res.statusCode).toBe(200);
  });
});

/* ---------------------------------------------------- stuck payments, drift */

describe("stuck payments", () => {
  test("paid at Razorpay but never confirmed (webhook lost): the check confirms the booking", async () => {
    const { eventId } = await world();
    const uid = await newCustomer();
    const r = await reserve(uid, eventId);
    const o = await order(uid, r.bookingId);
    // The customer paid; neither the app nor the webhook told us.
    emulatorProvider().recordCheckout(o.providerOrderId, `pay_emu_${uniq("stk").slice(-10)}`);
    await db().collection("payments").doc(o.paymentId).update({ createdAt: Timestamp.fromMillis(Date.now() - 30 * 60_000) });
    const out = await checkStuckPayments();
    expect(out.healed).toBeGreaterThanOrEqual(1);
    expect((await getDoc<{ status: string }>(`bookings/${r.bookingId}`))!.status).toBe("confirmed");
    expect((await getDoc<{ status: string }>(`payments/${o.paymentId}`))!.status).toBe("captured");
  });
});

describe("seat-count drift", () => {
  test("counters that disagree with the bookings are reported, not changed", async () => {
    const { eventId } = await world();
    await book(await newCustomer(), eventId);
    await db().collection("events").doc(eventId).update({ "occupancy.confirmedPaidBookings": 4 });
    const out = await checkOccupancyDrift();
    expect(out.drifted).toBeGreaterThanOrEqual(1);
    expect(await getDoc(`riskAlerts/occupancy-drift_${eventId}`)).toMatchObject({ kind: "occupancy-drift" });
    expect((await getDoc<{ occupancy: { confirmedPaidBookings: number } }>(`events/${eventId}`))!.occupancy.confirmedPaidBookings).toBe(4);
  });
});

describe("reading past fixed limits", () => {
  test("allDocs reads every page", async () => {
    const col = uniq("pagingTest");
    const batch = db().batch();
    for (let i = 0; i < 7; i++) batch.set(db().collection(col).doc(`d${i}`), { k: "x", i });
    await batch.commit();
    const docs = await allDocs(db().collection(col).where("k", "==", "x"), 2);
    expect(docs.map((d) => d.id).sort()).toEqual(["d0", "d1", "d2", "d3", "d4", "d5", "d6"]);
  });
});
