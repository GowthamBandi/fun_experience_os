import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CALLABLE_CAPABILITY,
  CONSOLE_ROLES,
  CONSOLE_ROUTES,
  isConsoleRoute,
  ROUTE_CAPABILITY,
  can,
  canViewRoute,
  gateSession,
  operatorSecondFactor,
  landingRoute,
  rolesAllowedFor,
  toConsoleRole,
  verificationCooldownRemaining,
  VERIFICATION_EMAIL_COOLDOWN_MS,
  type ConsoleCallable,
} from "@/lib/console/capabilities";
import { NAV, consoleNav } from "@/lib/nav";

const REPO = path.resolve(__dirname, "../../../..");
const backend = (rel: string) => path.join(REPO, rel);
const read = (rel: string) => readFileSync(backend(rel), "utf8");
const haveBackend = existsSync(backend("firebase/functions/src/platform/auth.ts"));

describe("role → capability matrix", () => {
  it("platform owners can do everything, including operator access", () => {
    for (const capability of ["governance.read", "governance.decide", "settlements.read", "audit.read", "access.read", "access.manage"] as const) {
      expect(can("platform-owner", capability)).toBe(true);
    }
  });
  it("super admins govern but cannot manage operator access", () => {
    expect(can("super-admin", "governance.decide")).toBe(true);
    expect(can("super-admin", "access.read")).toBe(true);
    expect(can("super-admin", "access.manage")).toBe(false);
  });
  it("auditors are read-only: audit trail and settlements, no actions", () => {
    expect(can("auditor", "audit.read")).toBe(true);
    expect(can("auditor", "settlements.read")).toBe(true);
    for (const capability of ["governance.read", "governance.decide", "access.read", "access.manage"] as const) {
      expect(can("auditor", capability)).toBe(false);
    }
  });
  it("no role (or an unknown role) can do nothing", () => {
    expect(can(null, "audit.read")).toBe(false);
    expect(toConsoleRole("customer")).toBeNull();
    expect(toConsoleRole("organizer-owner")).toBeNull();
    expect(toConsoleRole(undefined)).toBeNull();
    expect(toConsoleRole("auditor")).toBe("auditor");
  });
});

describe("callable parity with the backend", () => {
  it("every requireAdmin callable is allowed for exactly platform-owner and super-admin", () => {
    for (const callable of Object.keys(CALLABLE_CAPABILITY) as ConsoleCallable[]) {
      if (["setOperatorAccess", "resetOperatorAuthenticator", "revealPayoutAccount", "setPayoutTaxes", "buildPayoutFile"].includes(callable)) continue;
      expect(rolesAllowedFor(callable)).toEqual(["platform-owner", "super-admin"]);
    }
  });
  it("setOperatorAccess and resetOperatorAuthenticator are platform-owner only", () => {
    expect(rolesAllowedFor("setOperatorAccess")).toEqual(["platform-owner"]);
    expect(rolesAllowedFor("resetOperatorAuthenticator")).toEqual(["platform-owner"]);
  });
  it("revealPayoutAccount, setPayoutTaxes and buildPayoutFile are platform-owner only (the server checks roleId too)", () => {
    for (const c of ["revealPayoutAccount", "setPayoutTaxes", "buildPayoutFile"] as const) expect(rolesAllowedFor(c)).toEqual(["platform-owner"]);
  });

  it.skipIf(!haveBackend)("ADMIN_ROLES in platform/auth.ts matches the console's decide roles", () => {
    const source = read("firebase/functions/src/platform/auth.ts");
    const match = source.match(/ADMIN_ROLES\s*=\s*\[([^\]]*)\]/);
    expect(match).not.toBeNull();
    const roles = [...match![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(roles.sort()).toEqual(rolesAllowedFor("decideCase").sort());
  });

  it.skipIf(!haveBackend)("every console callable that the backend guards with requireAdmin is mapped to governance.decide", () => {
    const files = [
      "firebase/functions/src/governance/callables.ts",
      "firebase/functions/src/commerce/functions.ts",
      "firebase/functions/src/catalog/events.ts",
      "firebase/functions/src/catalog/reviews.ts",
    ].map(read).join("\n");
    const guarded = ["decideCase", "setMarketplaceEntityStatus", "reissueOrganizerCode", "decideRefund", "buildSettlement", "decideSettlement", "proposeCommercialAgreement", "decideCommercialAgreement"];
    for (const name of guarded) {
      expect(files).toMatch(new RegExp(`export const ${name}\\b`));
      expect(CALLABLE_CAPABILITY[name as ConsoleCallable]).toBe("governance.decide");
    }
    expect(files).toContain('requireAdmin(context, "cancel events")');
    expect(files).toContain('requireAdmin(context, "moderate reviews")');
  });

  it.skipIf(!haveBackend)("setOperatorAccess requires platform-owner and accepts exactly the console roles", () => {
    const source = read("firebase/functions/src/auth/operatorAccess.ts");
    expect(source).toMatch(/actor\.roleId !== "platform-owner"/);
    const roles = [...(source.match(/const ROLES\s*=\s*\[([^\]]*)\]/)![1]!.matchAll(/"([^"]+)"/g))].map((m) => m[1]);
    expect(roles.sort()).toEqual([...CONSOLE_ROLES].sort());
  });

  it.skipIf(!existsSync(backend("firebase/firestore/firestore.rules")))("Firestore rules let auditors read what the auditor screens show, and nothing the console hides from them", () => {
    const rules = read("firebase/firestore/firestore.rules");
    expect(rules).toMatch(/function isAdmin\(\)[^\n]*\['platform-owner', 'super-admin'\]/);
    expect(rules).toMatch(/function isAuditor\(\)[^\n]*'auditor'/);
    const auditorCollections = [...rules.matchAll(/match \/(\w+)\/\{[^}]+\}\s*\{[^}]*isAuditor\(\)/g)].map((m) => m[1]);
    // Screens an auditor can open (/audit, /settlements) read exactly these collections.
    expect(auditorCollections).toEqual(expect.arrayContaining(["auditEvents", "settlements"]));
    // Governance collections stay admin-only, matching can("auditor", "governance.read") === false.
    for (const adminOnly of ["governanceCases", "organizers", "refunds", "reviews", "users", "events"]) {
      expect(auditorCollections).not.toContain(adminOnly);
    }
  });
});

describe("route guard", () => {
  it("every governance route has a capability", () => {
    for (const route of CONSOLE_ROUTES) expect(ROUTE_CAPABILITY[route]).toBeDefined();
    expect(Object.keys(ROUTE_CAPABILITY).sort()).toEqual([...CONSOLE_ROUTES].sort());
  });
  it("admins see every governance route; auditors only audit, settlements and compliance/health views", () => {
    for (const item of NAV) {
      expect(canViewRoute("platform-owner", item.href)).toBe(true);
      expect(canViewRoute("super-admin", item.href)).toBe(true);
    }
    expect(consoleNav("auditor").map((item) => item.href)).toEqual(["/settlements", "/audit", "/legal-holds", "/system"]);
    expect(canViewRoute("auditor", "/")).toBe(false);
    expect(canViewRoute("auditor", "/refunds")).toBe(false);
    expect(canViewRoute("auditor", "/operators")).toBe(false);
    expect(canViewRoute("auditor", "/audit?x=1")).toBe(true);
  });
  it("unknown roles and unknown routes never open anything", () => {
    expect(canViewRoute("auditor", "/missions")).toBe(false);
    expect(canViewRoute(null, "/missions")).toBe(false);
    expect(canViewRoute(null, "/")).toBe(false);
  });
  it("new console routes are governed and fail closed", () => {
    expect(canViewRoute("super-admin", "/live")).toBe(true);
    expect(canViewRoute("super-admin", "/revenue")).toBe(true);
    expect(canViewRoute("super-admin", "/partners/org123")).toBe(true);
    expect(canViewRoute("super-admin", "/customers/uid9")).toBe(true);
    expect(canViewRoute("auditor", "/live")).toBe(false);
    expect(canViewRoute("super-admin", "/missions")).toBe(false);
    expect(isConsoleRoute("/missions/abc")).toBe(false);
  });
  it("every nav item is a console route and vice versa", () => {
    expect(NAV.map((n) => n.href).sort()).toEqual([...CONSOLE_ROUTES].sort());
  });
  it("lands each role on a page it can open", () => {
    expect(landingRoute("platform-owner")).toBe("/");
    expect(landingRoute("super-admin")).toBe("/");
    expect(landingRoute("auditor")).toBe("/audit");
    expect(landingRoute(null)).toBe("/login");
    for (const role of CONSOLE_ROLES) expect(canViewRoute(role, landingRoute(role))).toBe(true);
  });
});

describe("session gate", () => {
  const verified = (claims: Record<string, unknown>) => gateSession({ emailVerified: true, claims, secondFactor: "ok" });
  it("ready for the three console roles when verified and active", () => {
    for (const role of CONSOLE_ROLES) expect(verified({ roleId: role })).toEqual({ state: "ready", role });
  });
  it("accepts the legacy `role` claim like the server", () => {
    expect(verified({ role: "super-admin" })).toEqual({ state: "ready", role: "super-admin" });
  });
  it("unverified email takes precedence over role checks (server refuses first)", () => {
    expect(gateSession({ emailVerified: false, claims: { roleId: "super-admin" }, secondFactor: "ok" })).toEqual({ state: "unverified", role: "super-admin" });
    expect(gateSession({ emailVerified: false, claims: {}, secondFactor: "ok" })).toEqual({ state: "unverified", role: null });
  });
  it("disabled accounts are disabled even when unverified", () => {
    expect(gateSession({ emailVerified: false, claims: { roleId: "platform-owner", disabled: true }, secondFactor: "ok" }).state).toBe("disabled");
    expect(verified({ roleId: "super-admin", disabled: true }).state).toBe("disabled");
  });
  it("verified with no role claim → no-role (ask a platform owner)", () => {
    expect(verified({})).toEqual({ state: "no-role", role: null });
    expect(verified({ roleId: "  " })).toEqual({ state: "no-role", role: null });
  });
  it("verified with an unsupported role → unsupported-role", () => {
    expect(verified({ roleId: "customer" })).toEqual({ state: "unsupported-role", role: null, rawRole: "customer" });
  });
});

describe("operator second factor (authenticator app)", () => {
  const live = { emulatorProjectId: null };
  it("a session signed in with the authenticator code is ok", () => {
    expect(operatorSecondFactor({ claims: { firebase: { sign_in_second_factor: "totp" } }, email: "a@ops.in", enrolledFactorIds: ["totp"], ...live })).toBe("ok");
  });
  it("enrolled but this session skipped it (an older sign-in) → sign in again", () => {
    expect(operatorSecondFactor({ claims: {}, email: "a@ops.in", enrolledFactorIds: ["totp"], ...live })).toBe("sign-in-again");
  });
  it("not enrolled → set up the authenticator app; an SMS factor doesn't count", () => {
    expect(operatorSecondFactor({ claims: {}, email: "a@ops.in", enrolledFactorIds: [], ...live })).toBe("enroll");
    expect(operatorSecondFactor({ claims: { firebase: { sign_in_second_factor: "phone" } }, email: "a@ops.in", enrolledFactorIds: ["phone"], ...live })).toBe("enroll");
  });
  it("seeded @pulse.test logins skip it only against a local demo- emulator project (like the server)", () => {
    expect(operatorSecondFactor({ claims: {}, email: "admin@pulse.test", enrolledFactorIds: [], emulatorProjectId: "demo-experience-os" })).toBe("ok");
    expect(operatorSecondFactor({ claims: {}, email: "admin@pulse.test", enrolledFactorIds: [], emulatorProjectId: null })).toBe("enroll");
    expect(operatorSecondFactor({ claims: {}, email: "admin@pulse.test", enrolledFactorIds: [], emulatorProjectId: "experience-os-staging" })).toBe("enroll");
    expect(operatorSecondFactor({ claims: {}, email: "a@ops.in", enrolledFactorIds: [], emulatorProjectId: "demo-experience-os" })).toBe("enroll");
  });
  it("the gate asks for it only once everything else is fine", () => {
    const g = (secondFactor: "ok" | "enroll" | "sign-in-again", claims: Record<string, unknown> = { roleId: "super-admin" }, emailVerified = true) =>
      gateSession({ emailVerified, claims, secondFactor }).state;
    expect(g("enroll")).toBe("enroll-second-factor");
    expect(g("sign-in-again")).toBe("second-factor-required");
    expect(g("enroll", { roleId: "super-admin", disabled: true })).toBe("disabled");
    expect(g("enroll", { roleId: "super-admin" }, false)).toBe("unverified");
    expect(g("enroll", {})).toBe("no-role");
    expect(g("enroll", { roleId: "customer" })).toBe("unsupported-role");
  });
});

describe("verification email cooldown", () => {
  it("allows the first send and throttles repeats", () => {
    expect(verificationCooldownRemaining(null, 1_000)).toBe(0);
    expect(verificationCooldownRemaining(1_000, 1_000)).toBe(VERIFICATION_EMAIL_COOLDOWN_MS);
    expect(verificationCooldownRemaining(1_000, 1_000 + VERIFICATION_EMAIL_COOLDOWN_MS)).toBe(0);
  });
});

describe("compliance and system routes", () => {
  it("legal holds and system health are readable by admins and auditors; only admins place holds", async () => {
    const { canViewRoute, rolesAllowedFor } = await import("@/lib/console/capabilities");
    for (const route of ["/legal-holds", "/system"]) {
      expect(canViewRoute("platform-owner", route)).toBe(true);
      expect(canViewRoute("super-admin", route)).toBe(true);
      expect(canViewRoute("auditor", route)).toBe(true);
      expect(canViewRoute(null, route)).toBe(false);
    }
    expect(rolesAllowedFor("setLegalHold")).toEqual(["platform-owner", "super-admin"]);
  });
});

describe("⌘K entity search by role", () => {
  it("is admin-only; auditors search pages alone", async () => {
    const { canSearchEntities, canViewRoute } = await import("@/lib/console/capabilities");
    expect(canSearchEntities("platform-owner")).toBe(true);
    expect(canSearchEntities("super-admin")).toBe(true);
    expect(canSearchEntities("auditor")).toBe(false);
    expect(canSearchEntities(null)).toBe(false);
    // Auditors get the RoleRestricted screen on entity 360s rather than a read error.
    expect(canViewRoute("auditor", "/partners/org_1")).toBe(false);
    expect(canViewRoute("auditor", "/events/ev_1")).toBe(false);
  });
});

describe("notification center and account controls", () => {
  it("announcements.manage and accounts.moderate belong to platform owners and super admins only", () => {
    for (const capability of ["announcements.manage", "accounts.moderate"] as const) {
      expect(can("platform-owner", capability)).toBe(true);
      expect(can("super-admin", capability)).toBe(true);
      expect(can("auditor", capability)).toBe(false);
      expect(can(null, capability)).toBe(false);
    }
  });
  it("every notification-center callable maps to its capability", () => {
    for (const name of ["saveAnnouncement", "setAnnouncementStatus", "previewAudience", "getAnnouncementStats", "sendNotification", "cancelScheduledNotification", "saveTemplate", "deleteTemplate", "searchAccounts"] as const) {
      expect(CALLABLE_CAPABILITY[name]).toBe("announcements.manage");
    }
    expect(CALLABLE_CAPABILITY.setAccountStatus).toBe("accounts.moderate");
    expect(rolesAllowedFor("setAccountStatus")).toEqual(["platform-owner", "super-admin"]);
  });
  it("/notifications and its sub-routes need announcements.manage; auditors can't open them", () => {
    for (const path of ["/notifications", "/notifications/announcements", "/notifications/announcements/new", "/notifications/announcements/a1/edit", "/notifications/send", "/notifications/templates"]) {
      expect(canViewRoute("super-admin", path)).toBe(true);
      expect(canViewRoute("platform-owner", path)).toBe(true);
      expect(canViewRoute("auditor", path)).toBe(false);
    }
    expect(NAV.find((n) => n.href === "/notifications")?.group).toBe("Engage");
  });
  it.skipIf(!haveBackend || !read("firebase/functions/src/platform/auth.ts").includes("ADMIN_CAPABILITIES"))("the backend grants the same two capabilities", () => {
    const source = read("firebase/functions/src/platform/auth.ts");
    expect(source).toContain("announcements.manage");
    expect(source).toContain("accounts.moderate");
  });
});
