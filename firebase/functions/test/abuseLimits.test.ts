/**
 * Abuse and cost limits (seat hoarding, missing rate limits, early check-in,
 * fake reports, organizer message spam, share page). Each ATTACK test is the
 * abuse that used to work.
 */
import { call, callCode, callErr, db, newCustomer, phoneCtx, reserve, rid, seedEvent, seedMembership, seedOrg, Timestamp, uniq, world } from "./commerce-helpers";
import { assertHoldAllowed, HOLD_GUARD, type HoldRow } from "../src/bookings/holdGuard";
import { DomainError } from "../src/platform/errors";
import * as commerce from "../src/commerce";
import * as support from "../src/support";
import * as identity from "../src/identity";
import { assertCheckInOpen, CHECKIN_OPENS_HOURS } from "../src/commerce/shared";
import { guardKycUpload, KYC_MAX_FILES_PER_USER, setUploadGuardOpsForTests } from "../src/identity/uploadGuard";
import { SAFETY_ESCALATIONS_PER_DAY } from "../src/support/requests";
import { SHARE_PAGE_IP_LIMIT, shareRequestAllowed, siteOrigin } from "../src/web/eventPage";

const H = 3_600_000;

const MIN = 60_000;

function codeOf(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof DomainError ? e.code : "THREW";
  }
}

/* ============================================================ R3 holds */

describe("R3: unpaid holds", () => {
  const now = Date.now();
  const ts = (ms: number) => Timestamp.fromMillis(ms);
  const lapsed = (listingId: string, minsAgo: number): HoldRow => ({
    listingId, status: "expired", holdExpiresAt: ts(now - minsAgo * MIN), expiredAt: ts(now - minsAgo * MIN + 30_000),
  });

  test("ATTACK: one account can't hold seats on a third event at once", async () => {
    const uid = await newCustomer();
    const a = await world();
    const b = await world();
    const c = await world();
    expect((await reserve(uid, a.eventId)).status).toBe("held");
    expect((await reserve(uid, b.eventId)).status).toBe("held");
    const err = await callErr(commerce.reserveSeat, { requestId: rid(), eventId: c.eventId, spots: 1, alias: "Hoarder" }, phoneCtx(uid));
    expect(err.code).toBe("CONFLICT");
    expect(err.message).toMatch(/2 other events/);
  });

  test("ATTACK: re-holding the same event after letting holds lapse is paused for an hour", async () => {
    const uid = await newCustomer();
    const { eventId, orgId } = await world();
    for (const minsAgo of [100, 60, 20]) {
      await db().collection("bookings").doc(uniq("bk")).set({
        eventId, orgId, customerUid: uid, status: "expired", spots: 1,
        holdExpiresAt: ts(Date.now() - minsAgo * MIN), expiredAt: ts(Date.now() - minsAgo * MIN + 60_000),
      });
    }
    const err = await callErr(commerce.reserveSeat, { requestId: rid(), eventId, spots: 1, alias: "Hoarder" }, phoneCtx(uid));
    expect(err.code).toBe("RATE_LIMITED");
    // Another event is still fine.
    const other = await world();
    expect((await reserve(uid, other.eventId)).status).toBe("held");
  });

  test("the pause ends an hour after the latest lapse", () => {
    const rows = [lapsed("e1", 200), lapsed("e1", 150), lapsed("e1", HOLD_GUARD.pauseMs / MIN + 1)];
    expect(codeOf(() => assertHoldAllowed(rows, "e1", now, "event"))).toBeNull();
    expect(codeOf(() => assertHoldAllowed([...rows.slice(0, 2), lapsed("e1", 5)], "e1", now, "event"))).toBe("RATE_LIMITED");
  });

  test("a hold replaced or cancelled early is not a lapse; old lapses fall out of the window", () => {
    const replaced: HoldRow = { listingId: "d1", status: "expired", holdExpiresAt: ts(now - 5 * MIN), expiredAt: ts(now - 14 * MIN) };
    const cancelled: HoldRow = { listingId: "d1", status: "cancelled", holdExpiresAt: ts(now - 5 * MIN) };
    expect(codeOf(() => assertHoldAllowed([replaced, replaced, cancelled, lapsed("d1", 10)], "d1", now, "trip"))).toBeNull();
    const old = [lapsed("d1", 25 * 60), lapsed("d1", 26 * 60), lapsed("d1", 10)];
    expect(codeOf(() => assertHoldAllowed(old, "d1", now, "trip"))).toBeNull();
  });

  test("live holds on two other trip dates refuse a third; lapsed ones don't count", () => {
    const live = (id: string): HoldRow => ({ listingId: id, status: "held", holdExpiresAt: ts(now + 10 * MIN) });
    expect(codeOf(() => assertHoldAllowed([live("d1"), live("d2")], "d3", now, "trip"))).toBe("CONFLICT");
    expect(codeOf(() => assertHoldAllowed([live("d1"), live("d3")], "d3", now, "trip"))).toBeNull();
    expect(codeOf(() => assertHoldAllowed([live("d1"), lapsed("d2", 1)], "d3", now, "trip"))).toBeNull();
  });
});

/* ======================================================== R4 rate limits */

describe("R4: write endpoints that had no limit", () => {
  const full = async (bucket: string, count: number) =>
    db().collection("rateLimits").doc(bucket).set({ windowStart: Timestamp.now(), count, updatedAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + H) });

  test("ATTACK: a script can't hammer support messages, blocks, KYC attaches or the event waitlist", async () => {
    const uid = uniq("spam");
    await full(`supportMessage_${uid}`, 30);
    await full(`organizerBlock_${uid}`, 30);
    await full(`kycAttach_${uid}`, 30);
    await full(`eventWaitlist_${uid}`, 20);
    const ctx = phoneCtx(uid);
    expect(await callCode(support.addSupportMessage, { id: "abcdefghij12", message: "Hello again" }, ctx)).toBe("RATE_LIMITED");
    expect(await callCode(support.setOrganizerBlock, { orgId: "org-abcdef12", blocked: true }, ctx)).toBe("RATE_LIMITED");
    expect(await callCode(identity.attachKycDocument, { requestId: rid(), slot: "pan", path: `kyc/${uid}/pan-abcdefgh2345.pdf` }, ctx)).toBe("RATE_LIMITED");
    expect(await callCode(commerce.leaveEventWaitlist, { eventId: "evt-abcdef1234" }, ctx)).toBe("RATE_LIMITED");
  });
});

/* ===================================================== R5 KYC upload flood */

describe("R5: KYC upload folder is bounded", () => {
  afterAll(() => setUploadGuardOpsForTests(null));

  test("ATTACK: uploads past the per-person limit are deleted and raise an alert; recorded files are kept", async () => {
    const uid = uniq("flood");
    const names = Array.from({ length: KYC_MAX_FILES_PER_USER + 1 }, (_, i) => `kyc/${uid}/id-file${String(i).padStart(6, "0")}.pdf`);
    const removed: string[] = [];
    setUploadGuardOpsForTests({ list: async () => names, remove: async (p) => void removed.push(p) });
    await db().doc(`kycDocuments/${uid}`).set({ uid, documents: { id: { path: names[0] } }, history: [] });

    expect(await guardKycUpload(names[names.length - 1])).toBe("removed");
    expect(removed).toEqual([names[names.length - 1]]);
    expect((await db().doc(`riskAlerts/kyc-upload-flood_${uid}`).get()).data()?.kind).toBe("kyc-upload-flood");
    // The recorded document is never deleted, and a normal folder is left alone.
    expect(await guardKycUpload(names[0])).toBe("ok");
    setUploadGuardOpsForTests({ list: async () => names.slice(0, 3), remove: async (p) => void removed.push(p) });
    expect(await guardKycUpload(names[2])).toBe("ok");
    expect(removed).toHaveLength(1);
  });
});

/* ===================================================== R8 door check-in */

describe("R8: check-in opens 3 hours before the start", () => {
  test("ATTACK: staff can't check tickets in days early (which would end the customer's right to cancel)", async () => {
    const orgId = uniq("org");
    await seedOrg(orgId);
    const staff = uniq("staff");
    const far = await seedEvent({ orgId, startsInHours: 24 * 5 });
    const soon = await seedEvent({ orgId, startsInHours: 2 });
    await seedMembership(orgId, staff, { eventIds: "all" });
    const err = await callErr(commerce.scanTicket, { requestId: rid(), eventId: far, payload: "not-a-ticket" }, phoneCtx(staff));
    expect(err.code).toBe("PRECONDITION");
    expect(err.message).toMatch(/Check-in opens 3 hours before the start/);
    expect(await callCode(commerce.checkInManually, { requestId: rid(), eventId: far, ticketId: "tkt-abcdef1234", reason: "Phone died" }, phoneCtx(staff))).toBe("PRECONDITION");
    // Inside the window the scan goes through (an unknown payload is simply invalid).
    expect((await call<{ result: string }>(commerce.scanTicket, { requestId: rid(), eventId: soon, payload: "not-a-ticket" }, phoneCtx(staff))).result).toBe("invalid");
  });

  test("the window edge", () => {
    const start = Timestamp.fromMillis(Date.now() + CHECKIN_OPENS_HOURS * H);
    expect(() => assertCheckInOpen(start, Date.now() - 60_000)).toThrow(DomainError);
    expect(() => assertCheckInOpen(start, Date.now() + 1_000)).not.toThrow();
  });
});

/* ====================================================== R9 fake reports */

describe("R9: safety reports can't be aimed at an organizer", () => {
  const report = (uid: string, eventId: string) =>
    call<{ id: string }>(support.submitSupportRequest, {
      requestId: rid(), kind: "report", topic: "safety", message: "The host made people unsafe here.", context: { type: "event", id: eventId },
    }, phoneCtx(uid));
  const priority = async (id: string) => (await db().doc(`supportRequests/${id}`).get()).data()?.priority;
  const severity = async (id: string) => (await db().doc(`riskAlerts/support_${id}`).get()).data()?.severity;

  test("ATTACK: a report about an event the reporter never booked is taken but not escalated", async () => {
    const uid = uniq("rep");
    const { eventId } = await world();
    const r = await report(uid, eventId);
    expect(await priority(r.id)).toBe("normal");
    expect(await severity(r.id)).toBe("medium");
  });

  test(`ATTACK: one account escalates at most ${SAFETY_ESCALATIONS_PER_DAY} safety reports a day`, async () => {
    const uid = await newCustomer();
    const { eventId } = await world();
    await reserve(uid, eventId);
    const out: string[] = [];
    for (let i = 0; i < SAFETY_ESCALATIONS_PER_DAY + 1; i++) out.push(String(await priority((await report(uid, eventId)).id)));
    expect(out).toEqual([...Array(SAFETY_ESCALATIONS_PER_DAY).fill("high"), "normal"]);
  });
});

/* ===================================================== R13 share page */

describe("R13: share page", () => {
  test("ATTACK: the page's own address never comes from the request; custom domain only from config", () => {
    expect(siteOrigin({ GCLOUD_PROJECT: "chozo-app" })).toBe("https://chozo-app.web.app");
    expect(siteOrigin({ GCLOUD_PROJECT: "chozo-app", PUBLIC_SITE_ORIGIN: "https://chozo.in" })).toBe("https://chozo.in");
    expect(siteOrigin({ GCLOUD_PROJECT: "chozo-app", PUBLIC_SITE_ORIGIN: "https://evil.example/\"><script>" })).toBe("https://chozo-app.web.app");
  });

  test("ATTACK: one address walking made-up ids is throttled", () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 200)}`;
    const t = Date.now();
    let allowed = 0;
    for (let i = 0; i < SHARE_PAGE_IP_LIMIT.limit + 20; i++) if (shareRequestAllowed(ip, t)) allowed++;
    expect(allowed).toBe(SHARE_PAGE_IP_LIMIT.limit);
    expect(shareRequestAllowed(ip, t + SHARE_PAGE_IP_LIMIT.windowMs)).toBe(true);
    expect(shareRequestAllowed("198.51.100.7", t)).toBe(true);
  });
});
