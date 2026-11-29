/**
 * Customer charges (platform fee etc. on top of the ticket) and settlement
 * adjustments (admin deductions / credits before approval).
 *
 * Every test here sets a per-organizer override, never the shared platform
 * default, so other suites in the same emulator are unaffected; the platform
 * test restores the default afterwards.
 */
import {
  adminCtx,
  book,
  call,
  callCode,
  callErr,
  commerce,
  db,
  expectBalanced,
  getDoc,
  ledgerWhere,
  newCustomer,
  phoneCtx,
  reserve,
  rid,
  seedEvent,
  seedOrg,
  sum,
  uniq,
} from "./commerce-helpers";
import { computeCharges, parseCharges } from "../src/commerce/charges";
import { refundCancelledEvent } from "../src/commerce/refunds";
import { seedPayoutForSettlement } from "./kyc-payout-fixtures";

jest.setTimeout(180_000);

const FEE = { label: "Platform fee", basis: "percent", bps: 500, refundable: false };
const CONVENIENCE = { label: "Convenience fee", basis: "per-person", amountMinor: 2_000, refundable: true };

async function orgWithCharges(charges: unknown[] = [FEE, CONVENIENCE]) {
  const orgId = uniq("org");
  await seedOrg(orgId);
  await call(commerce.setCustomerCharges, { requestId: rid(), scope: orgId, kind: "events", charges, note: "Test terms" }, adminCtx("admin-a"));
  return orgId;
}

describe("charge rules", () => {
  test("parse and compute: percent rounds to whole rupees, per person multiplies, malformed input is refused", () => {
    const list = parseCharges([FEE, CONVENIENCE, { label: "Booking fee", basis: "per-booking", amountMinor: 1_000, refundable: true }]);
    expect(list.map((c) => c.id)).toEqual(["platform-fee", "convenience-fee", "booking-fee"]);
    const out = computeCharges(list, 199_800, 2);
    // 5% of ₹1,998 = ₹99.90 → ₹100; ₹20 × 2; ₹10 once.
    expect(out.lines.map((l) => l.amountMinor)).toEqual([10_000, 4_000, 1_000]);
    expect(out).toMatchObject({ totalMinor: 15_000, refundableMinor: 5_000 });
    expect(computeCharges(list, 0, 1).totalMinor).toBe(0);
    expect(() => parseCharges([{ ...FEE, bps: 2_001 }])).toThrow(/between/);
    expect(() => parseCharges([{ ...CONVENIENCE, amountMinor: 1_050 }])).toThrow(/whole rupees/);
    expect(() => parseCharges([FEE, FEE])).toThrow(/different name/);
    expect(() => parseCharges([{ label: "X", basis: "percent", bps: 100, refundable: true }])).toThrow(/2 to 40/);
  });

  test("only an admin sets charges; an organizer override can be removed again", async () => {
    const orgId = uniq("org");
    await seedOrg(orgId);
    const input = { requestId: rid(), scope: orgId, kind: "events", charges: [FEE], note: "Launch terms" };
    expect(await callCode(commerce.setCustomerCharges, input, phoneCtx("cust-x"))).toBe("NOT_PERMITTED");
    await call(commerce.setCustomerCharges, input, adminCtx("admin-a"));
    expect((await getDoc<{ events: unknown[] }>(`customerCharges/org_${orgId}`))!.events).toHaveLength(1);
    await call(commerce.setCustomerCharges, { ...input, requestId: rid(), charges: null }, adminCtx("admin-a"));
    expect((await getDoc<{ events: unknown }>(`customerCharges/org_${orgId}`))!.events).toBeNull();
    expect(await callCode(commerce.setCustomerCharges, { ...input, requestId: rid(), scope: "platform", charges: null }, adminCtx("admin-a"))).toBe("INVALID_INPUT");
    expect(await callCode(commerce.setCustomerCharges, { ...input, requestId: rid(), scope: uniq("nobody") }, adminCtx("admin-a"))).toBe("NOT_FOUND");
  });

  test("the platform default applies when an organizer has no override", async () => {
    const before = await getDoc("customerCharges/platform");
    try {
      await call(commerce.setCustomerCharges, { requestId: rid(), scope: "platform", kind: "events", charges: [CONVENIENCE], note: "Default" }, adminCtx("admin-a"));
      const orgId = uniq("org");
      await seedOrg(orgId);
      const eventId = await seedEvent({ orgId, priceMinor: 50_000 });
      const r = await reserve(await newCustomer(), eventId, 3);
      expect(r).toMatchObject({ ticketMinor: 150_000, chargesMinor: 6_000, amountMinor: 156_000 });
    } finally {
      if (before) await db().doc("customerCharges/platform").set(before);
      else await db().doc("customerCharges/platform").delete();
    }
  });
});

describe("event bookings with charges", () => {
  test("the customer pays ticket + charges; PULSE keeps the charges; commission is on the ticket only", async () => {
    const orgId = await orgWithCharges();
    const eventId = await seedEvent({ orgId, priceMinor: 99_900, commissionBps: 1_250 });
    const r = await reserve(await newCustomer(), eventId, 2);
    expect(r).toMatchObject({ ticketMinor: 199_800, chargesMinor: 14_000, amountMinor: 213_800 });
    const bk = await book(await newCustomer(), eventId, 2);
    const booking = (await getDoc<Record<string, unknown>>(`bookings/${bk.bookingId}`))!;
    expect(booking).toMatchObject({ ticketMinor: 199_800, chargesMinor: 14_000, refundableChargesMinor: 4_000 });
    expect((booking.charges as Array<{ label: string }>).map((c) => c.label)).toEqual(["Platform fee", "Convenience fee"]);

    const entries = await ledgerWhere("bookingId", bk.bookingId);
    expectBalanced(entries);
    expect(sum(entries, "customer_payments", "debit")).toBe(213_800);
    expect(sum(entries, "platform_charges", "credit")).toBe(14_000);
    expect(sum(entries, "platform_commission", "credit")).toBe(24_975); // 12.5% of ₹1,998
    expect(sum(entries, "organizer_payable", "credit")).toBe(174_825);
    const capture = entries.find((e) => e.account === "organizer_payable")! as unknown as { txnGrossMinor: number };
    expect(capture.txnGrossMinor).toBe(199_800);
  });

  test("a customer cancellation returns the ticket and only the refundable charges", async () => {
    const orgId = await orgWithCharges();
    const eventId = await seedEvent({ orgId, priceMinor: 99_900, policy: "flexible", startsInHours: 24 * 10 });
    const uid = await newCustomer();
    const bk = await book(uid, eventId, 2);
    const quote = await call<{ percent: number; amountMinor: number; chargesMinor: number }>(commerce.quoteCancellation, { bookingId: bk.bookingId }, phoneCtx(uid));
    expect(quote).toMatchObject({ percent: 100, amountMinor: 199_800 + 4_000, chargesMinor: 4_000 });
    await call(commerce.cancelBooking, { requestId: rid(), bookingId: bk.bookingId }, phoneCtx(uid));
    const refunds = await db().collection("refunds").where("bookingId", "==", bk.bookingId).get();
    expect(refunds.docs[0]!.data()).toMatchObject({ amountMinor: 203_800, chargesMinor: 4_000 });
    const entries = await ledgerWhere("bookingId", bk.bookingId);
    expectBalanced(entries);
    // The non-refundable platform fee (₹100) stays with PULSE; the organizer's share is fully reversed.
    expect(sum(entries, "platform_charges", "credit") - sum(entries, "platform_charges", "debit")).toBe(10_000);
    expect(sum(entries, "organizer_payable", "credit") - sum(entries, "organizer_payable", "debit")).toBe(0);
    expect(sum(entries, "customer_refunds", "credit")).toBe(203_800);
  });

  test("when the event is called off, every charge comes back", async () => {
    const orgId = await orgWithCharges();
    const eventId = await seedEvent({ orgId, priceMinor: 50_000 });
    const uid = await newCustomer();
    const bk = await book(uid, eventId, 1);
    await db().doc(`events/${eventId}`).update({ status: "cancelled" });
    await refundCancelledEvent(eventId, { uid: "admin-x", role: "platform:super-admin" }).catch(() => undefined);
    const end = Date.now() + 20_000;
    while (Date.now() < end && !(await getDoc(`refunds/evc_${bk.bookingId}`))) await new Promise((r) => setTimeout(r, 250));
    // ₹500 ticket + ₹25 platform fee (5%) + ₹20 convenience fee.
    expect(await getDoc(`refunds/evc_${bk.bookingId}`)).toMatchObject({ amountMinor: 54_500, chargesMinor: 4_500 });
    const entries = await ledgerWhere("bookingId", bk.bookingId);
    expectBalanced(entries);
    expect(sum(entries, "platform_charges", "credit") - sum(entries, "platform_charges", "debit")).toBe(0);
  });

  test("an organizer's refund request can't reach PULSE's charges", async () => {
    const orgId = await orgWithCharges();
    const eventId = await seedEvent({ orgId, priceMinor: 50_000 });
    const uid = await newCustomer();
    const bk = await book(uid, eventId, 1);
    const owner = uniq("owner");
    await db().doc(`memberships/${orgId}__${owner}`).set({
      orgId, uid: owner, role: "owner", status: "active", permissions: ["refunds.request"], eventScope: { all: true, eventIds: [] }, version: 1,
    });
    const tooMuch = await callErr(commerce.requestRefund, { requestId: rid(), orgId, bookingId: bk.bookingId, amountMinor: 50_001, reason: "Goodwill" }, phoneCtx(owner));
    expect(tooMuch.code).toBe("INVALID_INPUT");
  });

  test("free and complimentary bookings never pay charges", async () => {
    const orgId = await orgWithCharges();
    const eventId = await seedEvent({ orgId, priceMinor: 0 });
    const r = await reserve(await newCustomer(), eventId, 2);
    expect(r).toMatchObject({ amountMinor: 0, chargesMinor: 0, status: "confirmed" });
  });
});

describe("settlement adjustments", () => {
  async function pendingSettlement() {
    const orgId = await orgWithCharges();
    const eventId = await seedEvent({ orgId, priceMinor: 100_000, commissionBps: 1_000 });
    await book(await newCustomer(), eventId, 1);
    await db().doc(`events/${eventId}`).update({ status: "completed" });
    const out = await call<{ settlementId: string; netMinor: number; status: string }>(
      commerce.buildSettlement,
      { requestId: rid(), orgId, periodEnd: new Date().toISOString() },
      adminCtx("admin-a")
    );
    expect(out.status).toBe("pending-approval");
    return { orgId, ...out };
  }

  test("settlements exclude customer charges, and deductions/credits recompute the net", async () => {
    const s = await pendingSettlement();
    // ₹1,000 ticket, 10% commission; the ₹70 of charges never reach the organizer.
    expect(await getDoc(`settlements/${s.settlementId}`)).toMatchObject({ grossMinor: 100_000, commissionMinor: 10_000, netMinor: 90_000 });

    const add = (label: string, amountMinor: number) =>
      call<{ netMinor: number }>(commerce.adjustSettlement, { requestId: rid(), settlementId: s.settlementId, op: "add", label, amountMinor, reason: "Agreed on the call" }, adminCtx("admin-a"));
    expect((await add("Marketing fee", -5_000)).netMinor).toBe(85_000);
    expect((await add("Goodwill bonus", 2_000)).netMinor).toBe(87_000);
    const doc = (await getDoc<{ adjustments: Array<{ id: string; label: string; amountMinor: number; reason: string }>; adjustmentsMinor: number }>(`settlements/${s.settlementId}`))!;
    expect(doc.adjustmentsMinor).toBe(-3_000);
    expect(doc.adjustments.map((a) => [a.label, a.amountMinor, a.reason])).toEqual([
      ["Marketing fee", -5_000, "Agreed on the call"],
      ["Goodwill bonus", 2_000, "Agreed on the call"],
    ]);

    const removed = await call<{ netMinor: number }>(
      commerce.adjustSettlement,
      { requestId: rid(), settlementId: s.settlementId, op: "remove", adjustmentId: doc.adjustments[1]!.id, reason: "Not this month" },
      adminCtx("admin-a")
    );
    expect(removed.netMinor).toBe(85_000);

    // Approved settlements are frozen: hold first, then adjust.
    await seedPayoutForSettlement(s.settlementId);
    await call(commerce.decideSettlement, { requestId: rid(), settlementId: s.settlementId, action: "approve", note: "Checked" }, adminCtx("admin-a"));
    const frozen = await callErr(commerce.adjustSettlement, { requestId: rid(), settlementId: s.settlementId, op: "add", label: "Late fee", amountMinor: -100, reason: "Late" }, adminCtx("admin-a"));
    expect(frozen.message).toMatch(/already approved/);
    await call(commerce.decideSettlement, { requestId: rid(), settlementId: s.settlementId, action: "hold", note: "One more charge" }, adminCtx("admin-a"));
    expect((await add("Late fee", -100)).netMinor).toBe(84_900);
  });

  test("a deduction can't leave a settlement approvable at ₹0 or less, and bad input is refused", async () => {
    const s = await pendingSettlement();
    const base = { settlementId: s.settlementId, op: "add", reason: "Penalty for a no-show" };
    expect(await callCode(commerce.adjustSettlement, { ...base, requestId: rid(), label: "Zero", amountMinor: 0 }, adminCtx("admin-a"))).toBe("INVALID_INPUT");
    expect(await callCode(commerce.adjustSettlement, { ...base, requestId: rid(), label: "X", amountMinor: -100 }, adminCtx("admin-a"))).toBe("INVALID_INPUT");
    expect(await callCode(commerce.adjustSettlement, { ...base, requestId: rid(), label: "Penalty", amountMinor: -100 }, phoneCtx("org-x"))).toBe("NOT_PERMITTED");
    await call(commerce.adjustSettlement, { ...base, requestId: rid(), label: "Penalty", amountMinor: -90_000 }, adminCtx("admin-a"));
    await seedPayoutForSettlement(s.settlementId);
    const err = await callErr(commerce.decideSettlement, { requestId: rid(), settlementId: s.settlementId, action: "approve", note: "Checked" }, adminCtx("admin-a"));
    expect(err.message).toMatch(/nothing to pay/);
  });

  test("a replayed request adds the line once", async () => {
    const s = await pendingSettlement();
    const req = { requestId: rid(), settlementId: s.settlementId, op: "add", label: "Marketing fee", amountMinor: -1_000, reason: "Featured slot" };
    await call(commerce.adjustSettlement, req, adminCtx("admin-a"));
    await call(commerce.adjustSettlement, req, adminCtx("admin-a"));
    expect((await getDoc<{ adjustments: unknown[] }>(`settlements/${s.settlementId}`))!.adjustments).toHaveLength(1);
  });
});
