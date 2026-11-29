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

type Scope = "platform" | { type: "organizer"; orgId: string } | { type: "category"; category: string };

/** Proposed by admin-a, approved by admin-b (the two-admin rule). */
async function setCharges(scope: Scope, kind: "events" | "trips", charges: unknown[] | null, extra: Record<string, unknown> = {}) {
  const p = await call<{ changeId: string; status: string }>(
    commerce.proposeCustomerCharges, { requestId: rid(), scope, kind, charges, note: "Test terms", ...extra }, adminCtx("admin-a"));
  return call<{ changeId: string; status: string }>(
    commerce.decideCustomerCharges, { requestId: rid(), changeId: p.changeId, decision: "approve", note: "Checked" }, adminCtx("admin-b"));
}

async function orgWithCharges(charges: unknown[] = [FEE, CONVENIENCE]) {
  const orgId = uniq("org");
  await seedOrg(orgId);
  await setCharges({ type: "organizer", orgId }, "events", charges);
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
    const pct = (i: number) => ({ label: `Fee ${i}`, basis: "percent", bps: 1_000, refundable: false });
    expect(() => parseCharges([pct(1), pct(2), pct(3)])).toThrow(/more than 25%/);
    expect(parseCharges([pct(1), { ...pct(2), bps: 1_500 }])).toHaveLength(2);
    expect(() => parseCharges([{ ...CONVENIENCE, amountMinor: 50_100 }])).toThrow(/₹500 per person/);
    expect(() => parseCharges([{ label: "Booking fee", basis: "per-booking", amountMinor: 100_100, refundable: false }])).toThrow(/₹1000 per booking/);
  });

  test("two admins: one proposes, a different one approves; an override can be removed again", async () => {
    const orgId = uniq("org");
    await seedOrg(orgId);
    const scope = { type: "organizer", orgId };
    const input = { requestId: rid(), scope, kind: "events", charges: [FEE], note: "Launch terms" };
    expect(await callCode(commerce.proposeCustomerCharges, input, phoneCtx("cust-x"))).toBe("NOT_PERMITTED");
    const p = await call<{ changeId: string; status: string }>(commerce.proposeCustomerCharges, input, adminCtx("admin-a"));
    expect(p.status).toBe("pending");
    expect(await getDoc(`customerCharges/org_${orgId}`)).toBeUndefined();
    const own = await callErr(commerce.decideCustomerCharges, { requestId: rid(), changeId: p.changeId, decision: "approve", note: "Self" }, adminCtx("admin-a"));
    expect(own.message).toMatch(/different admin/);
    const ok = await call<{ status: string }>(commerce.decideCustomerCharges, { requestId: rid(), changeId: p.changeId, decision: "approve", note: "Checked" }, adminCtx("admin-b"));
    expect(ok.status).toBe("applied");
    expect((await getDoc<{ events: unknown[] }>(`customerCharges/org_${orgId}`))!.events).toHaveLength(1);
    expect(await getDoc(`customerChargeChanges/${p.changeId}`)).toMatchObject({ status: "applied", proposedBy: "admin-a", decidedBy: "admin-b", before: { charges: null } });
    await setCharges(scope as Scope, "events", null);
    expect((await getDoc<{ events: unknown }>(`customerCharges/org_${orgId}`))!.events).toBeNull();
    expect(await callCode(commerce.proposeCustomerCharges, { ...input, requestId: rid(), scope: "platform", charges: null }, adminCtx("admin-a"))).toBe("INVALID_INPUT");
    expect(await callCode(commerce.proposeCustomerCharges, { ...input, requestId: rid(), scope: { type: "organizer", orgId: uniq("nobody") } }, adminCtx("admin-a"))).toBe("NOT_FOUND");
    expect(await callCode(commerce.proposeCustomerCharges, { ...input, requestId: rid(), gstBps: 1_800 }, adminCtx("admin-a"))).toBe("INVALID_INPUT");
    // A rejected change changes nothing.
    const r = await call<{ changeId: string }>(commerce.proposeCustomerCharges, { ...input, requestId: rid(), charges: [CONVENIENCE] }, adminCtx("admin-a"));
    await call(commerce.decideCustomerCharges, { requestId: rid(), changeId: r.changeId, decision: "reject", note: "Not now" }, adminCtx("admin-b"));
    expect((await getDoc<{ events: unknown }>(`customerCharges/org_${orgId}`))!.events).toBeNull();
  });

  test("a newer proposal for the same scope and kind replaces the waiting one", async () => {
    const orgId = uniq("org");
    await seedOrg(orgId);
    const scope = { type: "organizer", orgId };
    const a = await call<{ changeId: string }>(commerce.proposeCustomerCharges, { requestId: rid(), scope, kind: "events", charges: [FEE], note: "First" }, adminCtx("admin-a"));
    const t = await call<{ changeId: string }>(commerce.proposeCustomerCharges, { requestId: rid(), scope, kind: "trips", charges: [FEE], note: "Trips" }, adminCtx("admin-a"));
    const b = await call<{ changeId: string }>(commerce.proposeCustomerCharges, { requestId: rid(), scope, kind: "events", charges: [CONVENIENCE], note: "Second" }, adminCtx("admin-a"));
    expect(await getDoc(`customerChargeChanges/${a.changeId}`)).toMatchObject({ status: "rejected", decisionNote: expect.stringMatching(/Replaced/) });
    expect(await getDoc(`customerChargeChanges/${t.changeId}`)).toMatchObject({ status: "pending" });
    expect(await getDoc(`customerChargeChanges/${b.changeId}`)).toMatchObject({ status: "pending" });
    expect(await callCode(commerce.decideCustomerCharges, { requestId: rid(), changeId: a.changeId, decision: "approve", note: "Late" }, adminCtx("admin-b"))).toBe("PRECONDITION");
  });

  test("a change with a future start date waits until the job applies it", async () => {
    const { applyScheduledCharges } = await import("../src/commerce/charges");
    const orgId = uniq("org");
    await seedOrg(orgId);
    const startsAt = new Date(Date.now() + 60 * 60_000);
    const out = await setCharges({ type: "organizer", orgId }, "events", [FEE], { effectiveFrom: startsAt.toISOString() });
    expect(out.status).toBe("scheduled");
    expect(await getDoc(`customerCharges/org_${orgId}`)).toBeUndefined();
    await applyScheduledCharges(Date.now());
    expect(await getDoc(`customerCharges/org_${orgId}`)).toBeUndefined();
    await applyScheduledCharges(startsAt.getTime() + 1_000);
    expect((await getDoc<{ events: unknown[] }>(`customerCharges/org_${orgId}`))!.events).toHaveLength(1);
    expect(await getDoc(`customerChargeChanges/${out.changeId}`)).toMatchObject({ status: "applied" });
  });

  test("caps, GST lines, category overrides and waivers", async () => {
    const capped = parseCharges([{ ...FEE, minMinor: 2_000, maxMinor: 5_000 }]);
    expect(computeCharges(capped, 10_000, 1).totalMinor).toBe(2_000); // 5% of ₹100 = ₹5 → floor ₹20
    expect(computeCharges(capped, 1_000_000, 1).totalMinor).toBe(5_000); // 5% of ₹10,000 = ₹500 → cap ₹50
    expect(() => parseCharges([{ ...FEE, minMinor: 5_000, maxMinor: 2_000 }])).toThrow(/minimum is above/);
    const gst = computeCharges({ charges: parseCharges([FEE, CONVENIENCE]), gstBps: 1_800 }, 199_800, 2);
    // ₹100 fee → ₹18 GST (not refundable, like the fee); ₹40 → ₹7.20 → ₹7 (refundable).
    expect(gst.lines.map((l) => [l.label, l.amountMinor, l.refundable])).toEqual([
      ["Platform fee", 10_000, false], ["Convenience fee", 4_000, true],
      ["GST on Platform fee", 1_800, false], ["GST on Convenience fee", 700, true],
    ]);
    expect(() => parseCharges([{ ...FEE, label: "GST extra" }])).toThrow(/GST is set separately/);

    const cat = `cat-${Date.now().toString(36)}`;
    await setCharges({ type: "category", category: cat }, "events", [CONVENIENCE]);
    const orgId = uniq("org");
    await seedOrg(orgId);
    const eventId = await seedEvent({ orgId, priceMinor: 50_000 });
    await db().doc(`events/${eventId}`).update({ category: cat });
    expect(await reserve(await newCustomer(), eventId, 2)).toMatchObject({ chargesMinor: 4_000 });
    // The organizer's own override beats the category.
    await setCharges({ type: "organizer", orgId }, "events", [FEE]);
    expect(await reserve(await newCustomer(), eventId, 2)).toMatchObject({ chargesMinor: 5_000 });
    // A waived event charges nothing.
    expect(await callCode(commerce.setFeeWaiver, { requestId: rid(), target: "event", id: eventId, waived: true, note: "Charity" }, phoneCtx("x"))).toBe("NOT_PERMITTED");
    await call(commerce.setFeeWaiver, { requestId: rid(), target: "event", id: eventId, waived: true, note: "Charity night" }, adminCtx("admin-a"));
    expect(await reserve(await newCustomer(), eventId, 2)).toMatchObject({ chargesMinor: 0, amountMinor: 100_000 });
  });

  test("the platform default applies when an organizer has no override", async () => {
    const before = await getDoc("customerCharges/platform");
    try {
      await setCharges("platform", "events", [CONVENIENCE]);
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
    // A second request can only ask for what the first one left.
    await call(commerce.requestRefund, { requestId: rid(), orgId, bookingId: bk.bookingId, amountMinor: 30_000, reason: "Goodwill" }, phoneCtx(owner));
    expect(await callCode(commerce.requestRefund, { requestId: rid(), orgId, bookingId: bk.bookingId, amountMinor: 30_000, reason: "Goodwill again" }, phoneCtx(owner))).toBe("INVALID_INPUT");
    await call(commerce.requestRefund, { requestId: rid(), orgId, bookingId: bk.bookingId, amountMinor: 20_000, reason: "The rest" }, phoneCtx(owner));
    expect(await callCode(commerce.requestRefund, { requestId: rid(), orgId, bookingId: bk.bookingId, amountMinor: 100, reason: "One more" }, phoneCtx(owner))).toBe("PRECONDITION");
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

  test("the organizer's owner is told about every adjustment and decision", async () => {
    const s = await pendingSettlement();
    const owner = uniq("owner");
    await db().doc(`organizers/${s.orgId}`).update({ ownerUid: owner });
    await call(commerce.adjustSettlement, { requestId: rid(), settlementId: s.settlementId, op: "add", label: "Marketing fee", amountMinor: -5_000, reason: "Featured slot" }, adminCtx("admin-a"));
    await seedPayoutForSettlement(s.settlementId);
    await call(commerce.decideSettlement, { requestId: rid(), settlementId: s.settlementId, action: "approve", note: "Checked" }, adminCtx("admin-a"));
    await call(commerce.decideSettlement, { requestId: rid(), settlementId: s.settlementId, action: "mark-paid", note: "Sent by NEFT", payoutReference: "UTR998877" }, adminCtx("admin-b"));
    const notes = (await db().collection("userNotifications").where("recipientUid", "==", owner).get()).docs.map((d) => d.data());
    expect(notes.every((n) => n.kind === "payout" && n.link.type === "payout" && n.link.id === s.settlementId)).toBe(true);
    expect(notes.map((n) => n.title).sort()).toEqual(
      ["A deduction of ₹50 was added to your payout", "Your payout of ₹850 is approved", "₹850 paid to your account"].sort()
    );
    expect(notes.find((n) => n.title.startsWith("A deduction"))!.body).toMatch(/Marketing fee: Featured slot/);
    expect(notes.find((n) => n.title.includes("paid"))!.body).toMatch(/UTR998877/);
  });

  test("a replayed request adds the line once", async () => {
    const s = await pendingSettlement();
    const req = { requestId: rid(), settlementId: s.settlementId, op: "add", label: "Marketing fee", amountMinor: -1_000, reason: "Featured slot" };
    await call(commerce.adjustSettlement, req, adminCtx("admin-a"));
    await call(commerce.adjustSettlement, req, adminCtx("admin-a"));
    expect((await getDoc<{ adjustments: unknown[] }>(`settlements/${s.settlementId}`))!.adjustments).toHaveLength(1);
  });
});

describe("carry-forward, payout taxes and second-admin lines", () => {
  async function completedSale(orgId: string, priceMinor = 100_000) {
    const eventId = await seedEvent({ orgId, priceMinor, commissionBps: 1_000 });
    const b = await book(await newCustomer(), eventId, 1);
    await db().doc(`events/${eventId}`).update({ status: "completed" });
    return b;
  }
  const build = (orgId: string) =>
    call<{ settlementId: string; netMinor: number; status: string }>(
      commerce.buildSettlement, { requestId: rid(), orgId, periodEnd: new Date().toISOString() }, adminCtx("admin-a"));

  test("a settlement at ₹0 or less carries its balance into the organizer's next one", async () => {
    const orgId = await orgWithCharges([]);
    await completedSale(orgId);
    const first = await build(orgId);
    await call(commerce.adjustSettlement, { requestId: rid(), settlementId: first.settlementId, op: "add", label: "Chargeback", amountMinor: -100_000, reason: "Bank chargeback on a booking" }, adminCtx("admin-a"));
    expect((await getDoc<{ netMinor: number }>(`settlements/${first.settlementId}`))!.netMinor).toBe(-10_000);
    await call(commerce.decideSettlement, { requestId: rid(), settlementId: first.settlementId, action: "carry-forward", note: "Recover next time" }, adminCtx("admin-a"));
    expect(await getDoc(`settlements/${first.settlementId}`)).toMatchObject({ status: "carried-forward", carriedMinor: -10_000, carriedInto: null });

    await completedSale(orgId);
    const second = await build(orgId);
    const s2 = (await getDoc<{ netMinor: number; adjustments: Array<{ kind: string; amountMinor: number }> }>(`settlements/${second.settlementId}`))!;
    expect(s2.adjustments).toEqual([expect.objectContaining({ kind: "carry", amountMinor: -10_000 })]);
    expect(s2.netMinor).toBe(90_000 - 10_000);
    expect((await getDoc<{ carriedInto: string }>(`settlements/${first.settlementId}`))!.carriedInto).toBe(second.settlementId);
    const removeCarry = await callErr(commerce.adjustSettlement, { requestId: rid(), settlementId: second.settlementId, op: "remove", adjustmentId: (s2.adjustments[0] as unknown as { id: string }).id, reason: "Try" }, adminCtx("admin-a"));
    expect(removeCarry.message).toMatch(/can't be removed/);
  });

  test("large manual lines need a second admin before approval", async () => {
    const orgId = await orgWithCharges([]);
    await completedSale(orgId, 5_000_000);
    const s = await build(orgId);
    await call(commerce.adjustSettlement, { requestId: rid(), settlementId: s.settlementId, op: "add", label: "Marketing package", amountMinor: -2_000_000, reason: "Festival campaign" }, adminCtx("admin-a"));
    await seedPayoutForSettlement(s.settlementId);
    const blocked = await callErr(commerce.decideSettlement, { requestId: rid(), settlementId: s.settlementId, action: "approve", note: "Checked" }, adminCtx("admin-a"));
    expect(blocked.message).toMatch(/second admin must confirm/);
    const id = (await getDoc<{ adjustments: Array<{ id: string }> }>(`settlements/${s.settlementId}`))!.adjustments[0]!.id;
    const self = await callErr(commerce.adjustSettlement, { requestId: rid(), settlementId: s.settlementId, op: "confirm", adjustmentId: id, reason: "Myself" }, adminCtx("admin-a"));
    expect(self.message).toMatch(/different admin/);
    await call(commerce.adjustSettlement, { requestId: rid(), settlementId: s.settlementId, op: "confirm", adjustmentId: id, reason: "Agreed" }, adminCtx("admin-b"));
    expect((await call<{ status: string }>(commerce.decideSettlement, { requestId: rid(), settlementId: s.settlementId, action: "approve", note: "Checked" }, adminCtx("admin-a"))).status).toBe("approved");
  });

  test("payout taxes (TCS / TDS) are held back as tax lines when switched on", async () => {
    const before = await getDoc("settlementConfig/taxes");
    try {
      expect(await callCode(commerce.setPayoutTaxes, { requestId: rid(), tcsBps: 50, tdsBps: 10, note: "CA confirmed" }, adminCtx("admin-a"))).toBe("NOT_PERMITTED");
      await call(commerce.setPayoutTaxes, { requestId: rid(), tcsBps: 50, tdsBps: 10, note: "CA confirmed the rates" }, adminCtx("owner-a", "platform-owner"));
      const orgId = await orgWithCharges([]);
      await completedSale(orgId, 100_000);
      const s = await build(orgId);
      const doc = (await getDoc<{ netMinor: number; adjustments: Array<{ id: string; label: string; amountMinor: number; kind: string }> }>(`settlements/${s.settlementId}`))!;
      // ₹1,000 sales: TCS 0.5% = ₹5, TDS 0.1% = ₹1; net ₹900 − ₹6.
      expect(doc.adjustments.map((a) => [a.label, a.amountMinor, a.kind])).toEqual([
        ["GST TCS (0.50%)", -500, "tax"], ["Income-tax TDS (0.10%)", -100, "tax"],
      ]);
      expect(doc.netMinor).toBe(89_400);
    } finally {
      if (before) await db().doc("settlementConfig/taxes").set(before);
      else await db().doc("settlementConfig/taxes").delete();
    }
  });
});

describe("settlement cycle and bank payout file", () => {
  test("cycles are Mondays, the 1st/16th and the 1st of the month, India time", async () => {
    const { cycleFor } = await import("../src/commerce/settlementCycle");
    // Wed 3 Dec 2026 10:00 IST.
    const now = Date.UTC(2026, 11, 3, 4, 30);
    expect(cycleFor("weekly", now)).toEqual({ key: "weekly-2026-11-30", startMs: Date.UTC(2026, 10, 29, 18, 30) });
    expect(cycleFor("fortnightly", now).key).toBe("fortnightly-2026-12-01");
    expect(cycleFor("fortnightly", Date.UTC(2026, 11, 20)).key).toBe("fortnightly-2026-12-16");
    expect(cycleFor("monthly", now)).toEqual({ key: "monthly-2026-12-01", startMs: Date.UTC(2026, 10, 30, 18, 30) });
    // 00:10 IST on Monday 30 Nov is still that Monday's cycle (UTC says Sunday).
    expect(cycleFor("weekly", Date.UTC(2026, 10, 29, 18, 40)).key).toBe("weekly-2026-11-30");
  });

  test("the cycle builds each organizer's settlement once per cycle", async () => {
    const { runSettlementCycle } = await import("../src/commerce/settlementCycle");
    const orgId = uniq("org");
    await seedOrg(orgId);
    await db().doc(`commercialAgreements/ca-${orgId}`).set({ orgId, status: "approved", commissionBps: 1_000, payoutCadence: "weekly" });
    const eventId = await seedEvent({ orgId, priceMinor: 100_000, commissionBps: 1_000 });
    await book(await newCustomer(), eventId, 1);
    await db().doc(`events/${eventId}`).update({ status: "completed" });
    // A week from now the earnings above are before that cycle's start.
    const later = Date.now() + 8 * 86_400_000;
    await runSettlementCycle(later);
    await runSettlementCycle(later + 3_600_000);
    const mine = await db().collection("settlements").where("orgId", "==", orgId).get();
    expect(mine.docs.map((d) => d.data().status)).toEqual(["pending-approval"]);
    expect(mine.docs[0]!.id).toMatch(/auto-weekly-/);
  });

  test("the bank file lists approved payouts with full details, for a Platform Owner only", async () => {
    const { encryptDetails } = await import("../src/commerce/payoutAccounts");
    const orgId = await orgWithCharges([]);
    const eventId = await seedEvent({ orgId, priceMinor: 100_000, commissionBps: 1_000 });
    await book(await newCustomer(), eventId, 1);
    await db().doc(`events/${eventId}`).update({ status: "completed" });
    const s = await call<{ settlementId: string }>(commerce.buildSettlement, { requestId: rid(), orgId, periodEnd: new Date().toISOString() }, adminCtx("admin-a"));
    await seedPayoutForSettlement(s.settlementId);
    await db().doc(`payoutSecrets/${orgId}`).set(encryptDetails(orgId, { accountNumber: "001234567890" }));
    await call(commerce.decideSettlement, { requestId: rid(), settlementId: s.settlementId, action: "approve", note: "Checked" }, adminCtx("admin-a"));
    const input = { settlementIds: [s.settlementId], reason: "Monday payout run" };
    expect(await callCode(commerce.buildPayoutFile, input, adminCtx("admin-a"))).toBe("NOT_PERMITTED");
    const out = await call<{ csv: string; count: number; totalMinor: number }>(commerce.buildPayoutFile, input, adminCtx("owner-a", "platform-owner"));
    expect(out).toMatchObject({ count: 1, totalMinor: 90_000 });
    const [header, row] = out.csv.trim().split("\n");
    expect(header).toBe("Beneficiary name,Account number,IFSC,UPI ID,Amount (INR),Payment reference,Narration");
    expect(row).toMatch(/^Fixture Holder,001234567890,HDFC0001234,,900\.00,PULSE-/);
    const audit = await db().collection("auditEvents").where("action", "==", "payout.file-built").get();
    expect(audit.size).toBeGreaterThan(0);
  });
});
