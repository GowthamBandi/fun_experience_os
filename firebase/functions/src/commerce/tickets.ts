/**
 * Signed admission tickets (ADR-0005 "Tickets and QR").
 *
 * Door codes: the rotating `PX2` code (below), shown by current apps, and
 * the older fixed code `PX1.<ticketId>.<sig>` where
 *   sig = base64url(HMAC-SHA256(TICKET_SIGNING_KEY, "PX1|ticketId|eventId|bookingId")).slice(0, 22)
 * (22 base64url chars = 132 bits). The payload carries no personal data.
 *
 * Booking reference: `CHZ-XXXXXX` (6 random characters, no 0/O/1/I/L), made
 * at reservation and copied onto every ticket of the booking. It is printed
 * on the pass so the door can type it when a QR won't scan. Bookings made
 * before the rename to Chozo (30 Nov 2026) carry `PLS-XXXXXX`; both are read.
 */

import type { Transaction } from "firebase-admin/firestore";
import { db, serverNow, Timestamp } from "../platform/firestore";
import { SECRET_NAMES, base64url, generateCode, hmac, normalizeCode, safeEqual, secret } from "../platform/security";
import { C } from "./config";

export const TICKET_PREFIX = "PX1";
const PAYLOAD_RE = /^PX1\.([A-Za-z0-9]{20})\.([A-Za-z0-9_-]{22})$/;
const REFERENCE_PREFIX = "CHZ";
/** The prefix of references made before the rename (still valid on old passes). */
const LEGACY_REFERENCE_PREFIX = "PLS";
const REFERENCE_RE = /^(CHZ|PLS)?([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6})$/;

export type TicketStatus = "valid" | "used" | "cancelled" | "refunded" | "expired";

export interface TicketDoc {
  ticketId: string;
  bookingId: string;
  eventId: string;
  orgId: string;
  customerUid: string;
  alias: string;
  /** The booking reference printed on the pass; null on tickets issued before references existed. */
  reference: string | null;
  spotIndex: number;
  spots: number;
  spotsLabel: string;
  status: TicketStatus;
  issuedAt: Timestamp;
  checkedInAt: Timestamp | null;
  checkedInBy: string | null;
  scanRequestId: string | null;
}

export function ticketSignature(ticketId: string, eventId: string, bookingId: string): string {
  const mac = hmac(secret(SECRET_NAMES.ticketKey), `${TICKET_PREFIX}|${ticketId}|${eventId}|${bookingId}`);
  return base64url(mac).slice(0, 22);
}

export function ticketPayload(ticketId: string, eventId: string, bookingId: string): string {
  return `${TICKET_PREFIX}.${ticketId}.${ticketSignature(ticketId, eventId, bookingId)}`;
}

/** A new random booking reference, e.g. "CHZ-K7Q2MX". */
export function bookingReference(): string {
  return `${REFERENCE_PREFIX}-${generateCode(6)}`;
}

/**
 * The stored references a typed one can mean, most likely first, or null.
 * "chz k7q2mx" → ["CHZ-K7Q2MX"]; "pls k7q2mx" → ["PLS-K7Q2MX"]; "k7q2mx"
 * (no prefix) → ["CHZ-K7Q2MX", "PLS-K7Q2MX"].
 */
export function parseBookingReferences(input: unknown): string[] | null {
  const m = REFERENCE_RE.exec(normalizeCode(input));
  if (!m) return null;
  const code = m[2]!;
  if (m[1]) return [`${m[1]}-${code}`];
  return [`${REFERENCE_PREFIX}-${code}`, `${LEGACY_REFERENCE_PREFIX}-${code}`];
}

/** Syntactic parse only; the signature is checked by `verifyTicketSignature`. */
export function parseTicketPayload(payload: unknown): { ticketId: string; sig: string } | null {
  if (typeof payload !== "string") return null;
  const m = PAYLOAD_RE.exec(payload.trim());
  return m ? { ticketId: m[1]!, sig: m[2]! } : null;
}

export function verifyTicketSignature(sig: string, ticketId: string, eventId: string, bookingId: string): boolean {
  return safeEqual(ticketSignature(ticketId, eventId, bookingId), sig);
}

/* ---- rotating pass codes ------------------------------------------------
 * `PX2.<ticketId>.<step>.<mac>`: the pass shows a code that changes every
 * 30 seconds, made on the phone (offline too) from the ticket's pass key:
 *   step   = floor(unix seconds / 30)
 *   mac    = base64url(HMAC-SHA256(passKey, "PX2|ticketId|step")).slice(0, 16)
 *   passKey = base64url(HMAC-SHA256(TICKET_SIGNING_KEY, "PX2key|ticketId|eventId|bookingId")).slice(0, 32)
 * The pass key is derived (never stored server-side as the only copy) and
 * given to the ticket holder in `ticketSecrets/{id}.rotKey` and to the door
 * in the door list. A code is accepted within ±2 steps (about a minute) of
 * the server clock, so a screenshot or forwarded photo goes stale quickly.
 */
export const ROTATING_PREFIX = "PX2";
export const PASS_STEP_SECONDS = 30;
export const PASS_STEP_WINDOW = 2;
const ROTATING_RE = /^PX2\.([A-Za-z0-9]{20})\.(\d{1,12})\.([A-Za-z0-9_-]{16})$/;

export function passKey(ticketId: string, eventId: string, bookingId: string): string {
  return base64url(hmac(secret(SECRET_NAMES.ticketKey), `PX2key|${ticketId}|${eventId}|${bookingId}`)).slice(0, 32);
}

export const passStep = (nowMs: number) => Math.floor(nowMs / 1000 / PASS_STEP_SECONDS);

export function rotatingMac(key: string, ticketId: string, step: number): string {
  return base64url(hmac(key, `${ROTATING_PREFIX}|${ticketId}|${step}`)).slice(0, 16);
}

/** The code a pass shows at `nowMs` (tests, and the demo). */
export function rotatingPayload(ticketId: string, eventId: string, bookingId: string, nowMs: number): string {
  const step = passStep(nowMs);
  return `${ROTATING_PREFIX}.${ticketId}.${step}.${rotatingMac(passKey(ticketId, eventId, bookingId), ticketId, step)}`;
}

export function parseRotatingPayload(payload: unknown): { ticketId: string; step: number; mac: string } | null {
  if (typeof payload !== "string") return null;
  const m = ROTATING_RE.exec(payload.trim());
  return m ? { ticketId: m[1]!, step: Number(m[2]), mac: m[3]! } : null;
}

/** "ok", "stale" (genuine but outside the window) or "invalid". */
export function verifyRotating(
  code: { ticketId: string; step: number; mac: string },
  t: { ticketId: string; eventId: string; bookingId: string },
  nowMs: number
): "ok" | "stale" | "invalid" {
  if (code.ticketId !== t.ticketId) return "invalid";
  if (!safeEqual(rotatingMac(passKey(t.ticketId, t.eventId, t.bookingId), t.ticketId, code.step), code.mac)) return "invalid";
  return Math.abs(code.step - passStep(nowMs)) <= PASS_STEP_WINDOW ? "ok" : "stale";
}

/**
 * Issues one ticket per spot inside the caller's transaction, with the QR
 * payload in `ticketSecrets/{ticketId}` (readable only by the holder).
 */
export function issueTickets(
  tx: Transaction,
  b: { bookingId: string; eventId: string; orgId: string; customerUid: string; alias: string; reference: string | null; spots: number }
): string[] {
  const now = serverNow();
  const ids: string[] = [];
  for (let i = 0; i < b.spots; i++) {
    const ref = db().collection(C.tickets).doc();
    const doc: TicketDoc = {
      ticketId: ref.id,
      bookingId: b.bookingId,
      eventId: b.eventId,
      orgId: b.orgId,
      customerUid: b.customerUid,
      alias: b.alias,
      reference: b.reference,
      spotIndex: i + 1,
      spots: b.spots,
      spotsLabel: b.spots === 1 ? "1 spot" : `Spot ${i + 1} of ${b.spots}`,
      status: "valid",
      issuedAt: now,
      checkedInAt: null,
      checkedInBy: null,
      scanRequestId: null,
    };
    tx.create(ref, doc);
    tx.create(db().collection(C.ticketSecrets).doc(ref.id), {
      ticketId: ref.id,
      customerUid: b.customerUid,
      eventId: b.eventId,
      bookingId: b.bookingId,
      payload: ticketPayload(ref.id, b.eventId, b.bookingId),
      rotKey: passKey(ref.id, b.eventId, b.bookingId),
      issuedAt: now,
    });
    ids.push(ref.id);
  }
  return ids;
}
