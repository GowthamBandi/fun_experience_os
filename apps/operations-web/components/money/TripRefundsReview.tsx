"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Plane, X } from "lucide-react";
import { Badge, Button, Card } from "@/components/pulse";
import { useAdminSession } from "@/lib/firebase/auth";
import { RequestIdBook } from "@/lib/console/actions";
import { CALLABLE_CAPABILITY, can } from "@/lib/console/capabilities";
import { inrMinor } from "@/lib/format";
import { decideTripRefund, subscribeCollection } from "@/lib/governance-api";
import { DecisionSheet, type DecisionSpec } from "./MoneyBits";

type Row = { id: string; data: Record<string, unknown> };

/** Above ₹10,000 a trip refund needs two different admins (trips/bookings.ts). */
const DUAL_MINOR = 1_000_000;

/**
 * Trip refunds held for review: a trip order that was paid twice. Approving
 * sends the extra payment back (two admins above ₹10,000); rejecting keeps it,
 * with the reason recorded (e.g. the customer meant it for a second booking).
 */
export function TripRefundsReview() {
  const { user, consoleRole: role } = useAdminSession();
  const permitted = can(role, CALLABLE_CAPABILITY.decideTripRefund);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<{ row: Row; decision: "approve" | "reject" } | null>(null);
  const book = useRef(new RequestIdBook("trip-refund"));
  useEffect(() => {
    try {
      return subscribeCollection("tripRefunds", setRows, setError, [["status", "==", "under-review"]]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    }
  }, []);
  if (rows.length === 0 && !error) return null;

  const spec: DecisionSpec | null = deciding
    ? {
        idKey: `${deciding.row.id}|${deciding.decision}`,
        title: `${deciding.decision === "approve" ? "Refund" : "Keep"} ${inrMinor(deciding.row.data.amountMinor as number)}?`,
        consequence:
          deciding.decision === "approve"
            ? "Sends the duplicate payment back to the customer's original payment method. It never entered the ledger, so the organizer's earnings don't change."
            : "Keeps the money and closes the review. Use this only when the second payment was intended (say why).",
        confirmLabel: deciding.decision === "approve" ? "Approve refund" : "Reject refund",
        tone: deciding.decision === "approve" ? "volt" : "danger",
        reasonMin: 3,
        execute: async (requestId, note) => {
          const r = await decideTripRefund({ requestId, refundId: deciding.row.id, decision: deciding.decision, note });
          return r.status === "under-review"
            ? { tone: "info", title: "First approval recorded", body: "Above ₹10,000 a second admin must approve too." }
            : { tone: "ok", title: deciding.decision === "approve" ? "Refund sent" : "Refund rejected", body: `Status: ${r.status}.` };
        },
      }
    : null;

  return (
    <Card className="flex flex-col gap-3 border-[rgba(255,184,77,0.35)] p-5" data-testid="trip-refunds-review">
      <div className="flex items-center gap-2">
        <Plane aria-hidden className="h-4 w-4 text-warn" />
        <h2 className="mr-auto font-display text-[16px] font-bold text-text">Trip payments taken twice</h2>
        <Badge tone="warn">{rows.length} to review</Badge>
      </div>
      {error ? <p role="alert" className="text-[13px] text-err">{error}</p> : null}
      <ul className="flex flex-col divide-y divide-line-soft rounded-control border border-line-soft">
        {rows.map((r) => {
          const d = r.data;
          const approvals = Array.isArray(d.approvals) ? (d.approvals as string[]) : [];
          const amount = typeof d.amountMinor === "number" ? d.amountMinor : 0;
          const iApproved = !!user && approvals.includes(user.uid);
          return (
            <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="num font-display text-[16px] font-bold text-text">{inrMinor(amount)}</p>
                <p className="text-[12px] text-text-3">
                  Trip booking {String(d.bookingId ?? "").slice(-8)} · payment {String(d.providerPaymentId ?? "").slice(-10)}
                  {amount > DUAL_MINOR ? ` · needs 2 admins (${approvals.length}/2)` : ""}
                </p>
              </div>
              {permitted ? (
                <div className="flex gap-2">
                  <Button variant="volt" size="sm" icon={<Check />} disabled={iApproved} onClick={() => setDeciding({ row: r, decision: "approve" })}>
                    {iApproved ? "You approved" : "Approve"}
                  </Button>
                  <Button variant="ghost" size="sm" icon={<X />} onClick={() => setDeciding({ row: r, decision: "reject" })}>Reject</Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <DecisionSheet spec={spec} book={book.current} onClose={() => setDeciding(null)} />
    </Card>
  );
}
