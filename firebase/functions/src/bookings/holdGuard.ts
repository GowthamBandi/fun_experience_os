/**
 * Unpaid holds lock seats for others. One account may hold seats on a few
 * listings at a time, and an account that keeps letting holds on the same
 * listing lapse (hold, wait 15 minutes, hold again) is paused on it.
 *
 * Checked before the reservation transaction, from the customer's own recent
 * holds: two parallel attempts can each pass, which the per-account reserve
 * rate limit keeps small. Organizer-side bookings don't come through here.
 */
import { DomainError } from "../platform/errors";
import { db, Timestamp } from "../platform/firestore";

export const HOLD_GUARD = {
  /** Other events (or trip departures) an account may hold seats on at once. */
  maxOtherListingsHeld: 1,
  /** Lapsed holds on one listing, within lapseWindowMs, that trigger a pause. */
  lapsesBeforePause: 3,
  lapseWindowMs: 24 * 3_600_000,
  /** How long after the latest lapse the account must wait on that listing. */
  pauseMs: 60 * 60_000,
} as const;

export type HoldRow = {
  listingId: string;
  status: string;
  holdExpiresAt?: Timestamp | null;
  expiredAt?: Timestamp | null;
};

/** A hold that ran out unpaid (not one replaced or cancelled early). */
function lapsedAt(h: HoldRow, nowMs: number): number | null {
  const exp = h.holdExpiresAt?.toMillis();
  if (exp === undefined || exp > nowMs) return null;
  if (h.status === "held") return exp;
  if (h.status !== "expired") return null;
  const gone = h.expiredAt?.toMillis();
  return gone === undefined || gone >= exp - 1_000 ? exp : null;
}

/** Throws when this hold should be refused; [kind] words the message. */
export function assertHoldAllowed(rows: HoldRow[], listingId: string, nowMs: number, kind: "event" | "trip"): void {
  const others = new Set(
    rows
      .filter((h) => h.listingId !== listingId && h.status === "held" && (h.holdExpiresAt?.toMillis() ?? 0) > nowMs)
      .map((h) => h.listingId)
  );
  if (others.size > HOLD_GUARD.maxOtherListingsHeld) {
    throw new DomainError("CONFLICT", `You're already holding spots on ${others.size} other ${kind === "event" ? "events" : "trip dates"}.`, {
      nextStep: "Pay for one of them or let it go, then try again.",
      facts: { reason: "too-many-holds", held: others.size },
    });
  }
  const lapses = rows
    .filter((h) => h.listingId === listingId)
    .map((h) => lapsedAt(h, nowMs))
    .filter((t): t is number => t !== null && t > nowMs - HOLD_GUARD.lapseWindowMs);
  if (lapses.length >= HOLD_GUARD.lapsesBeforePause) {
    const until = Math.max(...lapses) + HOLD_GUARD.pauseMs;
    if (until > nowMs) {
      const minutes = Math.ceil((until - nowMs) / 60_000);
      throw new DomainError("RATE_LIMITED", `Your last ${lapses.length} holds here ran out unpaid, so you can hold spots on this ${kind === "event" ? "event" : "date"} again in ${minutes} min.`, {
        nextStep: "Have your payment ready next time.",
        facts: { reason: "hold-lapses", retryAfterMs: until - nowMs },
      });
    }
  }
}

const recentHolds = (collection: string, uid: string, nowMs: number) =>
  db()
    .collection(collection)
    .where("customerUid", "==", uid)
    .where("status", "in", ["held", "expired"])
    .where("holdExpiresAt", ">=", Timestamp.fromMillis(nowMs - HOLD_GUARD.lapseWindowMs))
    .limit(200)
    .get();

export async function assertEventHoldAllowed(uid: string, eventId: string, nowMs = Date.now()): Promise<void> {
  const snap = await recentHolds("bookings", uid, nowMs);
  const rows = snap.docs.map((d) => {
    const b = d.data();
    return { listingId: String(b.eventId), status: String(b.status), holdExpiresAt: b.holdExpiresAt ?? null, expiredAt: b.expiredAt ?? null };
  });
  assertHoldAllowed(rows, eventId, nowMs, "event");
}

export async function assertTripHoldAllowed(uid: string, departureId: string, nowMs = Date.now()): Promise<void> {
  const snap = await recentHolds("tripBookings", uid, nowMs);
  const rows = snap.docs.map((d) => {
    const b = d.data();
    return { listingId: String(b.departureId), status: String(b.status), holdExpiresAt: b.holdExpiresAt ?? null, expiredAt: b.expiredAt ?? null };
  });
  assertHoldAllowed(rows, departureId, nowMs, "trip");
}
