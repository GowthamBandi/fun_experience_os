/**
 * Organizer settlements (ADR-0005 "Settlements").
 *
 * buildSettlement claims unsettled `organizer_payable` entries created up to
 * `periodEnd` whose event is COMPLETED or, for trips, whose departure has
 * ended or was cancelled (a cancelled departure nets to zero: every capture
 * was refunded in full). Claiming happens in transactions that set
 * `settlementId` only where it is still null and add the claimed amounts to the
 * settlement's running totals in the same commit — so an entry can never be in
 * two settlements, concurrent builds partition the entries, and a crashed
 * build resumes exactly where it stopped (same requestId → same settlement).
 *
 *   netMinor == grossMinor − commissionMinor − refundsMinor + adjustmentsMinor   (always)
 *
 * adjustSettlement: before it is approved (pending approval or on hold), an
 * admin may add named lines: a deduction (negative, e.g. "Marketing fee") or
 * a credit (positive, e.g. "Goodwill bonus"), each with a reason the
 * organizer sees. Removing one is allowed in the same states.
 *
 * decideSettlement: approve / hold / release-hold / mark-paid. Above ₹50,000
 * the admin who approved may not also mark it paid (dual control).
 */

import { Timestamp, db, serverNow } from "../platform/firestore";
import { DomainError, notFound, precondition } from "../platform/errors";
import { writeAudit } from "../platform/audit";
import type { EventDoc } from "../bookings/reserveSeat";
import { T } from "../trips/refs";
import { requireVerifiedPayoutAccount } from "./payoutAccounts";
import { C, CURRENCY, SETTLEMENT_DUAL_CONTROL_MINOR } from "./config";

export type SettlementStatus = "accruing" | "pending-approval" | "approved" | "held" | "paid" | "empty";

export interface SettlementDoc {
  id: string;
  orgId: string;
  periodEnd: Timestamp;
  currency: string;
  grossMinor: number;
  commissionMinor: number;
  refundsMinor: number;
  netMinor: number;
  /** Admin deductions (−) and credits (+) added before approval. */
  adjustments?: SettlementAdjustment[];
  adjustmentsMinor?: number;
  entryCount: number;
  status: SettlementStatus;
  heldFrom?: SettlementStatus | null;
  approvedBy?: string | null;
  paidBy?: string | null;
  payoutReference?: string | null;
  builtBy: string;
  requestId: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface SettlementAdjustment {
  id: string;
  label: string;
  /** Negative = deduction from the payout, positive = credit to it. */
  amountMinor: number;
  /** Shown to the organizer. */
  reason: string;
  addedBy: string;
  addedAt: Timestamp;
}

/** ₹10,00,000 either way per line. */
export const MAX_ADJUSTMENT_MINOR = 100_000_000;
export const MAX_ADJUSTMENTS = 20;

interface LedgerEntryDoc {
  txnId: string;
  kind: "capture" | "refund";
  account: string;
  orgId: string;
  direction: "debit" | "credit";
  amountMinor: number;
  eventId: string | null;
  departureId?: string | null;
  bookingId?: string | null;
  settlementId: string | null;
  txnGrossMinor: number;
  txnCommissionMinor: number;
  createdAt: Timestamp;
}

const CHUNK = 200;

/** Those of [ids] in [collection] whose doc passes [ok], fetched 100 at a time. */
async function idsWhere(collection: string, ids: string[], ok: (data: FirebaseFirestore.DocumentData) => boolean): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const refs = ids.slice(i, i + 100).map((id) => db().collection(collection).doc(id));
    const docs = refs.length ? await db().getAll(...refs) : [];
    for (const d of docs) if (d.exists && ok(d.data()!)) out.add(d.id);
  }
  return out;
}

export async function buildSettlement(
  admin: { uid: string; roleId: string },
  input: { requestId: string; orgId: string; periodEnd: Date }
): Promise<{ settlementId: string | null; status: SettlementStatus; netMinor: number; entryCount: number }> {
  const settlementId = `stl_${input.orgId}_${input.requestId}`.slice(0, 150);
  const sRef = db().collection(C.settlements).doc(settlementId);
  const periodEnd = Timestamp.fromDate(input.periodEnd);

  // Create (or resume) the settlement shell.
  const shell = await db().runTransaction(async (tx) => {
    const s = await tx.get(sRef);
    if (s.exists) return s.data() as SettlementDoc;
    const now = serverNow();
    const doc: SettlementDoc = {
      id: settlementId,
      orgId: input.orgId,
      periodEnd,
      currency: CURRENCY,
      grossMinor: 0,
      commissionMinor: 0,
      refundsMinor: 0,
      netMinor: 0,
      entryCount: 0,
      status: "accruing",
      heldFrom: null,
      approvedBy: null,
      paidBy: null,
      payoutReference: null,
      builtBy: admin.uid,
      requestId: input.requestId,
      createdAt: now,
      updatedAt: now,
    };
    tx.create(sRef, doc);
    return doc;
  });
  if (shell.status !== "accruing") {
    return {
      settlementId: shell.status === "empty" ? null : settlementId,
      status: shell.status,
      netMinor: shell.netMinor,
      entryCount: shell.entryCount,
    };
  }

  // Candidate entries (re-checked inside each claiming transaction).
  const snap = await db()
    .collection(C.ledgerEntries)
    .where("orgId", "==", input.orgId)
    .where("account", "==", "organizer_payable")
    .where("settlementId", "==", null)
    .get();
  const entry = (d: FirebaseFirestore.QueryDocumentSnapshot) => d.data() as LedgerEntryDoc;
  // A booking with a refund request still open waits for the decision.
  const openRefunds = await db()
    .collection(C.refunds)
    .where("orgId", "==", input.orgId)
    .where("status", "in", ["requested", "under-review"])
    .get();
  const disputed = new Set(openRefunds.docs.map((d) => String(d.data().bookingId ?? "")));
  const isDisputed = (d: FirebaseFirestore.QueryDocumentSnapshot) => !!entry(d).bookingId && disputed.has(entry(d).bookingId!);
  // Earnings: credits up to periodEnd. A refund debit belongs with its
  // booking's earnings whenever it was made: it goes in with
  // them, or — when they were already paid out — it claws them back now. It
  // waits only while some of that booking's earnings are still waiting too.
  const credits = snap.docs.filter((d) => entry(d).direction === "credit" && !isDisputed(d));
  const creditsNow = credits.filter((d) => entry(d).createdAt.toMillis() <= periodEnd.toMillis());
  const waiting = new Set(credits.filter((d) => !creditsNow.includes(d)).map((d) => entry(d).bookingId ?? ""));
  const debitsNow = snap.docs.filter((d) => {
    const l = entry(d);
    if (l.direction !== "debit" || isDisputed(d)) return false;
    return l.bookingId ? !waiting.has(l.bookingId) : l.createdAt.toMillis() <= periodEnd.toMillis();
  });
  const candidates = [...creditsNow, ...debitsNow];
  const eventIds = [...new Set(candidates.map((d) => entry(d).eventId).filter((x): x is string => !!x))];
  const departureIds = [...new Set(candidates.map((d) => entry(d).departureId).filter((x): x is string => !!x))];
  const completed = await idsWhere(C.events, eventIds, (e) => (e as EventDoc).status === "completed");
  const nowMs = Date.now();
  const finished = await idsWhere(T.tripDepartures, departureIds, (d) =>
    d.cancelled === true || (d.end instanceof Timestamp && d.end.toMillis() <= nowMs));
  const eligible = candidates
    .filter((d) => {
      const l = entry(d);
      return l.eventId ? completed.has(l.eventId) : !!l.departureId && finished.has(l.departureId);
    })
    .map((d) => d.ref);

  for (let i = 0; i < eligible.length; i += CHUNK) {
    const chunk = eligible.slice(i, i + CHUNK);
    await db().runTransaction(async (tx) => {
      const s = (await tx.get(sRef)).data() as SettlementDoc;
      const entries = await tx.getAll(...chunk);
      let gross = 0;
      let commission = 0;
      let refunds = 0;
      let net = 0;
      let count = 0;
      for (const e of entries) {
        const l = e.data() as LedgerEntryDoc | undefined;
        if (!l || l.settlementId !== null || l.account !== "organizer_payable" || l.orgId !== input.orgId) continue;
        if (l.direction === "credit") {
          gross += l.txnGrossMinor;
          commission += l.txnCommissionMinor;
          net += l.amountMinor;
        } else {
          refunds += l.amountMinor;
          net -= l.amountMinor;
        }
        count++;
        tx.update(e.ref, { settlementId });
      }
      if (count === 0) return;
      tx.update(sRef, {
        grossMinor: s.grossMinor + gross,
        commissionMinor: s.commissionMinor + commission,
        refundsMinor: s.refundsMinor + refunds,
        netMinor: s.netMinor + net,
        entryCount: s.entryCount + count,
        updatedAt: serverNow(),
      });
    });
  }

  return db().runTransaction(async (tx) => {
    const s = (await tx.get(sRef)).data() as SettlementDoc;
    if (s.status !== "accruing") {
      return { settlementId: s.status === "empty" ? null : settlementId, status: s.status, netMinor: s.netMinor, entryCount: s.entryCount };
    }
    if (s.grossMinor - s.commissionMinor - s.refundsMinor + (s.adjustmentsMinor ?? 0) !== s.netMinor) {
      throw new DomainError("INTERNAL", "The settlement didn't reconcile.", { detail: { settlementId } });
    }
    const status: SettlementStatus = s.entryCount === 0 ? "empty" : "pending-approval";
    const now = serverNow();
    tx.update(sRef, { status, updatedAt: now });
    writeAudit(tx, {
      action: "settlement.built",
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: "settlement",
      resourceId: settlementId,
      orgId: input.orgId,
      after: {
        status,
        grossMinor: s.grossMinor,
        commissionMinor: s.commissionMinor,
        refundsMinor: s.refundsMinor,
        netMinor: s.netMinor,
        entryCount: s.entryCount,
      },
      requestId: input.requestId,
      source: "operations-console",
    });
    return { settlementId: status === "empty" ? null : settlementId, status, netMinor: s.netMinor, entryCount: s.entryCount };
  });
}

export type SettlementAction = "approve" | "hold" | "release-hold" | "mark-paid";

/** Refunds took back everything (or more): there is nothing to pay the organizer. */
const nothingToPay = (s: SettlementDoc) =>
  precondition(
    `This settlement nets to ₹${(s.netMinor / 100).toFixed(2)}, so there is nothing to pay.`,
    "Put it on hold; the amount is recovered from the organizer's next earnings."
  );

export async function decideSettlement(
  admin: { uid: string; roleId: string },
  input: { requestId: string; settlementId: string; action: SettlementAction; note: string; payoutReference?: string | null }
): Promise<{ settlementId: string; status: SettlementStatus }> {
  const sRef = db().collection(C.settlements).doc(input.settlementId);
  const receipt = db().collection(C.commandReceipts).doc(`decideSettlement_${admin.uid}_${input.requestId}`);
  return db().runTransaction(async (tx) => {
    const r = await tx.get(receipt);
    if (r.exists) return (r.data() as { result: { settlementId: string; status: SettlementStatus } }).result;
    const snap = await tx.get(sRef);
    if (!snap.exists) throw notFound("We couldn't find that settlement.");
    const s = snap.data() as SettlementDoc;
    const now = serverNow();
    const patch: Record<string, unknown> = { updatedAt: now };
    let next: SettlementStatus;

    switch (input.action) {
      case "approve":
        if (s.status !== "pending-approval") throw precondition("Only a settlement pending approval can be approved.");
        if (!(s.netMinor > 0)) throw nothingToPay(s);
        next = "approved";
        patch.approvedBy = admin.uid;
        patch.approvedAt = now;
        break;
      case "hold":
        if (s.status !== "pending-approval" && s.status !== "approved") throw precondition("This settlement can't be put on hold now.");
        next = "held";
        patch.heldFrom = s.status;
        break;
      case "release-hold":
        if (s.status !== "held") throw precondition("This settlement isn't on hold.");
        next = s.heldFrom ?? "pending-approval";
        patch.heldFrom = null;
        break;
      case "mark-paid": {
        if (s.status !== "approved") throw precondition("Only an approved settlement can be marked paid.");
        if (!(s.netMinor > 0)) throw nothingToPay(s);
        const ref = (input.payoutReference ?? "").trim();
        if (ref.length < 3 || ref.length > 100) {
          throw new DomainError("INVALID_INPUT", "Enter the bank or payout reference for this payment.");
        }
        if (s.netMinor > SETTLEMENT_DUAL_CONTROL_MINOR && s.approvedBy === admin.uid) {
          throw new DomainError("NOT_PERMITTED", "A different admin must mark this settlement as paid.", {
            nextStep: "Settlements above ₹50,000 need two different admins.",
          });
        }
        // Money only goes to an account PULSE operations have verified.
        const account = await requireVerifiedPayoutAccount(tx, s.orgId);
        patch.paidTo = { method: account.method, masked: account.masked, holderName: account.holderName, accountVersion: account.version };
        next = "paid";
        patch.paidBy = admin.uid;
        patch.paidAt = now;
        patch.payoutReference = ref;
        break;
      }
    }
    patch.status = next;
    tx.update(sRef, patch);
    writeAudit(tx, {
      action: `settlement.${input.action}`,
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: "settlement",
      resourceId: input.settlementId,
      orgId: s.orgId,
      before: { status: s.status },
      after: { status: next, netMinor: s.netMinor, payoutReference: patch.payoutReference ?? null },
      reason: input.note,
      requestId: input.requestId,
      source: "operations-console",
    });
    const result = { settlementId: input.settlementId, status: next };
    tx.set(receipt, { command: "decideSettlement", actorUid: admin.uid, requestId: input.requestId, result, at: now });
    return result;
  });
}

/**
 * Adds (op "add") or removes (op "remove") a deduction/credit line on a
 * settlement that isn't approved yet. The net is recomputed in the same
 * transaction; the organizer sees the label, amount and reason.
 */
export async function adjustSettlement(
  admin: { uid: string; roleId: string },
  input:
    | { requestId: string; settlementId: string; op: "add"; label: string; amountMinor: number; reason: string }
    | { requestId: string; settlementId: string; op: "remove"; adjustmentId: string; reason: string }
): Promise<{ settlementId: string; netMinor: number; adjustmentsMinor: number; adjustments: number }> {
  const sRef = db().collection(C.settlements).doc(input.settlementId);
  const receipt = db().collection(C.commandReceipts).doc(`adjustSettlement_${admin.uid}_${input.requestId}`);
  type Result = { settlementId: string; netMinor: number; adjustmentsMinor: number; adjustments: number };
  return db().runTransaction(async (tx) => {
    const r = await tx.get(receipt);
    if (r.exists) return (r.data() as { result: Result }).result;
    const snap = await tx.get(sRef);
    if (!snap.exists) throw notFound("We couldn't find that settlement.");
    const s = snap.data() as SettlementDoc;
    if (s.status !== "pending-approval" && s.status !== "held") {
      throw precondition(
        s.status === "approved" ? "This settlement is already approved." : "This settlement can't be changed now.",
        s.status === "approved" ? "Put it on hold first, then add the charge." : undefined
      );
    }
    const list = [...(s.adjustments ?? [])];
    const now = serverNow();
    let changed: SettlementAdjustment;
    if (input.op === "add") {
      const label = input.label.trim();
      if (label.length < 2 || label.length > 60) throw new DomainError("INVALID_INPUT", "Name the charge in 2 to 60 characters.");
      if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor === 0 || Math.abs(input.amountMinor) > MAX_ADJUSTMENT_MINOR) {
        throw new DomainError("INVALID_INPUT", "Enter an amount other than ₹0, up to ₹10,00,000.");
      }
      if (list.length >= MAX_ADJUSTMENTS) throw precondition(`A settlement can have at most ${MAX_ADJUSTMENTS} adjustments.`);
      changed = {
        id: `adj_${input.requestId}`.slice(0, 60),
        label,
        amountMinor: input.amountMinor,
        reason: input.reason.trim(),
        addedBy: admin.uid,
        addedAt: now,
      };
      list.push(changed);
    } else {
      const i = list.findIndex((a) => a.id === input.adjustmentId);
      if (i < 0) throw notFound("That adjustment isn't on this settlement any more.");
      changed = list[i]!;
      list.splice(i, 1);
    }
    const adjustmentsMinor = list.reduce((t, a) => t + a.amountMinor, 0);
    const netMinor = s.grossMinor - s.commissionMinor - s.refundsMinor + adjustmentsMinor;
    tx.update(sRef, { adjustments: list, adjustmentsMinor, netMinor, updatedAt: now });
    writeAudit(tx, {
      action: input.op === "add" ? "settlement.adjustment-added" : "settlement.adjustment-removed",
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: "settlement",
      resourceId: input.settlementId,
      orgId: s.orgId,
      before: { netMinor: s.netMinor, adjustmentsMinor: s.adjustmentsMinor ?? 0 },
      after: { netMinor, adjustmentsMinor, adjustment: { id: changed.id, label: changed.label, amountMinor: changed.amountMinor } },
      reason: input.reason,
      requestId: input.requestId,
      source: "operations-console",
    });
    const result: Result = { settlementId: input.settlementId, netMinor, adjustmentsMinor, adjustments: list.length };
    tx.set(receipt, { command: "adjustSettlement", actorUid: admin.uid, requestId: input.requestId, result, at: now });
    return result;
  });
}
