/**
 * The super admin's live switches (`appConfig/mobile`), enforced on the
 * server too, not only by the app's own update/maintenance screens:
 *  - an app build below `minBuild` is refused with UPDATE_REQUIRED;
 *  - during `maintenance` every callable is refused with MAINTENANCE.
 * Platform operators (console, `roleId` claim) are exempt from both, so they
 * can still run the platform during maintenance.
 *
 * The app sends its build with every call as `_app: { build }` (stripped
 * before the handler sees the request). Builds from before this change send
 * nothing and count as LEGACY_APP_BUILD.
 */
import { DomainError } from "./errors";
import { db } from "./firestore";

export const APP_CONFIG_DOC = "appConfig/mobile";

/** The only build that shipped without sending `_app.build`. */
export const LEGACY_APP_BUILD = 1;

/** How long one function instance trusts its last read of the switches. */
const CACHE_MS = 30_000;

export interface LiveAppConfig {
  minBuild: number;
  maintenance: boolean;
  maintenanceMessage: string | null;
}

let cached: { at: number; cfg: LiveAppConfig } | null = null;

export async function liveAppConfig(): Promise<LiveAppConfig> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.cfg;
  const d = (await db().doc(APP_CONFIG_DOC).get()).data() ?? {};
  const cfg: LiveAppConfig = {
    minBuild: Number.isInteger(d.minBuild) ? (d.minBuild as number) : 0,
    maintenance: d.maintenance === true,
    maintenanceMessage: typeof d.maintenanceMessage === "string" ? d.maintenanceMessage : null,
  };
  cached = { at: Date.now(), cfg };
  return cfg;
}

/** After a change in this instance (setAppConfig) and in tests. */
export function forgetAppConfig(): void {
  cached = null;
}

let enforcedForTests: boolean | null = null;
/** Tests: switch the gate off (default in the suite) or on (null = on). */
export function setAppGateEnforcedForTests(v: boolean | null): void {
  enforcedForTests = v;
}

/** The build the app said it is, or LEGACY_APP_BUILD when it sent none. */
export function callerBuild(data: unknown): number {
  const app = data && typeof data === "object" ? (data as Record<string, unknown>)._app : undefined;
  const build = app && typeof app === "object" ? (app as Record<string, unknown>).build : undefined;
  return typeof build === "number" && Number.isInteger(build) && build >= 0 && build <= 1_000_000 ? build : LEGACY_APP_BUILD;
}

/** The request without the `_app` envelope. */
export function withoutAppEnvelope(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data) || !("_app" in data)) return data;
  const { _app: _ignored, ...rest } = data as Record<string, unknown>;
  return rest;
}

const isOperator = (token: Record<string, unknown> | undefined) =>
  typeof (token?.roleId ?? token?.role) === "string" && String(token?.roleId ?? token?.role).length > 0;

/** Refuses the call when the switches say so (see top of file). */
export async function assertAppAllowed(data: unknown, token: Record<string, unknown> | undefined): Promise<void> {
  if (enforcedForTests === false) return;
  if (isOperator(token)) return;
  const cfg = await liveAppConfig();
  if (cfg.maintenance) {
    throw new DomainError("MAINTENANCE", cfg.maintenanceMessage ?? "Chozo is getting an upgrade. We'll be back shortly.", {
      nextStep: "Please try again in a little while.",
    });
  }
  const build = callerBuild(data);
  if (cfg.minBuild > 0 && build < cfg.minBuild) {
    throw new DomainError("UPDATE_REQUIRED", "This version of Chozo is out of date. Please update the app to continue.", {
      nextStep: "Update Chozo from the App Store or Play Store.",
      facts: { minBuild: cfg.minBuild, build },
    });
  }
}
