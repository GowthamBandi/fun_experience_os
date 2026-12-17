/**
 * Moving an organizer to a new owner (lost or stolen phone, a business sold).
 *
 *  1. Support verifies the new owner's identity offline (KYC documents, a
 *     video call) and an admin proposes the move, recording how identity was
 *     checked (proposeOwnerTransfer).
 *  2. A DIFFERENT admin approves (approveOwnerTransfer). The old and new
 *     owners are told, and a 48-hour objection window starts.
 *  3. The old owner can object in that window (objectOwnerTransfer, or by
 *     contacting support, after which an admin cancels). Any admin can cancel
 *     until it takes effect (cancelOwnerTransfer).
 *  4. After 48 hours, the hourly job completes it: the organizer's ownerUid
 *     changes, the new owner gets the owner membership and the old owner's
 *     membership is revoked. If the organizer changed hands meanwhile, it is
 *     cancelled instead.
 *
 * Every step is audited (auditEvents) and the privileged-action alert sees
 * the admin steps. Bank details are not touched: a new payout account still
 * goes through its own admin approval.
 */
import * as functions from "firebase-functions/v1";
import { Timestamp } from "firebase-admin/firestore";
import { COLLECTIONS, db, membershipId, receiptRef, serverNow } from "../platform/firestore";
import { DomainError, notFound, precondition } from "../platform/errors";
import { writeAudit } from "../platform/audit";
import { notify } from "../platform/notify";
import { runJob } from "../platform/jobs";
import { callable, docId, obj, requestId, str } from "../platform/callable";
import { requireAdmin } from "../platform/auth";
import { requirePhoneUser } from "../platform/actors";
import { PERMISSIONS, type Membership } from "../access/permissions";
import { ACCOUNT_STATUS } from "../platform/accountStatus";

export const OWNER_TRANSFERS = "ownershipTransfers";
export const OBJECTION_WINDOW_MS = 48 * 3_600_000;

export type TransferStatus = "proposed" | "waiting" | "completed" | "cancelled" | "objected";

export interface OwnerTransferDoc {
  id: string;
  orgId: string;
  fromUid: string;
  toUid: string;
  status: TransferStatus;
  /** How support verified the new owner (what was checked, by whom). */
  identityCheck: string;
  proposedBy: string;
  proposeNote: string;
  approvedBy: string | null;
  effectiveAt: Timestamp | null;
  closedBy: string | null;
  closeNote: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

const ref = (id: string) => db().collection(OWNER_TRANSFERS).doc(id);
const OPEN: TransferStatus[] = ["proposed", "waiting"];

type Admin = { uid: string; roleId: string };

function audit(tx: FirebaseFirestore.Transaction, actor: { uid: string; role: string }, t: OwnerTransferDoc, action: string, after: Record<string, unknown>, reason: string | null, requestId: string | null) {
  writeAudit(tx, {
    action: `organizer.owner-transfer-${action}`,
    actorUid: actor.uid,
    actorRole: actor.role,
    resourceType: "ownershipTransfer",
    resourceId: t.id,
    orgId: t.orgId,
    before: { status: t.status },
    after: { ...after, fromUid: t.fromUid, toUid: t.toUid },
    reason,
    requestId,
    source: actor.role.startsWith("platform:") ? "operations-console" : actor.role === "system" ? "scheduler" : "pulse-app",
  });
}

export async function proposeOwnerTransfer(
  admin: Admin,
  input: { requestId: string; orgId: string; toUid: string; identityCheck: string; note: string }
): Promise<{ transferId: string; status: TransferStatus }> {
  const transferId = `xfer_${input.orgId}_${input.requestId}`.slice(0, 150);
  const open = await db().collection(OWNER_TRANSFERS).where("orgId", "==", input.orgId).get();
  if (open.docs.some((d) => d.id !== transferId && OPEN.includes(d.data().status))) {
    throw new DomainError("CONFLICT", "This organizer already has an owner move in progress.", { nextStep: "Finish or cancel that one first." });
  }
  return db().runTransaction(async (tx) => {
    const existing = await tx.get(ref(transferId));
    if (existing.exists) return { transferId, status: (existing.data() as OwnerTransferDoc).status };
    const org = (await tx.get(db().collection(COLLECTIONS.organizers).doc(input.orgId))).data();
    if (!org) throw notFound("We couldn't find that organizer.");
    const fromUid = String(org.ownerUid ?? "");
    if (!fromUid) throw precondition("This organizer has no owner on record.");
    if (fromUid === input.toUid) throw new DomainError("INVALID_INPUT", "That person already owns this organizer.");
    const to = (await tx.get(db().collection(COLLECTIONS.users).doc(input.toUid))).data();
    if (!to) throw notFound("The new owner must have signed in to Chozo at least once.");
    if (!to.phone) throw precondition("The new owner must sign in with a mobile number first.");
    const status = (await tx.get(db().collection(ACCOUNT_STATUS).doc(input.toUid))).data()?.status;
    if (status === "blocked" || status === "paused") throw precondition(`The new owner's account is ${status}.`);
    const now = serverNow();
    const t: OwnerTransferDoc = {
      id: transferId, orgId: input.orgId, fromUid, toUid: input.toUid, status: "proposed",
      identityCheck: input.identityCheck, proposedBy: admin.uid, proposeNote: input.note,
      approvedBy: null, effectiveAt: null, closedBy: null, closeNote: null, createdAt: now, updatedAt: now,
    };
    tx.create(ref(transferId), t);
    audit(tx, { uid: admin.uid, role: `platform:${admin.roleId}` }, { ...t, status: "proposed" }, "proposed", { status: "proposed", identityCheck: input.identityCheck }, input.note, input.requestId);
    return { transferId, status: "proposed" as TransferStatus };
  });
}

export async function approveOwnerTransfer(
  admin: Admin,
  input: { requestId: string; transferId: string; note: string },
  nowMs = Date.now()
): Promise<{ transferId: string; status: TransferStatus; effectiveAt: string }> {
  const receipt = receiptRef(`approveOwnerTransfer_${admin.uid}_${input.requestId}`);
  return db().runTransaction(async (tx) => {
    const r = await tx.get(receipt);
    if (r.exists) return (r.data() as { result: { transferId: string; status: TransferStatus; effectiveAt: string } }).result;
    const t = (await tx.get(ref(input.transferId))).data() as OwnerTransferDoc | undefined;
    if (!t) throw notFound("We couldn't find that owner move.");
    if (t.status !== "proposed") throw new DomainError("CONFLICT", `This owner move is ${t.status}.`, { nextStep: "Refresh to see its status." });
    if (t.proposedBy === admin.uid) {
      throw new DomainError("NOT_PERMITTED", "A different admin must approve an owner move.", { nextStep: "Ask another Platform Owner or Super Admin." });
    }
    const effectiveAt = Timestamp.fromMillis(nowMs + OBJECTION_WINDOW_MS);
    const now = serverNow();
    tx.update(ref(t.id), { status: "waiting", approvedBy: admin.uid, effectiveAt, updatedAt: now });
    const when = effectiveAt.toDate().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
    notify(tx, {
      recipientUid: t.fromUid,
      kind: "safety",
      title: "Your organizer account is moving to a new owner",
      body: `Chozo support will make someone else the owner on ${when}. If you didn't ask for this, contact Help & support now.`,
      dedupeKey: `${t.id}-from`,
      link: { type: "organizer", id: t.orgId },
    });
    notify(tx, {
      recipientUid: t.toUid,
      kind: "safety",
      title: "You'll become the organizer's owner",
      body: `Approved. Unless the current owner objects, you become the owner on ${when}.`,
      dedupeKey: `${t.id}-to`,
      link: { type: "organizer", id: t.orgId },
    });
    audit(tx, { uid: admin.uid, role: `platform:${admin.roleId}` }, t, "approved", { status: "waiting", effectiveAt: effectiveAt.toDate().toISOString() }, input.note, input.requestId);
    const result = { transferId: t.id, status: "waiting" as TransferStatus, effectiveAt: effectiveAt.toDate().toISOString() };
    tx.set(receipt, { action: "approveOwnerTransfer", actorUid: admin.uid, result, createdAt: now });
    return result;
  });
}

/** An admin (any) cancels an open move; the old owner objects to it. */
async function close(
  actor: { uid: string; role: string },
  transferId: string,
  status: "cancelled" | "objected",
  note: string,
  requestId: string | null,
  guard?: (t: OwnerTransferDoc) => void
): Promise<{ transferId: string; status: TransferStatus }> {
  return db().runTransaction(async (tx) => {
    const t = (await tx.get(ref(transferId))).data() as OwnerTransferDoc | undefined;
    if (!t) throw notFound("We couldn't find that owner move.");
    guard?.(t);
    if (t.status === status) return { transferId, status };
    if (!OPEN.includes(t.status)) throw new DomainError("CONFLICT", `This owner move is already ${t.status}.`);
    tx.update(ref(transferId), { status, closedBy: actor.uid, closeNote: note, updatedAt: serverNow() });
    audit(tx, actor, t, status, { status }, note, requestId);
    if (status === "objected") {
      tx.set(db().collection(COLLECTIONS.riskAlerts).doc(`owner-transfer-objected_${transferId}`), {
        id: `owner-transfer-objected_${transferId}`, kind: "owner-transfer-objected", severity: "high", status: "open", orgId: t.orgId,
        summary: "The current owner objected to an owner move. Check who asked for it.",
        detail: { transferId, toUid: t.toUid }, createdAt: serverNow(),
      });
    }
    return { transferId, status };
  });
}

export const cancelOwnerTransferSvc = (admin: Admin, input: { requestId: string; transferId: string; note: string }) =>
  close({ uid: admin.uid, role: `platform:${admin.roleId}` }, input.transferId, "cancelled", input.note, input.requestId);

export const objectOwnerTransferSvc = (uid: string, input: { transferId: string; reason: string }) =>
  close({ uid, role: "owner" }, input.transferId, "objected", input.reason, null, (t) => {
    if (t.fromUid !== uid) throw new DomainError("NOT_PERMITTED", "Only the current owner can object.");
  });

/**
 * The caller's organizers that are about to move away from them (approved,
 * inside the objection window), for the app's "Object" banner. Only what the
 * banner needs: not the new owner or support's identity notes.
 */
export async function myOwnerMoves(uid: string, nowMs = Date.now()): Promise<{ moves: Array<{ transferId: string; orgId: string; orgName: string; effectiveAt: string }> }> {
  const snap = await db().collection(OWNER_TRANSFERS).where("fromUid", "==", uid).get();
  const waiting = snap.docs
    .map((d) => d.data() as OwnerTransferDoc)
    .filter((t) => t.status === "waiting" && !!t.effectiveAt && t.effectiveAt.toMillis() > nowMs);
  const moves = await Promise.all(waiting.map(async (t) => {
    const org = (await db().collection(COLLECTIONS.organizers).doc(t.orgId).get()).data();
    return { transferId: t.id, orgId: t.orgId, orgName: String(org?.name ?? ""), effectiveAt: t.effectiveAt!.toDate().toISOString() };
  }));
  return { moves };
}

/** Completes every waiting move whose objection window has passed. */
export async function completeOwnerTransfers(nowMs = Date.now()): Promise<{ completed: number; cancelled: number }> {
  const waiting = await db().collection(OWNER_TRANSFERS).where("status", "==", "waiting").get();
  const out = { completed: 0, cancelled: 0 };
  for (const d of waiting.docs) {
    const due = (d.data() as OwnerTransferDoc).effectiveAt;
    if (!due || due.toMillis() > nowMs) continue;
    const result = await db().runTransaction(async (tx) => {
      const t = (await tx.get(d.ref)).data() as OwnerTransferDoc | undefined;
      if (!t || t.status !== "waiting" || !t.effectiveAt || t.effectiveAt.toMillis() > nowMs) return "skip";
      const orgRef = db().collection(COLLECTIONS.organizers).doc(t.orgId);
      const newRef = db().collection(COLLECTIONS.memberships).doc(membershipId(t.orgId, t.toUid));
      const oldRef = db().collection(COLLECTIONS.memberships).doc(membershipId(t.orgId, t.fromUid));
      const [org, prior, old] = await Promise.all([tx.get(orgRef), tx.get(newRef), tx.get(oldRef)]);
      const now = serverNow();
      const system = { uid: "system", role: "system" };
      if (!org.exists || org.data()!.ownerUid !== t.fromUid) {
        tx.update(d.ref, { status: "cancelled", closedBy: "system", closeNote: "The organizer's owner changed meanwhile.", updatedAt: now });
        audit(tx, system, t, "cancelled", { status: "cancelled" }, "owner changed meanwhile", null);
        return "cancelled";
      }
      tx.update(orgRef, { ownerUid: t.toUid, ownerChangedAt: now, updatedAt: now });
      const p = prior.data() as (Membership & { createdAt?: Timestamp }) | undefined;
      tx.set(newRef, {
        orgId: t.orgId, uid: t.toUid, role: "owner", status: "active", permissions: [...PERMISSIONS],
        eventScope: { all: true, eventIds: [] }, title: "Owner", version: p ? Number(p.version ?? 0) + 1 : 0,
        activatedAt: now, updatedAt: now, createdAt: p?.createdAt ?? now,
      });
      if (old.exists) {
        tx.update(oldRef, { status: "revoked", role: "staff", permissions: [], revokedAt: now, revokedReason: "owner-transfer", version: Number(old.data()!.version ?? 0) + 1, updatedAt: now });
      }
      tx.update(d.ref, { status: "completed", updatedAt: now });
      audit(tx, system, t, "completed", { status: "completed" }, null, null);
      notify(tx, {
        recipientUid: t.toUid, kind: "safety", title: "You're now the organizer's owner",
        body: "Owner access is active. Check your payout account and team in the host workspace.",
        dedupeKey: `${t.id}-done`, link: { type: "organizer", id: t.orgId },
      });
      return "completed";
    });
    if (result === "completed") out.completed++;
    if (result === "cancelled") out.cancelled++;
  }
  return out;
}

/* ------------------------------------------------------------- callables */

export const proposeOwnerTransfer_ = callable(async (data, context) => {
  const admin = requireAdmin(context, "organizers.transfer");
  const d = obj(data);
  return proposeOwnerTransfer(admin, {
    requestId: requestId(d.requestId),
    orgId: docId(d.orgId, "orgId"),
    toUid: docId(d.toUid, "toUid"),
    identityCheck: str(d.identityCheck, "How identity was checked", 10, 500),
    note: str(d.note, "Note", 3, 500),
  });
});

export const approveOwnerTransfer_ = callable(async (data, context) => {
  const admin = requireAdmin(context, "organizers.transfer");
  const d = obj(data);
  return approveOwnerTransfer(admin, { requestId: requestId(d.requestId), transferId: str(d.transferId, "transferId", 4, 150), note: str(d.note, "Note", 3, 500) });
});

export const cancelOwnerTransfer_ = callable(async (data, context) => {
  const admin = requireAdmin(context, "organizers.transfer");
  const d = obj(data);
  return cancelOwnerTransferSvc(admin, { requestId: requestId(d.requestId), transferId: str(d.transferId, "transferId", 4, 150), note: str(d.note, "Note", 3, 500) });
});

export const objectOwnerTransfer_ = callable(async (data, context) => {
  const uid = requirePhoneUser(context).uid;
  const d = obj(data);
  return objectOwnerTransferSvc(uid, { transferId: str(d.transferId, "transferId", 4, 150), reason: str(d.reason, "Reason", 3, 500) });
});

export const myOwnerMoves_ = callable(async (_data, context) => myOwnerMoves(requirePhoneUser(context).uid));

/** Hourly: owner moves whose 48-hour objection window has passed. */
export const completeOwnerTransfersJob = functions
  .region("asia-south1")
  .pubsub.schedule("every 60 minutes")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runJob("completeOwnerTransfers", { transfers: async () => ({ ...(await completeOwnerTransfers()) }) });
  });
