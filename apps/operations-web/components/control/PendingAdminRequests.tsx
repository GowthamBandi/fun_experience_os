"use client";

import { useEffect, useRef, useState } from "react";
import { Hourglass } from "lucide-react";
import { Badge, Button, Card } from "@/components/pulse";
import { DecisionSheet, Note, type DecisionSpec } from "@/components/money/MoneyBits";
import { useAdminSession } from "@/lib/firebase/auth";
import { RequestIdBook, decisionKey } from "@/lib/console/actions";
import { CALLABLE_CAPABILITY, can } from "@/lib/console/capabilities";
import { formatDateTime } from "@/lib/console/records";
import { decideAdminRequest, subscribePendingAdminRequests, type AdminRequestDecision, type AdminRequestRow } from "@/lib/governance-api";

const KIND_LABEL: Record<string, string> = {
  "operator-access": "Admin access",
  "app-config": "App switches",
  "event-cancel": "Event cancel",
};

const DECISION_COPY: Record<AdminRequestDecision, { title: string; label: string; tone: "volt" | "danger"; consequence: string }> = {
  approve: { title: "Approve this change?", label: "Approve", tone: "volt", consequence: "The change happens now, in your name, with the proposer recorded in the audit trail." },
  reject: { title: "Reject this change?", label: "Reject", tone: "danger", consequence: "Nothing changes. The proposer sees it was rejected and why." },
  withdraw: { title: "Withdraw your request?", label: "Withdraw", tone: "danger", consequence: "Nothing changes. Propose it again if you still need it." },
};

/**
 * Changes waiting for a second admin (adminRequests, firebase/functions/src/platform/adminRequests.ts):
 * granting admin access, switching maintenance on / raising the minimum build, and cancelling an
 * event with paid bookings. A different admin approves or rejects; the proposer may withdraw.
 */
export function PendingAdminRequests() {
  const { user, consoleRole: role } = useAdminSession();
  const canDecide = can(role, CALLABLE_CAPABILITY.decideAdminRequest);
  const [rows, setRows] = useState<AdminRequestRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<{ row: AdminRequestRow; decision: AdminRequestDecision } | null>(null);
  const book = useRef(new RequestIdBook("admin-request"));

  useEffect(() => subscribePendingAdminRequests((r) => { setRows(r); setError(null); }, setError), []);

  if (!error && rows.length === 0) return null;

  const spec: DecisionSpec | null = pick
    ? {
        idKey: decisionKey("admin-request", pick.row.id, pick.decision),
        title: DECISION_COPY[pick.decision].title,
        consequence: `${pick.row.summary}. ${DECISION_COPY[pick.decision].consequence}`,
        confirmLabel: DECISION_COPY[pick.decision].label,
        tone: DECISION_COPY[pick.decision].tone,
        reasonMin: 3,
        execute: async (_requestId, reason) => {
          const r = await decideAdminRequest({ requestId: pick.row.id, decision: pick.decision, reason });
          return { tone: r.status === "approved" ? "ok" : "info", title: `Request ${r.status}`, body: pick.row.summary };
        },
      }
    : null;

  return (
    <Card className="p-5" data-testid="pending-admin-requests">
      <div className="mb-3 flex items-center gap-2">
        <Hourglass aria-hidden className="h-4 w-4 text-text-3" />
        <h2 className="mr-auto font-display text-[16px] font-bold text-text">Waiting for a second admin</h2>
        {rows.length ? <Badge tone="warn">{rows.length}</Badge> : null}
      </div>
      {error ? <Note tone="warn">The waiting list couldn’t be loaded: {error}</Note> : null}
      <ul className="flex flex-col gap-2">
        {rows.map((r) => {
          const mine = r.proposedBy === user?.uid;
          const aboutMe = r.subjectUid !== null && r.subjectUid === user?.uid;
          return (
            <li key={r.id} className="flex flex-wrap items-center gap-3 rounded-control border border-line-soft px-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <Badge tone="muted">{KIND_LABEL[r.kind] ?? r.kind}</Badge>
                  <span className="text-[13.5px] font-semibold text-text">{r.summary}</span>
                </span>
                <span className="mt-0.5 block text-[12px] text-text-3">
                  {mine ? "You" : r.proposedBy} · {formatDateTime(r.proposedAt)} · “{r.reason}”
                  {r.expiresAt ? ` · expires ${formatDateTime(r.expiresAt)}` : ""}
                </span>
              </span>
              {canDecide && mine ? (
                <Button variant="ghost" onClick={() => setPick({ row: r, decision: "withdraw" })}>Withdraw</Button>
              ) : null}
              {canDecide && !mine && !aboutMe ? (
                <>
                  <Button variant="ghost" onClick={() => setPick({ row: r, decision: "reject" })}>Reject</Button>
                  <Button variant="volt" onClick={() => setPick({ row: r, decision: "approve" })}>Approve</Button>
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
      <DecisionSheet spec={spec} book={book.current} onClose={() => setPick(null)} />
    </Card>
  );
}
