import * as functions from "firebase-functions/v1";
import { getAuth } from "firebase-admin/auth";
import { FieldValue } from "firebase-admin/firestore";
import { app, db, COLLECTIONS, serverNow } from "../platform/firestore";
import { isAdminRole, requireActor } from "../platform/auth";
import { anotherAdminCanApprove, openAdminRequest } from "../platform/adminRequests";
import { DomainError, invalidInput, notPermitted } from "../platform/errors";
import { correlationIdOf, logCallableFailure } from "../platform/log";
import { isWellFormed } from "../platform/callable";

const ROLES = ["platform-owner", "super-admin", "auditor"] as const;

function parse(data: unknown) {
  if (!data || typeof data !== "object") throw invalidInput("The access request is invalid.");
  const value = data as Record<string, unknown>;
  const uid = typeof value.uid === "string" ? value.uid.trim() : "";
  const roleId = typeof value.roleId === "string" ? value.roleId.trim() : "";
  const status = value.status;
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(uid)) throw invalidInput("A valid user ID is required.");
  if (!ROLES.includes(roleId as (typeof ROLES)[number])) throw invalidInput("The requested role is not supported.");
  if (status !== "active" && status !== "suspended" && status !== "disabled") throw invalidInput("The account status is not supported.");
  if (reason.length < 10 || reason.length > 1000) throw invalidInput("A reason of 10-1000 characters is required.");
  if (!isWellFormed(reason)) throw invalidInput("The reason contains invalid characters.");
  return { uid, roleId, status, reason };
}

export type OperatorAccessCommand = ReturnType<typeof parse>;

const isActiveAdmin = (rec: { roleId?: unknown; status?: unknown } | undefined) => !!rec && isAdminRole(rec.roleId) && rec.status === "active";

/**
 * True when the change gives someone admin power they don't have now: a new
 * active platform-owner / super-admin, or a super-admin becoming owner.
 */
export function raisesPrivilege(before: { roleId?: unknown; status?: unknown } | undefined, after: { roleId: string; status: string }): boolean {
  if (!isActiveAdmin(after)) return false;
  if (!isActiveAdmin(before)) return true;
  return after.roleId === "platform-owner" && before!.roleId !== "platform-owner";
}

/** Chozo always keeps one active Platform Owner: nobody can remove the last one. */
async function assertKeepsAnOwner(command: OperatorAccessCommand, before: { roleId?: unknown; status?: unknown } | undefined): Promise<void> {
  const wasOwner = before?.roleId === "platform-owner" && before?.status === "active";
  const staysOwner = command.roleId === "platform-owner" && command.status === "active";
  if (!wasOwner || staysOwner) return;
  const owners = await db().collection(COLLECTIONS.users).where("roleId", "==", "platform-owner").where("status", "==", "active").get();
  if (!owners.docs.some((d) => d.id !== command.uid)) {
    throw new DomainError("PRECONDITION", "Chozo needs at least one active Platform Owner.", {
      nextStep: "Make another operator Platform Owner first, then change this account.",
    });
  }
}

/**
 * Applies an operator access change: claims, Auth login on/off, the operator
 * record (read live by every admin check), audit, and an alert when it grants
 * admin power. Every change signs the operator out everywhere, so the next
 * token carries the new role. Used directly and by an approved admin request.
 */
export async function applyOperatorAccess(
  command: OperatorAccessCommand,
  actor: { uid: string; roleId: string },
  approval: { requestId: string; proposedBy: string } | null = null
): Promise<{ uid: string; roleId: string; status: string }> {
  const firestore = db();
  const userRef = firestore.collection(COLLECTIONS.users).doc(command.uid);
  const before = (await userRef.get()).data();
  await assertKeepsAnOwner(command, before);

  const auth = getAuth(app());
  const user = await auth.getUser(command.uid);
  const previousClaims = user.customClaims ?? {};
  const previouslyDisabled = user.disabled;
  const disabled = command.status !== "active";
  const granted = raisesPrivilege(before, command);
  await auth.setCustomUserClaims(command.uid, { ...previousClaims, roleId: command.roleId, disabled });
  // A disabled or suspended operator can't sign in again at all.
  if (user.disabled !== disabled) await auth.updateUser(command.uid, { disabled });

  try {
    const now = serverNow();
    await firestore.runTransaction(async (transaction) => {
      const previous = await transaction.get(userRef);
      const prev = previous.data();
      // The second-approver wait starts when admin power starts; it is cleared when it ends.
      const privilegedSince = !isActiveAdmin(command)
        ? FieldValue.delete()
        : isActiveAdmin(prev) ? (prev?.privilegedSince ?? FieldValue.delete()) : now;
      transaction.set(userRef, {
        uid: command.uid, displayName: user.displayName ?? user.email ?? "Operator", email: user.email ?? null,
        roleId: command.roleId, scope: "platform", franchiseId: null, territoryIds: [], status: command.status,
        privilegedSince,
        createdAt: prev?.createdAt ?? now, createdBy: prev?.createdBy ?? actor.uid,
        updatedAt: now, updatedBy: actor.uid, version: Number(prev?.version ?? 0) + 1,
      }, { merge: true });
      transaction.create(firestore.collection(COLLECTIONS.auditEvents).doc(), {
        action: "access.operator-updated", actorUid: actor.uid, actorRoleId: actor.roleId,
        resourceType: "user", resourceId: command.uid,
        before: previous.exists ? { roleId: prev?.roleId, status: prev?.status } : null,
        after: { roleId: command.roleId, status: command.status }, reason: command.reason, at: now, schemaVersion: 1,
        ...(approval ? { approvedBy: actor.uid, proposedBy: approval.proposedBy, adminRequestId: approval.requestId } : {}),
      });
      if (granted) {
        transaction.set(firestore.collection(COLLECTIONS.riskAlerts).doc(), {
          kind: "operator-access-granted", severity: "high", status: "open", orgId: null,
          summary: `${user.email ?? command.uid} was made ${command.roleId === "platform-owner" ? "Platform Owner" : "Super Admin"}.`,
          detail: { uid: command.uid, roleId: command.roleId, by: approval?.proposedBy ?? actor.uid, approvedBy: approval ? actor.uid : null, reason: command.reason },
          createdAt: now,
        });
      }
    });
  } catch (error) {
    await auth.setCustomUserClaims(command.uid, previousClaims);
    if (previouslyDisabled !== disabled) await auth.updateUser(command.uid, { disabled: previouslyDisabled });
    throw error;
  }
  await auth.revokeRefreshTokens(command.uid);
  return { uid: command.uid, roleId: command.roleId, status: command.status };
}

export const setOperatorAccess = functions.runWith({ enforceAppCheck: process.env.FUNCTIONS_EMULATOR !== "true" }).https.onCall(async (data, context) => {
  try {
    const actor = await requireActor(context);
    if (actor.roleId !== "platform-owner") throw notPermitted("manage Super Admin access");
    const command = parse(data);
    if (command.uid === actor.uid && command.status !== "active") throw invalidInput("You cannot suspend or disable your own account.");

    const before = (await db().collection(COLLECTIONS.users).doc(command.uid).get()).data();
    await assertKeepsAnOwner(command, before);
    if (raisesPrivilege(before, command) && (await anotherAdminCanApprove(actor.uid, command.uid))) {
      const who = before?.email ?? (await getAuth(app()).getUser(command.uid)).email ?? command.uid;
      return await openAdminRequest(actor, {
        kind: "operator-access",
        payload: { ...command },
        summary: `Make ${who} ${command.roleId === "platform-owner" ? "Platform Owner" : "Super Admin"}`,
        reason: command.reason,
        subjectUid: command.uid,
      });
    }
    return await applyOperatorAccess(command, actor);
  } catch (error) {
    logCallableFailure("setOperatorAccess", error, { uid: context.auth?.uid ?? null, correlationId: correlationIdOf(context) });
    const domain = error instanceof DomainError ? error : new DomainError("INTERNAL", "Access could not be updated.", { nextStep: "Try again. If this continues, contact platform engineering." });
    throw new functions.https.HttpsError(domain.httpsCode as functions.https.FunctionsErrorCode, domain.operatorMessage, domain.toOperatorPayload());
  }
});

function parseReset(data: unknown) {
  if (!data || typeof data !== "object") throw invalidInput("The reset request is invalid.");
  const value = data as Record<string, unknown>;
  const uid = typeof value.uid === "string" ? value.uid.trim() : "";
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(uid)) throw invalidInput("A valid user ID is required.");
  if (reason.length < 10 || reason.length > 1000) throw invalidInput("A reason of 10-1000 characters is required.");
  if (!isWellFormed(reason)) throw invalidInput("The reason contains invalid characters.");
  return { uid, reason };
}

/**
 * An operator lost their authenticator app (new phone, app deleted): the
 * Platform Owner removes every second factor from the account and signs it
 * out everywhere. At the next console sign-in the operator gets the one-time
 * authenticator setup screen again. Only console operators can be reset, never
 * yourself (a Platform Owner who lost their own phone uses
 * firebase/scripts/reset-operator-authenticator.mjs with the project owner's
 * login). Audited as access.operator-mfa-reset.
 */
export const resetOperatorAuthenticator = functions.runWith({ enforceAppCheck: process.env.FUNCTIONS_EMULATOR !== "true" }).https.onCall(async (data, context) => {
  try {
    const actor = await requireActor(context);
    if (actor.roleId !== "platform-owner") throw notPermitted("reset an operator's authenticator");
    const command = parseReset(data);
    if (command.uid === actor.uid) throw invalidInput("You can't reset your own authenticator here. Ask another Platform Owner, or use the reset script.");

    const firestore = db();
    const userRef = firestore.collection(COLLECTIONS.users).doc(command.uid);
    const operator = await userRef.get();
    const role = operator.data()?.roleId;
    if (!operator.exists || !ROLES.includes(role)) throw invalidInput("Only console operators have an authenticator to reset.");

    const auth = getAuth(app());
    const user = await auth.getUser(command.uid);
    const factors = user.multiFactor?.enrolledFactors ?? [];
    await auth.updateUser(command.uid, { multiFactor: { enrolledFactors: null } });
    await auth.revokeRefreshTokens(command.uid);

    await firestore.collection(COLLECTIONS.auditEvents).add({
      action: "access.operator-mfa-reset", actorUid: actor.uid, actorRoleId: actor.roleId,
      resourceType: "user", resourceId: command.uid,
      before: { factors: factors.map((f) => f.factorId) }, after: { factors: [] },
      reason: command.reason, at: serverNow(), schemaVersion: 1,
    });
    return { uid: command.uid, removedFactors: factors.length };
  } catch (error) {
    logCallableFailure("resetOperatorAuthenticator", error, { uid: context.auth?.uid ?? null, correlationId: correlationIdOf(context) });
    const domain = error instanceof DomainError ? error : new DomainError("INTERNAL", "The authenticator could not be reset.", { nextStep: "Try again. If this continues, contact platform engineering." });
    throw new functions.https.HttpsError(domain.httpsCode as functions.https.FunctionsErrorCode, domain.operatorMessage, domain.toOperatorPayload());
  }
});
