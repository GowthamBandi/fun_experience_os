/**
 * Identity / organizer / staff access under firestore.rules (ADR-0003, ADR-0004).
 * Runs against the emulator given by FIRESTORE_EMULATOR_HOST. Documents use
 * per-test ids and the database is never cleared, so this file can run in
 * parallel with the storage rules suite.
 */
import { initializeTestEnvironment, assertFails, assertSucceeds, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { TOTP_SIGN_IN } from "./operator-token";
import { readFileSync } from "fs";
import { resolve } from "path";
import { collection, doc, getDoc, getDocs, query, serverTimestamp, setDoc, updateDoc, where } from "firebase/firestore";

const PROJECT_ID = "demo-experience-os";
const RULES_PATH = resolve(__dirname, "../firestore.rules");

function emulatorHost(variable: string): { host: string; port: number } {
  const value = process.env[variable];
  if (!value) throw new Error(`${variable} is not set: run under \`firebase emulators:exec\`.`);
  const i = value.lastIndexOf(":");
  return { host: value.slice(0, i), port: Number(value.slice(i + 1)) };
}

let env: RulesTestEnvironment;
let n = 0;
let ORG = "";
const ids = () => {
  n += 1;
  const s = `${Date.now().toString(36)}${n}`;
  return { org: `org-${s}`, owner: `owner-${s}`, mgr: `mgr-${s}`, scopedMgr: `smgr-${s}`, staff: `staff-${s}`, cust: `cust-${s}`, other: `other-${s}` };
};
let u = ids();

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync(RULES_PATH, "utf8"), ...emulatorHost("FIRESTORE_EMULATOR_HOST") },
  });
});
afterAll(async () => env.cleanup());

/** Exactly what Firebase phone auth issues: no custom claims at all. */
const phoneUser = (uid: string) => env.authenticatedContext(uid, { phone_number: "+919800000000" }).firestore();

async function seed(path: string, value: Record<string, unknown>) {
  await env.withSecurityRulesDisabled(async (ctx) => setDoc(doc(ctx.firestore(), path), value));
}

const member = (orgId: string, uid: string, permissions: string[], all = true, extra: Record<string, unknown> = {}) =>
  seed(`memberships/${orgId}__${uid}`, {
    orgId, uid, role: "staff", status: "active", permissions, eventScope: { all, eventIds: all ? [] : ["event-a"] }, version: 0, ...extra,
  });

beforeEach(async () => {
  u = ids();
  ORG = u.org;
  await seed(`organizers/${ORG}`, { name: "Sunrise Treks", status: "active", commissionBps: 1000, ownerUid: u.owner });
  await member(ORG, u.owner, [], true, { role: "owner" });
  await member(ORG, u.mgr, ["staff.manage", "events.view"]);
  await member(ORG, u.scopedMgr, ["staff.manage", "events.view"], false);
  await member(ORG, u.staff, ["events.view", "attendees.view", "tickets.scan"]);
  await seed(`staffInvites/inv-${ORG}`, { orgId: ORG, phone: "+919876543210", codeHash: "x".repeat(64), status: "pending" });
  await seed(`organizerActivations/${u.cust}`, { orgId: ORG, codeHash: "y".repeat(64), status: "issued" });
  await seed(`customerSafety/${u.other}`, { birthDate: "1990-01-01", gender: "woman" });
  await seed(`customerSafety/${u.cust}`, { birthDate: "1995-01-01", gender: "man" });
  await seed(`events/draft-${ORG}`, { orgId: ORG, status: "draft" });
  await seed(`bookings/bk-${ORG}`, { orgId: ORG, eventId: `draft-${ORG}`, customerUid: u.other, status: "confirmed" });
});

describe("a customer", () => {
  test("cannot read other people's memberships, invites, activations, safety data or private organizer docs", async () => {
    const db = phoneUser(u.cust);
    await assertFails(getDoc(doc(db, `memberships/${ORG}__${u.staff}`)));
    await assertFails(getDocs(query(collection(db, "memberships"), where("orgId", "==", ORG))));
    await assertFails(getDoc(doc(db, `staffInvites/inv-${ORG}`)));
    await assertFails(getDocs(query(collection(db, "staffInvites"), where("orgId", "==", ORG))));
    await assertFails(getDoc(doc(db, `organizerActivations/${u.cust}`))); // not even their own hash
    await assertFails(getDoc(doc(db, `customerSafety/${u.other}`)));
    await assertFails(getDoc(doc(db, `organizers/${ORG}`)));
    await assertFails(getDoc(doc(db, `events/draft-${ORG}`)));
    await assertFails(getDoc(doc(db, `bookings/bk-${ORG}`)));
  });

  test("can read their own safety data and their own memberships", async () => {
    await assertSucceeds(getDoc(doc(phoneUser(u.cust), `customerSafety/${u.cust}`)));
    const staffDb = phoneUser(u.staff);
    await assertSucceeds(getDoc(doc(staffDb, `memberships/${ORG}__${u.staff}`)));
    await assertSucceeds(getDocs(query(collection(staffDb, "memberships"), where("uid", "==", u.staff))));
  });

  test("cannot write identity documents directly", async () => {
    const db = phoneUser(u.cust);
    await assertFails(setDoc(doc(db, `memberships/${ORG}__${u.cust}`), { orgId: ORG, uid: u.cust, role: "owner", status: "active" }));
    await assertFails(setDoc(doc(db, `customerSafety/${u.cust}`), { birthDate: "2000-01-01" }));
    await assertFails(setDoc(doc(db, `organizerApplications/${u.cust}`), { status: "approved" }));
    await assertFails(setDoc(doc(db, `staffInvites/forged`), { orgId: ORG, phone: "+919800000000" }));
  });
});

describe("staff.manage", () => {
  test("with the all-events scope can read the org's memberships", async () => {
    const db = phoneUser(u.mgr);
    await assertSucceeds(getDoc(doc(db, `memberships/${ORG}__${u.staff}`)));
    await assertSucceeds(getDocs(query(collection(db, "memberships"), where("orgId", "==", ORG))));
    // …but never the invite docs (with their code hashes).
    await assertFails(getDoc(doc(db, `staffInvites/inv-${ORG}`)));
  });

  test("without it, or with only an event scope, memberships of others stay private", async () => {
    for (const uid of [u.staff, u.scopedMgr]) {
      const db = phoneUser(uid);
      await assertFails(getDoc(doc(db, `memberships/${ORG}__${u.mgr}`)));
      await assertFails(getDocs(query(collection(db, "memberships"), where("orgId", "==", ORG))));
    }
  });

  test("a manager of another org has no read on this org", async () => {
    await member("org-elsewhere", u.other, ["staff.manage", "events.view", "attendees.view"]);
    const db = phoneUser(u.other);
    await assertFails(getDoc(doc(db, `memberships/${ORG}__${u.staff}`)));
    await assertFails(getDoc(doc(db, `events/draft-${ORG}`)));
  });
});

test("ATTACK (privacy): staff read neither customers' bookings nor the organizer's legal record; the owner does", async () => {
  await assertFails(getDoc(doc(phoneUser(u.staff), `bookings/bk-${ORG}`)));
  await assertFails(getDoc(doc(phoneUser(u.staff), `organizers/${ORG}`)));
  await assertFails(getDoc(doc(phoneUser(u.mgr), `organizers/${ORG}`)));
  await assertSucceeds(getDoc(doc(phoneUser(u.owner), `organizers/${ORG}`)));
});

test("revocation removes read access on org events immediately", async () => {
  const db = phoneUser(u.staff);
  await assertSucceeds(getDoc(doc(db, `events/draft-${ORG}`)));
  await env.withSecurityRulesDisabled(async (ctx) =>
    updateDoc(doc(ctx.firestore(), `memberships/${ORG}__${u.staff}`), { status: "revoked" })
  );
  // Same signed-in session, no token refresh.
  await assertFails(getDoc(doc(db, `events/draft-${ORG}`)));
});

describe("publicProfiles", () => {
  const write = (uid: string, data: Record<string, unknown>, as = uid) =>
    setDoc(doc(phoneUser(as), `publicProfiles/${uid}`), { updatedAt: serverTimestamp(), ...data });

  test("the owner may write the whitelisted, validated fields", async () => {
    await assertSucceeds(write(u.cust, { displayName: "Asha", bio: "Trail runner", avatarSeed: "seed-1" }));
    await assertSucceeds(getDoc(doc(phoneUser(u.other), `publicProfiles/${u.cust}`)));
  });

  test("bad keys, bad lengths, forged timestamps and other people's profiles are rejected", async () => {
    await assertFails(write(u.cust, { displayName: "Asha", phone: "+919800000000" }));
    await assertFails(write(u.cust, { displayName: "Asha", birthDate: "1990-01-01" }));
    await assertFails(write(u.cust, { displayName: "Asha", verified: true }));
    await assertFails(write(u.cust, { displayName: "A" }));
    await assertFails(write(u.cust, { displayName: "x".repeat(31) }));
    await assertFails(write(u.cust, { displayName: 42 }));
    await assertFails(write(u.cust, { displayName: "Asha", bio: "b".repeat(161) }));
    await assertFails(setDoc(doc(phoneUser(u.cust), `publicProfiles/${u.cust}`), { displayName: "Asha", updatedAt: new Date(0) }));
    await assertFails(write(u.other, { displayName: "Hijack" }, u.cust));
    for (const displayName of ["Ravi 98765 43210", "win at spam.com", "go www.x", "pay ravi@ybl", "t.me/ravi"]) {
      await assertFails(write(u.cust, { displayName }));
    }
    await assertFails(write(u.cust, { displayName: "Asha", bio: "WhatsApp 9876543210" }));
    await assertSucceeds(write(u.cust, { displayName: "Dr. Asha K", bio: "St. Mary's, 2 kids, 10.30 am runs" }));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), `publicProfiles/${u.cust}`)));
  });

  test("ATTACK (privacy): profiles open one at a time, never as a list; names can't pass for Chozo", async () => {
    await assertSucceeds(write(u.cust, { displayName: "Asha" }));
    await assertFails(getDocs(collection(phoneUser(u.other), "publicProfiles")));
    for (const displayName of ["Chozo Support", "chozoteam", "Pulse", "Admin", "Official Ravi", "ravi_support"]) {
      await assertFails(write(u.cust, { displayName }));
    }
    await assertSucceeds(write(u.cust, { displayName: "Steam Ravi" }));
  });
});

describe("userNotifications", () => {
  beforeEach(async () => {
    await seed(`userNotifications/n-${ORG}`, { recipientUid: u.cust, kind: "staff-activated", title: "Hi", body: "Hello", read: false });
  });

  test("the recipient may only flip the read flag", async () => {
    const db = phoneUser(u.cust);
    await assertSucceeds(getDoc(doc(db, `userNotifications/n-${ORG}`)));
    await assertSucceeds(updateDoc(doc(db, `userNotifications/n-${ORG}`), { read: true }));
    await assertFails(updateDoc(doc(db, `userNotifications/n-${ORG}`), { title: "Forged" }));
    await assertFails(updateDoc(doc(db, `userNotifications/n-${ORG}`), { read: "yes" }));
    await assertFails(updateDoc(doc(db, `userNotifications/n-${ORG}`), { read: false, recipientUid: u.other }));
    await assertFails(setDoc(doc(db, `userNotifications/new-${ORG}`), { recipientUid: u.cust, read: false }));
  });

  test("nobody else can read or update it", async () => {
    const db = phoneUser(u.other);
    await assertFails(getDoc(doc(db, `userNotifications/n-${ORG}`)));
    await assertFails(updateDoc(doc(db, `userNotifications/n-${ORG}`), { read: true }));
  });
});

test("a suspended account (disabled claim) loses even its own data", async () => {
  await seed(`customerSafety/${u.staff}`, { birthDate: "1995-01-01", gender: "man" });
  const db = env.authenticatedContext(u.staff, { phone_number: "+919800000000", disabled: true }).firestore();
  await assertFails(getDoc(doc(db, `customerSafety/${u.staff}`)));
  await assertFails(getDoc(doc(db, `memberships/${ORG}__${u.staff}`)));
  await assertFails(getDoc(doc(db, `events/draft-${ORG}`)));
});

describe("payout accounts and KYC documents (2026-11-14)", () => {
  const admin = () => env.authenticatedContext("admin-x", { email: "a@ops.test", email_verified: true, roleId: "super-admin" , firebase: TOTP_SIGN_IN }).firestore();

  test("payoutAccounts: the owner and admins read it; staff, managers and customers don't; nobody writes", async () => {
    await seed(`payoutAccounts/${ORG}`, { orgId: ORG, method: "bank", masked: "•••• 6789", status: "pending-verification", version: 0 });
    await assertSucceeds(getDoc(doc(phoneUser(u.owner), `payoutAccounts/${ORG}`)));
    await assertSucceeds(getDoc(doc(admin(), `payoutAccounts/${ORG}`)));
    for (const who of [u.mgr, u.staff, u.cust]) await assertFails(getDoc(doc(phoneUser(who), `payoutAccounts/${ORG}`)));
    await assertFails(setDoc(doc(phoneUser(u.owner), `payoutAccounts/${ORG}`), { status: "verified" }));
    await assertFails(getDocs(collection(phoneUser(u.owner), "payoutAccounts")));
  });

  test("payoutSecrets: no client path at all, admins and owners included", async () => {
    await seed(`payoutSecrets/${ORG}`, { orgId: ORG, iv: "x", tag: "y", data: "z" });
    await assertFails(getDoc(doc(phoneUser(u.owner), `payoutSecrets/${ORG}`)));
    await assertFails(getDoc(doc(admin(), `payoutSecrets/${ORG}`)));
    await assertFails(setDoc(doc(phoneUser(u.owner), `payoutSecrets/${ORG}`), { data: "z" }));
  });

  test("kycDocuments: the applicant and admins read it; nobody else; nobody writes", async () => {
    await seed(`kycDocuments/${u.cust}`, { uid: u.cust, documents: {} });
    await assertSucceeds(getDoc(doc(phoneUser(u.cust), `kycDocuments/${u.cust}`)));
    await assertSucceeds(getDoc(doc(admin(), `kycDocuments/${u.cust}`)));
    await assertFails(getDoc(doc(phoneUser(u.other), `kycDocuments/${u.cust}`)));
    await assertFails(setDoc(doc(phoneUser(u.cust), `kycDocuments/${u.cust}`), { documents: { id: { path: "x" } } }));
  });
});

describe("event-day, waitlist, support and agreements (2026-11-14)", () => {
  const admin = () => env.authenticatedContext("admin-x", { email: "a@ops.test", email_verified: true, roleId: "super-admin" , firebase: TOTP_SIGN_IN }).firestore();

  test("commercialAgreements: the owner reads their org's; other orgs and customers don't", async () => {
    await seed(`commercialAgreements/ca-${ORG}`, { orgId: ORG, status: "approved", commissionBps: 1000, payoutCadence: "weekly" });
    await assertSucceeds(getDoc(doc(phoneUser(u.owner), `commercialAgreements/ca-${ORG}`)));
    await assertSucceeds(getDocs(query(collection(phoneUser(u.owner), "commercialAgreements"), where("orgId", "==", ORG), where("status", "==", "approved"))));
    await assertFails(getDoc(doc(phoneUser(u.cust), `commercialAgreements/ca-${ORG}`)));
    await assertFails(getDoc(doc(phoneUser(u.staff), `commercialAgreements/ca-${ORG}`)));
    await assertFails(setDoc(doc(phoneUser(u.owner), `commercialAgreements/ca-${ORG}`), { commissionBps: 0 }));
  });

  test("supportRequests and eventWaitlist: only the owner of the entry (and admins for support)", async () => {
    await seed(`supportRequests/sr-${u.cust}`, { uid: u.cust, status: "open" });
    await assertSucceeds(getDoc(doc(phoneUser(u.cust), `supportRequests/sr-${u.cust}`)));
    await assertSucceeds(getDocs(query(collection(phoneUser(u.cust), "supportRequests"), where("uid", "==", u.cust))));
    await assertSucceeds(getDoc(doc(admin(), `supportRequests/sr-${u.cust}`)));
    await assertFails(getDoc(doc(phoneUser(u.other), `supportRequests/sr-${u.cust}`)));
    await assertFails(setDoc(doc(phoneUser(u.cust), `supportRequests/sr-${u.cust}`), { status: "resolved" }));
    await seed(`eventWaitlist/ev1__${u.cust}`, { uid: u.cust, eventId: "ev1" });
    await assertSucceeds(getDocs(query(collection(phoneUser(u.cust), "eventWaitlist"), where("uid", "==", u.cust))));
    await assertFails(getDoc(doc(phoneUser(u.other), `eventWaitlist/ev1__${u.cust}`)));
  });

  test("console reads: messages, broadcasts, follower and block counts are admin-only (messages also the organizer team)", async () => {
    await seed(`eventMessages/m1`, { orgId: ORG, eventId: "ev1", text: "Court 3" });
    await seed(`broadcasts/b1`, { audience: "all", title: "Hi" });
    await seed(`follows/${ORG}__${u.cust}`, { orgId: ORG, uid: u.cust });
    await seed(`userBlocks/${u.other}`, { uid: u.other, orgIds: [ORG] });
    await assertSucceeds(getDocs(query(collection(admin(), "eventMessages"), where("eventId", "==", "ev1"))));
    await assertSucceeds(getDoc(doc(phoneUser(u.owner), "eventMessages/m1")));
    await assertFails(getDoc(doc(phoneUser(u.cust), "eventMessages/m1")));
    await assertSucceeds(getDoc(doc(admin(), "broadcasts/b1")));
    await assertFails(getDoc(doc(phoneUser(u.owner), "broadcasts/b1")));
    await assertSucceeds(getDocs(query(collection(admin(), "follows"), where("orgId", "==", ORG))));
    await assertFails(getDocs(query(collection(phoneUser(u.owner), "follows"), where("orgId", "==", ORG))));
    await assertSucceeds(getDocs(query(collection(admin(), "userBlocks"), where("orgIds", "array-contains", ORG))));
    await assertFails(getDocs(query(collection(phoneUser(u.owner), "userBlocks"), where("orgIds", "array-contains", ORG))));
  });

  test("appConfig: anyone reads it (even signed out); nobody writes it", async () => {
    await seed("appConfig/mobile", { minBuild: 3, maintenance: false });
    await assertSucceeds(getDoc(doc(env.unauthenticatedContext().firestore(), "appConfig/mobile")));
    await assertFails(setDoc(doc(phoneUser(u.cust), "appConfig/mobile"), { minBuild: 0 }));
    await assertFails(setDoc(doc(admin(), "appConfig/mobile"), { minBuild: 0 }));
    // Service cities (setServiceCities) ride on the same rule.
    await seed("appConfig/cities", { cities: [{ key: "hyderabad", name: "Hyderabad", state: "Telangana", active: true }] });
    await assertSucceeds(getDoc(doc(env.unauthenticatedContext().firestore(), "appConfig/cities")));
    await assertFails(setDoc(doc(phoneUser(u.owner), "appConfig/cities"), { cities: [] }));
    await assertFails(setDoc(doc(admin(), "appConfig/cities"), { cities: [] }));
    await assertFails(getDocs(collection(env.unauthenticatedContext().firestore(), "appConfig")));
  });

  test("userBlocks: only the person reads their own list; nobody writes it", async () => {
    await seed(`userBlocks/${u.cust}`, { uid: u.cust, orgIds: [ORG] });
    await assertSucceeds(getDoc(doc(phoneUser(u.cust), `userBlocks/${u.cust}`)));
    await assertFails(getDoc(doc(phoneUser(u.other), `userBlocks/${u.cust}`)));
    await assertFails(getDoc(doc(phoneUser(u.owner), `userBlocks/${u.cust}`)));
    await assertFails(setDoc(doc(phoneUser(u.cust), `userBlocks/${u.cust}`), { orgIds: [] }));
  });

  test("eventDays: the event team reads it; customers don't; nobody writes", async () => {
    await seed(`eventDays/ev-${ORG}`, { orgId: ORG, eventId: `ev-${ORG}`, teams: {} });
    await assertSucceeds(getDoc(doc(phoneUser(u.owner), `eventDays/ev-${ORG}`)));
    await assertFails(getDoc(doc(phoneUser(u.cust), `eventDays/ev-${ORG}`)));
    await assertFails(setDoc(doc(phoneUser(u.owner), `eventDays/ev-${ORG}`), { teams: { x: 1 } }));
  });
});
