import { getAuth } from "firebase-admin/auth";
import { writeAudit } from "../platform/audit";
import { COLLECTIONS, app, db, serverNow } from "../platform/firestore";
import { DomainError } from "../platform/errors";
import { isUnderLegalHold } from "../platform/legalHolds";
import { consumeLimit } from "../platform/rateLimit";
import { T } from "../trips/refs";
import type { PhoneActor } from "./common";
import { planAccountScrub, scrubAccountFiles } from "./accountScrub";

/**
 * Self-service account deletion (App Store 5.1.1(v), Play User Data policy).
 *
 * Refused while the person still has something in flight that deletion would
 * strand: an upcoming event booking or trip, an active host or staff role, or
 * a legal hold. Otherwise it deletes the identity documents (users,
 * publicProfiles, customerSafety, an open organizer application), the inbox,
 * and the Firebase Auth user, so the phone number can sign up afresh. Reviews
 * stay published but lose their author link (public copies included). It also
 * clears what identity/accountScrub.ts lists: avatar and KYC files (a former
 * host's KYC is kept 5 years first), staff invites to the phone, support
 * threads (safety reports are kept, unlinked), waitlists, an open organizer
 * review case, and traveller and emergency details on past trip bookings.
 *
 * KEPT, as the privacy policy says: bookings, tickets, payments, refunds,
 * ledger entries and audit events. They are financial or safety
 * records with statutory retention and carry the alias, not the phone.
 */
export async function deleteMyAccount(actor: PhoneActor) {
  await consumeLimit("profileUpdate", actor.uid, "Please wait a little before trying again.");
  const firestore = db();
  const nowMs = serverNow().toMillis();

  if (await isUnderLegalHold("user", actor.uid)) {
    throw new DomainError("PRECONDITION", "Your account can't be deleted right now. Contact Chozo support and we'll explain why.", {
      nextStep: "Contact Chozo support and we'll explain why.",
    });
  }

  // Single-equality queries (automatic indexes); status is filtered here.
  const [membershipSnap, bookingSnap, tripSnap] = await Promise.all([
    firestore.collection(COLLECTIONS.memberships).where("uid", "==", actor.uid).get(),
    firestore.collection(COLLECTIONS.bookings).where("customerUid", "==", actor.uid).get(),
    firestore.collection(T.tripBookings).where("customerUid", "==", actor.uid).get(),
  ]);
  const live = (d: FirebaseFirestore.QueryDocumentSnapshot) => ["held", "confirmed"].includes(String(d.data().status));
  const bookings = { docs: bookingSnap.docs.filter(live) };
  const trips = { docs: tripSnap.docs.filter(live) };

  if (membershipSnap.docs.some((d) => d.data().status === "active")) {
    throw new DomainError("PRECONDITION", "You still host or work on Chozo. Ask your organizer's owner to remove you, or contact Chozo to close your organizer.", {
      nextStep: "Ask your organizer's owner to remove you, or contact Chozo to close your organizer, then try again.",
    });
  }
  if (trips.docs.some((d) => (d.data().departureStart?.toMillis?.() ?? 0) > nowMs)) {
    throw new DomainError("PRECONDITION", "You have an upcoming trip. Cancel it from Your trips first, then delete your account.", {
      nextStep: "Cancel it from Your trips first, then delete your account.",
    });
  }
  const eventIds = [...new Set(bookings.docs.map((d) => String(d.data().eventId)))];
  if (eventIds.length) {
    const events = await firestore.getAll(...eventIds.map((id) => firestore.collection(COLLECTIONS.events).doc(id)));
    if (events.some((e) => !e.exists || (e.data()?.startsAt?.toMillis?.() ?? 0) > nowMs)) {
      throw new DomainError("PRECONDITION", "You have an upcoming booking. Cancel it from Plans first, then delete your account.", {
        nextStep: "Cancel it from Plans first, then delete your account.",
      });
    }
  }

  const [inbox, reviews, follows] = await Promise.all([
    firestore.collection(COLLECTIONS.userNotifications).where("recipientUid", "==", actor.uid).get(),
    firestore.collection(COLLECTIONS.reviews).where("authorUid", "==", actor.uid).get(),
    firestore.collection("follows").where("uid", "==", actor.uid).get(),
  ]);
  const refs = [
    firestore.collection(COLLECTIONS.users).doc(actor.uid),
    firestore.collection(COLLECTIONS.publicProfiles).doc(actor.uid),
    firestore.collection(COLLECTIONS.customerSafety).doc(actor.uid),
    firestore.collection(COLLECTIONS.userBlocks).doc(actor.uid),
    ...inbox.docs.map((d) => d.ref),
    ...follows.docs.map((d) => d.ref),
  ];
  const application = await firestore.collection(COLLECTIONS.organizerApplications).doc(actor.uid).get();
  if (application.exists && application.data()?.status !== "approved") refs.push(application.ref);

  // Reviews stay published but are no longer linked to the person.
  const unlink = reviews.docs.map((d) => d.ref);
  const scrub = await planAccountScrub(actor.uid, actor.phone, reviews.docs.map((d) => d.id), nowMs);
  type Op = { ref: FirebaseFirestore.DocumentReference; op: "delete" | "unlink" | "update" | "set"; data?: Record<string, unknown> };
  const writes: Op[] = [
    ...refs.map((ref) => ({ ref, op: "delete" as const })),
    ...unlink.map((ref) => ({ ref, op: "unlink" as const })),
    ...scrub.writes.map((w) => ({ ref: w.ref, op: w.op, data: "data" in w ? w.data : undefined })),
  ];

  // Batches of 400 writes; the audit event rides on the last one.
  for (let i = 0; i < writes.length; i += 400) {
    const batch = firestore.batch();
    for (const w of writes.slice(i, i + 400)) {
      if (w.op === "unlink") batch.update(w.ref, { authorUid: null, authorName: "Chozo member" });
      else if (w.op === "update") batch.update(w.ref, w.data!);
      else if (w.op === "set") batch.set(w.ref, w.data!);
      else batch.delete(w.ref);
    }
    if (i + 400 >= writes.length) {
      writeAudit(batch, {
        action: "account.deleted",
        actorUid: actor.uid,
        actorRole: "customer",
        resourceType: "user",
        resourceId: actor.uid,
        after: { inboxDeleted: inbox.size, reviewsUnlinked: unlink.length, ...scrub.summary, kyc: scrub.formerHost ? "kept-for-former-host" : "deleted-with-account" },
        source: "pulse-app",
      });
    }
    await batch.commit();
  }

  // Files last: the records pointing at them are already gone or marked.
  await scrubAccountFiles(actor.uid, scrub.formerHost, scrub.summary);

  try {
    // app(): a fresh instance may not have initialised Firebase yet (live staging: app/no-app).
    await getAuth(app()).deleteUser(actor.uid);
  } catch (error) {
    if ((error as { code?: string }).code !== "auth/user-not-found") throw error;
  }
  return { ok: true as const };
}
