/**
 * Customer charges (what customers pay on top of the ticket): pure helpers for
 * the console's Charges page. The server is the authority
 * (firebase/functions/src/commerce/charges.ts); these mirror its validation and
 * rounding so the preview matches what customers will actually pay.
 */

export const CHARGE_KINDS = ["events", "trips"] as const;
export type ChargeKind = (typeof CHARGE_KINDS)[number];
export const KIND_LABEL: Record<ChargeKind, string> = { events: "Events", trips: "Trips" };

export const CHARGE_BASES = ["percent", "per-person", "per-booking"] as const;
export type ChargeBasis = (typeof CHARGE_BASES)[number];
export const BASIS_LABEL: Record<ChargeBasis, string> = {
  percent: "% of the ticket",
  "per-person": "₹ per person",
  "per-booking": "₹ per booking",
};

export const MAX_CHARGES = 5;
export const MAX_PERCENT = 20;
export const MAX_FIXED_RUPEES = 5_000;
/** All charges together (mirrors the server): 25% of the ticket, ₹500 per person, ₹1,000 per booking. */
export const MAX_TOTAL_PERCENT = 25;
export const MAX_TOTAL_PER_PERSON = 500;
export const MAX_TOTAL_PER_BOOKING = 1_000;

/** One row in the editor: [value] is what the admin typed (percent or rupees). */
export interface ChargeDraft {
  id: string | null;
  label: string;
  basis: ChargeBasis;
  value: string;
  /** Percent only: optional floor and cap per booking, whole rupees ("" = none). */
  min: string;
  max: string;
  refundable: boolean;
}

/** As the server stores and accepts it. */
export interface ChargePayload {
  id?: string;
  label: string;
  basis: ChargeBasis;
  bps?: number;
  amountMinor?: number;
  minMinor?: number | null;
  maxMinor?: number | null;
  refundable: boolean;
}

export const emptyCharge = (): ChargeDraft => ({ id: null, label: "", basis: "percent", value: "", min: "", max: "", refundable: false });

export const MAX_GST_PERCENT = 28;

/** Stored list → editor rows; `null` when the field is absent or null (no override / not set). */
export function readCharges(raw: unknown): ChargeDraft[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ChargeDraft[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const c = r as Record<string, unknown>;
    const basis = (CHARGE_BASES as readonly string[]).includes(String(c.basis)) ? (c.basis as ChargeBasis) : null;
    if (!basis || typeof c.label !== "string") continue;
    const value =
      basis === "percent"
        ? typeof c.bps === "number" ? trimNumber(c.bps / 100) : ""
        : typeof c.amountMinor === "number" ? trimNumber(c.amountMinor / 100) : "";
    const rupees = (v: unknown) => (typeof v === "number" && v > 0 ? trimNumber(v / 100) : "");
    out.push({ id: typeof c.id === "string" ? c.id : null, label: c.label, basis, value, min: rupees(c.minMinor), max: rupees(c.maxMinor), refundable: c.refundable === true });
  }
  return out;
}

function trimNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

const num = (v: string): number | null => {
  const t = v.trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
};

/** The first thing wrong with [rows], in the server's words; null when they can be saved. */
export function chargesProblem(rows: ChargeDraft[]): string | null {
  if (rows.length > MAX_CHARGES) return `Add at most ${MAX_CHARGES} charges.`;
  const names = new Set<string>();
  for (const [i, r] of rows.entries()) {
    const n = i + 1;
    const label = r.label.trim();
    if (label.length < 2 || label.length > 40) return `Charge ${n}: the name must be 2 to 40 characters.`;
    if (/^gst\b/i.test(label)) return `Charge ${n}: GST is set separately (GST on PULSE's charges).`;
    const key = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!key) return `Charge ${n}: use letters or numbers in the name.`;
    if (names.has(key)) return `Two charges are called "${label}". Give each a different name.`;
    names.add(key);
    const v = num(r.value);
    if (r.basis === "percent") {
      if (v === null || v < 0.01 || v > MAX_PERCENT || Math.round(v * 100) !== v * 100) return `Charge ${n}: the percent must be between 0.01% and ${MAX_PERCENT}%.`;
      for (const [what, raw] of [["minimum", r.min], ["maximum", r.max]] as const) {
        if (!raw.trim()) continue;
        const x = num(raw);
        if (x === null || !Number.isInteger(x) || x < 1 || x > MAX_FIXED_RUPEES) return `Charge ${n}: the ${what} must be whole rupees from ₹1 to ₹${MAX_FIXED_RUPEES.toLocaleString("en-IN")}.`;
      }
      if (r.min.trim() && r.max.trim() && (num(r.min) ?? 0) > (num(r.max) ?? 0)) return `Charge ${n}: the minimum is above the maximum.`;
    } else if (v === null || !Number.isInteger(v) || v < 1 || v > MAX_FIXED_RUPEES) {
      return `Charge ${n}: the amount must be whole rupees from ₹1 to ₹${MAX_FIXED_RUPEES.toLocaleString("en-IN")}.`;
    }
  }
  const total = (b: ChargeBasis) => rows.filter((r) => r.basis === b).reduce((t, r) => t + (num(r.value) ?? 0), 0);
  if (Math.round(total("percent") * 100) > MAX_TOTAL_PERCENT * 100) {
    return `Percent charges add up to more than ${MAX_TOTAL_PERCENT}% of the ticket. Customers would pay too much on top.`;
  }
  if (total("per-person") > MAX_TOTAL_PER_PERSON) return `Per-person charges add up to more than ₹${MAX_TOTAL_PER_PERSON} per person.`;
  if (total("per-booking") > MAX_TOTAL_PER_BOOKING) return `Per-booking charges add up to more than ₹${MAX_TOTAL_PER_BOOKING} per booking.`;
  return null;
}

export function toChargePayload(rows: ChargeDraft[]): ChargePayload[] {
  return rows.map((r) => {
    const v = num(r.value) ?? 0;
    const base: ChargePayload = { label: r.label.trim(), basis: r.basis, refundable: r.refundable };
    if (r.id) base.id = r.id;
    if (r.basis !== "percent") return { ...base, amountMinor: Math.round(v) * 100 };
    const cap = (raw: string) => (raw.trim() ? Math.round(num(raw) ?? 0) * 100 : null);
    return { ...base, bps: Math.round(v * 100), minMinor: cap(r.min), maxMinor: cap(r.max) };
  });
}

/** What a booking of [ticketRupees] for [people] would pay, line by line (same rounding as the server, GST per charge). */
export function previewCharges(rows: ChargeDraft[], ticketRupees: number, people: number, gstPercent = 0) {
  const base = toChargePayload(rows)
    .map((c) => {
      let raw = c.basis === "percent" ? (ticketRupees * 100 * (c.bps ?? 0)) / 10_000 : c.basis === "per-person" ? (c.amountMinor ?? 0) * people : c.amountMinor ?? 0;
      if (c.basis === "percent") {
        if (typeof c.minMinor === "number") raw = Math.max(raw, c.minMinor);
        if (typeof c.maxMinor === "number") raw = Math.min(raw, c.maxMinor);
      }
      return { label: c.label, rupees: Math.round(raw / 100), refundable: c.refundable };
    })
    .filter((l) => l.rupees > 0);
  const gst = gstPercent > 0
    ? base.map((l) => ({ label: `GST on ${l.label}`, rupees: Math.round((l.rupees * gstPercent) / 100), refundable: l.refundable })).filter((l) => l.rupees > 0)
    : [];
  const lines = [...base, ...gst];
  const charges = lines.reduce((t, l) => t + l.rupees, 0);
  return { lines, charges, total: ticketRupees + charges };
}

/** "5% of the ticket" / "₹20 per person" / "₹10 per booking". */
export function describeCharge(r: ChargeDraft): string {
  if (r.basis === "percent") {
    const caps = [r.min.trim() ? `min ₹${r.min.trim()}` : "", r.max.trim() ? `max ₹${r.max.trim()}` : ""].filter(Boolean).join(", ");
    return `${r.value || "—"}% of the ticket${caps ? ` (${caps})` : ""}`;
  }
  return `₹${r.value || "—"} ${r.basis === "per-person" ? "per person" : "per booking"}`;
}

export function sameCharges(a: ChargeDraft[] | null, b: ChargeDraft[] | null): boolean {
  return JSON.stringify(a === null ? null : toChargePayload(a)) === JSON.stringify(b === null ? null : toChargePayload(b));
}
