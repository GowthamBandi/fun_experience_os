/**
 * A rejected organizer applicant could delete the account and apply again
 * with the same phone. A rejection keeps a peppered one-way hash of the phone
 * (never the number) for REJECTED_APPLICANT_DAYS; account deletion doesn't
 * remove it, and a new application from that phone is refused until it
 * expires. Server-only collection (rules catch-all deny).
 */
import type { Transaction } from "firebase-admin/firestore";
import { db, Timestamp } from "../platform/firestore";
import { hmacHex, secret, SECRET_NAMES } from "../platform/security";

export const REJECTED_APPLICANTS = "rejectedApplicants";
export const REJECTED_APPLICANT_DAYS = 365;

export const rejectedApplicantId = (phone: string): string => hmacHex(secret(SECRET_NAMES.codePepper), `rejected-applicant|${phone.trim()}`);

export function recordRejectedApplicant(tx: Transaction, phone: string, caseId: string, nowMs: number): void {
  tx.set(db().collection(REJECTED_APPLICANTS).doc(rejectedApplicantId(phone)), {
    caseId,
    rejectedAt: Timestamp.fromMillis(nowMs),
    // A Firestore TTL policy on expiresAt (optional) clears old entries; reads check it anyway.
    expiresAt: Timestamp.fromMillis(nowMs + REJECTED_APPLICANT_DAYS * 24 * 3_600_000),
  });
}

export async function rejectedRecently(tx: Transaction, phone: string, nowMs: number): Promise<boolean> {
  const snap = await tx.get(db().collection(REJECTED_APPLICANTS).doc(rejectedApplicantId(phone)));
  const until = (snap.data()?.expiresAt as Timestamp | undefined)?.toMillis() ?? 0;
  return until > nowMs;
}
