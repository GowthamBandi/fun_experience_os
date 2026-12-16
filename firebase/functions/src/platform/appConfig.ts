/**
 * Live switches for the mobile app, set from the super admin.
 * `appConfig/mobile` = { minBuild, maintenance, maintenanceMessage, updatedAt, updatedBy }
 * (public read; written only here, audited).
 *  - minBuild: app builds below this number must update before continuing.
 *  - maintenance: the app shows a "back soon" screen instead of the app.
 *
 * Switching maintenance on or raising minBuild locks people out of the app,
 * so it needs a second admin when one exists (platform/adminRequests.ts).
 * Switching maintenance off, lowering minBuild or editing the message of a
 * maintenance that is already on applies at once.
 */
import { callable, int, str } from "./callable";
import { requireAdmin } from "./auth";
import { db, serverNow } from "./firestore";
import { writeAudit } from "./audit";
import { anotherAdminCanApprove, openAdminRequest } from "./adminRequests";

export const APP_CONFIG_DOC = "appConfig/mobile";

export interface AppConfigChange {
  minBuild: number;
  maintenance: boolean;
  maintenanceMessage: string | null;
  reason: string;
}

export function parseAppConfig(data: unknown): AppConfigChange {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const minBuild = int(d.minBuild, "minBuild", 0, 1_000_000);
  const maintenance = d.maintenance === true;
  const maintenanceMessage = maintenance
    ? str(d.maintenanceMessage ?? "Chozo is getting an upgrade. We'll be back shortly.", "Maintenance message", 5, 300)
    : null;
  const reason = str(d.reason, "Reason", 3, 200);
  return { minBuild, maintenance, maintenanceMessage, reason };
}

/** True when the change keeps more people out of the app than now. */
export function locksPeopleOut(current: { minBuild?: unknown; maintenance?: unknown } | undefined, next: AppConfigChange): boolean {
  const wasMaintenance = current?.maintenance === true;
  const wasMinBuild = typeof current?.minBuild === "number" ? current.minBuild : 0;
  return (next.maintenance && !wasMaintenance) || next.minBuild > wasMinBuild;
}

/** Writes the switches and the audit record. Used directly and by an approved admin request. */
export async function applyAppConfig(
  change: AppConfigChange,
  admin: { uid: string; roleId: string },
  approval: { requestId: string; proposedBy: string } | null = null
) {
  const { reason, ...after } = change;
  const batch = db().batch();
  batch.set(db().doc(APP_CONFIG_DOC), { ...after, updatedAt: serverNow(), updatedBy: admin.uid });
  writeAudit(batch, {
    action: "platform.app-config-set", actorUid: admin.uid, actorRole: `platform:${admin.roleId}`,
    resourceType: "appConfig", resourceId: "mobile", after, reason, source: "operations-console",
    ...(approval ? { approval: { proposedBy: approval.proposedBy, adminRequestId: approval.requestId } } : {}),
  });
  await batch.commit();
  return after;
}

export const setAppConfig = callable(async (data, context) => {
  const admin = await requireAdmin(context, "app.config");
  const change = parseAppConfig(data);
  const current = (await db().doc(APP_CONFIG_DOC).get()).data();
  if (locksPeopleOut(current, change) && (await anotherAdminCanApprove(admin.uid))) {
    const what = [
      change.maintenance && current?.maintenance !== true ? "Switch maintenance mode on" : null,
      change.minBuild > (typeof current?.minBuild === "number" ? current.minBuild : 0) ? `Raise the minimum app build to ${change.minBuild}` : null,
    ].filter(Boolean).join(" and ");
    return openAdminRequest(admin, { kind: "app-config", payload: { ...change }, summary: what, reason: change.reason });
  }
  return applyAppConfig(change, admin);
});
