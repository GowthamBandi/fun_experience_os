"use client";

import { useEffect, useRef, useState } from "react";
import { UserCog } from "lucide-react";
import { Badge, Button, Card } from "@/components/pulse";
import { DecisionSheet, type DecisionSpec } from "@/components/money/MoneyBits";
import { useAdminSession } from "@/lib/firebase/auth";
import { RequestIdBook } from "@/lib/console/actions";
import { CALLABLE_CAPABILITY, can } from "@/lib/console/capabilities";
import { approveOwnerTransfer, cancelOwnerTransfer, proposeOwnerTransfer, subscribeCollection } from "@/lib/governance-api";

type Row = { id: string; data: Record<string, unknown> };
type Open = { kind: "propose" } | { kind: "approve" | "cancel"; row: Row } | null;

const when = (v: unknown) => {
  const d = v && typeof v === "object" && "toDate" in v ? (v as { toDate(): Date }).toDate() : null;
  return d ? d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "";
};

/**
 * Moving the organizer to a new owner (lost or stolen phone, business sold).
 * Support verifies the new owner offline first. One admin proposes, a
 * different admin approves, then the old owner has 48 hours to object before
 * it takes effect. Any admin can cancel until then.
 */
export function OwnerTransferCard({ orgId, ownerUid }: { orgId: string; ownerUid: string | null }) {
  const { user, consoleRole: role } = useAdminSession();
  const permitted = can(role, CALLABLE_CAPABILITY.proposeOwnerTransfer);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [toUid, setToUid] = useState("");
  const [identityCheck, setIdentityCheck] = useState("");
  const book = useRef(new RequestIdBook("owner-move"));
  useEffect(() => {
    try {
      return subscribeCollection("ownershipTransfers", setRows, setError, [["orgId", "==", orgId]]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    }
  }, [orgId]);
  if (!permitted) return null;
  const active = rows.filter((r) => r.data.status === "proposed" || r.data.status === "waiting");

  let spec: DecisionSpec | null = null;
  if (open?.kind === "propose") {
    spec = {
      idKey: `propose|${toUid}`,
      title: "Move this organizer to a new owner?",
      consequence: "A second admin must approve. Then the current owner is told and has 48 hours to object before the new owner takes over and the current owner loses access.",
      confirmLabel: "Propose owner move",
      tone: "danger",
      reasonMin: 3,
      fields: (
        <div className="flex flex-col gap-4">
          <label className="block">
            <span className="text-[12px] font-semibold text-text-3">New owner&apos;s Chozo user id (they must have signed in with their phone)</span>
            <input value={toUid} onChange={(e) => setToUid(e.target.value.trim())} autoComplete="off" spellCheck={false} className="field mt-1.5 h-11 w-full rounded-control px-3.5 font-mono text-[14px] text-text" />
          </label>
          <label className="block">
            <span className="text-[12px] font-semibold text-text-3">How support verified their identity</span>
            <textarea value={identityCheck} onChange={(e) => setIdentityCheck(e.target.value)} rows={3} placeholder="e.g. Video call on 12 Dec; PAN and Aadhaar match the KYC on file" className="field mt-1.5 w-full rounded-control px-3.5 py-2.5 text-[14px] text-text" />
          </label>
        </div>
      ),
      validate: () => (toUid.length < 4 ? "Enter the new owner's user id." : identityCheck.trim().length < 10 ? "Say how identity was checked." : toUid === ownerUid ? "That person already owns it." : null),
      execute: async (requestId, note) => {
        await proposeOwnerTransfer({ requestId, orgId, toUid, identityCheck: identityCheck.trim(), note });
        return { tone: "info", title: "Owner move proposed", body: "A different admin must approve it." };
      },
    };
  } else if (open) {
    const row = open.row;
    spec = open.kind === "approve"
      ? {
          idKey: `approve|${row.id}`,
          title: "Approve this owner move?",
          consequence: "The current and new owners are told now. After 48 hours, unless the current owner objects or an admin cancels, the new owner takes over.",
          confirmLabel: "Approve",
          tone: "danger",
          reasonMin: 3,
          execute: async (requestId, note) => {
            const r = await approveOwnerTransfer({ requestId, transferId: row.id, note });
            return { tone: "ok", title: "Approved", body: `Takes effect ${new Date(r.effectiveAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} unless stopped.` };
          },
        }
      : {
          idKey: `cancel|${row.id}`,
          title: "Cancel this owner move?",
          consequence: "Nothing changes for the organizer. A new move needs a new proposal.",
          confirmLabel: "Cancel move",
          tone: "volt",
          reasonMin: 3,
          execute: async (requestId, note) => {
            await cancelOwnerTransfer({ requestId, transferId: row.id, note });
            return { tone: "ok", title: "Owner move cancelled" };
          },
        };
  }

  return (
    <Card className="flex flex-col gap-3 p-5" data-testid="owner-transfer">
      <div className="flex items-center gap-2">
        <UserCog aria-hidden className="h-4 w-4 text-text-3" />
        <h2 className="mr-auto font-display text-[16px] font-bold text-text">Owner</h2>
        {active.length === 0 ? (
          <Button variant="ghost" size="sm" onClick={() => { setToUid(""); setIdentityCheck(""); setOpen({ kind: "propose" }); }}>Move to a new owner…</Button>
        ) : (
          <Badge tone="warn">Owner move in progress</Badge>
        )}
      </div>
      <p className="text-[12px] text-text-3">Current owner: <span className="font-mono">{ownerUid ?? "—"}</span></p>
      {error ? <p role="alert" className="text-[13px] text-err">{error}</p> : null}
      {active.map((r) => {
        const d = r.data;
        const mine = user?.uid === d.proposedBy;
        return (
          <div key={r.id} className="flex flex-wrap items-center gap-3 rounded-control border border-line-soft px-4 py-3">
            <div className="min-w-0 flex-1 text-[13px] text-text-2">
              To <span className="font-mono">{String(d.toUid)}</span> ·{" "}
              {d.status === "proposed" ? "waiting for a second admin" : `takes effect ${when(d.effectiveAt)} unless the owner objects`}
              <p className="text-[12px] text-text-3">Identity check: {String(d.identityCheck ?? "")}</p>
            </div>
            {d.status === "proposed" ? (
              <Button variant="danger" size="sm" disabled={mine} onClick={() => setOpen({ kind: "approve", row: r })}>{mine ? "You proposed" : "Approve"}</Button>
            ) : null}
            <Button variant="ghost" size="sm" onClick={() => setOpen({ kind: "cancel", row: r })}>Cancel</Button>
          </div>
        );
      })}
      <DecisionSheet spec={spec} book={book.current} onClose={() => setOpen(null)} />
    </Card>
  );
}
