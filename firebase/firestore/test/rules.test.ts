import { initializeTestEnvironment, assertFails, assertSucceeds, RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { TOTP_SIGN_IN } from "./operator-token";
import { readFileSync } from "fs";
import { resolve } from "path";
import { doc, getDoc, getDocs, collection, setDoc } from "firebase/firestore";

const PROJECT_ID = "demo-experience-os";
const RULES_PATH = resolve(__dirname, "../firestore.rules");

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync(RULES_PATH, "utf8"),
      // Emulator address comes from `firebase emulators:exec` (any port config).
      host: (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":")[0],
      port: Number((process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":")[1]),
    },
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

afterEach(async () => {
  await testEnv.clearFirestore();
});

const claims = (roleId: string, extra: Record<string, unknown> = {}) => ({ roleId, email_verified: true, disabled: false, firebase: TOTP_SIGN_IN, ...extra });

async function seed(path: string, value: Record<string, unknown> = { status: "pending" }) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => setDoc(doc(ctx.firestore(), path), value));
}

test("signed-out users cannot read governance data", async () => {
  await seed("governanceCases/case-001");
  await assertFails(getDoc(doc(testEnv.unauthenticatedContext().firestore(), "governanceCases/case-001")));
});

test("unverified, disabled and ordinary users cannot read governance data", async () => {
  await seed("governanceCases/case-001");
  const contexts = [
    testEnv.authenticatedContext("u1", { roleId: "super-admin", email_verified: false }),
    testEnv.authenticatedContext("u2", claims("super-admin", { disabled: true })),
    testEnv.authenticatedContext("u3", claims("organizer")),
  ];
  for (const ctx of contexts) await assertFails(getDoc(doc(ctx.firestore(), "governanceCases/case-001")));
});

test("an admin who signed in without the authenticator-app step can't read governance data", async () => {
  await seed("governanceCases/case-001");
  const noTotp = { roleId: "super-admin", email_verified: true, disabled: false, email: "ops@example.in" };
  const sms = { ...noTotp, firebase: { sign_in_provider: "password", sign_in_second_factor: "phone" } as { sign_in_provider: "password" } };
  for (const token of [noTotp, sms]) {
    await assertFails(getDoc(doc(testEnv.authenticatedContext("admin-no-totp", token).firestore(), "governanceCases/case-001")));
  }
});

test("the seeded @pulse.test admin still reads governance data in this local demo- emulator project (no TOTP there)", async () => {
  await seed("governanceCases/case-001");
  const seedAdmin = { roleId: "platform-owner", email_verified: true, disabled: false, email: "admin@pulse.test" };
  await assertSucceeds(getDoc(doc(testEnv.authenticatedContext("seed-admin", seedAdmin).firestore(), "governanceCases/case-001")));
});

test.each(["platform-owner", "super-admin"])("%s can read and list governance data", async (roleId) => {
  await seed("governanceCases/case-001");
  const firestore = testEnv.authenticatedContext(`uid-${roleId}`, claims(roleId)).firestore();
  await assertSucceeds(getDoc(doc(firestore, "governanceCases/case-001")));
  await assertSucceeds(getDocs(collection(firestore, "governanceCases")));
});

test("ATTACK: an operator disabled or demoted on record loses access with their old token", async () => {
  await seed("governanceCases/case-001");
  // The token still says active super-admin (issued before the change, valid up to an hour).
  const oldToken = claims("super-admin");
  await seed("users/op-disabled", { uid: "op-disabled", roleId: "super-admin", status: "disabled" });
  await seed("users/op-demoted", { uid: "op-demoted", roleId: "auditor", status: "active" });
  await seed("users/op-active", { uid: "op-active", roleId: "super-admin", status: "active" });
  await assertFails(getDoc(doc(testEnv.authenticatedContext("op-disabled", oldToken).firestore(), "governanceCases/case-001")));
  await assertFails(getDoc(doc(testEnv.authenticatedContext("op-demoted", oldToken).firestore(), "governanceCases/case-001")));
  await assertSucceeds(getDoc(doc(testEnv.authenticatedContext("op-active", oldToken).firestore(), "governanceCases/case-001")));
});

test("admin requests waiting for a second admin: admins and auditors read, nobody writes", async () => {
  await seed("adminRequests/req-1", { kind: "app-config", status: "pending" });
  const admin = testEnv.authenticatedContext("admin", claims("super-admin")).firestore();
  await assertSucceeds(getDoc(doc(admin, "adminRequests/req-1")));
  await assertSucceeds(getDoc(doc(testEnv.authenticatedContext("aud", claims("auditor")).firestore(), "adminRequests/req-1")));
  await assertFails(getDoc(doc(testEnv.authenticatedContext("cust", { phone_number: "+919800000000" }).firestore(), "adminRequests/req-1")));
  await assertFails(setDoc(doc(admin, "adminRequests/req-1"), { status: "approved" }));
  await assertFails(setDoc(doc(admin, "kycViewGrants/admin__x__id.pdf"), { expiresAt: new Date(Date.now() + 3_600_000) }));
});

test("admins cannot bypass callable validation with direct writes", async () => {
  const firestore = testEnv.authenticatedContext("admin", claims("super-admin")).firestore();
  await assertFails(setDoc(doc(firestore, "governanceCases/case-001"), { status: "approved" }));
  await assertFails(setDoc(doc(firestore, "organizers/org-001"), { status: "active" }));
  await assertFails(setDoc(doc(firestore, "auditEvents/audit-001"), { actorUid: "forged" }));
});

test("a user can read only their own enabled profile", async () => {
  await seed("users/user-001", { displayName: "Admin" });
  const own = testEnv.authenticatedContext("user-001", claims("organizer")).firestore();
  const other = testEnv.authenticatedContext("user-002", claims("organizer")).firestore();
  await assertSucceeds(getDoc(doc(own, "users/user-001")));
  await assertFails(getDoc(doc(other, "users/user-001")));
  await assertFails(getDocs(collection(own, "users")));
});

test("auditors can read audit events but not governance cases", async () => {
  await seed("auditEvents/audit-001", { action: "governance.case-decided" });
  await seed("governanceCases/case-001");
  const firestore = testEnv.authenticatedContext("auditor", claims("auditor")).firestore();
  await assertSucceeds(getDoc(doc(firestore, "auditEvents/audit-001")));
  await assertFails(getDoc(doc(firestore, "governanceCases/case-001")));
});

test("command receipts and unknown collections remain private", async () => {
  await seed("commandReceipts/request-001", { result: {} });
  await seed("secrets/secret-001", { value: "no" });
  const firestore = testEnv.authenticatedContext("admin", claims("super-admin")).firestore();
  await assertFails(getDoc(doc(firestore, "commandReceipts/request-001")));
  await assertFails(getDoc(doc(firestore, "secrets/secret-001")));
});
