import type { CallableContext } from "firebase-functions/v1/https";
import type { Transaction } from "firebase-admin/firestore";
import { DomainError, notAuthenticated, notPermitted } from "./errors";
import { COLLECTIONS, db, Timestamp } from "./firestore";
import { consumeRateLimit } from "./rateLimit";

export const ADMIN_ROLES = ["platform-owner", "super-admin"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const isAdminRole = (roleId: unknown): roleId is AdminRole => (ADMIN_ROLES as readonly unknown[]).includes(roleId);

/** Every admin callable counts against one per-operator bucket. Far above a person clicking through the console. */
export const ADMIN_ACTION_LIMIT = { limit: 300, windowSeconds: 10 * 60 } as const;

/** An operator granted an admin role this recently can't be the second admin on a two-person decision. */
export const SECOND_APPROVER_WAIT_DAYS = 7;

export interface VerifiedActor {
  uid: string;
  roleId: string;
  email?: string;
}

/**
 * The console operator behind a callable: a verified email, the authenticator
 * second factor, and a token whose role still matches the operator record.
 * Claims live in the ID token for up to an hour, so the record is read on every
 * call: a disabled, suspended or demoted operator is refused at once, not when
 * the token expires. Every call also counts against the operator's rate limit.
 */
export async function requireActor(context: CallableContext): Promise<VerifiedActor> {
  const actor = tokenActor(context);
  await assertOperatorRecordMatches(actor);
  await consumeRateLimit({
    bucket: `admin_${actor.uid}`,
    ...ADMIN_ACTION_LIMIT,
    message: "Too many admin actions in a short time. Wait a few minutes, then try again.",
  });
  return actor;
}

/**
 * Refuses when the operator record (users/{uid}, written with every claim
 * change and never by clients) says the token's role or status is out of date.
 */
export async function assertOperatorRecordMatches(actor: VerifiedActor, tx?: Transaction): Promise<void> {
  const ref = db().collection(COLLECTIONS.users).doc(actor.uid);
  const snap = tx ? await tx.get(ref) : await ref.get();
  if (!snap.exists) return;
  const rec = snap.data() as { roleId?: unknown; status?: unknown };
  if (rec.status !== undefined && rec.status !== "active") throw accessChanged();
  if (rec.roleId !== undefined && rec.roleId !== actor.roleId) throw accessChanged();
}

function accessChanged(): DomainError {
  return new DomainError("NOT_PERMITTED", "Your console access has changed.", {
    nextStep: "Sign out, then sign in again. If you still can't get in, ask the Platform Owner.",
    facts: { reason: "operator-record-changed" },
  });
}

/**
 * The second admin on a two-person decision must hold the admin role for at
 * least SECOND_APPROVER_WAIT_DAYS, so one person can't create a second account
 * and approve their own decisions with it. Operators from before this rule
 * (no privilegedSince) are established.
 */
export async function assertEligibleSecondApprover(uid: string, tx?: Transaction, nowMs = Date.now()): Promise<void> {
  const ref = db().collection(COLLECTIONS.users).doc(uid);
  const snap = tx ? await tx.get(ref) : await ref.get();
  const since = snap.data()?.privilegedSince as Timestamp | undefined;
  if (!since || typeof since.toMillis !== "function") return;
  const readyMs = since.toMillis() + SECOND_APPROVER_WAIT_DAYS * 24 * 60 * 60 * 1000;
  if (nowMs < readyMs) {
    throw new DomainError("NOT_PERMITTED", `Admins added in the last ${SECOND_APPROVER_WAIT_DAYS} days can't give the second approval yet.`, {
      nextStep: "Ask another admin to approve this.",
      facts: { reason: "second-approver-too-new", readyAt: new Date(readyMs).toISOString() },
    });
  }
}

function tokenActor(context: CallableContext): VerifiedActor {
  if (!context.auth) throw notAuthenticated();
  const roleId = String(context.auth.token.roleId ?? context.auth.token.role ?? "");
  const disabled = context.auth.token.disabled === true;
  const emailVerified = context.auth.token.email_verified === true;
  if (disabled || !emailVerified) throw notPermitted("use the admin console");
  if (!hasOperatorSecondFactor(context.auth.token as Record<string, unknown>)) {
    throw new DomainError("NOT_PERMITTED", "Sign in again with your authenticator app code to use the admin console.", {
      nextStep: "Sign out, then sign in: after your password, enter the 6-digit code from your authenticator app.",
      facts: { reason: "second-factor-required" },
    });
  }
  return {
    uid: context.auth.uid,
    roleId,
    email: typeof context.auth.token.email === "string" ? context.auth.token.email : undefined,
  };
}

export async function requireAdmin(context: CallableContext, action: string): Promise<VerifiedActor> {
  // Role first: a non-admin is refused without touching the record or the limiter.
  if (!isAdminRole(tokenActor(context).roleId)) throw notPermitted(action);
  return requireActor(context);
}

/**
 * Named admin capabilities (docs/NOTIFICATION_CENTER_CONTRACT.md §5). Mirrored by
 * the console's lib/console/capabilities.ts MATRIX; its parity test reads this map.
 */
export const ADMIN_CAPABILITIES = {
  /** Announcements, notifications, audience previews and templates. */
  "announcements.manage": ["platform-owner", "super-admin"],
  /** setAccountStatus: pause / block / re-activate Chozo people. */
  "accounts.moderate": ["platform-owner", "super-admin"],
} as const satisfies Record<string, readonly AdminRole[]>;

export type AdminCapability = keyof typeof ADMIN_CAPABILITIES;

/** requireAdmin for a named capability: the caller's role must hold it. */
export async function requireCapability(context: CallableContext, capability: AdminCapability | AdminCapability[]): Promise<VerifiedActor> {
  const wanted = Array.isArray(capability) ? capability : [capability];
  const ok = wanted.some((c) => (ADMIN_CAPABILITIES[c] as readonly string[]).includes(tokenActor(context).roleId));
  if (!ok) throw notPermitted(wanted.join(" or "));
  return requireActor(context);
}

/**
 * True when the operator signed in with their authenticator-app code (the ID
 * token's firebase.sign_in_second_factor is "totp"). An SMS factor doesn't
 * count. The Auth emulator can't do TOTP, so the seeded @pulse.test logins
 * are exempt only in a local emulator on a demo- project: neither can exist
 * on a real project (same guard as the emulator payment provider).
 */
export function hasOperatorSecondFactor(
  token: Record<string, unknown>,
  env: { emulated: boolean; projectId: string } = {
    emulated: process.env.FUNCTIONS_EMULATOR === "true",
    projectId: process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "",
  }
): boolean {
  const fb = (token.firebase ?? {}) as { sign_in_second_factor?: unknown };
  if (fb.sign_in_second_factor === "totp") return true;
  return env.emulated && env.projectId.startsWith("demo-") && typeof token.email === "string" && token.email.endsWith("@pulse.test");
}
