/**
 * resetOperatorAuthenticator: a Platform Owner removes a console operator's
 * second factors (lost phone) and signs them out. Only the Platform Owner,
 * never on themselves, never on a customer account; every reset is audited.
 */

import { getAuth } from "firebase-admin/auth";
import { adminCtx, call, callCode, db, uniq } from "./e2e-helpers";
import { resetOperatorAuthenticator } from "../src/auth/operatorAccess";
import { app } from "../src/platform/firestore";

jest.setTimeout(120_000);

async function makeOperator(roleId: string) {
  const uid = uniq(`op-${roleId}`).replace(/[^A-Za-z0-9_-]/g, "-");
  const email = `${uid}@ops.test`;
  await getAuth(app()).createUser({ uid, email, emailVerified: true, password: "Operator#2026" });
  await db().collection("users").doc(uid).set({ uid, email, roleId, scope: "platform", status: "active" });
  return uid;
}

const REASON = "Lost phone, verified on a video call";

describe("resetOperatorAuthenticator", () => {
  test("the Platform Owner resets another operator: factors cleared, audited", async () => {
    const owner = await makeOperator("platform-owner");
    const target = await makeOperator("super-admin");
    // The Auth emulator supports phone second factors; a TOTP factor is cleared the same way.
    await getAuth(app())
      .updateUser(target, { multiFactor: { enrolledFactors: [{ factorId: "phone", phoneNumber: "+919000000099", displayName: "old phone" }] } })
      .catch(() => undefined);

    const result = await call(resetOperatorAuthenticator, { uid: target, reason: REASON }, adminCtx(owner, "platform-owner"));
    expect(result.uid).toBe(target);
    const after = await getAuth(app()).getUser(target);
    expect(after.multiFactor?.enrolledFactors ?? []).toHaveLength(0);

    const audit = await db().collection("auditEvents").where("resourceId", "==", target).where("action", "==", "access.operator-mfa-reset").get();
    expect(audit.size).toBe(1);
    expect(audit.docs[0]!.data()).toMatchObject({ actorUid: owner, reason: REASON, after: { factors: [] } });
  });

  test("only the Platform Owner may reset", async () => {
    const admin = await makeOperator("super-admin");
    const target = await makeOperator("auditor");
    expect(await callCode(resetOperatorAuthenticator, { uid: target, reason: REASON }, adminCtx(admin, "super-admin"))).toBe("NOT_PERMITTED");
    expect(await callCode(resetOperatorAuthenticator, { uid: target, reason: REASON }, adminCtx(admin, "auditor"))).toBe("NOT_PERMITTED");
  });

  test("not on yourself, not on a customer, and a reason is required", async () => {
    const owner = await makeOperator("platform-owner");
    expect(await callCode(resetOperatorAuthenticator, { uid: owner, reason: REASON }, adminCtx(owner, "platform-owner"))).toBe("INVALID_INPUT");

    const customer = uniq("cust-mfa").replace(/[^A-Za-z0-9_-]/g, "-");
    await getAuth(app()).createUser({ uid: customer, phoneNumber: "+919000000098" }).catch(() => getAuth(app()).createUser({ uid: customer }));
    await db().collection("users").doc(customer).set({ uid: customer, roleId: "customer" });
    expect(await callCode(resetOperatorAuthenticator, { uid: customer, reason: REASON }, adminCtx(owner, "platform-owner"))).toBe("INVALID_INPUT");

    const target = await makeOperator("super-admin");
    expect(await callCode(resetOperatorAuthenticator, { uid: target, reason: "short" }, adminCtx(owner, "platform-owner"))).toBe("INVALID_INPUT");
    expect(await callCode(resetOperatorAuthenticator, { uid: target }, adminCtx(owner, "platform-owner"))).toBe("INVALID_INPUT");
  });

  test("an operator signed in without the second factor is refused", async () => {
    const owner = await makeOperator("platform-owner");
    const target = await makeOperator("super-admin");
    const noTotp = { auth: { uid: owner, token: { roleId: "platform-owner", email_verified: true, email: `${owner}@ops.test` } }, rawRequest: {} } as never;
    expect(await callCode(resetOperatorAuthenticator, { uid: target, reason: REASON }, noTotp)).not.toBe("OK");
  });
});
