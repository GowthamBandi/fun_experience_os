import { Timestamp } from "firebase-admin/firestore";
import { COLLECTIONS, db } from "../platform/firestore";
import { consumeLimit } from "../platform/rateLimit";
import { EVENT_WAITLIST } from "../commerce/eventWaitlist";
import { T } from "../trips/refs";
import { SUPPORT_COLLECTION } from "../support/requests";
import type { PhoneActor } from "./common";

/**
 * "Download my data" (DPDP Act 2023, right to access). Returns everything
 * Chozo keeps about the signed-in person, as plain JSON the app saves to a
 * file. Read-only; never another person's data.
 *
 * Included: profile, public profile, blocks, organizer application and
 * memberships, event and trip bookings, payments, refunds, waitlists, reviews,
 * follows, inbox and support conversations.
 * Left out on purpose: ticket codes and signatures (they would let a copy of
 * the file be used as a ticket), internal safety and fraud assessments, and
 * other people's details inside shared records (support replies keep the
 * text, not the operator).
 */

/** At most this many documents per section, newest first where possible. */
const MAX_PER_SECTION = 500;

/** Field names never exported, at any depth. */
const SECRET_KEY = /(hash|secret|signature|pepper|token|codeHash|ticketCode|qr|replyByUid|operatorUid)/i;

export function exportable(value: unknown, depth = 0): unknown {
  if (depth > 12) return null;
  if (value === null || value === undefined) return null;
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => exportable(v, depth + 1));
  if (typeof value === "object") {
    const maybeRef = value as { path?: unknown; firestore?: unknown };
    if (typeof maybeRef.path === "string" && maybeRef.firestore) return maybeRef.path;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(k)) continue;
      out[k] = exportable(v, depth + 1);
    }
    return out;
  }
  return value;
}

type Doc = { id: string } & Record<string, unknown>;

export async function exportMyData(actor: PhoneActor) {
  await consumeLimit("profileUpdate", actor.uid, "Please wait a little before downloading your data again.");
  const firestore = db();
  const one = async (collection: string, id: string): Promise<Doc | null> => {
    const s = await firestore.collection(collection).doc(id).get();
    return s.exists ? ({ id: s.id, ...(exportable(s.data()) as Record<string, unknown>) }) : null;
  };
  const many = async (collection: string, field: string): Promise<Doc[]> => {
    const s = await firestore.collection(collection).where(field, "==", actor.uid).limit(MAX_PER_SECTION).get();
    return s.docs.map((d) => ({ id: d.id, ...(exportable(d.data()) as Record<string, unknown>) }));
  };

  const [
    profile, publicProfile, blocks, organizerApplication,
    memberships, bookings, payments, refunds, tripBookings, tripPayments, tripRefunds,
    eventWaitlists, tripWaitlists, reviews, follows, inbox, support,
  ] = await Promise.all([
    one(COLLECTIONS.users, actor.uid),
    one(COLLECTIONS.publicProfiles, actor.uid),
    one(COLLECTIONS.userBlocks, actor.uid),
    one(COLLECTIONS.organizerApplications, actor.uid),
    many(COLLECTIONS.memberships, "uid"),
    many(COLLECTIONS.bookings, "customerUid"),
    many(COLLECTIONS.payments, "customerUid"),
    many(COLLECTIONS.refunds, "customerUid"),
    many(T.tripBookings, "customerUid"),
    many(T.tripPayments, "customerUid"),
    many(T.tripRefunds, "customerUid"),
    many(EVENT_WAITLIST, "uid"),
    many(T.tripWaitlist, "uid"),
    many(COLLECTIONS.reviews, "authorUid"),
    many("follows", "uid"),
    many(COLLECTIONS.userNotifications, "recipientUid"),
    many(SUPPORT_COLLECTION, "uid"),
  ]);

  return {
    format: "chozo-data-export",
    version: 1,
    generatedAt: new Date().toISOString(),
    account: { uid: actor.uid, phone: actor.phone },
    note:
      "Everything Chozo keeps about you. Ticket codes, internal safety reviews and other people's details are left out. " +
      "Questions or corrections: contact Chozo support from the app.",
    profile,
    publicProfile,
    blocks,
    organizerApplication,
    memberships,
    bookings,
    payments,
    refunds,
    tripBookings,
    tripPayments,
    tripRefunds,
    waitlists: { events: eventWaitlists, trips: tripWaitlists },
    reviews,
    follows,
    inbox,
    support,
  };
}
