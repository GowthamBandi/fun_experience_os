/**
 * Console role → capability mapping (pure, unit-tested).
 *
 * This mirrors the server's authorization so the UI never offers an action
 * the backend will refuse. The server stays the authority:
 *
 *   - requireAdmin()            firebase/functions/src/platform/auth.ts
 *                               ADMIN_ROLES = platform-owner, super-admin
 *   - setOperatorAccess         firebase/functions/src/auth/operatorAccess.ts
 *                               platform-owner only
 *   - requireCapability()       firebase/functions/src/platform/auth.ts
 *                               ADMIN_CAPABILITIES: announcements.manage, accounts.moderate
 *                               (platform-owner, super-admin)
 *   - Firestore rules           isAdmin(): platform-owner, super-admin
 *                               isAuditor(): auditEvents, settlements, ledgerEntries (read only)
 *
 * tests/unit/capabilities.test.ts re-reads those backend files and fails if
 * the roles drift apart.
 */

export const CONSOLE_ROLES = ["platform-owner", "super-admin", "auditor"] as const;
export type ConsoleRole = (typeof CONSOLE_ROLES)[number];

export const ROLE_LABEL: Record<ConsoleRole, string> = {
  "platform-owner": "Platform Owner",
  "super-admin": "Super Admin",
  auditor: "Auditor (read-only)",
};

export type Capability =
  /** Read governance collections (cases, organizers, arenas, events, risk, refunds, reviews, commercials, policies, customers). */
  | "governance.read"
  /** Every requireAdmin() callable: decideCase, setMarketplaceEntityStatus, reissueOrganizerCode, decideRefund, buildSettlement, decideSettlement, adminCancelEvent, moderateReview, propose/decideCommercialAgreement. */
  | "governance.decide"
  | "settlements.read"
  | "audit.read"
  /** List operator accounts (users collection). */
  | "access.read"
  /** setOperatorAccess. */
  | "access.manage"
  /** revealPayoutAccount: full organizer payout details (audited). */
  | "payouts.reveal"
  /** Notification center: announcements, notifications, templates, audience previews (docs/NOTIFICATION_CENTER_CONTRACT.md). */
  | "announcements.manage"
  /** setAccountStatus: pause / block / re-activate a Chozo person. */
  | "accounts.moderate";

const MATRIX: Record<ConsoleRole, readonly Capability[]> = {
  "platform-owner": ["governance.read", "governance.decide", "settlements.read", "audit.read", "access.read", "access.manage", "payouts.reveal", "announcements.manage", "accounts.moderate"],
  "super-admin": ["governance.read", "governance.decide", "settlements.read", "audit.read", "access.read", "announcements.manage", "accounts.moderate"],
  auditor: ["settlements.read", "audit.read"],
};

export function toConsoleRole(raw: unknown): ConsoleRole | null {
  return typeof raw === "string" && (CONSOLE_ROLES as readonly string[]).includes(raw) ? (raw as ConsoleRole) : null;
}

export function can(role: ConsoleRole | null | undefined, capability: Capability): boolean {
  return !!role && MATRIX[role].includes(capability);
}

export function capabilitiesOf(role: ConsoleRole | null | undefined): readonly Capability[] {
  return role ? MATRIX[role] : [];
}

/** Server callable → the capability it requires (documentation + parity tests). */
export const CALLABLE_CAPABILITY = {
  decideCase: "governance.decide",
  setMarketplaceEntityStatus: "governance.decide",
  reissueOrganizerCode: "governance.decide",
  decideRefund: "governance.decide",
  buildSettlement: "governance.decide",
  decideSettlement: "governance.decide",
  adjustSettlement: "governance.decide",
  proposeCustomerCharges: "governance.decide",
  decideCustomerCharges: "governance.decide",
  setFeeWaiver: "governance.decide",
  decideTripRefund: "governance.decide",
  recoverRefund: "governance.decide",
  decideDispute: "governance.decide",
  proposeOwnerTransfer: "governance.decide",
  approveOwnerTransfer: "governance.decide",
  cancelOwnerTransfer: "governance.decide",
  /** Platform Owner only (the server checks roleId): payout tax rates and the bank file with full account details. */
  setPayoutTaxes: "payouts.reveal",
  buildPayoutFile: "payouts.reveal",
  adminCancelEvent: "governance.decide",
  moderateReview: "governance.decide",
  proposeCommercialAgreement: "governance.decide",
  decideCommercialAgreement: "governance.decide",
  setOperatorAccess: "access.manage",
  resetOperatorAuthenticator: "access.manage",
  setLegalHold: "governance.decide",
  reviewTrip: "governance.decide",
  respondSupportRequest: "governance.decide",
  setCategoryCover: "governance.decide",
  decidePayoutAccount: "governance.decide",
  revealPayoutAccount: "payouts.reveal",
  saveAnnouncement: "announcements.manage",
  setAnnouncementStatus: "announcements.manage",
  previewAudience: "announcements.manage",
  getAnnouncementStats: "announcements.manage",
  sendNotification: "announcements.manage",
  cancelScheduledNotification: "announcements.manage",
  saveTemplate: "announcements.manage",
  deleteTemplate: "announcements.manage",
  searchAccounts: "announcements.manage",
  setAccountStatus: "accounts.moderate",
} as const satisfies Record<string, Capability>;

export type ConsoleCallable = keyof typeof CALLABLE_CAPABILITY;

export function rolesAllowedFor(callable: ConsoleCallable): ConsoleRole[] {
  return CONSOLE_ROLES.filter((role) => can(role, CALLABLE_CAPABILITY[callable]));
}

/**
 * ⌘K entity search reads organizers, events, bookings and users, which the rules give admins only.
 * Other roles (auditors) search pages alone, so the palette never shows an unclearable permission error.
 */
export function canSearchEntities(role: ConsoleRole | null | undefined): boolean {
  return can(role, "governance.read");
}

export const CONSOLE_ROUTES = [
  "/",
  "/live",
  "/approvals",
  "/trips",
  "/categories",
  "/partners",
  "/events",
  "/customers",
  "/risk",
  "/support",
  "/reviews",
  "/notifications",
  "/revenue",
  "/refunds",
  "/settlements",
  "/commercials",
  "/charges",
  "/audit",
  "/policies",
  "/legal-holds",
  "/system",
  "/operators",
] as const;

/** Console route → capability needed to open it. Sub-routes inherit. */
export const ROUTE_CAPABILITY: Record<string, Capability> = {
  "/": "governance.read",
  "/live": "governance.read",
  "/revenue": "governance.read",
  "/approvals": "governance.read",
  /** tripDrafts: admin list/get (firestore.rules). */
  "/trips": "governance.read",
  "/categories": "governance.read",
  "/partners": "governance.read",
  "/events": "governance.read",
  "/customers": "governance.read",
  "/risk": "governance.read",
  "/support": "governance.read",
  "/reviews": "governance.read",
  /** announcements / adminNotifications / notificationTemplates: admin reads (firestore.rules). */
  "/notifications": "announcements.manage",
  "/refunds": "governance.read",
  "/settlements": "settlements.read",
  "/commercials": "governance.read",
  /** customerCharges: admin list/get (firestore.rules). */
  "/charges": "governance.read",
  "/policies": "governance.read",
  "/audit": "audit.read",
  "/operators": "access.read",
  /** Admins and auditors read legalHolds / jobRuns (firestore.rules). */
  "/legal-holds": "audit.read",
  "/system": "audit.read",
};

function normalize(pathname: string): string {
  const path = (pathname.split(/[?#]/)[0] ?? "/").replace(/\/+$/, "");
  return path === "" ? "/" : path;
}

export function routeCapability(pathname: string): Capability | null {
  const path = normalize(pathname);
  if (path === "/") return ROUTE_CAPABILITY["/"]!;
  const match = Object.keys(ROUTE_CAPABILITY)
    .filter((route) => route !== "/" && (path === route || path.startsWith(`${route}/`)))
    .sort((a, b) => b.length - a.length)[0];
  return match ? ROUTE_CAPABILITY[match]! : null;
}

/** True when the path is a console route (or a sub-route of one). "/" matches only itself. */
export function isConsoleRoute(pathname: string): boolean {
  const path = normalize(pathname);
  return CONSOLE_ROUTES.some((route) => (route === "/" ? path === "/" : path === route || path.startsWith(`${route}/`)));
}

/** Whether the role may open the route; unknown routes are refused (fail closed). */
export function canViewRoute(role: ConsoleRole | null | undefined, pathname: string): boolean {
  if (!isConsoleRoute(pathname)) return false;
  const capability = routeCapability(pathname);
  return capability ? can(role, capability) : false;
}

/** Where a role lands after sign-in (or when it opens a route it can't see). */
export function landingRoute(role: ConsoleRole | null | undefined): string {
  if (can(role, "governance.read")) return "/";
  if (can(role, "audit.read")) return "/audit";
  return "/login";
}

/* ------------------------------------------------------------- session */

export type SessionGate =
  | { state: "ready"; role: ConsoleRole }
  /** Console role, but no authenticator app set up yet: set it up (one time). */
  | { state: "enroll-second-factor"; role: ConsoleRole }
  /** Authenticator app set up, but this session didn't use it (signed in before setup): sign in again. */
  | { state: "second-factor-required"; role: ConsoleRole }
  /** Signed in, email not verified: offer "send verification email". */
  | { state: "unverified"; role: ConsoleRole | null }
  /** Claims say the account is disabled/suspended. */
  | { state: "disabled"; role: ConsoleRole | null }
  /** Verified, active, but no console role claim at all. */
  | { state: "no-role"; role: null }
  /** Verified, active, with a role claim the console does not support (e.g. a Chozo customer). */
  | { state: "unsupported-role"; role: null; rawRole: string };

/**
 * Decides what a signed-in user sees. Mirrors requireActor()/requireAdmin():
 * the server refuses unverified or disabled accounts before looking at roles,
 * so those states take precedence.
 */
/** Where an operator stands on the authenticator-app second step (see operatorSecondFactor). */
export type SecondFactorStatus = "ok" | "enroll" | "sign-in-again";

/**
 * The console mirrors the server (requireActor, Firestore and Storage rules):
 * an operator session must have signed in with the authenticator-app code
 * (TOTP; the ID token's firebase.sign_in_second_factor). An SMS factor
 * doesn't count. Seeded @pulse.test logins are exempt only against a local
 * emulator on a demo- project, where the Auth emulator can't do TOTP.
 */
export function operatorSecondFactor(input: {
  claims: Record<string, unknown>;
  email: string | null | undefined;
  enrolledFactorIds: string[];
  /** The project id when the console runs against the local emulators; null when live. */
  emulatorProjectId: string | null;
}): SecondFactorStatus {
  const fb = (input.claims.firebase ?? {}) as { sign_in_second_factor?: unknown };
  if (fb.sign_in_second_factor === "totp") return "ok";
  if (input.emulatorProjectId?.startsWith("demo-") && (input.email ?? "").endsWith("@pulse.test")) return "ok";
  return input.enrolledFactorIds.includes("totp") ? "sign-in-again" : "enroll";
}

export function gateSession(input: { emailVerified: boolean; claims: Record<string, unknown>; secondFactor: SecondFactorStatus }): SessionGate {
  const rawRole = String(input.claims.roleId ?? input.claims.role ?? "").trim();
  const role = toConsoleRole(rawRole);
  if (input.claims.disabled === true) return { state: "disabled", role };
  if (!input.emailVerified) return { state: "unverified", role };
  if (role) {
    if (input.secondFactor === "enroll") return { state: "enroll-second-factor", role };
    if (input.secondFactor === "sign-in-again") return { state: "second-factor-required", role };
    return { state: "ready", role };
  }
  if (!rawRole) return { state: "no-role", role: null };
  return { state: "unsupported-role", role: null, rawRole };
}

/** Client-side throttle for "send verification email" (Firebase also rate-limits server-side). */
export const VERIFICATION_EMAIL_COOLDOWN_MS = 60_000;

export function verificationCooldownRemaining(lastSentAt: number | null, now: number, cooldownMs = VERIFICATION_EMAIL_COOLDOWN_MS): number {
  if (lastSentAt === null) return 0;
  return Math.max(0, lastSentAt + cooldownMs - now);
}
