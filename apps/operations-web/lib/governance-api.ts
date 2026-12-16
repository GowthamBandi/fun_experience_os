"use client";

import { collection, doc, getDocs, limit, onSnapshot, orderBy, query, startAfter, where, type DocumentData, type QueryConstraint, type QueryDocumentSnapshot } from "firebase/firestore";
import { httpsCallable, type Functions } from "firebase/functions";
import { getFirebaseClient } from "./firebase/client";
import {
  buildAdminCancelEventPayload,
  buildBuildSettlementPayload,
  buildDecideCasePayload,
  buildDecideRefundPayload,
  buildDecideSettlementPayload,
  buildProposeAgreementPayload,
  buildDecideAgreementPayload,
  buildLegalHoldPayload,
  buildEntityStatusPayload,
  buildModerateReviewPayload,
  buildReissueOrganizerCodePayload,
  buildResetOperatorAuthenticatorPayload,
  buildSetOperatorAccessPayload,
  buildReviewTripPayload,
  newRequestId,
  type CaseOutcome,
  type EntityStatus,
  type EntityType,
  type SettlementAction,
  type TripOutcome,
} from "./console/actions";
import {
  adaptAudit,
  adaptEvent,
  adaptGeneric,
  adaptOperator, adaptJobRun, adaptLegalHold,
  adaptOrganizerApplication,
  adaptRefund,
  adaptReview,
  adaptSettlement,
  type DisplayRecord,
} from "./console/records";
import type { ListOrder } from "./format";
import { QUERY_LIMIT, capRows, listOrder, listSpec, type ListScope, type ListSpec } from "./governance-query";

export { QUERY_LIMIT } from "./governance-query";

/**
 * Collections the console reads (admin reads are allowed by
 * firebase/firestore/firestore.rules for every entry here).
 */
export type GovernanceCollection =
  | "governanceCases"
  | "organizers"
  | "arenas"
  | "events"
  | "commercialAgreements"
  | "riskAlerts"
  | "refundCases"
  | "settlementControls"
  | "policyVersions"
  | "auditEvents"
  | "customers"
  | "users"
  /** users where scope == "platform" (console operator accounts; excludes Chozo customers). */
  | "operators"
  | "refunds"
  | "settlements"
  | "experiences"
  | "organizerApplications"
  | "reviews"
  /** Retention legal holds (admins + auditors read; setLegalHold writes). */
  | "legalHolds"
  /** One summary doc per scheduled job per day (platform/jobs.ts). */
  | "jobRuns";

export type LiveGovernanceRecord = DisplayRecord;

const ADAPTERS: Partial<Record<GovernanceCollection, (id: string, data: DocumentData) => DisplayRecord>> = {
  refunds: adaptRefund,
  settlements: adaptSettlement,
  reviews: adaptReview,
  events: adaptEvent,
  organizerApplications: adaptOrganizerApplication,
  auditEvents: adaptAudit,
  operators: adaptOperator,
  jobRuns: adaptJobRun,
  legalHolds: adaptLegalHold,
};

/** The spec (lib/governance-query.ts) as query constraints, with the +1 probe. */
function constraintsFor(spec: ListSpec): QueryConstraint[] {
  const out: QueryConstraint[] = [];
  if (spec.equals) out.push(where(spec.equals.field, "==", spec.equals.value));
  if (spec.statusIn) out.push(where("status", "in", [...spec.statusIn]));
  if (spec.order) out.push(orderBy(spec.order.field, spec.order.direction));
  out.push(limit(QUERY_LIMIT + 1));
  return out;
}

export function adaptRecord(name: GovernanceCollection, id: string, data: DocumentData): DisplayRecord {
  return (ADAPTERS[name] ?? adaptGeneric)(id, data);
}

/** How a capped read of `name` is ordered (drives the "newest N" / "N longest-waiting" / "first N" copy). */
export function listOrderOf(name: GovernanceCollection, scope: ListScope = "all"): ListOrder {
  return listOrder(listSpec(name, scope));
}

export function subscribeGovernanceCollection(
  name: GovernanceCollection,
  observer: (records: LiveGovernanceRecord[], truncated: boolean, cursor: PageCursor | null) => void,
  onError: (message: string) => void,
  scope: ListScope = "all",
) {
  const spec = listSpec(name, scope);
  const source = query(collection(getFirebaseClient().firestore, spec.path), ...constraintsFor(spec));
  return onSnapshot(
    source,
    (snapshot) => {
      // The cursor is the last shown doc, never the probe, so "Load older" starts right after it.
      const { rows, truncated } = capRows(snapshot.docs);
      observer(rows.map((d) => adaptRecord(name, d.id, d.data())), truncated, rows.length ? rows[rows.length - 1]! : null);
    },
    (error) => onError(error.message),
  );
}

export type PageCursor = QueryDocumentSnapshot<DocumentData>;

/**
 * tripDrafts with one status (admins list/get them per firestore.rules). Equality only, so the
 * automatic single-field index on `status` serves it — no composite index. lib/trips.ts orders
 * the rows in memory (longest-waiting first for the review queue).
 */
export function subscribeTripDrafts(
  status: string,
  observer: (rows: Array<{ id: string; raw: Record<string, unknown> }>, truncated: boolean) => void,
  onError: (message: string) => void,
) {
  const source = query(collection(getFirebaseClient().firestore, "tripDrafts"), where("status", "==", status), limit(QUERY_LIMIT + 1));
  return onSnapshot(
    source,
    (snapshot) => {
      const { rows, truncated } = capRows(snapshot.docs);
      observer(rows.map((d) => ({ id: d.id, raw: { ...d.data() } })), truncated);
    },
    (error) => onError(error.message),
  );
}

/**
 * One older page of the audit trail (newest first), after `cursor`.
 * Uses only the automatic single-field index on `at` — no composite index.
 */
export async function fetchOlderAuditEvents(cursor: PageCursor, pageSize = QUERY_LIMIT) {
  const snapshot = await getDocs(query(collection(getFirebaseClient().firestore, "auditEvents"), orderBy("at", "desc"), startAfter(cursor), limit(pageSize + 1)));
  const { rows, truncated } = capRows(snapshot.docs, pageSize);
  return {
    records: rows.map((d) => adaptRecord("auditEvents", d.id, d.data())),
    cursor: rows.length ? rows[rows.length - 1]! : null,
    hasMore: truncated,
  };
}

/** Live view of a single document (e.g. a governance case's target). */
export function subscribeDocument(
  collectionName: string,
  id: string,
  observer: (data: Record<string, unknown> | null) => void,
  onError: (message: string) => void,
) {
  return onSnapshot(
    doc(getFirebaseClient().firestore, collectionName, id),
    (snapshot) => observer(snapshot.exists() ? { ...snapshot.data() } : null),
    (error) => onError(error.message),
  );
}

async function call<T>(functions: Functions, name: string, payload: object): Promise<T> {
  const callable = httpsCallable<object, T>(functions, name);
  const result = await callable(payload);
  return result.data;
}

const legacy = () => getFirebaseClient().functions;
const regional = () => getFirebaseClient().regionalFunctions;

/* -------------------------------------------- governance (us-central1) */

export interface DecideCaseResult {
  caseId: string;
  status: CaseOutcome;
  version: number;
  replayed?: boolean;
  /** organizer-kyc approval only: returned ONCE, never persisted client-side. */
  organizerCode?: string;
  orgId?: string;
  codeExpiresAt?: string | null;
  /** Present on a replayed approval: the code was issued by the first call and can't be shown again. */
  codeAlreadyIssued?: boolean;
}

export async function decideCase(input: { requestId?: string; caseId: string; expectedVersion: number; outcome: CaseOutcome; note: string }) {
  const payload = buildDecideCasePayload({ ...input, requestId: input.requestId ?? newRequestId("decision") });
  return call<DecideCaseResult>(legacy(), "decideCase", payload);
}

export async function setEntityStatus(input: { requestId?: string; entityType: EntityType; entityId: string; expectedVersion: number; status: EntityStatus; reason: string; messageToOrganizer?: string }) {
  const payload = buildEntityStatusPayload({ ...input, requestId: input.requestId ?? newRequestId("status") });
  return call<{ entityId: string; status: EntityStatus; version: number; replayed?: boolean }>(legacy(), "setMarketplaceEntityStatus", payload);
}

export interface ReissueOrganizerCodeResult {
  applicantUid: string;
  orgId: string;
  organizerCode?: string;
  codeExpiresAt?: string | null;
  replayed?: boolean;
  codeAlreadyIssued?: boolean;
}

export async function reissueOrganizerCode(input: { requestId: string; applicantUid: string; reason: string }) {
  return call<ReissueOrganizerCodeResult>(legacy(), "reissueOrganizerCode", buildReissueOrganizerCodePayload(input));
}

/* ------------------------------------------ commerce/catalog (asia-south1) */

export interface DecideRefundResult {
  refundId: string;
  status: "approved" | "rejected" | "processing" | "completed" | "failed" | "under-review" | "awaiting-second-approval";
}

export async function decideRefund(input: { requestId: string; refundId: string; decision: "approve" | "reject"; note: string }) {
  return call<DecideRefundResult>(regional(), "decideRefund", buildDecideRefundPayload(input));
}

export interface BuildSettlementResult {
  settlementId: string | null;
  status: string;
  netMinor: number;
  entryCount: number;
}

export async function buildSettlement(input: { requestId: string; orgId: string; periodEndDate: string }) {
  return call<BuildSettlementResult>(regional(), "buildSettlement", buildBuildSettlementPayload(input));
}

export async function decideSettlement(input: { requestId: string; settlementId: string; action: SettlementAction; note: string; payoutReference?: string }) {
  return call<{ settlementId: string; status: string }>(regional(), "decideSettlement", buildDecideSettlementPayload(input));
}

export async function adjustSettlement(
  input:
    | { requestId: string; settlementId: string; op: "add"; label: string; amountMinor: number; reason: string }
    | { requestId: string; settlementId: string; op: "remove" | "confirm"; adjustmentId: string; reason: string },
) {
  return call<{ settlementId: string; netMinor: number; adjustmentsMinor: number; adjustments: number }>(regional(), "adjustSettlement", input);
}

export type ChargeScope = "platform" | { type: "organizer"; orgId: string } | { type: "category"; category: string };

/** Proposes customer charges for a scope (a different admin approves); `charges: null` removes an override. */
export async function proposeCustomerCharges(input: {
  requestId: string;
  scope: ChargeScope;
  kind: "events" | "trips";
  charges: object[] | null;
  gstBps?: number | null;
  effectiveFrom?: string | null;
  note: string;
}) {
  return call<{ changeId: string; status: string }>(regional(), "proposeCustomerCharges", input);
}

export async function decideCustomerCharges(input: { requestId: string; changeId: string; decision: "approve" | "reject"; note: string }) {
  return call<{ changeId: string; status: string }>(regional(), "decideCustomerCharges", input);
}

export async function setFeeWaiver(input: { requestId: string; target: "event" | "trip"; id: string; waived: boolean; note: string }) {
  return call<{ target: string; id: string; waived: boolean }>(regional(), "setFeeWaiver", input);
}

export async function setPayoutTaxes(input: { requestId: string; tcsBps: number; tdsBps: number; note: string }) {
  return call<{ tcsBps: number; tdsBps: number }>(regional(), "setPayoutTaxes", input);
}

export async function buildPayoutFile(input: { settlementIds: string[]; reason: string }) {
  return call<{ csv: string; count: number; totalMinor: number; skipped: Array<{ settlementId: string; why: string }> }>(regional(), "buildPayoutFile", input);
}

export async function decideTripRefund(input: { requestId: string; refundId: string; decision: "approve" | "reject"; note: string }) {
  return call<{ refundId: string; status: string; approvals: number }>(regional(), "decideTripRefund", input);
}

/** Live list of a small admin-readable collection (e.g. customerCharges). */
export function subscribeCollection(
  collectionName: string,
  observer: (rows: Array<{ id: string; data: Record<string, unknown> }>) => void,
  onError: (message: string) => void,
  filters: Array<[string, "==" | "in", unknown]> = [],
) {
  return onSnapshot(
    query(collection(getFirebaseClient().firestore, collectionName), ...filters.map(([f, op, v]) => where(f, op, v)), limit(200)),
    (snap) => observer(snap.docs.map((d) => ({ id: d.id, data: { ...d.data() } }))),
    (error) => onError(error.message),
  );
}

export async function adminCancelEvent(input: { requestId: string; eventId: string; reason: string }) {
  return call<Record<string, unknown>>(regional(), "adminCancelEvent", buildAdminCancelEventPayload(input));
}

export async function moderateReview(input: { requestId: string; reviewId: string; status: "published" | "hidden"; reason: string }) {
  return call<{ reviewId: string; status: "published" | "hidden" }>(regional(), "moderateReview", buildModerateReviewPayload(input));
}

export async function proposeCommercialAgreement(input: { requestId: string; orgId: string; commissionPercent: string; payoutCadence: string; note: string }) {
  return call<{ agreementId: string; status: string }>(regional(), "proposeCommercialAgreement", buildProposeAgreementPayload(input));
}

export async function decideCommercialAgreement(input: { requestId: string; agreementId: string; action: "approve" | "reject"; note: string }) {
  return call<{ agreementId: string; status: string; supersededId: string | null }>(regional(), "decideCommercialAgreement", buildDecideAgreementPayload(input));
}

/* ------------------------------------------------ operator access (us-central1) */

/** Granting admin power waits for a second admin when one exists (the answer is then a PendingApproval). */
export async function setOperatorAccess(input: { uid: string; roleId: string; status: string; reason: string; actorUid?: string | null }) {
  return call<{ uid: string; roleId: string; status: string } | PendingApproval>(legacy(), "setOperatorAccess", buildSetOperatorAccessPayload(input));
}

/* ------------------------------------- two-person admin requests (asia-south1) */

/**
 * The answer of setOperatorAccess, setAppConfig and adminCancelEvent when the
 * change now waits for a second admin (firebase/functions/src/platform/adminRequests.ts).
 */
export interface PendingApproval { pendingApproval: true; requestId: string; message: string }

export function isPendingApproval(result: unknown): result is PendingApproval {
  return typeof result === "object" && result !== null && (result as { pendingApproval?: unknown }).pendingApproval === true;
}

export type AdminRequestDecision = "approve" | "reject" | "withdraw";

/** decideAdminRequest: a different admin approves or rejects; the proposer may withdraw. */
export async function decideAdminRequest(input: { requestId: string; decision: AdminRequestDecision; reason: string }) {
  return call<{ requestId: string; status: string; result?: unknown }>(regional(), "decideAdminRequest", input);
}

export interface AdminRequestRow {
  id: string;
  kind: string;
  summary: string;
  reason: string;
  subjectUid: string | null;
  proposedBy: string;
  proposedAt: Date | null;
  expiresAt: Date | null;
}

const toDate = (v: unknown): Date | null =>
  v && typeof (v as { toDate?: unknown }).toDate === "function" ? (v as { toDate: () => Date }).toDate() : null;

/** Live list of changes waiting for a second admin, newest first (admins and auditors read them). */
export function subscribePendingAdminRequests(observer: (rows: AdminRequestRow[]) => void, onError: (message: string) => void) {
  return onSnapshot(
    query(collection(getFirebaseClient().firestore, "adminRequests"), where("status", "==", "pending"), limit(100)),
    (snap) => {
      const now = Date.now();
      const rows = snap.docs
        .map((d) => {
          const r = d.data();
          return {
            id: d.id,
            kind: String(r.kind ?? ""),
            summary: String(r.summary ?? ""),
            reason: String(r.reason ?? ""),
            subjectUid: typeof r.subjectUid === "string" ? r.subjectUid : null,
            proposedBy: String(r.proposedBy ?? ""),
            proposedAt: toDate(r.proposedAt),
            expiresAt: toDate(r.expiresAt),
          };
        })
        .filter((r) => !r.expiresAt || r.expiresAt.getTime() > now)
        .sort((a, b) => (b.proposedAt?.getTime() ?? 0) - (a.proposedAt?.getTime() ?? 0));
      observer(rows);
    },
    (error) => onError(error.message),
  );
}

/** resetOperatorAuthenticator (us-central1, Platform Owner): clears a lost authenticator and signs the operator out. */
export async function resetOperatorAuthenticator(input: { uid: string; reason: string; actorUid?: string | null }) {
  return call<{ uid: string; removedFactors: number }>(legacy(), "resetOperatorAuthenticator", buildResetOperatorAuthenticatorPayload(input));
}

export interface SetLegalHoldResult { holdId: string; status: "active" | "released"; version: number }

/** setLegalHold (asia-south1, admins). Blocks retention deletion for the subject while active. */
export async function setLegalHold(input: { requestId: string; subjectId: string; action: "place" | "release"; reason: string; reference?: string }) {
  return call<SetLegalHoldResult>(regional(), "setLegalHold", buildLegalHoldPayload(input));
}

/* ---------------------------------------------------- trip review (asia-south1) */

export interface ReviewTripResult {
  hostTripId: string;
  status: string;
  tripId: string | null;
  version: number;
  replayed?: boolean;
}

/** reviewTrip (asia-south1, admins): approve, request changes or reject a submitted host trip. */
export async function reviewTrip(input: { requestId: string; hostTripId: string; expectedVersion: number; outcome: TripOutcome; note: string }) {
  return call<ReviewTripResult>(regional(), "reviewTrip", buildReviewTripPayload(input));
}

/* ------------------------------------------ payout accounts (asia-south1) */

export async function decidePayoutAccount(input: { requestId: string; orgId: string; expectedVersion: number; outcome: "verified" | "rejected"; note: string }) {
  return call<{ orgId: string; status: string }>(regional(), "decidePayoutAccount", input);
}

export interface RevealedPayoutAccount {
  orgId: string;
  method: "bank" | "upi";
  holderName: string;
  ifsc: string | null;
  accountNumber: string | null;
  upiId: string | null;
}

/** Platform owner only; every call is audited server-side. Never cache the result. */
export async function revealPayoutAccount(input: { orgId: string; reason: string }) {
  return call<RevealedPayoutAccount>(regional(), "revealPayoutAccount", input);
}

/**
 * Opens a KYC document: openKycDocument audits the view and grants this admin
 * 5 minutes on that one file (storage.rules), then the file is downloaded with
 * the admin's own sign-in. Returns a blob: URL that lives only in this tab;
 * there is no shareable link. [context] says what the admin is reviewing.
 */
export async function kycDocumentUrl(path: string, context: string): Promise<string> {
  await call<{ path: string; expiresAt: string }>(regional(), "openKycDocument", { path, context });
  const { getBlob, ref } = await import("firebase/storage");
  const blob = await getBlob(ref(getFirebaseClient().storage, path));
  const url = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60_000);
  return url;
}

/* ------------------------------------------------ support (asia-south1) */

export type SupportStatus = "open" | "waiting-on-customer" | "resolved";

export async function respondSupportRequest(input: { requestId: string; id: string; message: string | null; status: SupportStatus }) {
  return call<{ id: string; status: SupportStatus }>(regional(), "respondSupportRequest", input);
}

/** Live list of support requests, most recently active first (admins read all under firestore.rules). */
export function subscribeSupportRequests(
  observer: (rows: Array<{ id: string; raw: Record<string, unknown> }>, truncated: boolean) => void,
  onError: (message: string) => void,
  max = 300,
) {
  return onSnapshot(
    query(collection(getFirebaseClient().firestore, "supportRequests"), orderBy("updatedAt", "desc"), limit(max + 1)),
    (snap) => {
      const rows = snap.docs.slice(0, max).map((d) => ({ id: d.id, raw: { ...d.data() } }));
      observer(rows, snap.size > max);
    },
    (error) => onError(error.message),
  );
}

/* ------------------------------------------ category covers (asia-south1) */

export async function setCategoryCover(input: { category: string; url: string; reason: string }) {
  return call<{ category: string; url: string | null }>(regional(), "setCategoryCover", input);
}

/** Uploads a category cover to Storage (admins may write categoryMedia/) and returns its URL. */
export async function uploadCategoryCover(category: string, file: File): Promise<string> {
  const { getDownloadURL, ref, uploadBytes } = await import("firebase/storage");
  const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
  const name = `${category}-${Math.random().toString(36).slice(2, 12)}.${ext}`;
  const r = ref(getFirebaseClient().storage, `categoryMedia/${name}`);
  await uploadBytes(r, file, { contentType: file.type });
  return getDownloadURL(r);
}

/* ----------------------------------------------- app switches (asia-south1) */

export interface AppConfig { minBuild: number; maintenance: boolean; maintenanceMessage: string | null }

/** Forced-update floor and maintenance screen for the mobile app (platform/appConfig.ts). */
export async function setAppConfig(input: AppConfig & { reason: string }) {
  return call<AppConfig | PendingApproval>(regional(), "setAppConfig", input);
}

export interface ServiceCity { key: string; name: string; state: string; active: boolean; lat?: number; lng?: number }

/** The cities Chozo serves (platform/serviceCities.ts): the app's pickers and the server's venue check. */
export async function setServiceCities(input: { cities: Array<{ name: string; state: string; active: boolean; lat?: number; lng?: number }>; reason: string }) {
  return call<{ cities: ServiceCity[] }>(regional(), "setServiceCities", input);
}

/** One push to everyone or one city (platform/broadcast.ts). At most 3 a day. */
export async function sendBroadcast(input: { audience: "all" | "city"; city?: string; title: string; body: string; reason: string }) {
  return call<{ id: string; topic: string; status: string }>(regional(), "sendBroadcast", input);
}
