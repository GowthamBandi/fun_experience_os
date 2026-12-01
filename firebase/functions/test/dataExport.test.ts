/**
 * exportMyData ("Download my data", DPDP right to access): the caller gets
 * their own profile, bookings and payments as JSON, never another person's
 * records, never ticket codes or signatures.
 */

import { Timestamp } from "firebase-admin/firestore";
import { bookAndPay, call, callCode, customer, identity, organizerWorld, person } from "./e2e-helpers";
import { exportable } from "../src/identity/dataExport";

jest.setTimeout(300_000);

function keysDeep(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => keysDeep(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      keysDeep(v, out);
    }
  }
  return out;
}

describe("exportMyData", () => {
  test("returns the caller's own profile, bookings and payments, without secrets", async () => {
    const W = await organizerWorld("dx", [{}]);
    const eventId = W.eventIds[0] as string;
    const me = await customer("dx-me");
    const other = await customer("dx-other");
    const mine = await bookAndPay(me, eventId, 1);
    await bookAndPay(other, eventId, 1);

    const out = await call(identity.exportMyData, {}, me.ctx);
    expect(out.format).toBe("chozo-data-export");
    expect(out.account).toEqual({ uid: me.uid, phone: me.phone });
    expect(out.profile?.id).toBe(me.uid);
    expect(out.bookings.map((b: { id: string }) => b.id)).toEqual([mine.bookingId]);
    expect(out.payments.length).toBeGreaterThan(0);
    for (const p of out.payments) expect(p.customerUid).toBe(me.uid);

    const keys = keysDeep(out);
    expect(keys.some((k) => /hash|signature|secret|pepper/i.test(k))).toBe(false);
    const text = JSON.stringify(out);
    expect(text).not.toContain(other.uid);
  });

  test("needs a signed-in phone user", async () => {
    expect(await callCode(identity.exportMyData, {}, { auth: undefined, rawRequest: {} })).not.toBe("OK");
    const p = person("dx-nobody");
    const out = await call(identity.exportMyData, {}, p.ctx);
    expect(out.bookings).toEqual([]);
  });

  test("exportable turns timestamps into ISO text and drops secret keys", () => {
    const at = Timestamp.fromDate(new Date("2026-12-01T10:00:00Z"));
    expect(exportable({ at, codeHash: "x", nested: { ticketSignature: "y", keep: 1 }, list: [at] })).toEqual({
      at: "2026-12-01T10:00:00.000Z",
      nested: { keep: 1 },
      list: ["2026-12-01T10:00:00.000Z"],
    });
  });
});
