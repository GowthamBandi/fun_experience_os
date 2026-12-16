/**
 * Commerce Cloud Functions (docs/API_CONTRACT.md "Commerce").
 * Region asia-south1; App Check enforced outside the emulator (callable()).
 */

import * as functions from "firebase-functions/v1";
import { callable, compositeId, docId, int, obj, oneOf, requestId, str, optStr } from "../platform/callable";
import { requireCustomerAction, requirePhoneUser, requireUser } from "../platform/actors";
import { requireAdmin } from "../platform/auth";
import { consumeRateLimit } from "../platform/rateLimit";
import { DomainError } from "../platform/errors";
import { SECRET_NAMES, isEmulator, type SecretName } from "../platform/security";
import { reserveSeat as reserveSeatTx } from "../bookings/reserveSeat";
import { MAX_SPOTS_PER_BOOKING } from "../domain/capacity";
import { RATE_LIMITS } from "./config";
import { confirmPayment as confirmPaymentSvc, createPaymentOrder as createPaymentOrderSvc } from "./payments";
import {
  cancelBooking as cancelBookingSvc,
  decideRefund as decideRefundSvc,
  quoteCancellation as quoteCancellationSvc,
  EventRefundIncompleteError,
  raiseEventCancelDropped,
  refundCancelledEvent,
  requestRefund as requestRefundSvc,
} from "./refunds";
import { scanTicket as scanTicketSvc } from "./scan";
import { DOOR_SYNC_MAX, getDoorList as getDoorListSvc, syncDoorCheckIns as syncDoorCheckInsSvc, type OfflineEntry } from "./door";
import { checkInManually as checkInManuallySvc, listEventAttendees as listEventAttendeesSvc } from "./checkin";
import { buildPayoutFile as buildPayoutFileSvc, runSettlementCycle as runSettlementCycleSvc, setPayoutTaxes as setPayoutTaxesSvc } from "./settlementCycle";
import { adjustSettlement as adjustSettlementSvc, buildSettlement as buildSettlementSvc, decideSettlement as decideSettlementSvc } from "./settlements";
import {
  CATEGORY_RE, CHARGE_KINDS, applyScheduledCharges as applyScheduledChargesSvc, decideCustomerCharges as decideCustomerChargesSvc,
  parseCharges, parseGstBps, proposeCustomerCharges as proposeCustomerChargesSvc, setFeeWaiver as setFeeWaiverSvc, type ChargeScopeInput,
} from "./charges";
import { releaseExpiredHolds as releaseExpiredHoldsSvc } from "./holds";
import { PAYOUT_CADENCES, decideCommercialAgreement as decideCommercialAgreementSvc, proposeCommercialAgreement as proposeCommercialAgreementSvc } from "./agreements";
import { REFUND_ATTEMPT_WORST_MS, retryApprovedRefunds } from "./refundCore";
import { sendEventReminders as sendEventRemindersSvc } from "./reminders";
import { handleRazorpayWebhook } from "./webhook";
import {
  decidePayoutAccountCommand, parsePayoutInput, revealPayoutAccountQuery, rewrapPayoutSecrets as rewrapPayoutSecretsSvc, setPayoutAccountCommand,
} from "./payoutAccounts";
import { isStaleEvent, runJob } from "../platform/jobs";
import { logError, logInfo } from "../platform/log";
import { eventPrivateRef } from "../catalog/eventPrivate";
import { EVENT_ACKS_REQUIRED, EVENT_ACK_IDS, assertAcknowledged, parseAcknowledgements } from "../bookings/acknowledgements";

const REGION = "asia-south1";
const RZP: SecretName[] = [SECRET_NAMES.razorpayKeyId, SECRET_NAMES.razorpayKeySecret];
const TICKET: SecretName[] = [SECRET_NAMES.ticketKey];
const bind = (s: SecretName[]) => (isEmulator() ? [] : s);

/* ---------------------------------------------------------------- customer */

export const reserveSeat = callable(
  async (data, context) => {
    const actor = await requireCustomerAction(context);
    const d = obj(data);
    const rid = requestId(d.requestId);
    const eventId = docId(d.eventId, "eventId");
    const spots = int(d.spots ?? 1, "spots", 1, MAX_SPOTS_PER_BOOKING);
    const alias = str(d.alias, "Display name", 2, 40);
    const acknowledgements = parseAcknowledgements(d.acknowledgements, EVENT_ACK_IDS);
    await assertAcknowledged(acknowledgements, EVENT_ACKS_REQUIRED);
    await consumeRateLimit({
      bucket: `reserve_${actor.uid}`,
      ...RATE_LIMITS.reserve,
      message: "Too many booking attempts. Please wait a few minutes.",
    });
    const r = await reserveSeatTx({
      requestId: rid,
      eventId,
      alias,
      spots,
      kind: "sellable",
      actor: { uid: actor.uid, roleId: "customer" },
      customerUid: actor.uid,
      source: "customer-app",
      acknowledgements,
    });
    return {
      bookingId: r.bookingId,
      status: r.status,
      holdExpiresAt: r.holdExpiresAt,
      amountMinor: r.amountMinor,
      // Tickets + Chozo's customer charges = amountMinor (older replays have no split: all tickets).
      ticketMinor: r.ticketMinor ?? r.amountMinor,
      chargesMinor: r.chargesMinor ?? 0,
      charges: r.charges ?? [],
      currency: r.currency,
      spots: r.spots,
      ticketIds: r.ticketIds,
    };
  },
  { secrets: TICKET }
);

export const createPaymentOrder = callable(
  async (data, context) => {
    const actor = await requireCustomerAction(context);
    const d = obj(data);
    requestId(d.requestId);
    const bookingId = docId(d.bookingId, "bookingId");
    await consumeRateLimit({ bucket: `payorder_${actor.uid}`, ...RATE_LIMITS.paymentOrder });
    return createPaymentOrderSvc(actor.uid, bookingId);
  },
  { secrets: RZP }
);

export const confirmPayment = callable(
  async (data, context) => {
    const actor = requirePhoneUser(context);
    const d = obj(data);
    const paymentId = docId(d.paymentId, "paymentId");
    const providerPaymentId = str(d.providerPaymentId, "providerPaymentId", 4, 64);
    if (!/^[A-Za-z0-9_]+$/.test(providerPaymentId)) throw new DomainError("INVALID_INPUT", "providerPaymentId is not valid.");
    const providerSignature = str(d.providerSignature, "providerSignature", 64, 64);
    await consumeRateLimit({ bucket: `confirmpay_${actor.uid}`, ...RATE_LIMITS.confirmPayment });
    return confirmPaymentSvc(actor.uid, { paymentId, providerPaymentId, providerSignature });
  },
  { secrets: [...RZP, ...TICKET] }
);

export const quoteCancellation = callable(async (data, context) => {
  const actor = requirePhoneUser(context);
  const d = obj(data);
  await consumeRateLimit({ bucket: `quote_${actor.uid}`, ...RATE_LIMITS.quote });
  return quoteCancellationSvc(actor.uid, docId(d.bookingId, "bookingId"));
});

export const cancelBooking = callable(
  async (data, context) => {
    const actor = requirePhoneUser(context);
    const d = obj(data);
    const rid = requestId(d.requestId);
    const bookingId = docId(d.bookingId, "bookingId");
    await consumeRateLimit({ bucket: `cancel_${actor.uid}`, ...RATE_LIMITS.cancel });
    const onlyIfHeld = d.onlyIfHeld === undefined ? false : d.onlyIfHeld === true;
    const r = await cancelBookingSvc(actor.uid, bookingId, rid, { onlyIfHeld });
    return { bookingId: r.bookingId, status: r.status, refund: r.refund };
  },
  { secrets: RZP }
);

/* ------------------------------------------------------------- organizer */

export const requestRefund = callable(async (data, context) => {
  const actor = requirePhoneUser(context);
  const d = obj(data);
  await consumeRateLimit({
    bucket: `refundreq_${actor.uid}`,
    ...RATE_LIMITS.refundRequest,
    message: "You've requested a lot of refunds recently. Please wait a while and try again.",
  });
  return requestRefundSvc(actor.uid, {
    requestId: requestId(d.requestId),
    orgId: docId(d.orgId, "orgId"),
    bookingId: docId(d.bookingId, "bookingId"),
    amountMinor: int(d.amountMinor, "amountMinor", 1, 100_000_000),
    reason: str(d.reason, "Reason", 3, 500),
  });
});

export const scanTicket = callable(
  async (data, context) => {
    const actor = requireUser(context);
    const d = obj(data);
    return scanTicketSvc(actor.uid, {
      requestId: requestId(d.requestId),
      eventId: docId(d.eventId, "eventId"),
      payload: str(d.payload, "payload", 1, 200),
    });
  },
  { secrets: TICKET }
);

export const getDoorList = callable(
  async (data, context) => {
    const actor = requireUser(context);
    const d = obj(data);
    return getDoorListSvc(actor.uid, {
      requestId: d.requestId === undefined ? null : requestId(d.requestId),
      eventId: docId(d.eventId, "eventId"),
    });
  },
  { secrets: TICKET }
);

export const syncDoorCheckIns = callable(async (data, context) => {
  const actor = requireUser(context);
  const d = obj(data);
  if (!Array.isArray(d.entries) || d.entries.length === 0 || d.entries.length > DOOR_SYNC_MAX) {
    throw new DomainError("INVALID_INPUT", `Send between 1 and ${DOOR_SYNC_MAX} check-ins.`);
  }
  const entries: OfflineEntry[] = d.entries.map((x) => {
    const e = obj(x);
    const at = Date.parse(str(e.at, "at", 10, 40));
    if (Number.isNaN(at)) throw new DomainError("INVALID_INPUT", "A check-in time couldn't be read.");
    return {
      ticketId: docId(e.ticketId, "ticketId"),
      at,
      requestId: requestId(e.requestId),
      method: e.method === "reference" ? "reference" : "qr",
    };
  });
  return syncDoorCheckInsSvc(actor.uid, { eventId: docId(d.eventId, "eventId"), entries });
});

export const checkInManually = callable(async (data, context) => {
  const actor = requireUser(context);
  const d = obj(data);
  return checkInManuallySvc(actor.uid, {
    requestId: requestId(d.requestId),
    eventId: docId(d.eventId, "eventId"),
    ticketId: docId(d.ticketId, "ticketId"),
    reason: str(d.reason, "Reason", 10, 300),
  });
});

export const listEventAttendees = callable(async (data, context) => {
  const actor = requireUser(context);
  const d = obj(data);
  // Deliberately not rate-limited (see RATE_LIMITS in ./config).
  return listEventAttendeesSvc(actor.uid, {
    orgId: docId(d.orgId, "orgId"),
    eventId: docId(d.eventId, "eventId"),
  });
});

/* ----------------------------------------------------------------- admins */

export const decideRefund = callable(
  async (data, context) => {
    const admin = requireAdmin(context, "refunds.decide");
    const d = obj(data);
    return decideRefundSvc(admin, {
      requestId: requestId(d.requestId),
      refundId: compositeId(d.refundId, "refundId"),
      decision: oneOf(d.decision, "decision", ["approve", "reject"] as const),
      note: str(d.note, "Note", 3, 500),
    });
  },
  { secrets: RZP }
);

export const buildSettlement = callable(async (data, context) => {
  const admin = requireAdmin(context, "settlements.build");
  const d = obj(data);
  const periodEnd = new Date(str(d.periodEnd, "periodEnd", 10, 40));
  if (Number.isNaN(periodEnd.getTime()) || periodEnd.getTime() > Date.now()) {
    throw new DomainError("INVALID_INPUT", "periodEnd must be a date in the past.");
  }
  return buildSettlementSvc(admin, { requestId: requestId(d.requestId), orgId: docId(d.orgId, "orgId"), periodEnd });
});

export const proposeCommercialAgreement = callable(async (data, context) => {
  const admin = requireAdmin(context, "commercials.propose");
  const d = obj(data);
  return proposeCommercialAgreementSvc(admin, {
    requestId: requestId(d.requestId),
    orgId: docId(d.orgId, "orgId"),
    commissionBps: int(d.commissionBps, "commissionBps", 0, 5_000),
    payoutCadence: oneOf(d.payoutCadence, "payoutCadence", PAYOUT_CADENCES),
    note: str(d.note, "Note", 3, 500),
  });
});

export const decideCommercialAgreement = callable(async (data, context) => {
  const admin = requireAdmin(context, "commercials.decide");
  const d = obj(data);
  return decideCommercialAgreementSvc(admin, {
    requestId: requestId(d.requestId),
    agreementId: docId(d.agreementId, "agreementId"),
    action: oneOf(d.action, "action", ["approve", "reject"] as const),
    note: str(d.note, "Note", 3, 500),
  });
});

export const decideSettlement = callable(async (data, context) => {
  const admin = requireAdmin(context, "settlements.decide");
  const d = obj(data);
  return decideSettlementSvc(admin, {
    requestId: requestId(d.requestId),
    settlementId: compositeId(d.settlementId, "settlementId"),
    action: oneOf(d.action, "action", ["approve", "hold", "release-hold", "mark-paid", "carry-forward"] as const),
    note: str(d.note, "Note", 3, 500),
    payoutReference: optStr(d.payoutReference, "payoutReference", 100),
  });
});

/** Admin: deduction (−) or credit (+) on a settlement before it is approved. */
export const adjustSettlement = callable(async (data, context) => {
  const admin = requireAdmin(context, "settlements.adjust");
  const d = obj(data);
  const op = oneOf(d.op, "op", ["add", "remove", "confirm"] as const);
  const base = {
    requestId: requestId(d.requestId),
    settlementId: compositeId(d.settlementId, "settlementId"),
    reason: str(d.reason, "Reason", 3, 300),
  };
  return op === "add"
    ? adjustSettlementSvc(admin, { ...base, op, label: str(d.label, "Name", 2, 60), amountMinor: int(d.amountMinor, "amountMinor", -100_000_000, 100_000_000) })
    : adjustSettlementSvc(admin, { ...base, op, adjustmentId: str(d.adjustmentId, "adjustmentId", 1, 60) });
});

function chargeScope(raw: unknown): ChargeScopeInput {
  if (raw === "platform") return { type: "platform" };
  const d = obj(raw);
  if (d.type === "organizer") return { type: "organizer", orgId: docId(d.orgId, "orgId") };
  if (d.type === "category") {
    const category = str(d.category, "category", 2, 40);
    if (!CATEGORY_RE.test(category)) throw new DomainError("INVALID_INPUT", "Pick a category.");
    return { type: "category", category };
  }
  throw new DomainError("INVALID_INPUT", "Say which charges to change: platform, organizer or category.");
}

/** Admin: proposes what customers pay on top of the ticket (a different admin approves). */
export const proposeCustomerCharges = callable(async (data, context) => {
  const admin = requireAdmin(context, "charges.propose");
  const d = obj(data);
  const from = d.effectiveFrom === null || d.effectiveFrom === undefined ? null : new Date(str(d.effectiveFrom, "effectiveFrom", 10, 40));
  if (from && Number.isNaN(from.getTime())) throw new DomainError("INVALID_INPUT", "Pick a valid start date.");
  return proposeCustomerChargesSvc(admin, {
    requestId: requestId(d.requestId),
    scope: chargeScope(d.scope),
    kind: oneOf(d.kind, "kind", CHARGE_KINDS),
    charges: d.charges === null ? null : parseCharges(d.charges),
    gstBps: d.gstBps === undefined || d.gstBps === null ? null : parseGstBps(d.gstBps),
    effectiveFrom: from,
    note: str(d.note, "Note", 3, 500),
  });
});

/** Admin (not the proposer): approves or rejects a proposed charges change. */
export const decideCustomerCharges = callable(async (data, context) => {
  const admin = requireAdmin(context, "charges.decide");
  const d = obj(data);
  return decideCustomerChargesSvc(admin, {
    requestId: requestId(d.requestId),
    changeId: compositeId(d.changeId, "changeId"),
    decision: oneOf(d.decision, "decision", ["approve", "reject"] as const),
    note: str(d.note, "Note", 3, 500),
  });
});

/** Admin: waives (or restores) Chozo's customer charges on one event or trip. */
export const setFeeWaiver = callable(async (data, context) => {
  const admin = requireAdmin(context, "charges.waive");
  const d = obj(data);
  return setFeeWaiverSvc(admin, {
    requestId: requestId(d.requestId),
    target: oneOf(d.target, "target", ["event", "trip"] as const),
    id: docId(d.id, "id"),
    waived: d.waived === true,
    note: str(d.note, "Note", 3, 500),
  });
});

/** Puts approved charges changes live on their start date. */
export const applyScheduledCharges = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 120 })
  .pubsub.schedule("every 60 minutes")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runJob("applyScheduledCharges", { apply: () => applyScheduledChargesSvc() });
  });

/* --------------------------------------------------------- payout accounts */

const PAYOUT: SecretName[] = [SECRET_NAMES.payoutEncryptionKey];

/** Chozo, organizer owner: where settlements are paid. Back to pending verification on every change. */
export const setPayoutAccount = callable(async (data, context) => {
  const uid = requirePhoneUser(context).uid;
  await consumeRateLimit({
    bucket: `payout-account-${uid}`,
    limit: 5,
    windowSeconds: 24 * 60 * 60,
    message: "You've changed your payout account too many times today. Try again tomorrow.",
  });
  const d = obj(data);
  return setPayoutAccountCommand(uid, { ...parsePayoutInput(d), requestId: requestId(d.requestId) });
}, { secrets: bind(PAYOUT) });

/** Console: verify or reject a pending payout account. */
export const decidePayoutAccount = callable(async (data, context) => {
  const admin = requireAdmin(context, "payouts.verify");
  const d = obj(data);
  return decidePayoutAccountCommand(admin, {
    requestId: requestId(d.requestId),
    orgId: docId(d.orgId, "orgId"),
    expectedVersion: int(d.expectedVersion, "expectedVersion", 0, 1_000_000),
    outcome: oneOf(d.outcome, "outcome", ["verified", "rejected"] as const),
    note: optStr(d.note, "Note", 500) ?? "",
  });
});

/** Console, platform owner: the full payout details (audited). */
export const revealPayoutAccount = callable(async (data, context) => {
  const admin = requireAdmin(context, "payouts.reveal");
  const d = obj(data);
  return revealPayoutAccountQuery(admin, { orgId: docId(d.orgId, "orgId"), reason: str(d.reason, "Reason", 5, 300) });
}, { secrets: bind(PAYOUT) });

/** Platform Owner: GST TCS / income-tax TDS held back on every new settlement (0 = off). */
export const setPayoutTaxes = callable(async (data, context) => {
  const admin = requireAdmin(context, "payouts.taxes");
  const d = obj(data);
  return setPayoutTaxesSvc(admin, {
    requestId: requestId(d.requestId),
    tcsBps: int(d.tcsBps, "tcsBps", 0, 500),
    tdsBps: int(d.tdsBps, "tdsBps", 0, 500),
    note: str(d.note, "Note", 3, 500),
  });
});

/** Platform Owner: a bank bulk-transfer CSV for approved settlements (full account details, audited). */
export const buildPayoutFile = callable(async (data, context) => {
  const admin = requireAdmin(context, "payouts.file");
  const d = obj(data);
  const ids = Array.isArray(d.settlementIds) ? d.settlementIds.map((x) => compositeId(x, "settlementId")) : [];
  return buildPayoutFileSvc(admin, { settlementIds: ids, reason: str(d.reason, "Reason", 5, 300) });
}, { secrets: bind(PAYOUT) });

/** Builds each organizer's settlement on its payout cadence (weekly / fortnightly / monthly). */
export const runSettlementCycle = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 540 })
  .pubsub.schedule("0 6 * * *")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runJob("runSettlementCycle", { build: async () => ({ ...(await runSettlementCycleSvc()) }) });
  });

/** Moves stored bank details onto the current payout key after a rotation (payoutAccounts.ts payoutKeys). */
export const rewrapPayoutSecrets = functions
  .region(REGION)
  .runWith({ secrets: bind(PAYOUT), timeoutSeconds: 300, maxInstances: 1 })
  .pubsub.schedule("30 3 * * *")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runJob("rewrapPayoutSecrets", { rewrap: async () => ({ ...(await rewrapPayoutSecretsSvc()) }) });
  });

/* ------------------------------------------------------------------ HTTP */

export const razorpayWebhook = functions
  .region(REGION)
  .runWith({ secrets: bind([SECRET_NAMES.razorpayWebhookSecret, ...RZP, ...TICKET]) })
  .https.onRequest(async (req, res) => {
    await handleRazorpayWebhook(req, res);
  });

/* ------------------------------------------------------------- schedules */

// Scheduled jobs are NOT retried (no failurePolicy): the next run is at most
// 15 minutes away and every step resumes where the last one stopped. Each run
// is summarised in jobRuns/{job}_{date} and logged (platform/jobs.ts).

const HOLDS_TIMEOUT_S = 240;
/** The refund-retry step never starts an attempt more than this long after it began. */
export const REFUND_RETRY_BUDGET_MS = 120_000;

/**
 * The releaseExpiredHolds job body. The refund-retry step is time-boxed: it
 * stops starting provider attempts after REFUND_RETRY_BUDGET_MS, or earlier
 * if the function's own timeout (less one worst-case attempt and a margin
 * for the jobRuns write) is closer, and reports `stoppedForTime`.
 */
export async function runReleaseExpiredHoldsJob(
  opts: { startedAtMs?: number; timeoutMs?: number; refundBudgetMs?: number; now?: () => number } = {}
) {
  const clock = opts.now ?? Date.now;
  const started = opts.startedAtMs ?? clock();
  const hardStop = started + (opts.timeoutMs ?? HOLDS_TIMEOUT_S * 1000) - REFUND_ATTEMPT_WORST_MS - 15_000;
  return runJob("releaseExpiredHolds", {
    holds: async () => {
      const out = await releaseExpiredHoldsSvc();
      if (out.failed > 0) throw new Error(`${out.failed} of ${out.scanned} holds could not be released`);
      return out;
    },
    // Approved refunds whose provider call failed: retried here so a
    // provider outage heals without an operator.
    refundRetry: async () => {
      const deadlineMs = Math.min(clock() + (opts.refundBudgetMs ?? REFUND_RETRY_BUDGET_MS), hardStop);
      const out = await retryApprovedRefunds(50, 200, { deadlineMs, now: clock });
      return { retried: out.retried, due: out.due, stoppedForTime: out.stoppedForTime };
    },
  });
}

export const releaseExpiredHolds = functions
  .region(REGION)
  .runWith({ secrets: bind(RZP), timeoutSeconds: HOLDS_TIMEOUT_S })
  .pubsub.schedule("every 5 minutes")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runReleaseExpiredHoldsJob();
  });

export const sendEventReminders = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 300 })
  .pubsub.schedule("every 15 minutes")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runJob("sendEventReminders", { reminders: () => sendEventRemindersSvc() });
  });

/* -------------------------------------------------------------- triggers */

/**
 * Event cancellation fan-out: cancel + refund every live booking.
 * RETRIED (failurePolicy): refundCancelledEvent is idempotent (deterministic
 * refund ids, per-booking transactions that skip already-cancelled bookings),
 * so a crash or timeout part-way resumes on retry instead of stranding
 * customers. One booking that keeps failing never blocks the others: each is
 * isolated, alerted (`riskAlerts/evc-failed_{bookingId}`) and the aggregate
 * error makes the trigger retry. Events older than 24 h are dropped with an
 * ERROR log and a high-severity alert (`riskAlerts/evc-dropped_{eventId}`)
 * rather than retried forever.
 */
export const onEventCancelled = functions
  .region(REGION)
  .runWith({ secrets: bind(RZP), failurePolicy: true, timeoutSeconds: 540, memory: "512MB" })
  .firestore.document("events/{eventId}")
  .onUpdate(async (change, context) => {
    const before = change.before.data() as { status?: string } | undefined;
    const after = change.after.data() as { status?: string; cancelledBy?: string; orgId?: string } | undefined;
    if (before?.status === "cancelled" || after?.status !== "cancelled") return;
    const eventId = context.params.eventId as string;
    if (isStaleEvent(context.timestamp, 24 * 3_600_000, { job: "onEventCancelled", eventId, orgId: after.orgId ?? null })) {
      // Retries have run out: bookings may still be live and unrefunded.
      // Dropping silently would strand customers, so the console gets an alert.
      await raiseEventCancelDropped(eventId, after.orgId ?? null, Date.now() - Date.parse(context.timestamp)).catch((e: unknown) =>
        logError({ event: "job.failed", job: "onEventCancelled", reason: "stale-alert-write-failed", eventId, error: String((e as Error)?.message ?? e) })
      );
      return;
    }
    try {
      // Who cancelled is on the team-only record (older events: on the event itself).
      const priv = (await eventPrivateRef(eventId).get()).data() as { cancelledBy?: string } | undefined;
      const by = priv?.cancelledBy ?? after.cancelledBy;
      const out = await refundCancelledEvent(eventId, {
        uid: typeof by === "string" ? by : "system",
        role: "system",
      });
      logInfo({
        event: "job.completed",
        job: "onEventCancelled",
        eventId,
        orgId: after.orgId ?? null,
        bookingsCancelled: out.bookingsCancelled,
        refundsIssued: out.refundsIssued,
      });
    } catch (e) {
      logError({
        event: "job.failed",
        job: "onEventCancelled",
        eventId,
        orgId: after.orgId ?? null,
        error: String((e as Error)?.message ?? e),
        failedBookingIds: e instanceof EventRefundIncompleteError ? e.summary.failedBookingIds.slice(0, 20) : null,
        bookingsCancelled: e instanceof EventRefundIncompleteError ? e.summary.bookingsCancelled : null,
        willRetry: true,
      });
      throw e;
    }
  });
