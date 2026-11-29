"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, Check, History, Landmark, Plus, ReceiptText, RotateCcw, ShieldCheck, Trash2, X } from "lucide-react";
import { Badge, Button, Card, PageHeader, useToast } from "@/components/pulse";
import { ReadOnly } from "@/components/trust/TrustBits";
import { PageContainer } from "@/components/shell/PageContainer";
import { CATEGORY_ART } from "@/lib/approvals";
import { useAdminSession } from "@/lib/firebase/auth";
import { RequestIdBook } from "@/lib/console/actions";
import { CALLABLE_CAPABILITY, can } from "@/lib/console/capabilities";
import { cn } from "@/lib/format";
import {
  decideCustomerCharges,
  proposeCustomerCharges,
  setFeeWaiver,
  setPayoutTaxes,
  subscribeCollection,
  type ChargeScope,
} from "@/lib/governance-api";
import { useLiveDocument } from "@/lib/use-governance";
import {
  BASIS_LABEL,
  CHARGE_BASES,
  CHARGE_KINDS,
  KIND_LABEL,
  MAX_CHARGES,
  MAX_GST_PERCENT,
  chargesProblem,
  describeCharge,
  emptyCharge,
  previewCharges,
  readCharges,
  sameCharges,
  toChargePayload,
  type ChargeBasis,
  type ChargeDraft,
  type ChargeKind,
} from "@/lib/customer-charges";
import { OrgLink, OrgPicker, useOrgNames } from "./MoneyBits";

type Row = { id: string; data: Record<string, unknown> };

/** A live, filtered list from Firestore (small admin collections). */
function useLiveList(collectionName: string, filters: Array<[string, "==" | "in", unknown]>) {
  const key = JSON.stringify(filters);
  const [state, setState] = useState<{ rows: Row[]; loading: boolean; error: string | null }>({ rows: [], loading: true, error: null });
  useEffect(() => {
    let unsub = () => {};
    try {
      unsub = subscribeCollection(collectionName, (rows) => setState({ rows, loading: false, error: null }), (error) => setState((s) => ({ ...s, loading: false, error })), filters);
    } catch (cause) {
      setState({ rows: [], loading: false, error: cause instanceof Error ? cause.message : String(cause) });
    }
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectionName, key]);
  return state;
}

const ts = (v: unknown): Date | null => {
  if (v && typeof v === "object" && "toDate" in v && typeof (v as { toDate: () => Date }).toDate === "function") return (v as { toDate: () => Date }).toDate();
  return null;
};
const when = (d: Date | null) => (d ? d.toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const field = "field h-10 rounded-control px-3 text-[14px] text-text";
const CATEGORIES = Object.entries(CATEGORY_ART).filter(([k]) => k !== "trips");

function scopeLabel(d: Record<string, unknown>, names: Record<string, string | null>): string {
  if (d.scopeType === "organizer") return `Organizer · ${names[String(d.orgId)] ?? d.orgId}`;
  if (d.scopeType === "category") return `Category · ${CATEGORY_ART[String(d.category)]?.label ?? d.category}`;
  return "Platform default";
}

/**
 * What customers pay on top of the ticket (platform fee, convenience fee…),
 * separately for events and trips: a platform default (with GST), category
 * overrides for events, and organizer overrides. Every change needs two
 * admins and can start on a later date; charges freeze on each booking, so a
 * change only affects new bookings.
 */
export function ChargesView() {
  const { consoleRole: role } = useAdminSession();
  const canEdit = can(role, CALLABLE_CAPABILITY.proposeCustomerCharges);
  const platform = useLiveDocument("customerCharges", "platform");
  const all = useLiveList("customerCharges", []);
  const changes = useLiveList("customerChargeChanges", []);
  const [orgId, setOrgId] = useState("");
  const [category, setCategory] = useState("");
  const overrideOrgs = useMemo(
    () => all.rows.filter((r) => r.id.startsWith("org_") && CHARGE_KINDS.some((k) => Array.isArray(r.data[k]))).map((r) => r.id.slice(4)),
    [all.rows],
  );
  const changeOrgs = useMemo(() => changes.rows.map((r) => (typeof r.data.orgId === "string" ? r.data.orgId : null)), [changes.rows]);
  const names = useOrgNames(useMemo(() => [...overrideOrgs, ...changeOrgs], [overrideOrgs, changeOrgs]), "charges");
  const pending = changes.rows.filter((r) => r.data.status === "pending" || r.data.status === "scheduled");
  const pendingFor = (scope: string, kind: ChargeKind) => pending.find((r) => r.data.scope === scope && r.data.kind === kind) ?? null;

  return (
    <PageContainer className="flex flex-col gap-6">
      <PageHeader
        overline="Money"
        title={
          <>
            Customer charges
            {pending.filter((p) => p.data.status === "pending").length > 0 ? (
              <>
                {" "}
                <em className="hl">{pending.filter((p) => p.data.status === "pending").length} to approve</em>
              </>
            ) : null}
          </>
        }
        subtitle="What customers pay on top of the ticket price, shown up front on listings and as separate lines at checkout and on the receipt. PULSE keeps these; they never reach the organizer's payout. Every change needs a second admin and applies to new bookings only."
      />

      {!canEdit ? <ReadOnly role={role} what="customer charges" /> : null}
      {platform.error ? <p role="alert" className="text-[13px] text-err">{platform.error}</p> : null}

      <PendingChanges rows={pending} names={names} canEdit={canEdit} />

      <section aria-label="Platform default" className="flex flex-col gap-3">
        <h2 className="font-display text-[18px] font-bold text-text">Platform default</h2>
        <div className="grid gap-4 xl:grid-cols-2">
          {CHARGE_KINDS.map((kind) => (
            <ChargeEditor
              key={kind}
              scope="platform"
              scopeId="platform"
              kind={kind}
              loading={platform.loading}
              stored={readCharges(platform.data?.[kind]) ?? []}
              gstPercent={typeof platform.data?.[`${kind}GstBps`] === "number" ? (platform.data[`${kind}GstBps`] as number) / 100 : 0}
              pending={pendingFor("platform", kind)}
              canEdit={canEdit}
            />
          ))}
        </div>
      </section>

      <section aria-label="Category overrides" className="flex flex-col gap-3">
        <h2 className="font-display text-[18px] font-bold text-text">Category overrides (events)</h2>
        <p className="-mt-1 text-[13px] text-text-3">A different fee for one kind of event (for example a lower fee on workshops). An organizer&apos;s own override still wins.</p>
        <Card className="flex flex-wrap items-center gap-2 p-4">
          {CATEGORIES.map(([key, art]) => {
            const has = all.rows.some((r) => r.id === `cat_${key}` && Array.isArray(r.data.events));
            return (
              <button
                key={key}
                type="button"
                onClick={() => setCategory(key)}
                className={cn(
                  "flex items-center gap-2 rounded-pill border px-3 py-1.5 text-[13px] transition",
                  category === key ? "border-[rgba(142,114,255,0.6)] bg-[rgba(142,114,255,0.14)] text-text" : "border-line text-text-2 hover:bg-white/5",
                )}
              >
                <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: art.color }} />
                {art.label}
                {has ? <Badge tone="info">Own fee</Badge> : null}
              </button>
            );
          })}
        </Card>
        {category ? (
          <ScopeEditor
            scope={{ type: "category", category }}
            scopeId={`cat_${category}`}
            kinds={["events"]}
            platform={platform.data}
            pendingFor={pendingFor}
            canEdit={canEdit}
          />
        ) : null}
      </section>

      <section aria-label="Organizer overrides" className="flex flex-col gap-3">
        <h2 className="font-display text-[18px] font-bold text-text">Organizer overrides</h2>
        <p className="-mt-1 text-[13px] text-text-3">
          Give one organizer different charges (a launch deal, a partner rate). It replaces the category and platform charges for that kind.
        </p>
        <Card className="p-5">
          <OrgPicker value={orgId} onChange={setOrgId} enabled />
          {overrideOrgs.length > 0 ? (
            <ul aria-label="Organizers with their own charges" className="mt-4 flex flex-wrap gap-2">
              {overrideOrgs.map((id) => (
                <li key={id}>
                  <button
                    type="button"
                    onClick={() => setOrgId(id)}
                    className={cn(
                      "rounded-pill border px-3 py-1.5 text-[13px] transition",
                      id === orgId ? "border-[rgba(142,114,255,0.6)] bg-[rgba(142,114,255,0.14)] text-text" : "border-line text-text-2 hover:bg-white/5",
                    )}
                  >
                    {names[id] ?? id}
                  </button>
                </li>
              ))}
            </ul>
          ) : all.loading ? null : (
            <p className="mt-3 text-[13px] text-text-3">No organizer has its own charges yet.</p>
          )}
        </Card>
        {orgId ? (
          <>
            <p className="flex items-center gap-2 text-[14px] text-text-2">
              Charges for <OrgLink id={orgId} names={names} />
            </p>
            <ScopeEditor scope={{ type: "organizer", orgId }} scopeId={`org_${orgId}`} kinds={[...CHARGE_KINDS]} platform={platform.data} pendingFor={pendingFor} canEdit={canEdit} />
          </>
        ) : null}
      </section>

      <div className="grid gap-4 xl:grid-cols-2">
        <WaiversCard canEdit={canEdit} />
        <PayoutTaxesCard />
      </div>

      <HistoryCard rows={changes.rows.filter((r) => r.data.status !== "pending" && r.data.status !== "scheduled")} names={names} />
    </PageContainer>
  );
}

function ScopeEditor({
  scope,
  scopeId,
  kinds,
  platform,
  pendingFor,
  canEdit,
}: {
  scope: ChargeScope;
  scopeId: string;
  kinds: ChargeKind[];
  platform: Record<string, unknown> | null;
  pendingFor: (scope: string, kind: ChargeKind) => Row | null;
  canEdit: boolean;
}) {
  const live = useLiveDocument("customerCharges", scopeId);
  return (
    <div className={cn("grid gap-4", kinds.length > 1 && "xl:grid-cols-2")}>
      {kinds.map((kind) => (
        <ChargeEditor
          key={`${scopeId}-${kind}`}
          scope={scope}
          scopeId={scopeId}
          kind={kind}
          loading={live.loading}
          stored={readCharges(live.data?.[kind])}
          fallback={readCharges(platform?.[kind]) ?? []}
          gstPercent={typeof platform?.[`${kind}GstBps`] === "number" ? (platform[`${kind}GstBps`] as number) / 100 : 0}
          pending={pendingFor(scopeId, kind)}
          canEdit={canEdit}
        />
      ))}
    </div>
  );
}

/* ------------------------------------------------------------- approvals */

function PendingChanges({ rows, names, canEdit }: { rows: Row[]; names: Record<string, string | null>; canEdit: boolean }) {
  const { user } = useAdminSession();
  const toast = useToast();
  const book = useRef(new RequestIdBook("charge-decision"));
  const [note, setNote] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  if (rows.length === 0) return null;
  const decide = async (id: string, decision: "approve" | "reject") => {
    const n = (note[id] ?? "").trim();
    if (n.length < 3) {
      toast.show({ tone: "err", title: "Add a note", body: "Say why you approve or reject (3+ characters)." });
      return;
    }
    setBusy(id);
    try {
      const r = await decideCustomerCharges({ requestId: book.current.idFor(`${id}|${decision}`), changeId: id, decision, note: n });
      book.current.reset();
      toast.show({ tone: "ok", title: decision === "approve" ? "Change approved" : "Change rejected", body: r.status === "scheduled" ? "It goes live on its start date." : r.status === "applied" ? "It is live for new bookings." : "Nothing changed." });
    } catch (e) {
      toast.show({ tone: "err", title: "Couldn't decide", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card className="flex flex-col gap-3 border-[rgba(255,184,77,0.35)] p-5" data-testid="charge-approvals">
      <div className="flex items-center gap-2">
        <ShieldCheck aria-hidden className="h-4 w-4 text-warn" />
        <h2 className="mr-auto font-display text-[16px] font-bold text-text">Waiting for a second admin</h2>
        <Badge tone="warn">{rows.length}</Badge>
      </div>
      <ul className="flex flex-col divide-y divide-line-soft rounded-control border border-line-soft">
        {rows.map((r) => {
          const d = r.data;
          const mine = d.proposedBy === user?.uid;
          const list = readCharges(d.charges);
          const from = ts(d.effectiveFrom);
          return (
            <li key={r.id} className="flex flex-col gap-2 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-semibold text-text">{scopeLabel(d, names)}</span>
                <Badge tone="muted">{KIND_LABEL[d.kind as ChargeKind] ?? String(d.kind)}</Badge>
                {d.status === "scheduled" ? <Badge tone="info">Approved · starts {when(from)}</Badge> : from ? <Badge tone="info">Starts {when(from)}</Badge> : null}
              </div>
              <p className="text-[13px] text-text-2">
                {list === null ? "Remove the override (back to the default)" : list.length === 0 ? "No charges" : list.map((c) => `${c.label}: ${describeCharge(c)}${c.refundable ? "" : " (non-refundable)"}`).join(" · ")}
                {typeof d.gstBps === "number" ? ` · GST ${(d.gstBps as number) / 100}%` : ""}
              </p>
              <p className="text-[12px] text-text-3">
                Proposed {when(ts(d.proposedAt))} {mine ? "by you" : ""} · “{String(d.note ?? "")}”
              </p>
              {d.status === "pending" && canEdit ? (
                mine ? (
                  <p className="text-[12px] text-text-3">Another admin must approve your change.</p>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <input aria-label="Decision note" value={note[r.id] ?? ""} onChange={(e) => setNote({ ...note, [r.id]: e.target.value })} placeholder="Note for the audit trail" className={cn(field, "min-w-[220px] flex-1")} />
                    <Button variant="volt" icon={<Check />} loading={busy === r.id} onClick={() => decide(r.id, "approve")}>Approve</Button>
                    <Button variant="ghost" icon={<X />} disabled={busy === r.id} onClick={() => decide(r.id, "reject")}>Reject</Button>
                  </div>
                )
              ) : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/* ---------------------------------------------------------------- editor */

/**
 * One list (platform default, a category's or an organizer's override) for
 * events or trips. [stored] null = no override for this kind ([fallback] applies).
 */
function ChargeEditor({
  scope,
  scopeId,
  kind,
  stored,
  fallback,
  gstPercent,
  pending,
  loading,
  canEdit,
}: {
  scope: ChargeScope;
  scopeId: string;
  kind: ChargeKind;
  stored: ChargeDraft[] | null;
  fallback?: ChargeDraft[];
  gstPercent: number;
  pending: Row | null;
  loading: boolean;
  canEdit: boolean;
}) {
  const toast = useToast();
  const book = useRef(new RequestIdBook(`charges-${scopeId}-${kind}`));
  const isPlatform = scope === "platform";
  const storedKey = JSON.stringify(stored === null ? null : toChargePayload(stored));
  const [rows, setRows] = useState<ChargeDraft[] | null>(stored);
  const [gst, setGst] = useState(String(gstPercent));
  const [startsOn, setStartsOn] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setRows(stored), [storedKey]);
  useEffect(() => setGst(String(gstPercent)), [gstPercent]);

  const overriding = rows !== null;
  const editing = rows ?? fallback ?? [];
  const gstNum = Number(gst);
  const gstProblem = isPlatform && (!/^\d+(\.\d{1,2})?$/.test(gst.trim()) || gstNum > MAX_GST_PERCENT) ? `GST must be 0 (off) to ${MAX_GST_PERCENT}%.` : null;
  const problem = (overriding ? chargesProblem(rows) : null) ?? gstProblem;
  const dirty = !sameCharges(rows, stored) || (isPlatform && !gstProblem && gstNum !== gstPercent);
  const [ticket, people] = kind === "events" ? [1_000, 2] : [16_800, 2];
  const preview = previewCharges(editing, ticket, people, isPlatform ? (gstProblem ? 0 : gstNum) : gstPercent);

  const update = (i: number, patch: Partial<ChargeDraft>) => setRows(editing.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const save = async () => {
    if (problem || reason.trim().length < 3) return;
    setSaving(true);
    try {
      const payload = rows === null ? null : toChargePayload(rows);
      const r = await proposeCustomerCharges({
        requestId: book.current.idFor(`${storedKey}|${JSON.stringify(payload)}|${gst}|${startsOn}`),
        scope,
        kind,
        charges: payload,
        gstBps: isPlatform ? Math.round(gstNum * 100) : null,
        effectiveFrom: startsOn ? new Date(`${startsOn}T00:00:00+05:30`).toISOString() : null,
        note: reason.trim(),
      });
      book.current.reset();
      setReason("");
      setStartsOn("");
      toast.show({ tone: "ok", title: "Sent for approval", body: `Change ${r.changeId.slice(-6)} waits for a second admin.` });
    } catch (e) {
      toast.show({ tone: "err", title: "Couldn't send", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="flex flex-col gap-4 p-5" data-testid={`charges-${scopeId}-${kind}`}>
      <div className="flex items-center gap-2">
        <ReceiptText aria-hidden className="h-4 w-4 text-text-3" />
        <h3 className="mr-auto font-display text-[16px] font-bold text-text">{KIND_LABEL[kind]}</h3>
        {pending ? <Badge tone="warn">{pending.data.status === "scheduled" ? "Change scheduled" : "Change awaiting approval"}</Badge> : null}
        {loading ? null : isPlatform ? (
          <Badge tone={editing.length ? "ok" : "muted"}>{editing.length ? `${editing.length} charge${editing.length === 1 ? "" : "s"}` : "No charges"}</Badge>
        ) : overriding ? (
          <Badge tone="info">Own charges</Badge>
        ) : (
          <Badge tone="muted">Uses default</Badge>
        )}
      </div>

      {!isPlatform && !overriding ? (
        <div className="flex flex-col gap-3 rounded-control border border-dashed border-line px-4 py-3">
          <p className="text-[13px] text-text-2">
            Uses the default: {editing.length ? editing.map((c) => `${c.label} (${describeCharge(c)})`).join(", ") : "no charges"}.
          </p>
          {canEdit ? (
            <div>
              <Button variant="ghost" icon={<Plus />} onClick={() => setRows(fallback?.map((c) => ({ ...c })) ?? [])}>
                Set charges here
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          {editing.length === 0 ? (
            <p className="text-[13px] text-text-3">{loading ? "Loading…" : "No charges: customers pay the ticket price only."}</p>
          ) : (
            <ul aria-label={`${KIND_LABEL[kind]} charges`} className="flex flex-col gap-3">
              {editing.map((r, i) => (
                <li key={i} className="grid gap-2 rounded-control border border-line-soft bg-[rgba(255,255,255,0.02)] p-3 sm:grid-cols-[1.4fr_1fr_0.8fr_auto] sm:items-end">
                  <label className="flex flex-col gap-1 text-[12px] font-semibold text-text-3">
                    Name customers see
                    <input value={r.label} disabled={!canEdit} onChange={(e) => update(i, { label: e.target.value })} maxLength={40} placeholder="Platform fee" className={field} />
                  </label>
                  <label className="flex flex-col gap-1 text-[12px] font-semibold text-text-3">
                    How it’s worked out
                    <select value={r.basis} disabled={!canEdit} onChange={(e) => update(i, { basis: e.target.value as ChargeBasis })} className={cn(field, "[color-scheme:dark]")}>
                      {CHARGE_BASES.map((b) => (
                        <option key={b} value={b}>{BASIS_LABEL[b]}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-[12px] font-semibold text-text-3">
                    {r.basis === "percent" ? "Percent" : "Rupees"}
                    <span className="relative">
                      <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[14px] text-text-3">{r.basis === "percent" ? "%" : "₹"}</span>
                      <input value={r.value} disabled={!canEdit} inputMode="decimal" onChange={(e) => update(i, { value: e.target.value })} placeholder={r.basis === "percent" ? "2.5" : "20"} className={cn(field, "num w-full pl-8")} />
                    </span>
                  </label>
                  <div className="flex items-center gap-3 pb-1.5">
                    <label className="flex items-center gap-2 text-[13px] text-text-2">
                      <input type="checkbox" role="switch" disabled={!canEdit} checked={r.refundable} onChange={(e) => update(i, { refundable: e.target.checked })} aria-label={`${r.label || `Charge ${i + 1}`} refundable`} />
                      Refundable
                    </label>
                    {canEdit ? (
                      <button type="button" aria-label={`Remove ${r.label || `charge ${i + 1}`}`} onClick={() => setRows(editing.filter((_, j) => j !== i))} className="rounded-control p-1.5 text-text-3 hover:bg-white/5 hover:text-err">
                        <Trash2 aria-hidden className="h-4 w-4" />
                      </button>
                    ) : null}
                  </div>
                  {r.basis === "percent" ? (
                    <div className="flex flex-wrap items-end gap-2 sm:col-span-4">
                      <label className="flex flex-col gap-1 text-[12px] font-semibold text-text-3">
                        At least (₹, optional)
                        <input value={r.min} disabled={!canEdit} inputMode="numeric" onChange={(e) => update(i, { min: e.target.value })} placeholder="10" className={cn(field, "num w-36")} />
                      </label>
                      <label className="flex flex-col gap-1 text-[12px] font-semibold text-text-3">
                        At most (₹, optional)
                        <input value={r.max} disabled={!canEdit} inputMode="numeric" onChange={(e) => update(i, { max: e.target.value })} placeholder="200" className={cn(field, "num w-36")} />
                      </label>
                      <span className="pb-2.5 text-[12px] text-text-3">per booking</span>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {canEdit ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="ghost" icon={<Plus />} disabled={editing.length >= MAX_CHARGES} onClick={() => setRows([...editing, emptyCharge()])}>
                Add charge
              </Button>
              {!isPlatform ? (
                <Button variant="ghost" icon={<RotateCcw />} onClick={() => setRows(null)}>
                  Use default
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      {isPlatform ? (
        <label className="flex flex-wrap items-center gap-3 text-[13px] text-text-2">
          <span className="font-semibold text-text">GST on PULSE’s charges</span>
          <span className="relative">
            <input value={gst} disabled={!canEdit} inputMode="decimal" onChange={(e) => setGst(e.target.value)} aria-label={`GST on ${KIND_LABEL[kind].toLowerCase()} charges, percent`} className={cn(field, "num w-24 pr-7")} />
            <span aria-hidden className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-text-3">%</span>
          </span>
          <span className="text-[12px] text-text-3">0 = off. Usually 18% once PULSE is GST-registered: confirm with your CA.</span>
        </label>
      ) : null}

      <div className="rounded-control border border-line-soft px-4 py-3" aria-label="Checkout preview">
        <p className="text-[12px] font-semibold text-text-3">
          Checkout preview · {kind === "events" ? `₹${ticket.toLocaleString("en-IN")} of tickets, ${people} people` : `₹${ticket.toLocaleString("en-IN")} trip, ${people} travellers`}
        </p>
        <dl className="mt-2 flex flex-col gap-1 text-[13px]">
          <Line label={kind === "events" ? "Tickets" : "Trip price"} value={ticket} />
          {preview.lines.map((l) => (
            <Line key={l.label} label={`${l.label}${l.refundable ? "" : " · non-refundable"}`} value={l.rupees} muted />
          ))}
          <Line label="Customer pays" value={preview.total} strong />
        </dl>
        <p className="mt-2 text-[12px] text-text-3">
          If the customer cancels, refundable charges come back at the same percent as the ticket. If the organizer or PULSE cancels, every charge comes back.
        </p>
      </div>

      {canEdit && dirty ? (
        <div className="flex flex-col gap-3 border-t border-line pt-4">
          <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
            <label className="flex flex-col gap-1.5 text-[13px] text-text-2">
              Reason (for the audit trail)
              <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="Launch pricing approved by finance" className={field} />
            </label>
            <label className="flex flex-col gap-1.5 text-[13px] text-text-2">
              <span className="flex items-center gap-1.5"><CalendarClock aria-hidden className="h-3.5 w-3.5" /> Starts on (optional)</span>
              <input type="date" value={startsOn} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setStartsOn(e.target.value)} className={cn(field, "[color-scheme:dark]")} />
            </label>
          </div>
          <div className="flex items-center justify-end gap-3">
            {problem ? <span className="mr-auto text-[12px] text-warn">{problem}</span> : reason.trim().length < 3 ? <span className="mr-auto text-[12px] text-text-3">Add a reason to send it for approval.</span> : <span className="mr-auto text-[12px] text-text-3">A second admin approves it{startsOn ? `; it starts on ${startsOn}` : " and it goes live"}.</span>}
            <Button variant="ghost" onClick={() => { setRows(stored); setGst(String(gstPercent)); }}>Discard</Button>
            <Button variant="volt" onClick={save} loading={saving} disabled={!!problem || reason.trim().length < 3}>
              Send for approval
            </Button>
          </div>
        </div>
      ) : null}
    </Card>
  );
}

function Line({ label, value, strong = false, muted = false }: { label: string; value: number; strong?: boolean; muted?: boolean }) {
  return (
    <div className={cn("flex items-baseline justify-between gap-4", strong && "mt-1 border-t border-line-soft pt-1.5")}>
      <dt className={cn(muted ? "text-text-3" : "text-text-2", strong && "font-semibold text-text")}>{label}</dt>
      <dd className={cn("num font-display", strong ? "text-[16px] font-bold text-text" : "text-text-2")}>₹{value.toLocaleString("en-IN")}</dd>
    </div>
  );
}

/* --------------------------------------------------------------- waivers */

function WaiversCard({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const book = useRef(new RequestIdBook("waiver"));
  const events = useLiveList("events", [["feesWaived", "==", true]]);
  const trips = useLiveList("trips", [["feesWaived", "==", true]]);
  const [target, setTarget] = useState<"event" | "trip">("event");
  const [id, setId] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (t: "event" | "trip", targetId: string, waived: boolean, why: string) => {
    if (why.trim().length < 3 || targetId.trim().length < 4) {
      toast.show({ tone: "err", title: "Missing details", body: "Give the event or trip ID and a reason." });
      return;
    }
    setBusy(true);
    try {
      await setFeeWaiver({ requestId: book.current.idFor(`${t}|${targetId}|${waived}`), target: t, id: targetId.trim(), waived, note: why.trim() });
      book.current.reset();
      setId("");
      setNote("");
      toast.show({ tone: "ok", title: waived ? "Fees waived" : "Fees back on", body: "New bookings follow this right away." });
    } catch (e) {
      toast.show({ tone: "err", title: "Couldn't change it", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  const waived = [
    ...events.rows.map((r) => ({ t: "event" as const, id: r.id, title: String(r.data.title ?? r.id) })),
    ...trips.rows.map((r) => ({ t: "trip" as const, id: r.id, title: String((r.data.content as { title?: string } | undefined)?.title ?? r.data.title ?? r.id) })),
  ];
  return (
    <Card className="flex flex-col gap-4 p-5" data-testid="fee-waivers">
      <div>
        <h2 className="font-display text-[16px] font-bold text-text">Fee-free events and trips</h2>
        <p className="mt-1 text-[12px] text-text-3">No PULSE charges on one event or trip (a launch, a charity night). New bookings only.</p>
      </div>
      {waived.length ? (
        <ul className="flex flex-col divide-y divide-line-soft rounded-control border border-line-soft">
          {waived.map((w) => (
            <li key={`${w.t}-${w.id}`} className="flex items-center gap-3 px-3 py-2">
              <Badge tone="info">{w.t === "event" ? "Event" : "Trip"}</Badge>
              <span className="mr-auto truncate text-[13px] text-text">{w.title}</span>
              {canEdit ? (
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => run(w.t, w.id, false, note.trim() || "Fees back on")}>Charge fees again</Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-text-3">{events.loading ? "Loading…" : "Nothing is fee-free."}</p>
      )}
      {canEdit ? (
        <div className="grid gap-2 sm:grid-cols-[auto_1fr]">
          <select value={target} onChange={(e) => setTarget(e.target.value as "event" | "trip")} aria-label="Event or trip" className={cn(field, "[color-scheme:dark]")}>
            <option value="event">Event</option>
            <option value="trip">Trip</option>
          </select>
          <input value={id} onChange={(e) => setId(e.target.value)} placeholder={target === "event" ? "Event ID (from Experiences & Events)" : "Trip ID (from Trips)"} className={cn(field, "font-mono")} />
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reason" className={cn(field, "sm:col-span-2")} />
          <div className="sm:col-span-2">
            <Button variant="volt" loading={busy} onClick={() => run(target, id, true, note)}>Make fee-free</Button>
          </div>
        </div>
      ) : null}
    </Card>
  );
}

/* ----------------------------------------------------------- payout taxes */

function PayoutTaxesCard() {
  const { consoleRole: role } = useAdminSession();
  const canSet = can(role, CALLABLE_CAPABILITY.setPayoutTaxes);
  const live = useLiveDocument("settlementConfig", "taxes");
  const toast = useToast();
  const book = useRef(new RequestIdBook("payout-taxes"));
  const pct = (v: unknown) => (typeof v === "number" ? String(v / 100) : "0");
  const [tcs, setTcs] = useState("0");
  const [tds, setTds] = useState("0");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setTcs(pct(live.data?.tcsBps));
    setTds(pct(live.data?.tdsBps));
  }, [live.data]);
  const valid = (v: string) => /^\d+(\.\d{1,2})?$/.test(v.trim()) && Number(v) <= 5;
  const save = async () => {
    if (!valid(tcs) || !valid(tds) || note.trim().length < 3) return;
    setBusy(true);
    try {
      await setPayoutTaxes({ requestId: book.current.idFor(`${tcs}|${tds}`), tcsBps: Math.round(Number(tcs) * 100), tdsBps: Math.round(Number(tds) * 100), note: note.trim() });
      book.current.reset();
      setNote("");
      toast.show({ tone: "ok", title: "Payout taxes saved", body: "New settlements hold them back as tax lines." });
    } catch (e) {
      toast.show({ tone: "err", title: "Couldn't save", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  const on = (live.data?.tcsBps ?? 0) !== 0 || (live.data?.tdsBps ?? 0) !== 0;
  return (
    <Card className="flex flex-col gap-4 p-5" data-testid="payout-taxes">
      <div className="flex items-center gap-2">
        <Landmark aria-hidden className="h-4 w-4 text-text-3" />
        <h2 className="mr-auto font-display text-[16px] font-bold text-text">Taxes on organizer payouts</h2>
        <Badge tone={on ? "ok" : "muted"}>{on ? "On" : "Off"}</Badge>
      </div>
      <p className="text-[12px] text-text-3">
        As an e-commerce operator PULSE may have to collect GST TCS (usually 0.5%) and deduct income-tax TDS (usually 0.1%) from organizer payouts.
        Each new settlement then holds them back as tax lines the organizer sees. Confirm the rates with your CA before switching on.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {[["GST TCS", tcs, setTcs], ["Income-tax TDS", tds, setTds]].map(([label, v, set]) => (
          <label key={label as string} className="flex flex-col gap-1.5 text-[13px] text-text-2">
            {label as string}
            <span className="relative">
              <input value={v as string} disabled={!canSet} inputMode="decimal" onChange={(e) => (set as (x: string) => void)(e.target.value)} className={cn(field, "num w-full pr-7")} />
              <span aria-hidden className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-text-3">%</span>
            </span>
          </label>
        ))}
      </div>
      {canSet ? (
        <div className="flex flex-wrap items-center gap-2">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reason (e.g. CA confirmed on 1 Dec)" className={cn(field, "min-w-[220px] flex-1")} />
          <Button variant="volt" loading={busy} disabled={!valid(tcs) || !valid(tds) || note.trim().length < 3} onClick={save}>Save</Button>
        </div>
      ) : (
        <p className="text-[12px] text-text-3">Only a Platform Owner can change these.</p>
      )}
    </Card>
  );
}

/* ---------------------------------------------------------------- history */

function HistoryCard({ rows, names }: { rows: Row[]; names: Record<string, string | null> }) {
  const sorted = [...rows].sort((a, b) => (ts(b.data.proposedAt)?.getTime() ?? 0) - (ts(a.data.proposedAt)?.getTime() ?? 0)).slice(0, 30);
  return (
    <Card className="flex flex-col gap-3 p-5" data-testid="charge-history">
      <div className="flex items-center gap-2">
        <History aria-hidden className="h-4 w-4 text-text-3" />
        <h2 className="font-display text-[16px] font-bold text-text">History</h2>
      </div>
      {sorted.length === 0 ? (
        <p className="text-[13px] text-text-3">No changes yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line-soft rounded-control border border-line-soft">
          {sorted.map((r) => {
            const d = r.data;
            const list = readCharges(d.charges);
            return (
              <li key={r.id} className="flex flex-col gap-1 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={d.status === "applied" ? "ok" : d.status === "rejected" ? "err" : "muted"}>{String(d.status)}</Badge>
                  <span className="text-[13px] font-semibold text-text">{scopeLabel(d, names)}</span>
                  <Badge tone="muted">{KIND_LABEL[d.kind as ChargeKind] ?? String(d.kind)}</Badge>
                  <span className="ml-auto text-[12px] text-text-3">{when(ts(d.appliedAt) ?? ts(d.decidedAt) ?? ts(d.proposedAt))}</span>
                </div>
                <p className="text-[12.5px] text-text-2">
                  {list === null ? "Override removed" : list.length === 0 ? "No charges" : list.map((c) => `${c.label} ${describeCharge(c)}`).join(" · ")}
                  {typeof d.gstBps === "number" ? ` · GST ${(d.gstBps as number) / 100}%` : ""}
                </p>
                <p className="text-[12px] text-text-3">
                  Proposed by {String(d.proposedBy).slice(0, 8)} · {d.decidedBy ? `${d.status === "rejected" ? "rejected" : "approved"} by ${String(d.decidedBy).slice(0, 8)}` : ""} · “{String(d.note ?? "")}”
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
