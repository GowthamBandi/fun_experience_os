/**
 * The parts of an event only its team and Chozo may read: who is
 * responsible and on staff, who created, edited, published or cancelled it,
 * the cancel reason, the review case and the organizer's agreement
 * acceptance. They live in `eventPrivate/{eventId}` (rules: admins and team
 * members with events.view in scope); `events/{eventId}` holds only what a
 * signed-in customer needs.
 *
 * Commands read an event through [withPrivate] (the private fields merged in,
 * falling back to ones an older event still carries on its public doc) and
 * write through [writeEvent], which routes each field to the right document.
 */
import { FieldValue, type DocumentSnapshot, type Transaction } from "firebase-admin/firestore";
import { db } from "../platform/firestore";

export const EVENT_PRIVATE = "eventPrivate";

export const PRIVATE_EVENT_FIELDS = [
  "responsibility",
  "governanceCaseId",
  "organizerAgreement",
  "createdBy",
  "updatedBy",
  "publishedBy",
  "cancelledBy",
  "cancelledByRole",
  "cancelReason",
] as const;

const PRIVATE = new Set<string>(PRIVATE_EVENT_FIELDS);

export const eventPrivateRef = (eventId: string) => db().collection(EVENT_PRIVATE).doc(eventId);

type Json = Record<string, unknown>;

/** The event as commands see it: public fields plus the private ones. */
export function withPrivate(ev: FirebaseFirestore.DocumentData, priv: DocumentSnapshot | undefined): FirebaseFirestore.DocumentData {
  // Only the team-only fields come from the private record: its `status` is a
  // copy for queries, and the public event stays the source of truth.
  const out: FirebaseFirestore.DocumentData = { ...ev };
  const p = priv?.exists ? priv.data()! : {};
  for (const k of PRIVATE_EVENT_FIELDS) if (p[k] !== undefined) out[k] = p[k];
  return out;
}

export async function readPrivate(tx: Transaction, eventId: string): Promise<DocumentSnapshot> {
  return tx.get(eventPrivateRef(eventId));
}

/** Splits a write into its public and private parts. */
export function splitEventFields(data: Json): { pub: Json; priv: Json } {
  const pub: Json = {};
  const priv: Json = {};
  for (const [k, v] of Object.entries(data)) {
    const top = k.split(".")[0]!;
    (PRIVATE.has(top) ? priv : pub)[k] = v;
  }
  return { pub, priv };
}

/**
 * Writes an event: public fields to `events/{id}`, private ones to
 * `eventPrivate/{id}` (with the orgId the rules need). On update, pass the
 * event as read (through withPrivate): private fields an older event still
 * carries on its public doc are moved to the private doc, then removed from
 * the public one. Private fields are written whole, never by dotted path.
 */
export function writeEvent(
  tx: Transaction, eventId: string, orgId: string, data: Json,
  opts: { create: true } | { create?: false; current: Json }
): void {
  const { pub, priv } = splitEventFields(data);
  // The status is mirrored so team queries (who is responsible for a live
  // event?) can run on the private collection alone.
  if (typeof pub.status === "string") priv.status = pub.status;
  if (Object.keys(priv).some((k) => k.includes("."))) throw new Error("writeEvent: write private fields whole, not by path");
  const ref = db().collection("events").doc(eventId);
  if (opts.create) {
    tx.create(ref, pub);
    tx.set(eventPrivateRef(eventId), { orgId, ...priv });
    return;
  }
  const legacy: Json = {};
  const scrub: Json = {};
  for (const f of PRIVATE_EVENT_FIELDS) {
    if (opts.current[f] !== undefined && opts.current[f] !== null) legacy[f] = opts.current[f];
    scrub[f] = FieldValue.delete();
  }
  tx.update(ref, { ...scrub, ...pub });
  if (Object.keys(priv).length > 0 || Object.keys(legacy).length > 0) {
    const status = typeof opts.current.status === "string" ? { status: opts.current.status } : {};
    tx.set(eventPrivateRef(eventId), { orgId, ...status, ...legacy, ...priv }, { merge: true });
  }
}
