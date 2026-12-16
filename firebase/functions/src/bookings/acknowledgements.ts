/**
 * What the customer ticked before booking: the app's requirement
 * ids, recorded on the booking with the time, as proof after an incident.
 *
 * Recorded whenever sent. Required (refused when missing) once the app's
 * minimum build (`appConfig/mobile.minBuild`, set in the console) reaches
 * ACKNOWLEDGEMENTS_REQUIRED_FROM_BUILD, the first build that sends them, so
 * older apps keep booking until they are made to update.
 */
import type { Timestamp } from "firebase-admin/firestore";
import { DomainError } from "../platform/errors";
import { db } from "../platform/firestore";
import { APP_CONFIG_DOC } from "../platform/appConfig";

/** The first app build that sends acknowledgements (pubspec `+<build>`). */
export const ACKNOWLEDGEMENTS_REQUIRED_FROM_BUILD = 2;

/** Requirement ids the apps show (booking_steps.dart Requirement.forExperience; trip checkout). */
export const EVENT_ACK_IDS = ["age", "gender", "id", "rules", "risk", "no-cancel"] as const;
export const TRIP_ACK_IDS = ["itinerary-and-policy", "fitness"] as const;

/** Always shown, so always required once enforcement is on. */
export const EVENT_ACKS_REQUIRED = ["age", "rules", "risk"] as const;
export const TRIP_ACKS_REQUIRED = TRIP_ACK_IDS;

export interface AcknowledgementRecord {
  items: string[];
  at: Timestamp;
}

/** The ticked ids, known ones only, sorted and de-duplicated. Missing → []. */
export function parseAcknowledgements(value: unknown, allowed: readonly string[]): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) throw new DomainError("INVALID_INPUT", "The booking confirmations couldn't be read. Please try again.");
  return [...new Set(value.filter((v): v is string => typeof v === "string" && allowed.includes(v)))].sort();
}

let enforcedForTests: boolean | null = null;
/** Tests: force enforcement on/off (null = read appConfig). */
export function setAcknowledgementsEnforcedForTests(v: boolean | null): void {
  enforcedForTests = v;
}

export async function acknowledgementsEnforced(): Promise<boolean> {
  if (enforcedForTests !== null) return enforcedForTests;
  const cfg = (await db().doc(APP_CONFIG_DOC).get()).data();
  return Number(cfg?.minBuild ?? 0) >= ACKNOWLEDGEMENTS_REQUIRED_FROM_BUILD;
}

/** Refuses a booking missing a required confirmation, once enforcement is on. */
export async function assertAcknowledged(items: string[], required: readonly string[]): Promise<void> {
  const missing = required.filter((r) => !items.includes(r));
  if (missing.length === 0 || !(await acknowledgementsEnforced())) return;
  throw new DomainError("PRECONDITION", "Please confirm each item before booking.", {
    nextStep: "Update the app if it doesn't show these confirmations, then tick each one.",
    facts: { missing: missing.join(",") },
  });
}
