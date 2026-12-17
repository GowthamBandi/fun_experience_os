/**
 * Moving an organizer to a new owner: two different admins, a 48-hour
 * objection window, then the hourly job completes it.
 */
import { adminCtx, call, callCode, commerce, db, getDoc, phoneCtx, rid, seedMembership, uniq } from "./commerce-helpers";
import * as identity from "../src/identity";
import { OBJECTION_WINDOW_MS, completeOwnerTransfers } from "../src/identity/ownerTransfer";

jest.setTimeout(120_000);
void commerce;

async function setup() {
  const orgId = uniq("org");
  const oldOwner = uniq("own");
  const newOwner = uniq("new");
  await db().collection("organizers").doc(orgId).set({ id: orgId, status: "active", name: "Lake Co", ownerUid: oldOwner });
  await seedMembership(orgId, oldOwner, { role: "owner", permissions: ["tickets.scan"], eventIds: "all" });
  await db().collection("users").doc(newOwner).set({ uid: newOwner, phone: "+919800000001" });
  return { orgId, oldOwner, newOwner };
}

type Transfer = { status: string; effectiveAt: { toMillis(): number } | null; approvedBy: string | null };

async function proposeAndApprove() {
  const s = await setup();
  const a1 = uniq("admin");
  const a2 = uniq("admin");
  const p = await call<{ transferId: string; status: string }>(
    identity.proposeOwnerTransfer,
    { requestId: rid(), orgId: s.orgId, toUid: s.newOwner, identityCheck: "Video call; PAN and Aadhaar match KYC on file", note: "Old phone stolen" },
    adminCtx(a1)
  );
  expect(p.status).toBe("proposed");
  // The proposer can't approve their own proposal.
  expect(await callCode(identity.approveOwnerTransfer, { requestId: rid(), transferId: p.transferId, note: "Looks fine" }, adminCtx(a1))).toBe("NOT_PERMITTED");
  const ok = await call<{ status: string; effectiveAt: string }>(identity.approveOwnerTransfer, { requestId: rid(), transferId: p.transferId, note: "Checked" }, adminCtx(a2));
  expect(ok.status).toBe("waiting");
  return { ...s, transferId: p.transferId, a1, a2 };
}

describe("owner transfer", () => {
  test("two admins, 48-hour wait, then the new owner takes over and the old owner loses access", async () => {
    const s = await proposeAndApprove();
    const t = (await getDoc<Transfer>(`ownershipTransfers/${s.transferId}`))!;
    expect(t.effectiveAt!.toMillis()).toBeGreaterThan(Date.now() + OBJECTION_WINDOW_MS - 60_000);

    // Both owners are told.
    const told = await db().collection("userNotifications").where("recipientUid", "in", [s.oldOwner, s.newOwner]).get();
    expect(new Set(told.docs.map((d) => d.data().recipientUid))).toEqual(new Set([s.oldOwner, s.newOwner]));

    // Not yet: nothing changes before the window ends.
    await completeOwnerTransfers();
    expect((await getDoc<{ ownerUid: string }>(`organizers/${s.orgId}`))!.ownerUid).toBe(s.oldOwner);

    await completeOwnerTransfers(Date.now() + OBJECTION_WINDOW_MS + 60_000);
    expect((await getDoc<{ ownerUid: string }>(`organizers/${s.orgId}`))!.ownerUid).toBe(s.newOwner);
    expect((await getDoc<{ role: string; status: string }>(`memberships/${s.orgId}__${s.newOwner}`))!).toMatchObject({ role: "owner", status: "active" });
    expect((await getDoc<{ status: string }>(`memberships/${s.orgId}__${s.oldOwner}`))!.status).toBe("revoked");
    expect((await getDoc<Transfer>(`ownershipTransfers/${s.transferId}`))!.status).toBe("completed");
    const audit = await db().collection("auditEvents").where("resourceId", "==", s.transferId).get();
    expect(audit.docs.map((d) => d.data().action).sort()).toEqual([
      "organizer.owner-transfer-approved",
      "organizer.owner-transfer-completed",
      "organizer.owner-transfer-proposed",
    ]);
  });

  test("the old owner can object within the window; it never completes", async () => {
    const s = await proposeAndApprove();
    // The app's banner: only the old owner sees the move, and only what the banner needs.
    const mine = await call<{ moves: Array<Record<string, unknown>> }>(identity.myOwnerMoves, {}, phoneCtx(s.oldOwner));
    expect(mine.moves).toEqual([{ transferId: s.transferId, orgId: s.orgId, orgName: "Lake Co", effectiveAt: expect.any(String) }]);
    expect((await call<{ moves: unknown[] }>(identity.myOwnerMoves, {}, phoneCtx(s.newOwner))).moves).toEqual([]);
    expect(await callCode(identity.objectOwnerTransfer, { transferId: s.transferId, reason: "not me" }, phoneCtx(s.newOwner))).toBe("NOT_PERMITTED");
    await call(identity.objectOwnerTransfer, { transferId: s.transferId, reason: "I still have my phone" }, phoneCtx(s.oldOwner));
    await completeOwnerTransfers(Date.now() + OBJECTION_WINDOW_MS + 60_000);
    expect((await getDoc<{ ownerUid: string }>(`organizers/${s.orgId}`))!.ownerUid).toBe(s.oldOwner);
    expect((await getDoc<Transfer>(`ownershipTransfers/${s.transferId}`))!.status).toBe("objected");
    expect((await call<{ moves: unknown[] }>(identity.myOwnerMoves, {}, phoneCtx(s.oldOwner))).moves).toEqual([]);
    expect(await getDoc(`riskAlerts/owner-transfer-objected_${s.transferId}`)).toMatchObject({ kind: "owner-transfer-objected" });
  });

  test("an admin can cancel; only one open move per organizer; only admins propose", async () => {
    const s = await setup();
    const admin = adminCtx(uniq("admin"));
    const input = { orgId: s.orgId, toUid: s.newOwner, identityCheck: "Video call; KYC documents match", note: "Lost phone" };
    expect(await callCode(identity.proposeOwnerTransfer, { requestId: rid(), ...input }, phoneCtx(s.newOwner))).toBe("NOT_PERMITTED");
    const p = await call<{ transferId: string }>(identity.proposeOwnerTransfer, { requestId: rid(), ...input }, admin);
    expect(await callCode(identity.proposeOwnerTransfer, { requestId: rid(), ...input }, admin)).toBe("CONFLICT");
    await call(identity.cancelOwnerTransfer, { requestId: rid(), transferId: p.transferId, note: "Owner called support" }, admin);
    expect((await getDoc<Transfer>(`ownershipTransfers/${p.transferId}`))!.status).toBe("cancelled");
    // A new move is possible again.
    await call(identity.proposeOwnerTransfer, { requestId: rid(), ...input }, admin);
  });

  test("the new owner must exist, have a phone and not be blocked", async () => {
    const s = await setup();
    const admin = adminCtx(uniq("admin"));
    const base = { orgId: s.orgId, identityCheck: "Video call; KYC documents match", note: "Lost phone" };
    expect(await callCode(identity.proposeOwnerTransfer, { requestId: rid(), ...base, toUid: uniq("ghost") }, admin)).toBe("NOT_FOUND");
    await db().collection("accountStatus").doc(s.newOwner).set({ status: "blocked" });
    expect(await callCode(identity.proposeOwnerTransfer, { requestId: rid(), ...base, toUid: s.newOwner }, admin)).toBe("PRECONDITION");
    expect(await callCode(identity.proposeOwnerTransfer, { requestId: rid(), ...base, toUid: s.oldOwner }, admin)).toBe("INVALID_INPUT");
  });
});
