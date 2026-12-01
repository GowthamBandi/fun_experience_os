/**
 * Settlements on autopilot, payout taxes and the bank transfer file.
 *
 * runSettlementCycle (daily, 06:00 IST): every organizer with an approved
 * commercial agreement gets a settlement built on its cadence — weekly
 * (Mondays), fortnightly (the 1st and 16th) or monthly (the 1st) — covering
 * earnings up to the start of that cycle, India time. The request id is the
 * cycle's key, so running daily (or twice) builds each cycle once.
 *
 * setPayoutTaxes (Platform Owner): GST TCS and income-tax TDS rates that
 * every new settlement holds back as tax lines (0 = off until the CA
 * confirms them).
 *
 * buildPayoutFile (Platform Owner, audited): a bank bulk-transfer CSV for
 * approved settlements, with the full account details decrypted. Upload it
 * to the bank, then mark each settlement paid with its UTR.
 */

import { Timestamp, db, serverNow } from "../platform/firestore";
import { DomainError, precondition } from "../platform/errors";
import { writeAudit } from "../platform/audit";
import { C } from "./config";
import { PAYOUT_COLLECTIONS, decryptDetails, type PayoutAccountDoc } from "./payoutAccounts";
import { buildSettlement, type SettlementDoc } from "./settlements";

export type Cadence = "weekly" | "fortnightly" | "monthly";

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/** The cycle [nowMs] falls in, for [cadence]: its key and its start (00:00 IST) as a UTC instant. */
export function cycleFor(cadence: Cadence, nowMs: number): { key: string; startMs: number } {
  const ist = new Date(nowMs + IST_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const d = ist.getUTCDate();
  let startDay: Date;
  if (cadence === "weekly") {
    const sinceMonday = (ist.getUTCDay() + 6) % 7;
    startDay = new Date(Date.UTC(y, m, d) - sinceMonday * DAY_MS);
  } else if (cadence === "fortnightly") {
    startDay = new Date(Date.UTC(y, m, d < 16 ? 1 : 16));
  } else {
    startDay = new Date(Date.UTC(y, m, 1));
  }
  const iso = startDay.toISOString().slice(0, 10);
  return { key: `${cadence}-${iso}`, startMs: startDay.getTime() - IST_MS };
}

const SYSTEM = { uid: "system", roleId: "settlement-cycle" };

export interface CycleSummary {
  organizers: number;
  built: number;
  empty: number;
  existing: number;
  failed: number;
}

/** Builds the current cycle's settlement for every organizer with approved terms. */
export async function runSettlementCycle(nowMs = Date.now()): Promise<CycleSummary> {
  const snap = await db().collection(C.commercialAgreements).where("status", "==", "approved").get();
  const cadenceByOrg = new Map<string, Cadence>();
  for (const d of snap.docs) {
    const a = d.data() as { orgId?: string; payoutCadence?: string };
    if (!a.orgId) continue;
    const c = a.payoutCadence === "weekly" || a.payoutCadence === "fortnightly" || a.payoutCadence === "monthly" ? a.payoutCadence : "weekly";
    cadenceByOrg.set(a.orgId, c);
  }
  const out: CycleSummary = { organizers: cadenceByOrg.size, built: 0, empty: 0, existing: 0, failed: 0 };
  for (const [orgId, cadence] of cadenceByOrg) {
    const { key, startMs } = cycleFor(cadence, nowMs);
    try {
      const requestId = `auto-${key}`;
      const existed = (await db().collection(C.settlements).doc(`stl_${orgId}_${requestId}`.slice(0, 150)).get()).exists;
      const r = await buildSettlement(SYSTEM, { requestId, orgId, periodEnd: new Date(startMs) });
      if (existed) out.existing++;
      else if (r.status === "empty") out.empty++;
      else out.built++;
    } catch {
      out.failed++;
    }
  }
  await db().collection(C.settlementConfig).doc("cycle").set({ lastRunAt: serverNow(), lastSummary: out }, { merge: true });
  return out;
}

/* ----------------------------------------------------------- payout taxes */

type Admin = { uid: string; roleId: string };

/** At most 5% each: GST TCS is 0.5% and TDS 0.1% today; anything far above is a typo. */
export const MAX_PAYOUT_TAX_BPS = 500;

export async function setPayoutTaxes(
  admin: Admin,
  input: { requestId: string; tcsBps: number; tdsBps: number; note: string }
): Promise<{ tcsBps: number; tdsBps: number }> {
  if (admin.roleId !== "platform-owner") throw new DomainError("NOT_PERMITTED", "Only a Platform Owner can change payout taxes.");
  for (const [name, v] of [["TCS", input.tcsBps], ["TDS", input.tdsBps]] as const) {
    if (!Number.isSafeInteger(v) || v < 0 || v > MAX_PAYOUT_TAX_BPS) {
      throw new DomainError("INVALID_INPUT", `${name} must be between 0% (off) and ${MAX_PAYOUT_TAX_BPS / 100}%.`);
    }
  }
  const ref = db().collection(C.settlementConfig).doc("taxes");
  return db().runTransaction(async (tx) => {
    const before = (await tx.get(ref)).data() ?? {};
    tx.set(ref, { tcsBps: input.tcsBps, tdsBps: input.tdsBps, updatedBy: admin.uid, updatedAt: serverNow() }, { merge: true });
    writeAudit(tx, {
      action: "payout-taxes.set",
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: "settlementConfig",
      resourceId: "taxes",
      before: { tcsBps: before.tcsBps ?? 0, tdsBps: before.tdsBps ?? 0 },
      after: { tcsBps: input.tcsBps, tdsBps: input.tdsBps },
      reason: input.note,
      requestId: input.requestId,
      source: "operations-console",
    });
    return { tcsBps: input.tcsBps, tdsBps: input.tdsBps };
  });
}

/* ------------------------------------------------------- bank payout file */

const csvCell = (v: string | number | null | undefined) => {
  const s = v === null || v === undefined ? "" : String(v);
  // Formula injection guard for spreadsheets, then RFC 4180 quoting.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export async function buildPayoutFile(
  admin: Admin,
  input: { settlementIds: string[]; reason: string }
): Promise<{ csv: string; count: number; totalMinor: number; skipped: Array<{ settlementId: string; why: string }> }> {
  if (admin.roleId !== "platform-owner") {
    throw new DomainError("NOT_PERMITTED", "Only a Platform Owner can export full payout details.");
  }
  if (input.settlementIds.length === 0) throw new DomainError("INVALID_INPUT", "Pick at least one approved settlement.");
  if (input.settlementIds.length > 200) throw new DomainError("INVALID_INPUT", "Export at most 200 settlements at a time.");
  const rows: string[] = [["Beneficiary name", "Account number", "IFSC", "UPI ID", "Amount (INR)", "Payment reference", "Narration"].join(",")];
  const skipped: Array<{ settlementId: string; why: string }> = [];
  let total = 0;
  const included: string[] = [];
  for (const id of input.settlementIds) {
    const s = (await db().collection(C.settlements).doc(id).get()).data() as SettlementDoc | undefined;
    if (!s) {
      skipped.push({ settlementId: id, why: "not found" });
      continue;
    }
    if (s.status !== "approved" || !(s.netMinor > 0)) {
      skipped.push({ settlementId: id, why: `status ${s.status}` });
      continue;
    }
    const [a, box] = await Promise.all([
      db().collection(PAYOUT_COLLECTIONS.accounts).doc(s.orgId).get(),
      db().collection(PAYOUT_COLLECTIONS.secrets).doc(s.orgId).get(),
    ]);
    const acct = a.data() as PayoutAccountDoc | undefined;
    if (!acct || acct.status !== "verified" || !box.exists) {
      skipped.push({ settlementId: id, why: "no verified payout account" });
      continue;
    }
    const details = decryptDetails(s.orgId, box.data() as { iv: string; tag: string; data: string });
    const period = s.periodEnd.toDate().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
    const reference = `CHOZO-${id.slice(-10).toUpperCase()}`;
    rows.push(
      [
        csvCell(acct.holderName),
        csvCell(details.accountNumber ?? ""),
        csvCell(acct.ifsc ?? ""),
        csvCell(details.upiId ?? ""),
        csvCell((s.netMinor / 100).toFixed(2)),
        csvCell(reference),
        csvCell(`Chozo payout up to ${period}`),
      ].join(",")
    );
    total += s.netMinor;
    included.push(id);
  }
  const batch = db().batch();
  writeAudit(batch, {
    action: "payout.file-built",
    actorUid: admin.uid,
    actorRole: `platform:${admin.roleId}`,
    resourceType: "settlement",
    resourceId: included.join(",").slice(0, 400) || "none",
    after: { count: included.length, totalMinor: total, skipped: skipped.length },
    reason: input.reason,
    source: "operations-console",
  });
  const now = Timestamp.now();
  for (const id of included) batch.update(db().collection(C.settlements).doc(id), { payoutFileBuiltAt: now, payoutFileBuiltBy: admin.uid });
  await batch.commit();
  if (included.length === 0) throw precondition("None of these settlements can be paid yet.", skipped.map((s) => `${s.settlementId}: ${s.why}`).join("; "));
  return { csv: `${rows.join("\n")}\n`, count: included.length, totalMinor: total, skipped };
}
