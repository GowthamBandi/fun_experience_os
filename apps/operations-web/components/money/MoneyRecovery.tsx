"use client";

import { useEffect, useRef, useState } from "react";
import { RotateCw, ShieldAlert, Wallet } from "lucide-react";
import { Badge, Button, Card } from "@/components/pulse";
import { useAdminSession } from "@/lib/firebase/auth";
import { RequestIdBook } from "@/lib/console/actions";
import { CALLABLE_CAPABILITY, can } from "@/lib/console/capabilities";
import { inrMinor } from "@/lib/format";
import { decideDispute, recoverRefund, subscribeCollection } from "@/lib/governance-api";
import { DecisionSheet, type DecisionSpec } from "./MoneyBits";

type Row = { id: string; data: Record<string, unknown> };
type Kind = "event" | "trip";

function useRows(collectionName: string, status: string[]) {
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const key = status.join(",");
  useEffect(() => {
    try {
      return subscribeCollection(collectionName, setRows, setError, [["status", "in", key.split(",")]]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    }
  }, [collectionName, key]);
  return { rows, error };
}

/**
 * Refunds that stopped retrying (8 tries over about a day) or that Razorpay
 * failed. Re-send makes a new Razorpay refund; settle records money paid back
 * another way (bank transfer, UPI) with its reference.
 */
export function StuckRefundsReview() {
  const { consoleRole: role } = useAdminSession();
  const permitted = can(role, CALLABLE_CAPABILITY.recoverRefund);
  const event = useRows("refunds", ["needs-attention", "failed"]);
  const trip = useRows("tripRefunds", ["needs-attention", "failed"]);
  const rows = [...event.rows.map((r) => ({ ...r, kind: "event" as Kind })), ...trip.rows.map((r) => ({ ...r, kind: "trip" as Kind }))];
  const error = event.error ?? trip.error;
  const [open, setOpen] = useState<{ row: Row & { kind: Kind }; action: "resend" | "settle" } | null>(null);
  const [reference, setReference] = useState("");
  const book = useRef(new RequestIdBook("refund-recover"));
  if (rows.length === 0 && !error) return null;

  const spec: DecisionSpec | null = open
    ? {
        idKey: `${open.row.id}|${open.action}`,
        title: `${open.action === "resend" ? "Re-send" : "Settle"} ${inrMinor(open.row.data.amountMinor as number)}?`,
        consequence:
          open.action === "resend"
            ? "Asks Razorpay for a new refund. If Razorpay already holds a live one for this refund, that one is used instead, so the customer is never paid twice."
            : "Records that you paid the customer back outside Razorpay. Nothing is sent; the customer is told, with the reference.",
        confirmLabel: open.action === "resend" ? "Re-send refund" : "Mark as paid",
        tone: "volt",
        reasonMin: 3,
        fields:
          open.action === "settle" ? (
            <label className="block">
              <span className="text-[12px] font-semibold text-text-3">Bank / UPI reference</span>
              <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. UTR123456789" autoComplete="off" spellCheck={false} className="field mt-1.5 h-11 w-full rounded-control px-3.5 font-mono text-[14px] text-text" />
            </label>
          ) : undefined,
        validate: () => (open.action === "settle" && reference.trim().length < 4 ? "Add the payment reference." : null),
        execute: async (requestId, note) => {
          const r = await recoverRefund({ requestId, kind: open.row.kind, refundId: open.row.id, action: open.action, note, reference: open.action === "settle" ? reference.trim() : undefined });
          return { tone: "ok", title: open.action === "resend" ? "Refund re-sent" : "Refund settled", body: `Status: ${r.status}.` };
        },
      }
    : null;

  return (
    <Card className="flex flex-col gap-3 border-[rgba(255,107,107,0.35)] p-5" data-testid="stuck-refunds">
      <div className="flex items-center gap-2">
        <Wallet aria-hidden className="h-4 w-4 text-err" />
        <h2 className="mr-auto font-display text-[16px] font-bold text-text">Refunds that need you</h2>
        <Badge tone="err">{rows.length}</Badge>
      </div>
      {error ? <p role="alert" className="text-[13px] text-err">{error}</p> : null}
      <ul className="flex flex-col divide-y divide-line-soft rounded-control border border-line-soft">
        {rows.map((r) => {
          const d = r.data;
          return (
            <li key={`${r.kind}-${r.id}`} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="num font-display text-[16px] font-bold text-text">{inrMinor(typeof d.amountMinor === "number" ? d.amountMinor : 0)}</p>
                <p className="text-[12px] text-text-3">
                  {r.kind === "trip" ? "Trip booking" : "Booking"} {String(d.bookingId ?? "").slice(-8)} ·{" "}
                  {d.status === "failed" ? "failed at Razorpay" : `gave up after ${String(d.attempts ?? "?")} tries`}
                  {typeof d.lastError === "string" && d.lastError ? ` · ${d.lastError.slice(0, 80)}` : ""}
                </p>
              </div>
              {permitted ? (
                <div className="flex gap-2">
                  <Button variant="volt" size="sm" icon={<RotateCw />} onClick={() => { setReference(""); setOpen({ row: r, action: "resend" }); }}>Re-send</Button>
                  <Button variant="ghost" size="sm" onClick={() => { setReference(""); setOpen({ row: r, action: "settle" }); }}>Paid another way</Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <DecisionSheet spec={spec} book={book.current} onClose={() => setOpen(null)} />
    </Card>
  );
}

const ACTION_COPY: Record<"recover" | "cancel" | "absorb", { label: string; consequence: string }> = {
  recover: { label: "Recover from organizer", consequence: "The organizer bears the chargeback: it comes off their earnings (or their next payout if this booking was already paid). Tickets stay valid." },
  cancel: { label: "Recover and cancel booking", consequence: "As recover, and the booking is cancelled: unused tickets stop working and the seats go back on sale." },
  absorb: { label: "Chozo absorbs it", consequence: "Chozo bears the loss. The hold lifts and the organizer is paid as usual." },
};

/**
 * Chargebacks. Open ones hold the booking's payout while you answer them in
 * the Razorpay dashboard; a lost one waits here for a decision.
 */
export function DisputesReview() {
  const { consoleRole: role } = useAdminSession();
  const permitted = can(role, CALLABLE_CAPABILITY.decideDispute);
  const { rows, error } = useRows("paymentDisputes", ["open", "lost"]);
  const pending = rows.filter((r) => r.data.status === "open" || !r.data.decision);
  const [open, setOpen] = useState<{ row: Row; action: "recover" | "cancel" | "absorb" } | null>(null);
  const book = useRef(new RequestIdBook("dispute"));
  if (pending.length === 0 && !error) return null;

  const spec: DecisionSpec | null = open
    ? {
        idKey: `${open.row.id}|${open.action}`,
        title: `${ACTION_COPY[open.action].label}?`,
        consequence: ACTION_COPY[open.action].consequence,
        confirmLabel: ACTION_COPY[open.action].label,
        tone: open.action === "absorb" ? "volt" : "danger",
        reasonMin: 3,
        execute: async (requestId, note) => {
          const r = await decideDispute({ requestId, disputeId: open.row.id, action: open.action, note });
          return { tone: "ok", title: "Dispute decided", body: r.recoveredMinor > 0 ? `${inrMinor(r.recoveredMinor)} recovered from the organizer.` : "Nothing recovered." };
        },
      }
    : null;

  return (
    <Card className="flex flex-col gap-3 border-[rgba(255,184,77,0.35)] p-5" data-testid="disputes-review">
      <div className="flex items-center gap-2">
        <ShieldAlert aria-hidden className="h-4 w-4 text-warn" />
        <h2 className="mr-auto font-display text-[16px] font-bold text-text">Chargebacks</h2>
        <Badge tone="warn">{pending.length}</Badge>
      </div>
      {error ? <p role="alert" className="text-[13px] text-err">{error}</p> : null}
      <ul className="flex flex-col divide-y divide-line-soft rounded-control border border-line-soft">
        {pending.map((r) => {
          const d = r.data;
          const lost = d.status === "lost";
          return (
            <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="num font-display text-[16px] font-bold text-text">{inrMinor(typeof d.amountMinor === "number" ? d.amountMinor : 0)}</p>
                <p className="text-[12px] text-text-3">
                  {d.kind === "trip" ? "Trip booking" : "Booking"} {String(d.bookingId ?? "").slice(-8)} · {lost ? "lost: decide below" : "open: answer it in Razorpay; payout held"}
                  {d.paidOutBefore ? " · already paid out" : ""}
                  {typeof d.reasonCode === "string" ? ` · ${d.reasonCode}` : ""}
                </p>
              </div>
              {permitted && lost ? (
                <div className="flex flex-wrap gap-2">
                  <Button variant="volt" size="sm" onClick={() => setOpen({ row: r, action: "recover" })}>Recover</Button>
                  {d.kind === "event" ? <Button variant="ghost" size="sm" onClick={() => setOpen({ row: r, action: "cancel" })}>Recover + cancel</Button> : null}
                  <Button variant="ghost" size="sm" onClick={() => setOpen({ row: r, action: "absorb" })}>Absorb</Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      <DecisionSheet spec={spec} book={book.current} onClose={() => setOpen(null)} />
    </Card>
  );
}
