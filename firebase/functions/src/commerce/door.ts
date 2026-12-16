/**
 * The door without signal (offline check-in).
 *
 * getDoorList gives a scanner (`tickets.scan` on the event) every spot of
 * the event with what checks its codes on the phone: the pass key of the
 * rotating code, the fixed code's signature (older apps) and the booking
 * reference. The scanner app keeps it, checks codes against it while
 * offline, marks spots used locally and queues the check-ins.
 *
 * syncDoorCheckIns sends that queue. The first check-in of a spot wins: a
 * spot already used (on another phone, or online) comes back as
 * `already-used` with the time it was first used, and is recorded as a
 * conflict in the audit log for the team to follow up. Replays of the same
 * request are answered the same way and change nothing.
 *
 * Handing scanners the pass keys widens nothing: the same permission can
 * already check anyone in by hand (checkin.ts).
 */
import type { Timestamp as TimestampT } from "firebase-admin/firestore";
import { db, sessionRef, serverNow, Timestamp } from "../platform/firestore";
import { writeAudit } from "../platform/audit";
import { DomainError, notFound } from "../platform/errors";
import { consumeRateLimit } from "../platform/rateLimit";
import { requirePermission, actorRole } from "../access/permissions";
import type { EventDoc } from "../bookings/reserveSeat";
import { C, RATE_LIMITS } from "./config";
import { iso, ticketRef } from "./shared";
import { fixedCodesAccepted } from "./scan";
import { passKey, ticketSignature, type TicketDoc } from "./tickets";

/** Most spots one event can have on a door list. */
export const DOOR_LIST_MAX = 3_000;
/** Most queued check-ins one sync call takes. */
export const DOOR_SYNC_MAX = 100;

export interface DoorListTicket {
  ticketId: string;
  reference: string | null;
  alias: string;
  spotsLabel: string;
  status: TicketDoc["status"];
  checkedInAt: string | null;
  rotKey: string;
  sig: string;
}

async function scannerFor(uid: string, eventId: string) {
  const eSnap = await sessionRef(eventId).get();
  if (!eSnap.exists) throw notFound("We couldn't find that event.");
  const event = eSnap.data() as EventDoc;
  const membership = await requirePermission(uid, event.orgId ?? "", "tickets.scan", { eventId });
  return { event, role: actorRole(membership) };
}

export async function getDoorList(uid: string, input: { requestId: string | null; eventId: string }) {
  await consumeRateLimit({
    bucket: `doorList_${uid}`,
    ...RATE_LIMITS.doorList,
    message: "The door list was just downloaded. Wait a moment and try again.",
  });
  const { event, role } = await scannerFor(uid, input.eventId);
  const snap = await db().collection(C.tickets).where("eventId", "==", input.eventId).limit(DOOR_LIST_MAX + 1).get();
  if (snap.size > DOOR_LIST_MAX) {
    throw new DomainError("PRECONDITION", "This event has too many spots for an offline door list.", {
      nextStep: "Keep scanning online.",
    });
  }
  const tickets: DoorListTicket[] = snap.docs.map((d) => {
    const t = d.data() as TicketDoc;
    return {
      ticketId: t.ticketId,
      reference: t.reference ?? null,
      alias: t.alias,
      spotsLabel: t.spotsLabel,
      status: t.status,
      checkedInAt: iso(t.checkedInAt),
      rotKey: passKey(t.ticketId, t.eventId, t.bookingId),
      sig: ticketSignature(t.ticketId, t.eventId, t.bookingId),
    };
  });
  const batch = db().batch();
  writeAudit(batch, {
    action: "ticket.door-list-downloaded",
    actorUid: uid,
    actorRole: role,
    resourceType: "event",
    resourceId: input.eventId,
    orgId: event.orgId ?? null,
    after: { tickets: tickets.length },
    requestId: input.requestId,
  });
  await batch.commit();
  return {
    eventId: input.eventId,
    orgId: event.orgId ?? null,
    generatedAt: new Date().toISOString(),
    fixedCodesAccepted: await fixedCodesAccepted(),
    tickets,
  };
}

export interface OfflineEntry {
  ticketId: string;
  /** When the door admitted the spot (phone time, ms). */
  at: number;
  requestId: string;
  method: "qr" | "reference";
}

export type SyncResult = "checked-in" | "already-used" | "cancelled" | "refunded" | "expired" | "invalid";

/** When the phone says it admitted someone, kept between a day before the start and now. */
function admittedAt(entryMs: number, event: EventDoc, nowMs: number): TimestampT {
  const startMs = (event.startsAt as TimestampT | undefined)?.toMillis?.() ?? nowMs;
  const earliest = startMs - 24 * 3600_000;
  return Timestamp.fromMillis(Math.min(Math.max(entryMs, earliest), nowMs));
}

export async function syncDoorCheckIns(uid: string, input: { eventId: string; entries: OfflineEntry[] }) {
  await consumeRateLimit({
    bucket: `doorSync_${uid}`,
    ...RATE_LIMITS.doorSync,
    message: "Syncing too often. Wait a moment and try again.",
  });
  const { event, role } = await scannerFor(uid, input.eventId);
  const nowMs = Date.now();
  const results: { ticketId: string; result: SyncResult; checkedInAt: string | null }[] = [];
  for (const e of input.entries) {
    const outcome = await db().runTransaction(async (tx): Promise<{ result: SyncResult; checkedInAt: string | null }> => {
      const snap = await tx.get(ticketRef(e.ticketId));
      if (!snap.exists) return { result: "invalid", checkedInAt: null };
      const t = snap.data() as TicketDoc;
      if (t.eventId !== input.eventId) return { result: "invalid", checkedInAt: null };
      const conflict = (extra: Record<string, unknown>) =>
        writeAudit(tx, {
          action: "ticket.offline-conflict",
          actorUid: uid,
          actorRole: role,
          resourceType: "ticket",
          resourceId: t.ticketId,
          orgId: t.orgId,
          after: { eventId: t.eventId, bookingId: t.bookingId, admittedOfflineAt: new Date(e.at).toISOString(), ...extra },
          requestId: e.requestId,
        });
      if (t.status === "used") {
        if (t.scanRequestId === e.requestId && t.checkedInBy === uid) {
          return { result: "checked-in", checkedInAt: iso(t.checkedInAt) };
        }
        conflict({ firstCheckedInAt: iso(t.checkedInAt) });
        return { result: "already-used", checkedInAt: iso(t.checkedInAt) };
      }
      if (t.status !== "valid") {
        // The door let someone in on a spot cancelled or refunded meanwhile.
        conflict({ status: t.status });
        return { result: t.status, checkedInAt: null };
      }
      const at = admittedAt(e.at, event, nowMs);
      tx.update(ticketRef(t.ticketId), {
        status: "used",
        checkedInAt: at,
        checkedInBy: uid,
        scanRequestId: e.requestId,
        checkInMethod: e.method === "reference" ? "offline-reference" : "offline",
        syncedAt: serverNow(),
        updatedAt: serverNow(),
      });
      writeAudit(tx, {
        action: "ticket.checked-in",
        actorUid: uid,
        actorRole: role,
        resourceType: "ticket",
        resourceId: t.ticketId,
        orgId: t.orgId,
        before: { status: "valid" },
        after: { status: "used", eventId: t.eventId, bookingId: t.bookingId, method: "offline", admittedAt: at.toDate().toISOString() },
        requestId: e.requestId,
      });
      return { result: "checked-in", checkedInAt: at.toDate().toISOString() };
    });
    results.push({ ticketId: e.ticketId, ...outcome });
  }
  return { results };
}
