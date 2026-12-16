/**
 * What account deletion clears beyond the identity documents:
 * avatar files, KYC files (now, or after KYC_FORMER_HOST_YEARS for someone
 * who hosted), staff invites sent to the phone, support threads, waitlist
 * entries, an open organizer review case, the name on public review copies,
 * and trip traveller and emergency-contact details on past trip bookings
 * (the bookings themselves are payment records and stay).
 *
 * Safety and harassment reports are kept, unlinked from the account, so an
 * investigation can still run (privacy policy: open investigations).
 */
import { FieldValue, Timestamp, type DocumentReference } from "firebase-admin/firestore";
import { COLLECTIONS, db } from "../platform/firestore";
import { KYC_RETENTION, deleteStoragePrefix, type StorageDeleter } from "../platform/retention";
import { T } from "../trips/refs";
import { EVENT_WAITLIST } from "../commerce/eventWaitlist";
import { SUPPORT_COLLECTION } from "../support/requests";
import { publicReviewId } from "../catalog/reviews";
import { KYC_COLLECTION } from "./kycDocuments";
import { organizerCaseId } from "../governance/organizerOnboarding";
import { logError } from "../platform/log";

/** Former hosts' KYC files are kept this long after the account is deleted (payout and tax disputes). */
export const KYC_FORMER_HOST_YEARS = 5;

const SAFETY_TOPICS = new Set(["safety", "harassment"]);
const MEMBER_NAME = "Chozo member";

let storageDeleter: StorageDeleter = deleteStoragePrefix;
/** Tests: record Storage deletions instead of calling Storage. */
export function setAccountStorageDeleterForTests(d: StorageDeleter | null): void {
  storageDeleter = d ?? deleteStoragePrefix;
}

export interface ScrubSummary {
  avatarFiles: number;
  kyc: "deleted" | "kept-for-former-host" | "none" | "retry-queued";
  kycFiles: number;
  staffInvites: number;
  supportDeleted: number;
  supportUnlinked: number;
  waitlists: number;
  reviewCasesClosed: number;
  publicReviewsUnlinked: number;
  tripBookingsScrubbed: number;
  tripTravellers: number;
}

type Write = { ref: DocumentReference; op: "delete" } | { ref: DocumentReference; op: "update" | "set"; data: Record<string, unknown> };

/** Firestore side: returns the writes (committed with the identity deletions) and what to do with Storage. */
export async function planAccountScrub(uid: string, phone: string, reviewIds: string[], nowMs: number): Promise<{ writes: Write[]; formerHost: boolean; summary: ScrubSummary }> {
  const f = db();
  const [invites, support, waitE, waitT, tripBookings, travellers, application, memberships] = await Promise.all([
    phone ? f.collection(COLLECTIONS.staffInvites).where("phone", "==", phone).get() : Promise.resolve(null),
    f.collection(SUPPORT_COLLECTION).where("uid", "==", uid).get(),
    f.collection(EVENT_WAITLIST).where("uid", "==", uid).get(),
    f.collection(T.tripWaitlist).where("uid", "==", uid).get(),
    f.collection(T.tripBookings).where("customerUid", "==", uid).get(),
    f.collection(T.tripTravellers).where("uid", "==", uid).get(),
    f.collection(COLLECTIONS.organizerApplications).doc(uid).get(),
    f.collection(COLLECTIONS.memberships).where("uid", "==", uid).get(),
  ]);
  const writes: Write[] = [];
  const summary: ScrubSummary = {
    avatarFiles: 0, kyc: "none", kycFiles: 0, staffInvites: 0, supportDeleted: 0, supportUnlinked: 0, waitlists: 0,
    reviewCasesClosed: 0, publicReviewsUnlinked: 0, tripBookingsScrubbed: 0, tripTravellers: 0,
  };

  for (const d of invites?.docs ?? []) writes.push({ ref: d.ref, op: "delete" });
  summary.staffInvites = invites?.size ?? 0;

  for (const d of support.docs) {
    if (SAFETY_TOPICS.has(String(d.data().topic))) {
      writes.push({ ref: d.ref, op: "update", data: { uid: null, accountDeleted: true, updatedAt: Timestamp.fromMillis(nowMs) } });
      summary.supportUnlinked++;
    } else {
      writes.push({ ref: d.ref, op: "delete" });
      summary.supportDeleted++;
    }
  }

  for (const d of [...waitE.docs, ...waitT.docs]) writes.push({ ref: d.ref, op: "delete" });
  summary.waitlists = waitE.size + waitT.size;

  // Past trip bookings stay (payment records) without the travellers' details.
  for (const d of tripBookings.docs) {
    const b = d.data();
    const people = Array.isArray(b.people) ? (b.people as unknown[]) : [];
    if (people.length === 0 && !b.emergencyName && !b.emergencyPhone) continue;
    writes.push({
      ref: d.ref, op: "update",
      data: {
        people: people.map((_, i) => ({ name: `Traveller ${i + 1}` })),
        emergencyName: FieldValue.delete(),
        emergencyPhone: FieldValue.delete(),
        travellerDetailsRemovedAt: Timestamp.fromMillis(nowMs),
      },
    });
    summary.tripBookingsScrubbed++;
  }
  for (const d of travellers.docs) writes.push({ ref: d.ref, op: "delete" });
  summary.tripTravellers = travellers.size;

  // Review copies: the public one loses the name too (the private one is unlinked by the caller).
  for (const id of reviewIds) {
    for (const pid of [publicReviewId(id), id]) {
      const ref = f.collection("publicReviews").doc(pid);
      if ((await ref.get()).exists) {
        writes.push({ ref, op: "update", data: { authorName: MEMBER_NAME } });
        summary.publicReviewsUnlinked++;
      }
    }
  }

  // An organizer application still under review: its case closes with it.
  const caseRef = f.collection(COLLECTIONS.governanceCases).doc(organizerCaseId(uid));
  const kase = await caseRef.get();
  if (kase.exists && ["pending", "in-review", "information-requested"].includes(String(kase.data()!.status))) {
    writes.push({
      ref: caseRef, op: "update",
      data: { status: "cancelled", cancelReason: "The applicant deleted their account.", version: FieldValue.increment(1), updatedAt: Timestamp.fromMillis(nowMs) },
    });
    summary.reviewCasesClosed++;
  }

  // Hosted on Chozo (an approved application or any past membership): KYC is kept for a while.
  const formerHost = application.data()?.status === "approved" || memberships.docs.some((d) => d.data().role === "owner");
  const kycRecord = f.collection(KYC_COLLECTION).doc(uid);
  if (!formerHost) writes.push({ ref: kycRecord, op: "delete" });
  else if ((await kycRecord.get()).exists) writes.push({ ref: kycRecord, op: "update", data: { accountDeletedAt: Timestamp.fromMillis(nowMs) } });
  if (formerHost) {
    writes.push({
      ref: f.collection(KYC_RETENTION).doc(uid), op: "set",
      data: { uid, reason: "former-host", deleteAfter: Timestamp.fromMillis(nowMs + KYC_FORMER_HOST_YEARS * 365.25 * 86_400_000), createdAt: Timestamp.fromMillis(nowMs) },
    });
  }
  return { writes, formerHost, summary };
}

/** Storage side, after the Firestore writes: avatar always; KYC now unless kept for a former host. */
/**
 * Best effort: the records are already gone, so a Storage failure must not
 * fail the deletion. It is logged; KYC files that couldn't be deleted get a
 * kycRetention entry due now, so the daily retention job deletes them.
 */
export async function scrubAccountFiles(uid: string, formerHost: boolean, summary: ScrubSummary): Promise<void> {
  try {
    summary.avatarFiles = await storageDeleter(`avatars/${uid}/`);
  } catch (e) {
    logError({ event: "account.avatar-delete-failed", fn: "deleteMyAccount", uid, error: e instanceof Error ? e.message : String(e) });
  }
  if (formerHost) {
    summary.kyc = "kept-for-former-host";
    return;
  }
  try {
    summary.kycFiles = await storageDeleter(`kyc/${uid}/`);
    summary.kyc = summary.kycFiles > 0 ? "deleted" : "none";
  } catch (e) {
    logError({ event: "account.kyc-delete-failed", fn: "deleteMyAccount", uid, error: e instanceof Error ? e.message : String(e) });
    summary.kyc = "retry-queued";
    await db().collection(KYC_RETENTION).doc(uid).set({ uid, reason: "delete-retry", deleteAfter: Timestamp.now() });
  }
}
