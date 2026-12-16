/**
 * Domain errors and their human-readable surface.
 *
 * PRINCIPLE (Mission 16): every error a normal business operator can see must
 * answer three questions — what happened, why, and what to do next. Internal
 * detail stays in the logs and never reaches the operator's screen.
 */

export type DomainErrorCode =
  | "SOLD_OUT"
  | "VENUE_FULL"
  | "SESSION_NOT_FOUND"
  | "SESSION_NOT_BOOKABLE"
  | "BOOKING_NOT_FOUND"
  | "INVALID_INPUT"
  | "NOT_AUTHENTICATED"
  | "NOT_PERMITTED"
  | "CONFLICT"
  | "CONTENTION"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  | "NOT_ELIGIBLE"
  | "PRECONDITION"
  /** setAccountStatus "paused": customer actions refused (platform/accountStatus.ts). */
  | "ACCOUNT_PAUSED"
  /** setAccountStatus "blocked": every callable refused. */
  | "ACCOUNT_BLOCKED"
  /** The app build is below appConfig/mobile.minBuild (platform/appGate.ts). */
  | "UPDATE_REQUIRED"
  /** appConfig/mobile.maintenance is on (platform/appGate.ts). */
  | "MAINTENANCE"
  | "INTERNAL";

/** How a DomainError maps onto a callable-function error code. */
const HTTPS_CODE: Record<DomainErrorCode, string> = {
  SOLD_OUT: "failed-precondition",
  VENUE_FULL: "failed-precondition",
  SESSION_NOT_FOUND: "not-found",
  SESSION_NOT_BOOKABLE: "failed-precondition",
  BOOKING_NOT_FOUND: "not-found",
  INVALID_INPUT: "invalid-argument",
  NOT_AUTHENTICATED: "unauthenticated",
  NOT_PERMITTED: "permission-denied",
  CONFLICT: "aborted",
  CONTENTION: "aborted",
  RATE_LIMITED: "resource-exhausted",
  NOT_FOUND: "not-found",
  NOT_ELIGIBLE: "failed-precondition",
  PRECONDITION: "failed-precondition",
  ACCOUNT_PAUSED: "permission-denied",
  ACCOUNT_BLOCKED: "permission-denied",
  UPDATE_REQUIRED: "failed-precondition",
  MAINTENANCE: "unavailable",
  INTERNAL: "internal",
};

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  /** Shown to the operator. Plain business language, never jargon. */
  readonly operatorMessage: string;
  /** What the operator can do about it. */
  readonly nextStep?: string;
  /** Structured detail for logs and tests. Never rendered verbatim. */
  readonly detail?: Record<string, unknown>;
  /**
   * Small, non-sensitive facts the client may act on (e.g. `spotsLeft`, so
   * the app can offer "book the 2 that are left"). Sent as `details.facts`.
   * Numbers, short strings and booleans only — never ids of other people.
   */
  readonly facts?: Record<string, number | string | boolean>;

  constructor(
    code: DomainErrorCode,
    operatorMessage: string,
    opts: {
      nextStep?: string;
      detail?: Record<string, unknown>;
      facts?: Record<string, number | string | boolean>;
      cause?: unknown;
    } = {}
  ) {
    super(`${code}: ${operatorMessage}`);
    this.name = "DomainError";
    this.code = code;
    this.operatorMessage = operatorMessage;
    this.nextStep = opts.nextStep;
    this.detail = opts.detail;
    this.facts = opts.facts;
    if (opts.cause) (this as { cause?: unknown }).cause = opts.cause;
  }

  get httpsCode(): string {
    return HTTPS_CODE[this.code];
  }

  /** The safe, operator-facing payload. Contains no internals. */
  toOperatorPayload() {
    return {
      code: this.code,
      message: this.operatorMessage,
      nextStep: this.nextStep,
      ...(this.facts ? { facts: this.facts } : {}),
    };
  }
}

export const soldOut = (
  message: string,
  opts: { nextStep?: string; facts?: Record<string, number | string | boolean> } = {}
) =>
  new DomainError("SOLD_OUT", message, {
    nextStep: opts.nextStep ?? "You can add this person to the waiting list instead.",
    facts: opts.facts,
  });

export const venueFull = (message: string) =>
  new DomainError("VENUE_FULL", message, {
    nextStep: "Free up a place, or move the session to a larger playing area.",
  });

export const notPermitted = (action: string) =>
  new DomainError("NOT_PERMITTED", "You don't have permission to do this.", {
    nextStep: "Ask a Platform Owner or Super Admin if you need access.",
    detail: { action },
  });

export const notAuthenticated = () =>
  new DomainError("NOT_AUTHENTICATED", "You've been signed out.", {
    nextStep: "Sign in again to continue.",
  });

export const invalidInput = (message: string, detail?: Record<string, unknown>) =>
  new DomainError("INVALID_INPUT", message, { detail });

export const notFound = (message: string, nextStep = "Go back and refresh.") =>
  new DomainError("NOT_FOUND", message, { nextStep });

export const precondition = (message: string, nextStep?: string, detail?: Record<string, unknown>) =>
  new DomainError("PRECONDITION", message, { nextStep, detail });
