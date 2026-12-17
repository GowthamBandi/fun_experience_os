/**
 * The door: rotating pass codes, the offline door list and its sync, and
 * the server-side forced update / maintenance gate.
 */
import {
  adminCtx, book, call, callCode, commerce, db, getDoc, newCustomer, phoneCtx, rid, seedMembership, uniq, world,
} from "./commerce-helpers";
import { passKey, rotatingMac, rotatingPayload, ticketPayload, PASS_STEP_SECONDS } from "../src/commerce/tickets";
import { ROTATING_PASS_REQUIRED_FROM_BUILD, setFixedCodesAcceptedForTests } from "../src/commerce/scan";
import { APP_CONFIG_DOC, forgetAppConfig, setAppGateEnforcedForTests } from "../src/platform/appGate";
import { quoteTrip } from "../src/trips/model";

jest.setTimeout(120_000);

type Scan = { result: string; ticket?: { ticketId: string; alias: string; spotsLabel: string; checkedInAt: string | null } };

async function setup(spots = 2, startsInHours = 24 * 10) {
  const { orgId, eventId } = await world({ priceMinor: 0, startsInHours });
  const uid = await newCustomer();
  const b = await book(uid, eventId, spots);
  const scanner = uniq("staff");
  await seedMembership(orgId, scanner, { permissions: ["tickets.scan"], eventIds: [eventId] });
  return { orgId, eventId, booking: b, ticketIds: b.ticketIds, scanner };
}

const scan = (scanner: string, eventId: string, payload: string, requestId = rid()) =>
  call<Scan>(commerce.scanTicket, { requestId, eventId, payload }, phoneCtx(scanner));

async function withAppConfig(cfg: Record<string, unknown>, body: () => Promise<void>) {
  const ref = db().doc(APP_CONFIG_DOC);
  const before = (await ref.get()).data();
  await ref.set(cfg);
  forgetAppConfig();
  setFixedCodesAcceptedForTests(null);
  try {
    await body();
  } finally {
    if (before) await ref.set(before);
    else await ref.delete();
    forgetAppConfig();
  }
}

describe("rotating pass codes", () => {
  test("the code formula matches the app (same vector as door_reliability_test.dart)", () => {
    expect(rotatingMac("key123", "ABCDEFGHIJKLMNOPQRST", 1000)).toBe("8CtK5XC3rh_pBNLQ");
  });

  test("tickets carry their pass key; a live code checks in, a second scan is already-used", async () => {
    const s = await setup();
    const id = s.ticketIds[0]!;
    const secret = await getDoc<{ rotKey: string }>(`ticketSecrets/${id}`);
    expect(secret!.rotKey).toBe(passKey(id, s.eventId, s.booking.bookingId));
    const code = rotatingPayload(id, s.eventId, s.booking.bookingId, Date.now());
    const first = await scan(s.scanner, s.eventId, code);
    expect(first.result).toBe("checked-in");
    expect(first.ticket!.spotsLabel).toBe("Spot 1 of 2");
    expect((await scan(s.scanner, s.eventId, code)).result).toBe("already-used");
  });

  test("a code from minutes ago is stale and admits nobody; a forged one is invalid", async () => {
    const s = await setup();
    const id = s.ticketIds[0]!;
    const old = rotatingPayload(id, s.eventId, s.booking.bookingId, Date.now() - 5 * 60_000);
    const stale = await scan(s.scanner, s.eventId, old);
    expect(stale.result).toBe("stale-code");
    expect(stale.ticket!.alias).toBeTruthy();
    expect((await getDoc<{ status: string }>(`tickets/${id}`))!.status).toBe("valid");

    const live = rotatingPayload(id, s.eventId, s.booking.bookingId, Date.now());
    const forged = live.slice(0, -4) + (live.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect((await scan(s.scanner, s.eventId, forged)).result).toBe("invalid");
    // Within about a minute either way is fine (two phones' clocks, scan time).
    const nearby = rotatingPayload(id, s.eventId, s.booking.bookingId, Date.now() - 2 * PASS_STEP_SECONDS * 1000);
    expect((await scan(s.scanner, s.eventId, nearby)).result).toBe("checked-in");
  });

  test("old fixed codes stop working once the minimum build shows rotating codes", async () => {
    const s = await setup();
    const [a, b] = s.ticketIds as [string, string];
    const fixed = (t: string) => ticketPayload(t, s.eventId, s.booking.bookingId);
    await withAppConfig({ minBuild: ROTATING_PASS_REQUIRED_FROM_BUILD }, async () => {
      expect((await scan(s.scanner, s.eventId, fixed(a))).result).toBe("outdated-pass");
      // A ticket without a pass key yet can't show a rotating code: still taken.
      await db().doc(`ticketSecrets/${b}`).update({ rotKey: null });
      expect((await scan(s.scanner, s.eventId, fixed(b))).result).toBe("checked-in");
    });
    // Before that, fixed codes are taken as always.
    expect((await scan(s.scanner, s.eventId, fixed(a))).result).toBe("checked-in");
  });
});

describe("offline door list and sync", () => {
  test("only a scanner gets the list; it has every spot with what checks its codes", async () => {
    const s = await setup(3);
    expect(await callCode(commerce.getDoorList, { eventId: s.eventId }, phoneCtx(uniq("nobody")))).toBe("NOT_PERMITTED");
    const list = await call<{
      fixedCodesAccepted: boolean; generatedAt: string;
      tickets: { ticketId: string; reference: string | null; status: string; rotKey: string; sig: string }[];
    }>(commerce.getDoorList, { orgId: s.orgId, eventId: s.eventId }, phoneCtx(s.scanner));
    expect(list.fixedCodesAccepted).toBe(true);
    expect(Date.parse(list.generatedAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(list.tickets.map((t) => t.ticketId).sort()).toEqual([...s.ticketIds].sort());
    const t = list.tickets.find((x) => x.ticketId === s.ticketIds[0])!;
    expect(t.rotKey).toBe(passKey(t.ticketId, s.eventId, s.booking.bookingId));
    expect(ticketPayload(t.ticketId, s.eventId, s.booking.bookingId)).toBe(`PX1.${t.ticketId}.${t.sig}`);
    expect(t.reference).toMatch(/^CHZ-/);
    const audit = await db().collection("auditEvents").where("action", "==", "ticket.door-list-downloaded").where("resourceId", "==", s.eventId).get();
    expect(audit.size).toBe(1);
  });

  test("queued check-ins sync once; a spot used on another phone comes back as a conflict", async () => {
    const s = await setup(2, 1); // the event starts within the hour
    // Far from the event, a phone's time is no use: it is kept to a day before the start.
    const far = await setup(1);
    const early = await call<{ results: { checkedInAt: string }[] }>(commerce.syncDoorCheckIns,
      { eventId: far.eventId, entries: [{ ticketId: far.ticketIds[0], at: new Date(Date.now() - 3600_000).toISOString(), requestId: rid(), method: "qr" }] },
      phoneCtx(far.scanner));
    expect(Date.parse(early.results[0]!.checkedInAt)).toBeGreaterThan(Date.now() - 60_000);
    const [a, b] = s.ticketIds as [string, string];
    const at = new Date(Date.now() - 10 * 60_000).toISOString();
    const entryA = { ticketId: a, at, requestId: rid(), method: "qr" };
    const sync = (entries: unknown[], who = s.scanner) =>
      call<{ results: { ticketId: string; result: string; checkedInAt: string | null }[] }>(
        commerce.syncDoorCheckIns, { orgId: s.orgId, eventId: s.eventId, entries }, phoneCtx(who));

    const first = await sync([entryA]);
    expect(first.results).toEqual([{ ticketId: a, result: "checked-in", checkedInAt: at }]);
    const ticket = await getDoc<{ status: string; checkInMethod: string }>(`tickets/${a}`);
    expect(ticket).toMatchObject({ status: "used", checkInMethod: "offline" });
    // The same queue sent again (lost answer) changes nothing.
    expect((await sync([entryA])).results[0]).toMatchObject({ result: "checked-in", checkedInAt: at });

    // Another phone admitted the same spot offline: first one wins.
    const other = uniq("staff");
    await seedMembership(s.orgId, other, { permissions: ["tickets.scan"], eventIds: [s.eventId] });
    const clash = await sync([{ ticketId: a, at: new Date().toISOString(), requestId: rid(), method: "qr" }], other);
    expect(clash.results[0]).toMatchObject({ result: "already-used", checkedInAt: at });
    const conflicts = await db().collection("auditEvents").where("action", "==", "ticket.offline-conflict").where("resourceId", "==", a).get();
    expect(conflicts.size).toBe(1);

    // A time in the future is clamped to now; an unknown ticket is invalid.
    const later = await sync([
      { ticketId: b, at: new Date(Date.now() + 3600_000).toISOString(), requestId: rid(), method: "reference" },
      { ticketId: "AAAAAAAAAAAAAAAAAAAA", at, requestId: rid(), method: "qr" },
    ]);
    expect(later.results[0]!.result).toBe("checked-in");
    expect(Date.parse(later.results[0]!.checkedInAt!)).toBeLessThanOrEqual(Date.now());
    expect(later.results[1]!.result).toBe("invalid");
  });

  test("sync needs the scan permission and a sane queue", async () => {
    const s = await setup(1);
    const entry = { ticketId: s.ticketIds[0], at: new Date().toISOString(), requestId: rid(), method: "qr" };
    expect(await callCode(commerce.syncDoorCheckIns, { eventId: s.eventId, entries: [entry] }, phoneCtx(uniq("nobody")))).toBe("NOT_PERMITTED");
    expect(await callCode(commerce.syncDoorCheckIns, { eventId: s.eventId, entries: [] }, phoneCtx(s.scanner))).toBe("INVALID_INPUT");
    expect(await callCode(commerce.syncDoorCheckIns, { eventId: s.eventId, entries: [{ ...entry, at: "soon" }] }, phoneCtx(s.scanner))).toBe("INVALID_INPUT");
  });
});

describe("forced update and maintenance on the server", () => {
  beforeEach(() => setAppGateEnforcedForTests(null));

  test("a build below the minimum is refused; the current build and operators are not", async () => {
    const { eventId } = await world({ priceMinor: 0 });
    await withAppConfig({ minBuild: 3 }, async () => {
      const reserve = (build?: number) =>
        callCode(commerce.reserveSeat, { requestId: rid(), eventId, spots: 1, alias: "Alix", ...(build ? { _app: { build } } : {}) }, phoneCtx(uniq("cust")));
      expect(await reserve()).toBe("UPDATE_REQUIRED"); // builds before this change send nothing
      expect(await reserve(2)).toBe("UPDATE_REQUIRED");
      expect(await reserve(3)).not.toBe("UPDATE_REQUIRED");
      expect(await callCode(commerce.setFeeWaiver, { requestId: rid(), target: "event", id: eventId, waived: false, note: "Check" }, adminCtx("admin-a"))).not.toBe("UPDATE_REQUIRED");
    });
  });

  test("maintenance refuses app calls with the admin's message; operators keep working", async () => {
    const { eventId } = await world({ priceMinor: 0 });
    await withAppConfig({ minBuild: 0, maintenance: true, maintenanceMessage: "Back at 6 PM." }, async () => {
      const err = await commerce.reserveSeat
        .run({ requestId: rid(), eventId, spots: 1, alias: "Alix", _app: { build: 9 } }, phoneCtx(uniq("cust")))
        .catch((e: { details?: { code?: string; message?: string } }) => e.details);
      expect(err).toMatchObject({ code: "MAINTENANCE", message: "Back at 6 PM." });
      expect(await callCode(commerce.setFeeWaiver, { requestId: rid(), target: "event", id: eventId, waived: false, note: "Check" }, adminCtx("admin-a"))).not.toBe("MAINTENANCE");
    });
  });
});

describe("trip quote", () => {
  const room = { id: "r", label: "Twin", occupancy: 2, price: 10_000, beds: 2 };
  const q = (depositPerPerson: number, payInFull = false) =>
    quoteTrip({ room, priceDelta: 0, travellers: 2, addOns: [], addOnIds: [], depositPerPerson, payInFull });

  test("no booking amount set means paying in full, never ₹0 now", () => {
    expect(q(0).dueNow).toBe(q(0).total);
    expect(q(2_000).dueNow).toBe(4_000);
    expect(q(2_000, true).dueNow).toBe(q(2_000).total);
  });
});
