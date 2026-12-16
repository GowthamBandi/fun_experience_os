/**
 * Audit D4: what the customer ticked before booking is recorded on the
 * booking; once enforcement is on (the console's minimum build reaches the
 * first build that sends them) a booking without them is refused.
 */
import { call, callErr, newCustomer, phoneCtx, rid, world, getDoc, commerce } from "./commerce-helpers";
import {
  ACKNOWLEDGEMENTS_REQUIRED_FROM_BUILD, EVENT_ACK_IDS, parseAcknowledgements, setAcknowledgementsEnforcedForTests,
} from "../src/bookings/acknowledgements";

afterEach(() => setAcknowledgementsEnforcedForTests(null));

const reserveWith = (uid: string, eventId: string, acknowledgements?: unknown) =>
  ({ requestId: rid(), eventId, spots: 1, alias: `Al${uid.slice(-4)}`, ...(acknowledgements === undefined ? {} : { acknowledgements }) });

test("the ticks are recorded on the booking, known ids only", async () => {
  setAcknowledgementsEnforcedForTests(false);
  const { eventId } = await world();
  const uid = await newCustomer();
  const r = await call<{ bookingId: string }>(commerce.reserveSeat, reserveWith(uid, eventId, ["rules", "age", "risk", "made-up", "age"]), phoneCtx(uid));
  const b = (await getDoc<{ acknowledgements: { items: string[]; at: unknown } }>(`bookings/${r.bookingId}`))!;
  expect(b.acknowledgements.items).toEqual(["age", "risk", "rules"]);
  expect(b.acknowledgements.at).toBeDefined();
});

test("older apps (no ticks sent) still book until enforcement is switched on", async () => {
  setAcknowledgementsEnforcedForTests(false);
  const { eventId } = await world();
  const uid = await newCustomer();
  const r = await call<{ bookingId: string }>(commerce.reserveSeat, reserveWith(uid, eventId), phoneCtx(uid));
  expect((await getDoc(`bookings/${r.bookingId}`))!).not.toHaveProperty("acknowledgements");
});

test("ATTACK: once enforced, a booking without the required ticks is refused", async () => {
  setAcknowledgementsEnforcedForTests(true);
  const { eventId } = await world();
  const uid = await newCustomer();
  const err = await callErr(commerce.reserveSeat, reserveWith(uid, eventId, ["age", "rules"]), phoneCtx(uid));
  expect(err.code).toBe("PRECONDITION");
  await call(commerce.reserveSeat, reserveWith(uid, eventId, ["age", "rules", "risk"]), phoneCtx(uid));
});

test("parsing: junk is refused, unknown ids are dropped; enforcement starts at a real build number", () => {
  expect(() => parseAcknowledgements("age", EVENT_ACK_IDS)).toThrow();
  expect(parseAcknowledgements(undefined, EVENT_ACK_IDS)).toEqual([]);
  expect(parseAcknowledgements(["no-cancel", 7, "x"], EVENT_ACK_IDS)).toEqual(["no-cancel"]);
  expect(ACKNOWLEDGEMENTS_REQUIRED_FROM_BUILD).toBeGreaterThan(1);
});

test("enforcement follows the console's minimum build", async () => {
  const { db } = await import("./commerce-helpers");
  const { acknowledgementsEnforced } = await import("../src/bookings/acknowledgements");
  const { APP_CONFIG_DOC } = await import("../src/platform/appConfig");
  setAcknowledgementsEnforcedForTests(null);
  const ref = db().doc(APP_CONFIG_DOC);
  const before = (await ref.get()).data();
  try {
    await ref.set({ minBuild: ACKNOWLEDGEMENTS_REQUIRED_FROM_BUILD - 1 }, { merge: true });
    expect(await acknowledgementsEnforced()).toBe(false);
    await ref.set({ minBuild: ACKNOWLEDGEMENTS_REQUIRED_FROM_BUILD }, { merge: true });
    expect(await acknowledgementsEnforced()).toBe(true);
  } finally {
    if (before) await ref.set(before);
    else await ref.delete();
  }
});
