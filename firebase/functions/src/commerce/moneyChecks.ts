/**
 * Scheduled money and seat checks.
 *
 * Stuck payments: a payment still `created` / `creating` 20 minutes to 3
 * days after checkout started. Its webhook may have been lost, so Razorpay is
 * asked what it holds for the order. A captured payment is settled exactly as
 * the webhook would have (confirm, or refund when the hold had lapsed:
 * settleCapturedPayment / settleTripCapture decide), and logged as
 * `payment.stuck` so the alert fires: a lost webhook is itself worth a look.
 *
 * Seat drift: for every upcoming published event, the seat counters are
 * recomputed from the bookings (domain/capacity.ts). A difference is
 * reported (log `occupancy.drift` + a risk alert), never auto-corrected: an
 * engineer finds the cause first.
 */
import * as functions from "firebase-functions/v1";
import { Timestamp } from "firebase-admin/firestore";
import { db } from "../platform/firestore";
import { runJob } from "../platform/jobs";
import { logError, logWarn } from "../platform/log";
import { allDocs } from "../platform/paging";
import { SECRET_NAMES, isEmulator, type SecretName } from "../platform/security";
import { EMPTY_OCCUPANCY, occupancyDrift, recomputeOccupancyFromBookings, type OccupancyCounters } from "../domain/capacity";
import { C } from "./config";
import { getPaymentProvider } from "./provider";
import { settleCapturedPayment } from "./payments";
import { raiseRiskAlert } from "./shared";
import { settleTripCapture } from "../trips/bookings";
import { T } from "../trips/refs";

const STUCK_AFTER_MS = 20 * 60_000;
const STUCK_LOOKBACK_MS = 3 * 86_400_000;
const STUCK_MAX_PER_RUN = 100;

export interface StuckPaymentResult {
  checked: number;
  healed: number;
  errors: number;
}

/** Finds payments the customer may have paid that were never confirmed, and settles them. */
export async function checkStuckPayments(nowMs = Date.now()): Promise<StuckPaymentResult> {
  const out: StuckPaymentResult = { checked: 0, healed: 0, errors: 0 };
  const provider = getPaymentProvider();
  for (const kind of ["event", "trip"] as const) {
    const snap = await db().collection(kind === "event" ? C.payments : T.tripPayments)
      .where("status", "in", ["creating", "created"])
      .where("createdAt", ">=", Timestamp.fromMillis(nowMs - STUCK_LOOKBACK_MS))
      .where("createdAt", "<=", Timestamp.fromMillis(nowMs - STUCK_AFTER_MS))
      .limit(STUCK_MAX_PER_RUN)
      .get();
    for (const doc of snap.docs) {
      const p = doc.data() as { providerOrderId?: string | null; orgId?: string };
      if (!p.providerOrderId) continue;
      out.checked++;
      try {
        const captured = (await provider.listOrderPayments(p.providerOrderId)).filter((x) => x.status === "captured");
        for (const c of captured) {
          const input = {
            paymentId: doc.id,
            providerOrderId: p.providerOrderId,
            providerPaymentId: c.providerPaymentId,
            amountMinor: c.amountMinor,
            currency: c.currency,
            source: "webhook" as const,
          };
          const outcome = kind === "event" ? (await settleCapturedPayment(input)).outcome : (await settleTripCapture(input)).outcome;
          logWarn({ event: "payment.stuck", kind, paymentId: doc.id, orgId: p.orgId ?? null, outcome });
          out.healed++;
        }
      } catch (e) {
        out.errors++;
        logError({ event: "payment.stuck", kind, paymentId: doc.id, orgId: p.orgId ?? null, error: String((e as Error)?.message ?? e).slice(0, 300) });
      }
    }
  }
  return out;
}

export interface DriftResult {
  events: number;
  drifted: number;
}

/** Recomputes seat counters for upcoming published events and reports any mismatch. */
export async function checkOccupancyDrift(nowMs = Date.now()): Promise<DriftResult> {
  // Published only (equality, no composite index); past ones are skipped in memory.
  const events = (await allDocs(db().collection(C.events).where("status", "==", "published"), 200))
    .filter((e) => ((e.data().startsAt as Timestamp | undefined)?.toMillis() ?? 0) > nowMs);
  const out: DriftResult = { events: 0, drifted: 0 };
  for (const e of events) {
    out.events++;
    const bookings = await allDocs(db().collection(C.bookings).where("eventId", "==", e.id));
    const facts = bookings.map((b) => {
      const d = b.data();
      return { bookingType: d.bookingType, status: String(d.status), spots: Number(d.spots ?? 1) };
    });
    const projection: OccupancyCounters = { ...EMPTY_OCCUPANCY, ...((e.data().occupancy as OccupancyCounters | undefined) ?? {}) };
    const drift = occupancyDrift(projection, recomputeOccupancyFromBookings(facts));
    if (drift.length === 0) continue;
    out.drifted++;
    const orgId = String(e.data().orgId ?? "") || null;
    logError({ event: "occupancy.drift", eventId: e.id, orgId, drift });
    await db().runTransaction(async (tx) => {
      raiseRiskAlert(tx, `occupancy-drift_${e.id}`, {
        kind: "occupancy-drift",
        severity: "medium",
        orgId,
        summary: "This event's seat counts don't match its bookings. Check before it sells out or oversells.",
        detail: { eventId: e.id, drift },
      });
    });
  }
  return out;
}

const RZP: SecretName[] = [SECRET_NAMES.razorpayKeyId, SECRET_NAMES.razorpayKeySecret];

/** Every 15 minutes: payments stuck after the customer paid. */
export const checkStuckPaymentsJob = functions
  .region("asia-south1")
  .runWith({ secrets: isEmulator() ? [] : RZP, timeoutSeconds: 300 })
  .pubsub.schedule("every 15 minutes")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runJob("checkStuckPayments", { payments: async () => ({ ...(await checkStuckPayments()) }) });
  });

/** Daily 04:10 IST: seat counters vs bookings. */
export const checkOccupancyDriftJob = functions
  .region("asia-south1")
  .runWith({ timeoutSeconds: 540, memory: "512MB" })
  .pubsub.schedule("10 4 * * *")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runJob("checkOccupancyDrift", { drift: async () => ({ ...(await checkOccupancyDrift()) }) });
  });
