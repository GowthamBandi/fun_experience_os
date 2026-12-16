/**
 * Admin accounts (A2–A6): a disabled or demoted operator loses access at once,
 * one person can't create a second admin and approve their own decisions with
 * it, high-impact switches need a second admin, admin actions are rate
 * limited, and KYC files open only through an audited, short view grant.
 * Each "ATTACK" test shows the attack and that it is now refused.
 */

import { getAuth } from "firebase-admin/auth";
import { adminCtx, call, callCode, db, uniq, Timestamp } from "./e2e-helpers";
import { setOperatorAccess } from "../src/auth/operatorAccess";
import { decideAdminRequest } from "../src/platform/adminRequestDecide";
import { setAppConfig, APP_CONFIG_DOC } from "../src/platform/appConfig";
import { adminCancelEvent } from "../src/catalog/events";
import { openKycDocument } from "../src/identity";
import { revealPayoutAccount } from "../src/commerce";
import { setKycTokenStripForTests, kycViewGrantId } from "../src/identity/kycDocuments";
import { ADMIN_ACTION_LIMIT, ADMIN_ROLES, SECOND_APPROVER_WAIT_DAYS } from "../src/platform/auth";
import { ADMIN_DAILY_CAPS } from "../src/commerce/functions";
import { app } from "../src/platform/firestore";

jest.setTimeout(180_000);

const REASON = "Agreed on the ops call this morning";
const DAY = 24 * 60 * 60 * 1000;

/** A console operator with an Auth login and an operator record. [daysAgo] = how long they've been an admin. */
async function makeOperator(roleId: string, daysAgo: number | null = null) {
  const uid = uniq(`op-${roleId}`).replace(/[^A-Za-z0-9_-]/g, "-");
  const email = `${uid}@ops.test`;
  await getAuth(app()).createUser({ uid, email, emailVerified: true, password: "Operator#2026" });
  await getAuth(app()).setCustomUserClaims(uid, { roleId, disabled: false });
  await db().collection("users").doc(uid).set({
    uid, email, roleId, scope: "platform", status: "active",
    ...(daysAgo === null ? {} : { privilegedSince: Timestamp.fromMillis(Date.now() - daysAgo * DAY) }),
  });
  return uid;
}

/** Someone with a login and no console access yet. */
async function makeNewcomer() {
  const uid = uniq("newcomer").replace(/[^A-Za-z0-9_-]/g, "-");
  await getAuth(app()).createUser({ uid, email: `${uid}@ops.test`, emailVerified: true, password: "Operator#2026" });
  return uid;
}

/** Only these operators hold an active admin role (other test files leave operator records behind). */
async function onlyAdmins(...keep: string[]) {
  const snap = await db().collection("users").where("roleId", "in", [...ADMIN_ROLES]).get();
  await Promise.all(snap.docs.filter((d) => !keep.includes(d.id)).map((d) => d.ref.update({ status: "disabled" })));
}

const access = (uid: string, roleId: string, status = "active") => ({ uid, roleId, status, reason: REASON });
const decide = (requestId: string, decision: string) => ({ requestId, decision, reason: "Checked with the team" });

/* ======================================================= A2 / A3 */

describe("A2/A3: disabling or demoting an operator takes effect at once", () => {
  test("ATTACK: a disabled operator can't sign in again, and their old token is refused", async () => {
    const owner = await makeOperator("platform-owner");
    const target = await makeOperator("super-admin");
    await onlyAdmins(owner, target);
    // Before: the target works.
    expect(await callCode(decideAdminRequest, decide("missing-request", "reject"), adminCtx(target))).toBe("NOT_FOUND");

    await call(setOperatorAccess, access(target, "super-admin", "disabled"), adminCtx(owner, "platform-owner"));
    const user = await getAuth(app()).getUser(target);
    expect(user.disabled).toBe(true); // the login itself is off: no fresh token, no Storage access
    // A token issued before the change still says active super-admin.
    expect(await callCode(decideAdminRequest, decide("missing-request", "reject"), adminCtx(target))).toBe("NOT_PERMITTED");
  });

  test("re-activating turns the login back on", async () => {
    const owner = await makeOperator("platform-owner");
    const target = await makeOperator("super-admin");
    await onlyAdmins(owner, target);
    await call(setOperatorAccess, access(target, "super-admin", "suspended"), adminCtx(owner, "platform-owner"));
    expect((await getAuth(app()).getUser(target)).disabled).toBe(true);
    await call(setOperatorAccess, access(target, "super-admin", "active"), adminCtx(owner, "platform-owner"));
    expect((await getAuth(app()).getUser(target)).disabled).toBe(false);
  });

  test("ATTACK: a demoted operator's old token no longer works, and every change signs them out", async () => {
    const owner = await makeOperator("platform-owner");
    const target = await makeOperator("super-admin");
    await onlyAdmins(owner, target);
    const before = (await getAuth(app()).getUser(target)).tokensValidAfterTime;
    await new Promise((r) => setTimeout(r, 1100)); // tokensValidAfterTime has 1-second resolution
    await call(setOperatorAccess, access(target, "auditor"), adminCtx(owner, "platform-owner"));
    expect(await callCode(decideAdminRequest, decide("missing-request", "reject"), adminCtx(target, "super-admin"))).toBe("NOT_PERMITTED");
    expect((await getAuth(app()).getUser(target)).tokensValidAfterTime).not.toBe(before);
  });
});

/* ============================================================ A4 */

describe("A4: one owner can't defeat two-person approval", () => {
  test("the last active Platform Owner can't demote or remove themselves", async () => {
    const owner = await makeOperator("platform-owner");
    await onlyAdmins(owner);
    expect(await callCode(setOperatorAccess, access(owner, "super-admin"), adminCtx(owner, "platform-owner"))).toBe("PRECONDITION");
    expect((await db().doc(`users/${owner}`).get()).data()).toMatchObject({ roleId: "platform-owner", status: "active" });
  });

  test("ATTACK: an owner's new admin account waits for a second admin's approval", async () => {
    const owner = await makeOperator("platform-owner");
    const colleague = await makeOperator("super-admin"); // established admin
    const sock = await makeNewcomer(); // the owner's second account
    await onlyAdmins(owner, colleague);

    const r = await call(setOperatorAccess, access(sock, "super-admin"), adminCtx(owner, "platform-owner"));
    expect(r).toMatchObject({ pendingApproval: true });
    expect((await getAuth(app()).getUser(sock)).customClaims?.roleId).toBeUndefined();
    expect((await db().doc(`users/${sock}`).get()).exists).toBe(false);

    // The proposer can't approve it; the account it's about can't either.
    expect(await callCode(decideAdminRequest, decide(r.requestId, "approve"), adminCtx(owner, "platform-owner"))).toBe("NOT_PERMITTED");
    expect(await callCode(decideAdminRequest, decide(r.requestId, "approve"), adminCtx(sock, "super-admin"))).toBe("NOT_PERMITTED");

    const ok = await call(decideAdminRequest, decide(r.requestId, "approve"), adminCtx(colleague));
    expect(ok).toMatchObject({ status: "approved" });
    expect((await getAuth(app()).getUser(sock)).customClaims?.roleId).toBe("super-admin");
    const rec = (await db().doc(`users/${sock}`).get()).data()!;
    expect(rec).toMatchObject({ roleId: "super-admin", status: "active" });
    expect(rec.privilegedSince).toBeInstanceOf(Timestamp);
    const alerts = await db().collection("riskAlerts").where("kind", "==", "operator-access-granted").where("detail.uid", "==", sock).get();
    expect(alerts.size).toBe(1);
    expect(alerts.docs[0]!.data()).toMatchObject({ severity: "high", detail: { by: owner, approvedBy: colleague } });
    const audit = await db().collection("auditEvents").where("resourceId", "==", sock).where("action", "==", "access.operator-updated").get();
    expect(audit.docs[0]!.data()).toMatchObject({ actorUid: colleague, proposedBy: owner, adminRequestId: r.requestId });

    // A request is decided once.
    expect(await callCode(decideAdminRequest, decide(r.requestId, "approve"), adminCtx(colleague))).toBe("CONFLICT");
  });

  test(`ATTACK: an admin made in the last ${SECOND_APPROVER_WAIT_DAYS} days can't be the second admin`, async () => {
    const owner = await makeOperator("platform-owner");
    const colleague = await makeOperator("super-admin");
    const sock = await makeOperator("super-admin", 1); // granted yesterday
    await onlyAdmins(owner, colleague, sock);
    await db().doc(APP_CONFIG_DOC).set({ minBuild: 1, maintenance: false, maintenanceMessage: null });

    const r = await call(setAppConfig, { minBuild: 1, maintenance: true, maintenanceMessage: "Back in ten minutes", reason: REASON }, adminCtx(owner, "platform-owner"));
    expect(r).toMatchObject({ pendingApproval: true });
    expect(await callCode(decideAdminRequest, decide(r.requestId, "approve"), adminCtx(sock))).toBe("NOT_PERMITTED");
    expect((await db().doc(APP_CONFIG_DOC).get()).data()!.maintenance).toBe(false);

    // After the wait the same person may approve.
    await db().doc(`users/${sock}`).update({ privilegedSince: Timestamp.fromMillis(Date.now() - (SECOND_APPROVER_WAIT_DAYS + 1) * DAY) });
    expect((await call(decideAdminRequest, decide(r.requestId, "approve"), adminCtx(sock))).status).toBe("approved");
  });

  test("on a brand-new platform (no other admin) the owner's grant applies at once", async () => {
    const owner = await makeOperator("platform-owner");
    const first = await makeNewcomer();
    await onlyAdmins(owner);
    const r = await call(setOperatorAccess, access(first, "super-admin"), adminCtx(owner, "platform-owner"));
    expect(r).toMatchObject({ uid: first, roleId: "super-admin", status: "active" });
    expect((await getAuth(app()).getUser(first)).customClaims?.roleId).toBe("super-admin");
  });

  test("the proposer can withdraw; others can't withdraw it for them", async () => {
    const owner = await makeOperator("platform-owner");
    const colleague = await makeOperator("super-admin");
    await onlyAdmins(owner, colleague);
    const r = await call(setOperatorAccess, access(await makeNewcomer(), "super-admin"), adminCtx(owner, "platform-owner"));
    expect(await callCode(decideAdminRequest, decide(r.requestId, "withdraw"), adminCtx(colleague))).toBe("NOT_PERMITTED");
    expect((await call(decideAdminRequest, decide(r.requestId, "withdraw"), adminCtx(owner, "platform-owner"))).status).toBe("withdrawn");
  });
});

/* ============================================================ A5 */

describe("A5: high-impact admin actions", () => {
  test("ATTACK: one admin can't switch maintenance on or raise the minimum build alone; switching off is instant", async () => {
    const owner = await makeOperator("platform-owner");
    const colleague = await makeOperator("super-admin");
    await onlyAdmins(owner, colleague);
    await db().doc(APP_CONFIG_DOC).set({ minBuild: 5, maintenance: false, maintenanceMessage: null });

    const raise = await call(setAppConfig, { minBuild: 99, maintenance: false, reason: REASON }, adminCtx(colleague));
    expect(raise).toMatchObject({ pendingApproval: true });
    expect((await db().doc(APP_CONFIG_DOC).get()).data()!.minBuild).toBe(5);
    await call(decideAdminRequest, decide(raise.requestId, "approve"), adminCtx(owner, "platform-owner"));
    expect((await db().doc(APP_CONFIG_DOC).get()).data()).toMatchObject({ minBuild: 99, updatedBy: owner });

    // Lowering (or switching maintenance off) never waits.
    const lower = await call(setAppConfig, { minBuild: 3, maintenance: false, reason: REASON }, adminCtx(colleague));
    expect(lower).toMatchObject({ minBuild: 3, maintenance: false });
  });

  test("ATTACK: cancelling an event with paid bookings needs a second admin; without paid bookings it's instant", async () => {
    const owner = await makeOperator("platform-owner");
    const colleague = await makeOperator("super-admin");
    await onlyAdmins(owner, colleague);
    const paidEvent = uniq("evt-paid");
    const freeEvent = uniq("evt-free");
    for (const id of [paidEvent, freeEvent]) {
      await db().doc(`events/${id}`).set({ id, orgId: "org-a5", title: "Box cricket night", status: "published", version: 1, governanceCaseId: null });
    }
    await db().collection("bookings").doc(uniq("bk")).set({ eventId: paidEvent, status: "confirmed", amountMinor: 69_900 });
    await db().collection("bookings").doc(uniq("bk")).set({ eventId: freeEvent, status: "confirmed", amountMinor: 0 });

    const reason = "Venue safety certificate revoked";
    const pending = await call(adminCancelEvent, { requestId: uniq("rq").replace(/-/g, "_"), eventId: paidEvent, reason }, adminCtx(colleague));
    expect(pending).toMatchObject({ pendingApproval: true });
    expect((await db().doc(`events/${paidEvent}`).get()).data()!.status).toBe("published");
    await call(decideAdminRequest, decide(pending.requestId, "approve"), adminCtx(owner, "platform-owner"));
    expect((await db().doc(`events/${paidEvent}`).get()).data()).toMatchObject({ status: "cancelled", cancelledBy: owner, cancelledByRole: "admin" });

    const free = await call(adminCancelEvent, { requestId: uniq("rq").replace(/-/g, "_"), eventId: freeEvent, reason }, adminCtx(colleague));
    expect(free.status).toBe("cancelled");
  });

  test("a resent cancel returns the same pending request", async () => {
    const colleague = await makeOperator("super-admin");
    const owner = await makeOperator("platform-owner");
    await onlyAdmins(owner, colleague);
    const id = uniq("evt-twice");
    await db().doc(`events/${id}`).set({ id, orgId: "org-a5", title: "Trek", status: "published", version: 1, governanceCaseId: null });
    await db().collection("bookings").doc(uniq("bk")).set({ eventId: id, status: "confirmed", amountMinor: 50_000 });
    const body = { requestId: uniq("rq").replace(/-/g, "_"), eventId: id, reason: "Landslide on the trail" };
    const a = await call(adminCancelEvent, body, adminCtx(colleague));
    const b = await call(adminCancelEvent, body, adminCtx(colleague));
    expect(b.requestId).toBe(a.requestId);
  });

  test("every admin action counts against the operator's rate limit", async () => {
    const op = await makeOperator("super-admin");
    await db().collection("rateLimits").doc(`admin_${op}`).set({
      windowStart: Timestamp.now(), count: ADMIN_ACTION_LIMIT.limit, updatedAt: Timestamp.now(),
    });
    expect(await callCode(decideAdminRequest, decide("missing-request", "reject"), adminCtx(op))).toBe("RATE_LIMITED");
  });

  test("bank-detail reveals have a daily cap per admin", async () => {
    const op = await makeOperator("platform-owner");
    await db().collection("rateLimits").doc(`admin-payoutReveal_${op}`).set({
      windowStart: Timestamp.now(), count: ADMIN_DAILY_CAPS.payoutReveal.limit, updatedAt: Timestamp.now(),
    });
    expect(await callCode(revealPayoutAccount, { orgId: "org-a5", reason: "Checking the IFSC" }, adminCtx(op, "platform-owner"))).toBe("RATE_LIMITED");
  });
});

/* ============================================================ A6 */

describe("A6: KYC files open only through an audited, short grant", () => {
  const stripped: string[] = [];
  beforeAll(() => setKycTokenStripForTests(async (p) => void stripped.push(p)));
  afterAll(() => setKycTokenStripForTests(null));

  test("opening a document audits the view, removes its permanent link and grants 5 minutes", async () => {
    const op = await makeOperator("super-admin");
    const owner = uniq("applicant").replace(/[^A-Za-z0-9_-]/g, "-");
    const path = `kyc/${owner}/pan-abcdef12.pdf`;
    await db().doc(`kycDocuments/${owner}`).set({ uid: owner, documents: { pan: { path, contentType: "application/pdf", size: 10 } } });

    const r = await call(openKycDocument, { path, context: "Reviewing organizer application" }, adminCtx(op));
    expect(r.path).toBe(path);
    expect(stripped).toContain(path);
    const g = (await db().doc(`kycViewGrants/${kycViewGrantId(op, path)}`).get()).data()!;
    const left = g.expiresAt.toMillis() - Date.now();
    expect(left).toBeGreaterThan(4 * 60_000);
    expect(left).toBeLessThanOrEqual(5 * 60_000);
    const audit = await db().collection("auditEvents").where("actorUid", "==", op).where("action", "==", "organizer.kyc-document-viewed").get();
    expect(audit.docs[0]!.data()).toMatchObject({ resourceId: owner, reason: "Reviewing organizer application", after: { path } });
  });

  test("only files on someone's KYC record, only admins", async () => {
    const op = await makeOperator("super-admin");
    expect(await callCode(openKycDocument, { path: "kyc/nobody/id-123456.pdf", context: "Reviewing" }, adminCtx(op))).toBe("NOT_FOUND");
    expect(await callCode(openKycDocument, { path: "orgMedia/x/y.png", context: "Reviewing" }, adminCtx(op))).toBe("INVALID_INPUT");
    const customer = { auth: { uid: "cust-kyc", token: { phone_number: "+919800000001" } }, rawRequest: {} };
    expect(await callCode(openKycDocument, { path: "kyc/nobody/id-123456.pdf", context: "Reviewing" }, customer)).toBe("NOT_PERMITTED");
  });
});
