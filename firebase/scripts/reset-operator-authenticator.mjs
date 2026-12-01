#!/usr/bin/env node
/**
 * Out-of-band authenticator reset for a console operator, for the one case
 * the console can't handle: the ONLY Platform Owner lost their authenticator
 * app (the console's resetOperatorAuthenticator needs another Platform Owner).
 *
 *   gcloud auth application-default login          # the Firebase project owner's own login
 *   node firebase/scripts/reset-operator-authenticator.mjs \
 *     --project <exact project id> --uid <operator's Firebase Auth uid> --reason "<why>"
 *
 * Guards:
 * - The project id must be passed explicitly and typed again when prompted.
 * - The account must be a console operator (users/{uid}.roleId is
 *   platform-owner, super-admin or auditor), never a customer.
 * - Removes every second factor, signs the account out everywhere and writes
 *   the same audit event as the console (access.operator-mfa-reset).
 * At the next console sign-in the operator sets up a new authenticator.
 */

import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";

const require = createRequire(new URL("../functions/package.json", import.meta.url));
const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const ROLES = ["platform-owner", "super-admin", "auditor"];

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? (process.argv[i + 1] ?? "").trim() : "";
}

const project = arg("project");
const uid = arg("uid");
const reason = arg("reason");
const fail = (msg) => { console.error(`[reset-authenticator] ABORT: ${msg}`); process.exit(1); };

if (!project) fail("--project is required (the exact Firebase project id).");
if (!/^[A-Za-z0-9_-]{8,128}$/.test(uid)) fail("--uid must be a Firebase Auth uid.");
if (reason.length < 10) fail("--reason of at least 10 characters is required (it goes into the audit log).");
if (project.startsWith("demo-") && !process.env.FIRESTORE_EMULATOR_HOST) fail("demo-* projects exist only in the emulator.");

const rl = createInterface({ input: process.stdin, output: process.stdout });
const typed = (await rl.question(`Type the project id to confirm resetting the authenticator of ${uid} on "${project}": `)).trim();
rl.close();
if (typed !== project) fail("confirmation did not match.");

initializeApp({ projectId: project, credential: applicationDefault() });
const auth = getAuth();
const db = getFirestore();

const operator = await db.collection("users").doc(uid).get();
if (!operator.exists || !ROLES.includes(operator.data()?.roleId)) fail(`${uid} is not a console operator.`);

const user = await auth.getUser(uid).catch(() => fail(`no Firebase Auth user ${uid}.`));
const factors = user.multiFactor?.enrolledFactors ?? [];
await auth.updateUser(uid, { multiFactor: { enrolledFactors: null } });
await auth.revokeRefreshTokens(uid);
await db.collection("auditEvents").add({
  action: "access.operator-mfa-reset", actorUid: "script", actorRoleId: "system", resourceType: "user",
  resourceId: uid, before: { factors: factors.map((f) => f.factorId) }, after: { factors: [] }, reason,
  at: FieldValue.serverTimestamp(), schemaVersion: 1,
});
console.log(`[reset-authenticator] Removed ${factors.length} second factor(s) from ${user.email ?? uid} on ${project} and signed them out.`);
console.log("[reset-authenticator] At the next console sign-in they set up a new authenticator app.");
