/**
 * Customer charges: what PULSE adds on top of the ticket price when a customer
 * pays (platform fee, convenience fee …). Set by a super admin, separately for
 * events and trips, as a platform-wide default with an optional override per
 * organizer.
 *
 *   customerCharges/platform        { events: Charge[], trips: Charge[] }
 *   customerCharges/org_{orgId}     { events: Charge[] | null, trips: Charge[] | null }
 *                                   (null = use the platform default for that kind)
 *
 * The charges are computed once, at reservation, and frozen on the booking
 * (`charges`, `chargesMinor`, `refundableChargesMinor`): a later change never
 * touches a booking already made. The ledger books them to `platform_charges`
 * (never to the organizer), and commission is taken from the ticket part only.
 *
 * Refunds: when the customer cancels, a charge is returned only if it is
 * `refundable`, at the same percent as the ticket. When the organizer or PULSE
 * cancels (event or departure), every charge is returned.
 */

import type { Transaction } from "firebase-admin/firestore";
import { db, serverNow } from "../platform/firestore";
import { DomainError } from "../platform/errors";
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

export const MAX_CHARGES = 5;
/** 20%: anything higher is almost certainly a typo. */
export const MAX_CHARGE_BPS = 2_000;
/** ₹5,000 per person or booking. */
export const MAX_CHARGE_FIXED_MINOR = 500_000;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const bad = (msg: string) => new DomainError("INVALID_INPUT", msg);

/** Validates an admin-supplied list; throws INVALID_INPUT with a readable message. */
export function parseCharges(raw: unknown): CustomerCharge[] {
  if (!Array.isArray(raw)) throw bad("Charges must be a list.");
  if (raw.length > MAX_CHARGES) throw bad(`Add at most ${MAX_CHARGES} charges.`);
  const seen = new Set<string>();
  return raw.map((r, i) => {
    const n = i + 1;
    if (!r || typeof r !== "object") throw bad(`Charge ${n} is incomplete.`);
    const c = r as Record<string, unknown>;
    const label = typeof c.label === "string" ? c.label.trim() : "";
    if (label.length < 2 || label.length > 40) throw bad(`Charge ${n}: the name must be 2 to 40 characters.`);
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
      return { id, label, basis, bps, amountMinor: null, refundable: c.refundable };
    }
    const amt = c.amountMinor;
    if (typeof amt !== "number" || !Number.isSafeInteger(amt) || amt < 100 || amt > MAX_CHARGE_FIXED_MINOR || amt % 100 !== 0) {
      throw bad(`Charge ${n}: the amount must be whole rupees from ₹1 to ₹${MAX_CHARGE_FIXED_MINOR / 100}.`);
    }
    return { id, label, basis, bps: null, amountMinor: amt, refundable: c.refundable };
  });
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

/**
 * The lines a booking pays: [ticketMinor] is the ticket total, [people] the
 * number of tickets/travellers. Every line is rounded to whole rupees.
 */
export function computeCharges(charges: CustomerCharge[], ticketMinor: number, people: number): {
  lines: ChargeLine[];
  totalMinor: number;
  refundableMinor: number;
} {
  if (!(ticketMinor > 0)) return { lines: [], totalMinor: 0, refundableMinor: 0 };
  const rupees = (minor: number) => Math.round(minor / 100) * 100;
  const lines: ChargeLine[] = [];
  for (const c of charges) {
    const raw =
      c.basis === "percent" ? (ticketMinor * (c.bps ?? 0)) / 10_000 : c.basis === "per-person" ? (c.amountMinor ?? 0) * people : c.amountMinor ?? 0;
    const amountMinor = rupees(raw);
    if (amountMinor > 0) lines.push({ id: c.id, label: c.label, amountMinor, refundable: c.refundable });
  }
  const totalMinor = lines.reduce((s, l) => s + l.amountMinor, 0);
  const refundableMinor = lines.filter((l) => l.refundable).reduce((s, l) => s + l.amountMinor, 0);
  return { lines, totalMinor, refundableMinor };
}

const platformRef = () => db().collection(C.customerCharges).doc("platform");
const orgRef = (orgId: string) => db().collection(C.customerCharges).doc(`org_${orgId}`);

/** The charges that apply to [orgId]'s [kind] now (read inside the caller's transaction). */
export async function chargesFor(tx: Transaction, orgId: string | null, kind: ChargeKind): Promise<CustomerCharge[]> {
  const [p, o] = await Promise.all([tx.get(platformRef()), orgId ? tx.get(orgRef(orgId)) : Promise.resolve(null)]);
  const override = o?.exists ? storedCharges(o.data()?.[kind]) : null;
  if (override !== null) return override;
  return storedCharges(p.data()?.[kind]) ?? [];
}

/**
 * Admin: replaces the platform default ([scope] "platform") or one organizer's
 * override (scope = orgId) for [kind]. For an organizer, `charges: null`
 * removes the override so the default applies again.
 */
export async function setCustomerCharges(
  admin: { uid: string; roleId: string },
  input: { requestId: string; scope: string; kind: ChargeKind; charges: CustomerCharge[] | null; note: string }
): Promise<{ scope: string; kind: ChargeKind; charges: CustomerCharge[] | null }> {
  const isPlatform = input.scope === "platform";
  if (isPlatform && input.charges === null) throw bad("The platform default can't be removed; set an empty list for no charges.");
  const ref = isPlatform ? platformRef() : orgRef(input.scope);
  const receipt = db().collection(C.commandReceipts).doc(`setCustomerCharges_${admin.uid}_${input.requestId}`);
  return db().runTransaction(async (tx) => {
    const r = await tx.get(receipt);
    if (r.exists) return (r.data() as { result: { scope: string; kind: ChargeKind; charges: CustomerCharge[] | null } }).result;
    if (!isPlatform) {
      const org = await tx.get(db().collection("organizers").doc(input.scope));
      if (!org.exists) throw new DomainError("NOT_FOUND", "We couldn't find that organizer.");
    }
    const cur = await tx.get(ref);
    const before = cur.exists ? (cur.data()?.[input.kind] ?? null) : null;
    const now = serverNow();
    tx.set(
      ref,
      {
        scope: isPlatform ? "platform" : "organizer",
        orgId: isPlatform ? null : input.scope,
        [input.kind]: input.charges,
        [`${input.kind}UpdatedAt`]: now,
        [`${input.kind}UpdatedBy`]: admin.uid,
        updatedAt: now,
      },
      { merge: true }
    );
    writeAudit(tx, {
      action: "customer-charges.set",
      actorUid: admin.uid,
      actorRole: `platform:${admin.roleId}`,
      resourceType: "customerCharges",
      resourceId: ref.id,
      orgId: isPlatform ? null : input.scope,
      before: { [input.kind]: before },
      after: { [input.kind]: input.charges },
      reason: input.note,
      requestId: input.requestId,
      source: "operations-console",
    });
    const result = { scope: input.scope, kind: input.kind, charges: input.charges };
    tx.set(receipt, { command: "setCustomerCharges", actorUid: admin.uid, requestId: input.requestId, result, at: now });
    return result;
  });
}
