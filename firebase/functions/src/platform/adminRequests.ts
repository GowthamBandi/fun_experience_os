/**
 * Two-person admin decisions (`adminRequests/{id}`, server-only writes, admins read).
 *
 * Some admin changes are too big for one person: granting an admin role,
 * switching maintenance mode on or raising the minimum app build, and
 * cancelling an event that has paid bookings. When another eligible admin
 * exists, the change is saved here as "pending" and only happens once a
 * different admin approves it (decideAdminRequest). With no other eligible
 * admin (a brand-new platform), the change applies at once, as before.
 *
 * Eligible = active platform-owner / super-admin, not the proposer, not the
 * person the change is about, and holding the role for SECOND_APPROVER_WAIT_DAYS.
 */
import type { VerifiedActor } from "./auth";
import { ADMIN_ROLES, SECOND_APPROVER_WAIT_DAYS } from "./auth";
import { COLLECTIONS, db, serverNow, Timestamp } from "./firestore";

export const ADMIN_REQUESTS = "adminRequests";
export const ADMIN_REQUEST_KINDS = ["operator-access", "app-config", "event-cancel"] as const;
export type AdminRequestKind = (typeof ADMIN_REQUEST_KINDS)[number];
export type AdminRequestStatus = "pending" | "approved" | "rejected" | "withdrawn" | "expired" | "failed";

/** A pending request can be decided for this long; after that it must be proposed again. */
export const ADMIN_REQUEST_TTL_HOURS = 72;

export interface AdminRequestDoc {
  id: string;
  kind: AdminRequestKind;
  payload: Record<string, unknown>;
  /** One line for the console list, e.g. "Make ops@x.in a Super Admin". */
  summary: string;
  reason: string;
  /** The uid the change is about (operator-access), who may not approve it. */
  subjectUid: string | null;
  proposedBy: string;
  proposedByRole: string;
  proposedAt: Timestamp;
  expiresAt: Timestamp;
  status: AdminRequestStatus;
  decidedBy?: string;
  decidedAt?: Timestamp;
  decisionReason?: string;
  result?: Record<string, unknown> | null;
  error?: string | null;
}

export const adminRequestRef = (id: string) => db().collection(ADMIN_REQUESTS).doc(id);

/** The answer a callable gives when its change now waits for a second admin. */
export interface PendingApproval {
  pendingApproval: true;
  requestId: string;
  message: string;
}

/**
 * True when someone other than [proposerUid] (and [subjectUid]) could give
 * the second approval: an active admin who has held the role long enough.
 */
export async function anotherAdminCanApprove(proposerUid: string, subjectUid: string | null = null, nowMs = Date.now()): Promise<boolean> {
  const snap = await db()
    .collection(COLLECTIONS.users)
    .where("roleId", "in", [...ADMIN_ROLES])
    .where("status", "==", "active")
    .get();
  const waitMs = SECOND_APPROVER_WAIT_DAYS * 24 * 60 * 60 * 1000;
  return snap.docs.some((d) => {
    if (d.id === proposerUid || d.id === subjectUid) return false;
    const since = d.data().privilegedSince as Timestamp | undefined;
    return !since || typeof since.toMillis !== "function" || since.toMillis() + waitMs <= nowMs;
  });
}

/** Saves a change for a second admin and returns the pending answer. Audited. */
export async function openAdminRequest(
  actor: VerifiedActor,
  r: {
    kind: AdminRequestKind;
    payload: Record<string, unknown>;
    summary: string;
    reason: string;
    subjectUid?: string | null;
    /** The caller's requestId: a resent call returns the same pending request instead of opening another. */
    requestId?: string;
  }
): Promise<PendingApproval> {
  const ref = r.requestId ? db().collection(ADMIN_REQUESTS).doc(`${r.kind}_${actor.uid}_${r.requestId}`) : db().collection(ADMIN_REQUESTS).doc();
  const message = "Saved. A second admin must approve this before it happens (Operators → Waiting for a second admin).";
  if (r.requestId && (await ref.get()).exists) return { pendingApproval: true, requestId: ref.id, message };
  const now = serverNow();
  const doc: AdminRequestDoc = {
    id: ref.id,
    kind: r.kind,
    payload: r.payload,
    summary: r.summary,
    reason: r.reason,
    subjectUid: r.subjectUid ?? null,
    proposedBy: actor.uid,
    proposedByRole: actor.roleId,
    proposedAt: now,
    expiresAt: Timestamp.fromMillis(now.toMillis() + ADMIN_REQUEST_TTL_HOURS * 60 * 60 * 1000),
    status: "pending",
  };
  const batch = db().batch();
  batch.create(ref, doc);
  batch.create(db().collection(COLLECTIONS.auditEvents).doc(), {
    action: "admin-request.opened", actorUid: actor.uid, actorRoleId: actor.roleId,
    resourceType: "adminRequest", resourceId: ref.id,
    before: null, after: { kind: r.kind, summary: r.summary, payload: r.payload }, reason: r.reason, at: now, schemaVersion: 1,
  });
  await batch.commit();
  return { pendingApproval: true, requestId: ref.id, message };
}
