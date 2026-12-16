/**
 * decideAdminRequest (asia-south1, admins): the second admin approves or
 * rejects a pending two-person change (platform/adminRequests.ts); the
 * proposer may withdraw their own. An approval runs the change with the
 * approver as the actor and both names in the audit.
 *
 * The approver must be a different admin from the proposer, not the person
 * the change is about, and an admin for SECOND_APPROVER_WAIT_DAYS.
 */
import { callable, oneOf, str } from "./callable";
import { assertEligibleSecondApprover, requireAdmin, type VerifiedActor } from "./auth";
import { DomainError, invalidInput, notFound, notPermitted } from "./errors";
import { COLLECTIONS, db, serverNow } from "./firestore";
import { adminRequestRef, type AdminRequestDoc, type AdminRequestStatus } from "./adminRequests";
import { applyOperatorAccess, type OperatorAccessCommand } from "../auth/operatorAccess";
import { applyAppConfig, type AppConfigChange } from "./appConfig";
import { adminCancelEventCommand } from "../catalog/events";

type Decision = "approve" | "reject" | "withdraw";

async function execute(req: AdminRequestDoc, approver: VerifiedActor): Promise<Record<string, unknown>> {
  const approval = { requestId: req.id, proposedBy: req.proposedBy };
  switch (req.kind) {
    case "operator-access":
      return applyOperatorAccess(req.payload as OperatorAccessCommand, approver, approval);
    case "app-config":
      return applyAppConfig(req.payload as unknown as AppConfigChange, approver, approval);
    case "event-cancel": {
      const p = req.payload as { eventId: string; reason: string };
      return adminCancelEventCommand(approver, { requestId: `adm_${req.id}`.slice(0, 128), eventId: p.eventId, reason: p.reason });
    }
  }
}

export async function decideAdminRequestCommand(actor: VerifiedActor, data: unknown) {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const id = str(d.requestId, "requestId", 1, 200);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw invalidInput("requestId is not valid.");
  const decision = oneOf(d.decision, "decision", ["approve", "reject", "withdraw"] as const) as Decision;
  const note = str(d.reason, "Reason", 3, 500);

  const req = await db().runTransaction(async (tx) => {
    const snap = await tx.get(adminRequestRef(id));
    if (!snap.exists) throw notFound("We couldn't find that request.", "Refresh the list.");
    const r = snap.data() as AdminRequestDoc;
    const now = serverNow();
    if (r.status !== "pending") {
      throw new DomainError("CONFLICT", `This request is already ${r.status}.`, { nextStep: "Refresh the list." });
    }
    if (r.expiresAt.toMillis() <= now.toMillis()) {
      tx.update(snap.ref, { status: "expired", decidedAt: now });
      return { ...r, status: "expired" as const };
    }
    if (decision === "withdraw") {
      if (r.proposedBy !== actor.uid) throw notPermitted("withdraw another admin's request");
    } else {
      if (r.proposedBy === actor.uid) {
        throw new DomainError("NOT_PERMITTED", "A different admin must decide this.", { nextStep: "Ask another admin to approve or reject it." });
      }
      if (r.subjectUid && r.subjectUid === actor.uid) throw notPermitted("decide a change to your own access");
      if (decision === "approve") await assertEligibleSecondApprover(actor.uid, tx);
    }
    const status: AdminRequestStatus = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "withdrawn";
    tx.update(snap.ref, { status, decidedBy: actor.uid, decidedAt: now, decisionReason: note });
    tx.create(db().collection(COLLECTIONS.auditEvents).doc(), {
      action: `admin-request.${status}`, actorUid: actor.uid, actorRoleId: actor.roleId,
      resourceType: "adminRequest", resourceId: id,
      before: { status: "pending" }, after: { status, kind: r.kind, summary: r.summary, proposedBy: r.proposedBy },
      reason: note, at: now, schemaVersion: 1,
    });
    return { ...r, status } as AdminRequestDoc;
  });

  if (req.status === "expired") {
    throw new DomainError("PRECONDITION", "This request expired before anyone approved it.", { nextStep: "Propose the change again." });
  }
  if (req.status !== "approved") return { requestId: id, status: req.status };

  try {
    const result = await execute(req, actor);
    await adminRequestRef(id).update({ result: JSON.parse(JSON.stringify(result ?? null)) });
    return { requestId: id, status: "approved", result };
  } catch (error) {
    const message = error instanceof DomainError ? error.message : "The change could not be applied.";
    await adminRequestRef(id).update({ status: "failed", error: message });
    throw error;
  }
}

export const decideAdminRequest = callable(async (data, context) =>
  decideAdminRequestCommand(await requireAdmin(context, "decide admin requests"), data)
);
