/**
 * Pure builders for privileged console commands.
 *
 * Every builder validates client-side (mirroring the server's validators in
 * firebase/functions/src) and returns the exact callable payload, always
 * including an idempotency `requestId`. The server remains the authority: it
 * re-validates, enforces dual control and writes the audit record.
 */

export class CommandValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandValidationError";
  }
}

/** Matches both server validators: governance `^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$` and platform `[A-Za-z0-9_-]{8,128}`. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

function randomToken(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  if (c && typeof c.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  throw new Error("A secure random source is required to create request IDs.");
}

export function newRequestId(prefix: string): string {
  const clean = prefix.replace(/[^A-Za-z0-9]/g, "").slice(0, 24) || "cmd";
  return `${clean}-${randomToken()}`;
}

/**
 * Keeps one requestId per intended action (e.g. "approve", "reject") so a
 * retry after a network failure replays the same command instead of creating
 * a second one. Call `reset()` after a definitive outcome or a refresh.
 */
export class RequestIdBook {
  private ids = new Map<string, string>();
  constructor(private readonly prefix: string) {}
  idFor(action: string): string {
    let id = this.ids.get(action);
    if (!id) {
      id = newRequestId(`${this.prefix}${action}`);
      this.ids.set(action, id);
    }
    return id;
  }
  reset(): void {
    this.ids.clear();
  }
}

/**
 * The RequestIdBook key for one intended command: the action, the record state it was
 * decided against (status, version or updatedAt) and every payload field that matters.
 * The server replays by requestId alone, so an identical retry must map to the same key
 * (and replay) while a changed command, or a repeat after the record moved, gets a new id.
 */
export function decisionKey(...parts: Array<string | number | boolean | null | undefined>): string {
  return parts.map((p) => (p === null || p === undefined ? "" : typeof p === "string" ? p.trim() : String(p))).join("|");
}

function requireRequestId(requestId: string): string {
  if (!REQUEST_ID_PATTERN.test(requestId)) throw new CommandValidationError("Internal error: the request ID is invalid.");
  return requestId;
}

function reason(value: string, min: number, max: number, label = "reason"): string {
  const clean = value.trim();
  if (clean.length < min) throw new CommandValidationError(`Add a ${label} of at least ${min} characters.`);
  if (clean.length > max) throw new CommandValidationError(`The ${label} must be at most ${max} characters.`);
  return clean;
}

function version(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new CommandValidationError("This record has no valid version. Refresh and try again.");
  return value;
}

const DOC_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;
function docId(value: string, label: string): string {
  const clean = value.trim();
  if (!DOC_ID.test(clean)) throw new CommandValidationError(`${label} is not valid.`);
  return clean;
}

/* ----------------------------------------------------------- governance */

export type CaseOutcome = "approved" | "rejected" | "information-requested";

export function buildDecideCasePayload(input: { requestId: string; caseId: string; expectedVersion: number; outcome: CaseOutcome; note: string }) {
  const note = input.outcome === "approved" ? input.note.trim() : reason(input.note, 10, 2000);
  if (note.length > 2000) throw new CommandValidationError("The decision note must be at most 2000 characters.");
  return {
    requestId: requireRequestId(input.requestId),
    caseId: input.caseId,
    expectedVersion: version(input.expectedVersion),
    outcome: input.outcome,
    note,
  };
}

export type EntityType = "organizer" | "arena" | "event" | "risk-alert";
export type EntityStatus = "active" | "paused" | "blocked" | "under-review" | "resolved";

/** Most a message to the organizer can be (setMarketplaceEntityStatus `messageToOrganizer`, contract §5). */
export const ORGANIZER_MESSAGE_MAX = 500;

export function buildEntityStatusPayload(input: { requestId: string; entityType: EntityType; entityId: string; expectedVersion: number; status: EntityStatus; reason: string; messageToOrganizer?: string }) {
  const message = (input.messageToOrganizer ?? "").trim();
  if (message && input.entityType !== "organizer") throw new CommandValidationError("A message can only be sent to an organizer.");
  if (message.length > ORGANIZER_MESSAGE_MAX) throw new CommandValidationError(`The message to the organizer must be at most ${ORGANIZER_MESSAGE_MAX} characters.`);
  return {
    requestId: requireRequestId(input.requestId),
    entityType: input.entityType,
    entityId: input.entityId,
    expectedVersion: version(input.expectedVersion),
    status: input.status,
    reason: reason(input.reason, 10, 2000),
    ...(message ? { messageToOrganizer: message } : {}),
  };
}

/**
 * `reason` is required by the console (operator accountability). The current
 * server contract `{ requestId, applicantUid }` ignores extra fields and audits
 * the re-issue with a fixed reason; sending it is forward-compatible.
 */
export function buildReissueOrganizerCodePayload(input: { requestId: string; applicantUid: string; reason: string }) {
  const applicantUid = input.applicantUid.trim();
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(applicantUid)) throw new CommandValidationError("The applicant ID is not valid.");
  return { requestId: requireRequestId(input.requestId), applicantUid, reason: reason(input.reason, 10, 500) };
}

/* ------------------------------------------------------------- commerce */

export function buildDecideRefundPayload(input: { requestId: string; refundId: string; decision: "approve" | "reject"; note: string }) {
  if (input.decision !== "approve" && input.decision !== "reject") throw new CommandValidationError("Choose approve or reject.");
  return {
    requestId: requireRequestId(input.requestId),
    refundId: input.refundId,
    decision: input.decision,
    note: reason(input.note, 10, 500),
  };
}

/**
 * The server requires periodEnd to be a past instant. A date picked in the
 * console means "through the end of that day in India"; today is clamped to now.
 */
export function periodEndFromDate(date: string, now: Date = new Date()): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new CommandValidationError("Choose the period end date.");
  const endOfDay = new Date(`${date}T23:59:59.999+05:30`);
  if (Number.isNaN(endOfDay.getTime())) throw new CommandValidationError("Choose a valid period end date.");
  const startOfDay = new Date(`${date}T00:00:00.000+05:30`);
  if (startOfDay.getTime() > now.getTime()) throw new CommandValidationError("The period end can't be in the future.");
  return (endOfDay.getTime() > now.getTime() ? now : endOfDay).toISOString();
}

export function buildBuildSettlementPayload(input: { requestId: string; orgId: string; periodEndDate: string; now?: Date }) {
  return {
    requestId: requireRequestId(input.requestId),
    orgId: docId(input.orgId, "Organizer ID"),
    periodEnd: periodEndFromDate(input.periodEndDate, input.now),
  };
}

export type SettlementAction = "approve" | "hold" | "release-hold" | "mark-paid" | "carry-forward";

export function buildDecideSettlementPayload(input: { requestId: string; settlementId: string; action: SettlementAction; note: string; payoutReference?: string }) {
  const payload: { requestId: string; settlementId: string; action: SettlementAction; note: string; payoutReference?: string } = {
    requestId: requireRequestId(input.requestId),
    settlementId: input.settlementId,
    action: input.action,
    note: reason(input.note, 10, 500),
  };
  if (input.action === "mark-paid") {
    const ref = (input.payoutReference ?? "").trim();
    if (ref.length < 3 || ref.length > 100) throw new CommandValidationError("Enter the bank or payout reference (3–100 characters).");
    payload.payoutReference = ref;
  }
  return payload;
}

/** Which settlement actions the server accepts from each status (mirrors settlements.ts). */
export function settlementActionsFor(status: unknown, netMinor?: number | null): SettlementAction[] {
  // Nothing to pay (refunds or deductions took it all): move the balance to the next payout.
  const carry = typeof netMinor === "number" && netMinor <= 0;
  switch (status) {
    case "pending-approval": return carry ? ["carry-forward", "hold"] : ["approve", "hold"];
    case "approved": return ["mark-paid", "hold"];
    case "held": return carry ? ["release-hold", "carry-forward"] : ["release-hold"];
    default: return [];
  }
}

/* -------------------------------------------------------------- catalog */

export function buildAdminCancelEventPayload(input: { requestId: string; eventId: string; reason: string }) {
  return { requestId: requireRequestId(input.requestId), eventId: input.eventId, reason: reason(input.reason, 10, 500) };
}

export function buildModerateReviewPayload(input: { requestId: string; reviewId: string; status: "published" | "hidden"; reason: string }) {
  if (!/^[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(input.reviewId)) throw new CommandValidationError("The review ID is not valid.");
  return { requestId: requireRequestId(input.requestId), reviewId: input.reviewId, status: input.status, reason: reason(input.reason, 10, 500) };
}

/* ------------------------------------------------------ typed confirmation */

/** High-risk actions require the operator to type an exact phrase. */
export const CONFIRM_PHRASES = {
  approveOrganizer: "APPROVE ORGANIZER",
  suspendOrganizer: "SUSPEND ORGANIZER",
  reissueCode: "REISSUE CODE",
  cancelEvent: "CANCEL EVENT",
  largeRefund: "APPROVE REFUND",
  markPaid: "MARK PAID",
  blockEntity: "BLOCK",
  grantPlatformOwner: "GRANT PLATFORM OWNER",
  suspendOperator: "SUSPEND OPERATOR",
  disableOperator: "DISABLE OPERATOR",
} as const;

export function isConfirmed(typed: string, phrase: string): boolean {
  return typed.trim().replace(/\s+/g, " ").toUpperCase() === phrase;
}

/* ------------------------------------------------ commercial agreements */

export const PAYOUT_CADENCES = ["weekly", "fortnightly", "monthly"] as const;
export type PayoutCadence = (typeof PAYOUT_CADENCES)[number];

/** Parses "12.5" (percent, up to two decimals) into basis points; 0–50% like the server. */
export function commissionPercentToBps(value: string): number {
  const trimmed = value.trim();
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(trimmed)) throw new CommandValidationError("Enter the commission as a percentage, e.g. 12 or 12.5.");
  const bps = Math.round(Number(trimmed) * 100);
  if (bps > 5_000) throw new CommandValidationError("Commission can't be more than 50%.");
  return bps;
}

export function buildProposeAgreementPayload(input: { requestId: string; orgId: string; commissionPercent: string; payoutCadence: string; note: string }) {
  const orgId = input.orgId.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) throw new CommandValidationError("Enter the organizer ID (orgId).");
  const cadence = input.payoutCadence.trim().toLowerCase();
  if (!(PAYOUT_CADENCES as readonly string[]).includes(cadence)) throw new CommandValidationError("Payout cadence must be weekly, fortnightly or monthly.");
  return {
    requestId: requireRequestId(input.requestId),
    orgId,
    commissionBps: commissionPercentToBps(input.commissionPercent),
    payoutCadence: cadence as PayoutCadence,
    note: reason(input.note, 10, 500),
  };
}

export function buildDecideAgreementPayload(input: { requestId: string; agreementId: string; action: "approve" | "reject"; note: string }) {
  return { requestId: requireRequestId(input.requestId), agreementId: input.agreementId, action: input.action, note: reason(input.note, 10, 500) };
}

/* ------------------------------------------------------- operator access */

export const OPERATOR_ROLES = ["platform-owner", "super-admin", "auditor"] as const;
export type OperatorRole = (typeof OPERATOR_ROLES)[number];
export const OPERATOR_STATUSES = ["active", "suspended", "disabled"] as const;
export type OperatorStatus = (typeof OPERATOR_STATUSES)[number];

/**
 * setOperatorAccess (us-central1, platform-owner only). Mirrors
 * firebase/functions/src/auth/operatorAccess.ts parse(): uid [A-Za-z0-9_-]{8,128},
 * a supported role, a supported status and a 10–1000 character reason.
 * The server takes no requestId; re-sending the same command re-applies the same state.
 */
export function buildSetOperatorAccessPayload(input: { uid: string; roleId: string; status: string; reason: string; actorUid?: string | null }) {
  const uid = input.uid.trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(uid)) throw new CommandValidationError("Enter the operator's Firebase Auth UID (8–128 letters, digits, - or _).");
  if (!(OPERATOR_ROLES as readonly string[]).includes(input.roleId)) throw new CommandValidationError("Choose Platform Owner, Super Admin or Auditor.");
  if (!(OPERATOR_STATUSES as readonly string[]).includes(input.status)) throw new CommandValidationError("Choose active, suspended or disabled.");
  if (input.actorUid && uid === input.actorUid && input.status !== "active") throw new CommandValidationError("You cannot suspend or disable your own account.");
  return { uid, roleId: input.roleId as OperatorRole, status: input.status as OperatorStatus, reason: reason(input.reason, 10, 1000) };
}

/**
 * resetOperatorAuthenticator (us-central1, platform-owner only): `{ uid, reason }`.
 * Never your own account: ask another Platform Owner, or the project owner runs
 * firebase/scripts/reset-operator-authenticator.mjs.
 */
export function buildResetOperatorAuthenticatorPayload(input: { uid: string; reason: string; actorUid?: string | null }) {
  const uid = input.uid.trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(uid)) throw new CommandValidationError("Enter the operator's Firebase Auth UID (8–128 letters, digits, - or _).");
  if (input.actorUid && uid === input.actorUid) throw new CommandValidationError("You can't reset your own authenticator. Ask another Platform Owner.");
  return { uid, reason: reason(input.reason, 10, 1000) };
}

/* ------------------------------------------------------------ trip review */

export type TripOutcome = "approved" | "changes-requested" | "rejected";
export const TRIP_OUTCOMES: readonly TripOutcome[] = ["approved", "changes-requested", "rejected"];
/** reviewTrip: a note is required (10+ characters) unless the trip is approved. */
export const TRIP_NOTE_MIN = 10;
export const TRIP_NOTE_MAX = 1000;

/**
 * reviewTrip (asia-south1, admins): `{ requestId, hostTripId, expectedVersion, outcome, note }`.
 * Approval takes an optional note; changes-requested and rejected need 10+ characters (the organizer sees it).
 */
export function buildReviewTripPayload(input: { requestId: string; hostTripId: string; expectedVersion: number; outcome: TripOutcome; note: string }) {
  if (!TRIP_OUTCOMES.includes(input.outcome)) throw new CommandValidationError("Choose approve, request changes or reject.");
  const hostTripId = input.hostTripId.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(hostTripId)) throw new CommandValidationError("The trip ID is not valid.");
  const note = input.outcome === "approved" ? input.note.trim() : reason(input.note, TRIP_NOTE_MIN, TRIP_NOTE_MAX, "note for the organizer");
  if (note.length > TRIP_NOTE_MAX) throw new CommandValidationError(`The note must be at most ${TRIP_NOTE_MAX} characters.`);
  return {
    requestId: requireRequestId(input.requestId),
    hostTripId,
    expectedVersion: version(input.expectedVersion),
    outcome: input.outcome,
    note,
  };
}

/* ------------------------------------------------------------ legal holds */

export function buildLegalHoldPayload(input: { requestId: string; subjectId: string; action: "place" | "release"; reason: string; reference?: string }) {
  const subjectId = input.subjectId.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(subjectId)) throw new CommandValidationError("Enter the user's uid.");
  const payload: { requestId: string; subjectType: "user"; subjectId: string; action: "place" | "release"; reason: string; reference?: string } = {
    requestId: requireRequestId(input.requestId),
    subjectType: "user",
    subjectId,
    action: input.action,
    reason: reason(input.reason, 10, 1000),
  };
  const ref = (input.reference ?? "").trim();
  if (ref.length > 200) throw new CommandValidationError("The reference can be at most 200 characters.");
  if (ref) payload.reference = ref;
  return payload;
}
