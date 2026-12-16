const deletedAuthUsers: string[] = [];
jest.mock("firebase-admin/auth", () => ({
  getAuth: () => ({
    deleteUser: async (uid: string) => {
      deletedAuthUsers.push(uid);
    },
  }),
}));

import { Timestamp } from "firebase-admin/firestore";
import { deleteMyAccount } from "../src/identity/deletion";
import { KYC_FORMER_HOST_YEARS, setAccountStorageDeleterForTests } from "../src/identity/accountScrub";
import { publicReviewId } from "../src/catalog/reviews";
import { DomainError } from "../src/platform/errors";
import { phoneActor, seedOrg, seedUser, useEmulator } from "./identity-fixtures";

const h = useEmulator("identity-deletion");
/** Storage prefixes deletion asked to remove (no Storage emulator in this suite). */
const deletedPrefixes: string[] = [];
beforeAll(() => setAccountStorageDeleterForTests(async (prefix) => {
  deletedPrefixes.push(prefix);
  return 1;
}));
afterAll(() => setAccountStorageDeleterForTests(null));
const future = () => Timestamp.fromMillis(Date.now() + 3 * 24 * 60 * 60 * 1000);
const past = () => Timestamp.fromMillis(Date.now() - 3 * 24 * 60 * 60 * 1000);

async function refusal(uid: string): Promise<string> {
  try {
    await deleteMyAccount(phoneActor(uid, "+919800000001"));
  } catch (e) {
    expect(e).toBeInstanceOf(DomainError);
    return (e as DomainError).message;
  }
  throw new Error("expected a refusal");
}

beforeEach(async () => {
  deletedAuthUsers.length = 0;
  deletedPrefixes.length = 0;
  for (const c of ["bookings", "tripBookings", "legalHolds", "reviews", "publicReviews", "supportRequests", "eventWaitlist", "tripWaitlist", "tripTravellers", "kycDocuments", "kycRetention"]) {
    const docs = await h.firestore().collection(c).get();
    await Promise.all(docs.docs.map((d) => d.ref.delete()));
  }
});

test("deletes the identity documents, the inbox and the sign-in, and keeps bookings", async () => {
  const fs = h.firestore();
  await seedUser(fs, "del-u1", "+919800000001");
  await fs.doc("customerSafety/del-u1").set({ birthDate: "1995-01-01", gender: "female" });
  await fs.doc("userNotifications/n1").set({ recipientUid: "del-u1", title: "t" });
  await fs.doc("userNotifications/n2").set({ recipientUid: "someone-else", title: "t" });
  await fs.doc("reviews/r1").set({ authorUid: "del-u1", authorName: "Test Person", rating: 5 });
  await fs.doc("events/ev-past").set({ startsAt: past() });
  await fs.doc("bookings/b-past").set({ customerUid: "del-u1", eventId: "ev-past", status: "confirmed" });

  await deleteMyAccount(phoneActor("del-u1", "+919800000001"));

  for (const path of ["users/del-u1", "publicProfiles/del-u1", "customerSafety/del-u1", "userNotifications/n1"]) {
    expect((await fs.doc(path).get()).exists).toBe(false);
  }
  expect((await fs.doc("userNotifications/n2").get()).exists).toBe(true);
  expect((await fs.doc("bookings/b-past").get()).exists).toBe(true);
  expect(deletedAuthUsers).toEqual(["del-u1"]);
  expect((await fs.doc("reviews/r1").get()).data()).toMatchObject({ authorUid: null, authorName: "Chozo member", rating: 5 });
  const audit = await fs.collection("auditEvents").where("action", "==", "account.deleted").get();
  expect(audit.docs.map((d) => d.data().resourceId)).toEqual(["del-u1"]);
});

test("an upcoming event booking blocks deletion", async () => {
  const fs = h.firestore();
  await seedUser(fs, "del-u2", "+919800000001");
  await fs.doc("events/ev-next").set({ startsAt: future() });
  await fs.doc("bookings/b-next").set({ customerUid: "del-u2", eventId: "ev-next", status: "confirmed" });
  expect(await refusal("del-u2")).toMatch(/upcoming booking/);
  expect((await fs.doc("users/del-u2").get()).exists).toBe(true);
  expect(deletedAuthUsers).toEqual([]);
});

test("a cancelled booking does not block deletion", async () => {
  const fs = h.firestore();
  await seedUser(fs, "del-u3", "+919800000001");
  await fs.doc("events/ev-next").set({ startsAt: future() });
  await fs.doc("bookings/b-cxl").set({ customerUid: "del-u3", eventId: "ev-next", status: "cancelled" });
  await deleteMyAccount(phoneActor("del-u3", "+919800000001"));
  expect(deletedAuthUsers).toEqual(["del-u3"]);
});

test("an upcoming trip blocks deletion", async () => {
  const fs = h.firestore();
  await seedUser(fs, "del-u4", "+919800000001");
  await fs.doc("tripBookings/t1").set({ customerUid: "del-u4", status: "confirmed", departureStart: future() });
  expect(await refusal("del-u4")).toMatch(/upcoming trip/);
});

test("an active host or staff role blocks deletion", async () => {
  const fs = h.firestore();
  await seedUser(fs, "del-u5", "+919800000001");
  await seedOrg(fs, "org-del", "del-u5");
  expect(await refusal("del-u5")).toMatch(/host or work/);
});

test("a legal hold blocks deletion", async () => {
  const fs = h.firestore();
  await seedUser(fs, "del-u6", "+919800000001");
  await fs.doc("legalHolds/user_del-u6").set({ subjectType: "user", subjectId: "del-u6", status: "active", reason: "x" });
  expect(await refusal("del-u6")).toMatch(/can't be deleted/);
  expect(deletedAuthUsers).toEqual([]);
});

describe("what deletion also clears", () => {
  test("ATTACK: nothing personal is left behind for an applicant who never hosted", async () => {
    const fs = h.firestore();
    const uid = "del-scrub1";
    const phone = "+919800000071";
    await seedUser(fs, uid, phone);
    // Avatar, KYC and an application still under review, with its open case.
    await fs.doc(`kycDocuments/${uid}`).set({ documents: { id: { path: `kyc/${uid}/id-abcdef.pdf` } } });
    await fs.doc(`organizerApplications/${uid}`).set({ status: "submitted", phone });
    await fs.doc(`governanceCases/organizer-kyc_${uid}`).set({ kind: "organizer-kyc", status: "pending", version: 0 });
    // A staff invite to the phone, support threads, waitlists.
    await fs.doc("staffInvites/inv-scrub1").set({ orgId: "org-x", phone, status: "expired" });
    await fs.doc("supportRequests/sr-1").set({ uid, topic: "booking", messages: [{ from: "customer", body: "Where is my refund?" }] });
    await fs.doc("supportRequests/sr-2").set({ uid, topic: "harassment", messages: [{ from: "customer", body: "Report" }] });
    await fs.doc(`eventWaitlist/ev1__${uid}`).set({ eventId: "ev1", uid });
    await fs.doc(`tripWaitlist/dep1__${uid}`).set({ departureId: "dep1", uid });
    // A past trip: the booking stays (payment record), the travellers' details go.
    await fs.doc("tripBookings/tb-1").set({
      customerUid: uid, status: "completed", departureStart: past(),
      people: [{ name: "Asha Rao", age: 27, gender: "woman" }, { name: "Ravi Rao", age: 30, gender: "man" }],
      emergencyName: "Amma", emergencyPhone: "+91 98450 00000", paid: 4000,
    });
    await fs.doc(`tripTravellers/dep1__${uid}`).set({ departureId: "dep1", uid, bookings: 1 });
    // A review and its public copy.
    await fs.doc(`reviews/ev1__${uid}`).set({ authorUid: uid, authorName: "Asha", rating: 5 });
    await fs.doc(`publicReviews/${publicReviewId(`ev1__${uid}`)}`).set({ authorName: "Asha", rating: 5 });

    await deleteMyAccount(phoneActor(uid, phone));

    expect(deletedPrefixes.sort()).toEqual([`avatars/${uid}/`, `kyc/${uid}/`]);
    for (const path of [`kycDocuments/${uid}`, "staffInvites/inv-scrub1", "supportRequests/sr-1", `eventWaitlist/ev1__${uid}`, `tripWaitlist/dep1__${uid}`, `tripTravellers/dep1__${uid}`]) {
      expect({ path, exists: (await fs.doc(path).get()).exists }).toEqual({ path, exists: false });
    }
    // The safety report stays for an investigation, unlinked from the account.
    expect((await fs.doc("supportRequests/sr-2").get()).data()).toMatchObject({ uid: null, accountDeleted: true });
    expect((await fs.doc(`governanceCases/organizer-kyc_${uid}`).get()).data()!.status).toBe("cancelled");
    const tb = (await fs.doc("tripBookings/tb-1").get()).data()!;
    expect(tb).toMatchObject({ paid: 4000, people: [{ name: "Traveller 1" }, { name: "Traveller 2" }] });
    expect(tb).not.toHaveProperty("emergencyName");
    expect(tb).not.toHaveProperty("emergencyPhone");
    expect(JSON.stringify(tb)).not.toMatch(/Asha|Ravi|Amma|98450/);
    expect((await fs.doc(`publicReviews/${publicReviewId(`ev1__${uid}`)}`).get()).data()!.authorName).toBe("Chozo member");
    expect((await fs.collection("kycRetention").get()).size).toBe(0);
  });

  test("a former host's KYC files are kept for the retention period, then deleted by the retention job", async () => {
    const fs = h.firestore();
    const uid = "del-host1";
    const phone = "+919800000072";
    await seedUser(fs, uid, phone);
    await fs.doc(`organizerApplications/${uid}`).set({ status: "approved", phone });
    await fs.doc(`memberships/org-gone__${uid}`).set({ orgId: "org-gone", uid, role: "owner", status: "revoked" });
    await fs.doc(`kycDocuments/${uid}`).set({ documents: { id: { path: `kyc/${uid}/id-abcdef.pdf` } } });

    await deleteMyAccount(phoneActor(uid, phone));

    expect(deletedPrefixes).toEqual([`avatars/${uid}/`]);
    expect((await fs.doc(`kycDocuments/${uid}`).get()).data()!.accountDeletedAt).toBeDefined();
    const kept = (await fs.doc(`kycRetention/${uid}`).get()).data()!;
    const years = (kept.deleteAfter.toMillis() - Date.now()) / (365.25 * 86_400_000);
    expect(years).toBeGreaterThan(KYC_FORMER_HOST_YEARS - 0.01);
    expect(years).toBeLessThan(KYC_FORMER_HOST_YEARS + 0.01);
  });
});
