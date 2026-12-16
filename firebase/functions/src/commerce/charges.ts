/**
 * Customer charges: what Chozo adds on top of the ticket price when a customer
 * pays (platform fee, convenience fee …), set by super admins separately for
 * events and trips.
 *
 *   customerCharges/platform        { events, trips, eventsGstBps, tripsGstBps }
 *   customerCharges/cat_{category}  { events }                (events only)
 *   customerCharges/org_{orgId}     { events, trips }        (null = not overridden)
 *
 * Which list applies: the organizer's override, else the event's category,
 * else the platform default. An event or trip can be waived (`feesWaived`).
 *
 * Changes go through two admins: one proposes (customerChargeChanges/{id},
 * "pending"), a DIFFERENT admin approves or rejects. An approved change with
 * a future `effectiveFrom` waits as "scheduled" until applyScheduledCharges
 * puts it live; every change stays as history.
 *
 * The charges are computed once, at reservation, and frozen on the booking.
 * The ledger books them to `platform_charges` (never to the organizer), and
 * commission is taken from the ticket part only. GST on Chozo's charges
 * (platform setting `${kind}GstBps`, 0 = off until the CA confirms) is added
 * as one line per charge ("GST on Platform fee") with the charge's
 * refundability.
 *
 * Refunds: a customer cancellation returns refundable charges at the ticket's
 * refund percent; an organizer/Chozo cancellation returns all of them.
 */

import type { Transaction } from "firebase-admin/firestore";
import { Timestamp, db, serverNow } from "../platform/firestore";
import { assertEligibleSecondApprover } from "../platform/auth";
import { DomainError, notFound, precondition } from "../platform/errors";
import { writeAudit } from "../platform/audit";
import { C } from "./config";

export const CHARGE_KINDS = ["events", "trips"] as const;
export type ChargeKind = (typeof CHARGE_KINDS)[number];

export const CHARGE_BASES = ["percent", "per-person", "per-booking"] as const;
export type ChargeBasis = (typeof CHARGE_BASES)[number];

/** A charge as the admin sets it. */
export interface CustomerCharge {
  /** Stable id (a-z, 0-9, -), unique in its list. */
  id: string;
  label: string;
  basis: ChargeBasis;
  /** For "percent": basis points of the ticket amount (250 = 2.5%). */
  bps: number | null;
  /** For "per-person" / "per-booking": paise. */
  amountMinor: number | null;
  /** For "percent": optional floor and cap per booking, paise. */
  minMinor?: number | null;
  maxMinor?: number | null;
  /** Returned when the customer cancels (at the ticket's refund percent). */
  refundable: boolean;
}

/** A charge as frozen on a booking. */
export interface ChargeLine {
  id: string;
  label: string;
  amountMinor: number;
  refundable: boolean;
}

/** What applies to one booking: the charges and the GST rate on them. */
export interface ChargeSet {
  charges: CustomerCharge[];
  gstBps: number;
}

export const MAX_CHARGES = 5;
/** 20%: anything higher is almost certainly a typo. */
export const MAX_CHARGE_BPS = 2_000;
/** ₹5,000 per person or booking (and per cap). */
export const MAX_CHARGE_FIXED_MINOR = 500_000;
/** All percent charges together: 25% of the ticket. */
export const MAX_TOTAL_BPS = 2_500;
/** All fixed charges together: ₹500 per person, ₹1,000 per booking. */
export const MAX_TOTAL_PER_PERSON_MINOR = 50_000;
export const MAX_TOTAL_PER_BOOKING_MINOR = 100_000;
/** 28%: the highest GST slab. */
export const MAX_GST_BPS = 2_800;
export const CATEGORY_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const bad = (msg: string) => new DomainError("INVALID_INPUT", msg);

const wholeRupees = (v: unknown, n: number, what: string, min = 100): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > MAX_CHARGE_FIXED_MINOR || v % 100 !== 0) {
    throw bad(`Charge ${n}: the ${what} must be whole rupees from ₹${min / 100} to ₹${MAX_CHARGE_FIXED_MINOR / 100}.`);
  }
  return v;
};

/** Validates an admin-supplied list; throws INVALID_INPUT with a readable message. */
export function parseCharges(raw: unknown): CustomerCharge[] {
  if (!Array.isArray(raw)) throw bad("Charges must be a list.");
  if (raw.length > MAX_CHARGES) throw bad(`Add at most ${MAX_CHARGES} charges.`);
  const seen = new Set<string>();
  const list: CustomerCharge[] = raw.map((r, i) => {
    const n = i + 1;
    if (!r || typeof r !== "object") throw bad(`Charge ${n} is incomplete.`);
    const c = r as Record<string, unknown>;
    const label = typeof c.label === "string" ? c.label.trim() : "";
    if (label.length < 2 || label.length > 40) throw bad(`Charge ${n}: the name must be 2 to 40 characters.`);
    if (/^gst\b/i.test(label)) throw bad(`Charge ${n}: GST is set separately (GST on Chozo's charges).`);
    const id = typeof c.id === "string" && c.id ? c.id : label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
    if (!ID_RE.test(id)) throw bad(`Charge ${n}: use letters or numbers in the name.`);
    if (seen.has(id)) throw bad(`Two charges are called "${label}". Give each a different name.`);
    seen.add(id);
    const basis = c.basis as ChargeBasis;
    if (!CHARGE_BASES.includes(basis)) throw bad(`Charge ${n}: pick percent, per person or per booking.`);
    if (typeof c.refundable !== "boolean") throw bad(`Charge ${n}: say whether it is refundable.`);
    if (basis === "percent") {
      const bps = c.bps;
      if (typeof bps !== "number" || !Number.isSafeInteger(bps) || bps < 1 || bps > MAX_CHARGE_BPS) {
        throw bad(`Charge ${n}: the percent must be between 0.01% and ${MAX_CHARGE_BPS / 100}%.`);
      }
      const minMinor = c.minMinor === null || c.minMinor === undefined ? null : wholeRupees(c.minMinor, n, "minimum");
      const maxMinor = c.maxMinor === null || c.maxMinor === undefined ? null : wholeRupees(c.maxMinor, n, "maximum");
      if (minMinor !== null && maxMinor !== null && minMinor > maxMinor) throw bad(`Charge ${n}: the minimum is above the maximum.`);
      return { id, label, basis, bps, amountMinor: null, minMinor, maxMinor, refundable: c.refundable };
    }
    const amt = wholeRupees(c.amountMinor, n, "amount");
    return { id, label, basis, bps: null, amountMinor: amt, minMinor: null, maxMinor: null, refundable: c.refundable };
  });
  const sum = (b: ChargeBasis, f: (c: CustomerCharge) => number) => list.filter((c) => c.basis === b).reduce((t, c) => t + f(c), 0);
  if (sum("percent", (c) => c.bps ?? 0) > MAX_TOTAL_BPS) {
    throw bad(`Percent charges add up to more than ${MAX_TOTAL_BPS / 100}% of the ticket. Customers would pay too much on top.`);
  }
  if (sum("per-person", (c) => c.amountMinor ?? 0) > MAX_TOTAL_PER_PERSON_MINOR) {
    throw bad(`Per-person charges add up to more than ₹${MAX_TOTAL_PER_PERSON_MINOR / 100} per person.`);
  }
  if (sum("per-booking", (c) => c.amountMinor ?? 0) > MAX_TOTAL_PER_BOOKING_MINOR) {
    throw bad(`Per-booking charges add up to more than ₹${MAX_TOTAL_PER_BOOKING_MINOR / 100} per booking.`);
  }
  return list;
}

export function parseGstBps(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_GST_BPS) {
    throw bad(`GST must be between 0% (off) and ${MAX_GST_BPS / 100}%.`);
  }
  return raw;
}

/** Charges read back from Firestore; anything malformed is dropped, never charged. */
function storedCharges(raw: unknown): CustomerCharge[] | null {
  if (raw === null || raw === undefined) return null;
  try {
    return parseCharges(raw);
  } catch {
    return [];
  }
}

const storedGst = (raw: unknown): number => (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 && raw <= MAX_GST_BPS ? raw : 0);

/**
 * The lines a booking pays: [ticketMinor] is the ticket total, [people] the
 * number of tickets/travellers. Every line is rounded to whole rupees; GST
 * (when on) is one line per charge, after it.
 */
export function computeCharges(set: ChargeSet | CustomerCharge[], ticketMinor: number, people: number): {
  lines: ChargeLine[];
  totalMinor: number;
  refundableMinor: number;
} {
  const { charges, gstBps } = Array.isArray(set) ? { charges: set, gstBps: 0 } : set;
  if (!(ticketMinor > 0)) return { lines: [], totalMinor: 0, refundableMinor: 0 };
  const rupees = (minor: number) => Math.round(minor / 100) * 100;
  const lines: ChargeLine[] = [];
  for (const c of charges) {
    let raw =
      c.basis === "percent" ? (ticketMinor * (c.bps ?? 0)) / 10_000 : c.basis === "per-person" ? (c.amountMinor ?? 0) * people : c.amountMinor ?? 0;
    if (c.basis === "percent") {
      if (typeof c.minMinor === "number") raw = Math.max(raw, c.minMinor);
      if (typeof c.maxMinor === "number") raw = Math.min(raw, c.maxMinor);
    }
    const amountMinor = rupees(raw);
    if (amountMinor > 0) lines.push({ id: c.id, label: c.label, amountMinor, refundable: c.refundable });
  }
  if (gstBps > 0) {
    for (const l of [...lines]) {
      const gst = rupees((l.amountMinor * gstBps) / 10_000);
      if (gst > 0) lines.push({ id: `gst-${l.id}`, label: `GST on ${l.label}`, amountMinor: gst, refundable: l.refundable });
    }
  }
  const totalMinor = lines.reduce((s, l) => s + l.amountMinor, 0);
  const refundableMinor = lines.filter((l) => l.refundable).reduce((s, l) => s + l.amountMinor, 0);
  return { lines, totalMinor, refundableMinor };
}

const chargesCol = () => db().collection(C.customerCharges);
const platformRef = () => chargesCol().doc("platform");
const scopeRef = (scope: string) => chargesCol().doc(scope);
const changesCol = () => db().collection(C.customerChargeChanges);

/** Doc id for a scope: "platform", "org_{orgId}" or "cat_{category}". */
export function scopeDocId(scope: { type: "platform" } | { type: "organizer"; orgId: string } | { type: "category"; category: string }): string {
  return scope.type === "platform" ? "platform" : scope.type === "organizer" ? `org_${scope.orgId}` : `cat_${scope.category}`;
}

/**
 * What applies to [orgId]'s [kind] now (read inside the caller's transaction):
 * nothing when [waived]; else the organizer's override, the category's
 * (events), or the platform default; plus the platform GST rate.
 */
export async function chargesFor(
  tx: Transaction,
  orgId: string | null,
  kind: ChargeKind,
  opts: { category?: string | null; waived?: boolean } = {}
): Promise<ChargeSet> {
  const category = kind === "events" && opts.category && CATEGORY_RE.test(opts.category) ? opts.category : null;
  const [p, o, c] = await Promise.all([
    tx.get(platformRef()),
    orgId ? tx.get(scopeRef(`org_${orgId}`)) : Promise.resolve(null),
    category ? tx.get(scopeRef(`cat_${category}`)) : Promise.resolve(null),
  ]);
  if (opts.waived) return { charges: [], gstBps: 0 };
  const gstBps = storedGst(p.data()?.[`${kind}GstBps`]);
  const own = o?.exists ? storedCharges(o.data()?.[kind]) : null;
  if (own !== null) return { charges: own, gstBps };
  const cat = c?.exists ? storedCharges(c.data()?.[kind]) : null;
  if (cat !== null) return { charges: cat, gstBps };
  return { charges: storedCharges(p.data()?.[kind]) ?? [], gstBps };
}

/* ---------------------------------------------------------------- changes */

export type ChargeChangeStatus = "pending" | "scheduled" | "applied" | "rejected" | "superseded";

export interface ChargeChangeDoc {
  id: string;
  scope: string;
  scopeType: "platform" | "organizer" | "category";
  orgId: string | null;
  category: string | null;
  kind: ChargeKind;
  /** null: remove the override (organizer/category only). */
  charges: CustomerCharge[] | null;
  /** Platform scope only: GST on the charges (bps); undefined = unchanged. */
  gstBps: number | null;
  effectiveFrom: Timestamp | null;
  status: ChargeChangeStatus;
  note: string;
  proposedBy: string;
  proposedAt: Timestamp;
  decidedBy: string | null;
  decidedAt: Timestamp | null;
  decisionNote: string | null;
  appliedAt: Timestamp | null;
  /** What it replaced, for history. */
  before: { charges: unknown; gstBps: unknown } | null;
}

type Admin = { uid: string; roleId: string };

export type ChargeScopeInput = { type: "platform" } | { type: "organizer"; orgId: string } | { type: "category"; category: string };

/** Admin: proposes a new list (and, for the platform, GST) for one scope and kind. A different admin decides. */
export async function proposeCustomerCharges(
  admin: Admin,
  input: { requestId: string; scope: ChargeScopeInput; kind: ChargeKind; charges: CustomerCharge[] | null; gstBps?: number | null; effectiveFrom?: Date | null; note: string }
): Promise<{ changeId: string; status: ChargeChangeStatus }> {
  const s = input.scope;
  if (s.type === "platform" && input.charges === null) throw bad("The platform default can't be removed; set an empty list for no charges.");
  if (s.type === "category" && input.kind !== "events") throw bad("Category charges are for events only.");
  if (s.type !== "platform" && input.gstBps !== undefined && input.gstBps !== null) throw bad("GST is set on the platform default only.");
  if (input.effectiveFrom && input.effectiveFrom.getTime() < Date.now() - 60_000) throw bad("The start date can't be in the past.");
  const scope = scopeDocId(s);
  const id = `chg_${admin.uid}_${input.requestId}`.slice(0, 150);
  const ref = changesCol().doc(id);
  return db().runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists) return { changeId: id, status: (existing.data() as ChargeChangeDoc).status };
    if (s.type === "organizer") {
      const org = await tx.get(db().collection("organizers").doc(s.orgId));
      if (!org.exists) throw notFound("We couldn't find that organizer.");
    }
    // One open proposal per scope and kind: a newer one replaces the older,
    // so approving an old one can't silently undo the latest intent.
    const older = await tx.get(changesCol().where("scope", "==", scope).where("status", "==", "pending"));
    const now = serverNow();
    for (const o of older.docs) {
      if ((o.data() as ChargeChangeDoc).kind !== input.kind) continue;
      tx.update(o.ref, { status: "rejected", decidedBy: admin.uid, decidedAt: now, decisionNote: `Replaced by a newer proposal (${id}).` });
    }
    const doc: ChargeChangeDoc = {
      id,
      scope,
      scopeType: s.type,
      orgId: s.type === "organizer" ? s.orgId : null,
      category: s.type === "category" ? s.category : null,
      kind: input.kind,
      charges: input.charges,
      gstBps: input.gstBps ?? null,
      effectiveFrom: input.effectiveFrom ? Timestamp.fromDate(input.effectiveFrom) : null,
      status: "pending",
      note: input.note,
      proposedBy: admin.uid,
      proposedAt: now,
      decidedBy: null,
      decidedAt: null,
      decisionNote: null,
      appliedAt: null,
      before: null,
    };
    tx.create(ref, doc);
    writeAudit(tx, {
      action: "customer-charges.proposed",
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: "customerChargeChange",
      resourceId: id,
      orgId: doc.orgId,
      after: { scope, kind: input.kind, charges: input.charges, gstBps: doc.gstBps, effectiveFrom: input.effectiveFrom?.toISOString() ?? null },
      reason: input.note,
      requestId: input.requestId,
      source: "operations-console",
    });
    return { changeId: id, status: "pending" as const };
  });
}

/** Writes [change] live (inside [tx], whose reads are done) and marks it applied. */
function applyChangeInTx(tx: Transaction, change: ChargeChangeDoc, current: FirebaseFirestore.DocumentData | undefined, actorUid: string): void {
  const now = serverNow();
  const patch: Record<string, unknown> = {
    scope: change.scopeType,
    orgId: change.orgId,
    category: change.category,
    [change.kind]: change.charges,
    [`${change.kind}UpdatedAt`]: now,
    [`${change.kind}ChangeId`]: change.id,
    updatedAt: now,
  };
  if (change.scopeType === "platform" && change.gstBps !== null) patch[`${change.kind}GstBps`] = change.gstBps;
  tx.set(scopeRef(change.scope), patch, { merge: true });
  tx.update(changesCol().doc(change.id), {
    status: "applied",
    appliedAt: now,
    before: { charges: current?.[change.kind] ?? null, gstBps: current?.[`${change.kind}GstBps`] ?? null },
  });
  writeAudit(tx, {
    action: "customer-charges.applied",
    actorUid,
    actorRole: actorUid === "system" ? "system" : "platform:admin",
    resourceType: "customerCharges",
    resourceId: change.scope,
    orgId: change.orgId,
    before: { [change.kind]: current?.[change.kind] ?? null },
    after: { [change.kind]: change.charges, gstBps: change.gstBps, changeId: change.id },
    source: actorUid === "system" ? "scheduler" : "operations-console",
  });
}

/** A different admin approves (live now, or scheduled) or rejects a proposed change. */
export async function decideCustomerCharges(
  admin: Admin,
  input: { requestId: string; changeId: string; decision: "approve" | "reject"; note: string }
): Promise<{ changeId: string; status: ChargeChangeStatus }> {
  const ref = changesCol().doc(input.changeId);
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw notFound("We couldn't find that change.");
    const change = snap.data() as ChargeChangeDoc;
    if (change.status !== "pending") {
      if (change.decidedBy === admin.uid) return { changeId: input.changeId, status: change.status };
      throw precondition("This change was already decided.");
    }
    if (change.proposedBy === admin.uid) {
      throw new DomainError("NOT_PERMITTED", "A different admin must approve this change.", {
        nextStep: "Charges changes need two admins: ask another admin to approve it.",
      });
    }
    if (input.decision !== "reject") await assertEligibleSecondApprover(admin.uid);
    const current = (await tx.get(scopeRef(change.scope))).data();
    const now = serverNow();
    let status: ChargeChangeStatus;
    if (input.decision === "reject") {
      status = "rejected";
      tx.update(ref, { status, decidedBy: admin.uid, decidedAt: now, decisionNote: input.note });
    } else if (change.effectiveFrom && change.effectiveFrom.toMillis() > now.toMillis()) {
      status = "scheduled";
      tx.update(ref, { status, decidedBy: admin.uid, decidedAt: now, decisionNote: input.note });
    } else {
      status = "applied";
      tx.update(ref, { decidedBy: admin.uid, decidedAt: now, decisionNote: input.note });
      applyChangeInTx(tx, { ...change, decidedBy: admin.uid }, current, admin.uid);
    }
    writeAudit(tx, {
      action: `customer-charges.${input.decision === "reject" ? "rejected" : "approved"}`,
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: "customerChargeChange",
      resourceId: input.changeId,
      orgId: change.orgId,
      after: { status },
      reason: input.note,
      requestId: input.requestId,
      source: "operations-console",
    });
    return { changeId: input.changeId, status };
  });
}

/** Scheduler: puts approved changes whose start date has come live, oldest first. */
export async function applyScheduledCharges(nowMs = Date.now()): Promise<{ applied: number }> {
  const due = await changesCol().where("status", "==", "scheduled").where("effectiveFrom", "<=", Timestamp.fromMillis(nowMs)).get();
  const ordered = due.docs.map((d) => d.data() as ChargeChangeDoc).sort((a, b) => a.effectiveFrom!.toMillis() - b.effectiveFrom!.toMillis());
  let applied = 0;
  for (const c of ordered) {
    await db().runTransaction(async (tx) => {
      const snap = await tx.get(changesCol().doc(c.id));
      const cur = snap.data() as ChargeChangeDoc | undefined;
      if (!cur || cur.status !== "scheduled") return;
      const live = (await tx.get(scopeRef(cur.scope))).data();
      applyChangeInTx(tx, cur, live, "system");
      applied++;
    });
  }
  return { applied };
}

/* ---------------------------------------------------------------- waivers */

/** Admin: no Chozo charges on one event or trip (a launch, a charity night …). New bookings only. */
export async function setFeeWaiver(
  admin: Admin,
  input: { requestId: string; target: "event" | "trip"; id: string; waived: boolean; note: string }
): Promise<{ target: string; id: string; waived: boolean }> {
  const ref = db().collection(input.target === "event" ? C.events : "trips").doc(input.id);
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw notFound(input.target === "event" ? "We couldn't find that event." : "We couldn't find that trip.");
    const before = snap.data()?.feesWaived === true;
    tx.update(ref, { feesWaived: input.waived, feesWaivedBy: admin.uid, feesWaivedAt: serverNow() });
    writeAudit(tx, {
      action: input.waived ? "customer-charges.waived" : "customer-charges.waiver-removed",
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: input.target,
      resourceId: input.id,
      orgId: (snap.data()?.orgId as string | undefined) ?? null,
      before: { feesWaived: before },
      after: { feesWaived: input.waived },
      reason: input.note,
      requestId: input.requestId,
      source: "operations-console",
    });
    return { target: input.target, id: input.id, waived: input.waived };
  });
}
