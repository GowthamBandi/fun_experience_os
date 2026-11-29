"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, ReceiptText, RotateCcw, Trash2 } from "lucide-react";
import { Badge, Button, Card, PageHeader, useToast } from "@/components/pulse";
import { ReadOnly } from "@/components/trust/TrustBits";
import { PageContainer } from "@/components/shell/PageContainer";
import { useAdminSession } from "@/lib/firebase/auth";
import { RequestIdBook } from "@/lib/console/actions";
import { CALLABLE_CAPABILITY, can } from "@/lib/console/capabilities";
import { cn } from "@/lib/format";
import { setCustomerCharges, subscribeCollection } from "@/lib/governance-api";
import { useLiveDocument } from "@/lib/use-governance";
import {
  BASIS_LABEL,
  CHARGE_BASES,
  CHARGE_KINDS,
  KIND_LABEL,
  MAX_CHARGES,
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

/**
 * What customers pay on top of the ticket (platform fee, convenience fee…),
 * separately for events and trips: a platform default, and optional overrides
 * for single organizers. Charges are frozen on each booking when it is made,
 * so a change here only affects new bookings.
 */
export function ChargesView() {
  const { consoleRole: role } = useAdminSession();
  const canEdit = can(role, CALLABLE_CAPABILITY.setCustomerCharges);
  const platform = useLiveDocument("customerCharges", "platform");
  const overrides = useOverrides();
  const [orgId, setOrgId] = useState("");
  const names = useOrgNames(useMemo(() => overrides.rows.map((o) => o.orgId), [overrides.rows]), "charges");

  return (
    <PageContainer className="flex flex-col gap-6">
      <PageHeader
        overline="Money"
        title="Customer charges"
        subtitle="What customers pay on top of the ticket price, shown as separate lines at checkout and on their receipt. PULSE keeps these; they never reach the organizer's payout. Changes apply to new bookings only."
      />

      {!canEdit ? <ReadOnly role={role} what="customer charges" /> : null}
      {platform.error ? <p role="alert" className="text-[13px] text-err">{platform.error}</p> : null}

      <section aria-label="Platform default" className="flex flex-col gap-3">
        <h2 className="font-display text-[18px] font-bold text-text">Platform default</h2>
        <div className="grid gap-4 xl:grid-cols-2">
          {CHARGE_KINDS.map((kind) => (
            <ChargeEditor
              key={kind}
              scope="platform"
              kind={kind}
              loading={platform.loading}
              stored={readCharges(platform.data?.[kind]) ?? []}
              canEdit={canEdit}
            />
          ))}
        </div>
      </section>

      <section aria-label="Organizer overrides" className="flex flex-col gap-3">
        <h2 className="font-display text-[18px] font-bold text-text">Organizer overrides</h2>
        <p className="-mt-1 text-[13px] text-text-3">
          Give one organizer different charges (a launch deal, a partner rate). Their override replaces the platform default for that kind;
          remove it to go back to the default.
        </p>
        <Card className="p-5">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end">
            <div className="min-w-0 flex-1">
              <OrgPicker value={orgId} onChange={setOrgId} enabled />
            </div>
          </div>
          {overrides.rows.length > 0 ? (
            <ul aria-label="Organizers with their own charges" className="mt-4 flex flex-wrap gap-2">
              {overrides.rows.map((o) => (
                <li key={o.orgId}>
                  <button
                    type="button"
                    onClick={() => setOrgId(o.orgId)}
                    className={cn(
                      "flex items-center gap-2 rounded-pill border px-3 py-1.5 text-[13px] transition",
                      o.orgId === orgId ? "border-[rgba(142,114,255,0.6)] bg-[rgba(142,114,255,0.14)] text-text" : "border-line text-text-2 hover:bg-white/5",
                    )}
                  >
                    <span>{names[o.orgId] ?? o.orgId}</span>
                    {o.kinds.map((k) => (
                      <Badge key={k} tone="info">{KIND_LABEL[k]}</Badge>
                    ))}
                  </button>
                </li>
              ))}
            </ul>
          ) : overrides.loading ? null : (
            <p className="mt-3 text-[13px] text-text-3">No organizer has its own charges yet.</p>
          )}
        </Card>
        {orgId ? <OrgOverride orgId={orgId} names={names} canEdit={canEdit} platform={platform.data} /> : null}
      </section>
    </PageContainer>
  );
}

function useOverrides() {
  const [state, setState] = useState<{ rows: Array<{ orgId: string; kinds: ChargeKind[] }>; loading: boolean; error: string | null }>({ rows: [], loading: true, error: null });
  useEffect(() => {
    let unsub = () => {};
    try {
      unsub = subscribeCollection(
        "customerCharges",
        (docs) =>
          setState({
            loading: false,
            error: null,
            rows: docs
              .filter((d) => d.id.startsWith("org_"))
              .map((d) => ({ orgId: d.id.slice(4), kinds: CHARGE_KINDS.filter((k) => Array.isArray(d.data[k])) }))
              .filter((o) => o.kinds.length > 0),
          }),
        (error) => setState((s) => ({ ...s, loading: false, error })),
      );
    } catch (cause) {
      setState({ rows: [], loading: false, error: cause instanceof Error ? cause.message : String(cause) });
    }
    return unsub;
  }, []);
  return state;
}

function OrgOverride({ orgId, names, canEdit, platform }: { orgId: string; names: Record<string, string | null>; canEdit: boolean; platform: Record<string, unknown> | null }) {
  const live = useLiveDocument("customerCharges", `org_${orgId}`);
  return (
    <div className="flex flex-col gap-3">
      <p className="flex items-center gap-2 text-[14px] text-text-2">
        Charges for <OrgLink id={orgId} names={names} />
      </p>
      <div className="grid gap-4 xl:grid-cols-2">
        {CHARGE_KINDS.map((kind) => (
          <ChargeEditor
            key={`${orgId}-${kind}`}
            scope={orgId}
            kind={kind}
            loading={live.loading}
            stored={readCharges(live.data?.[kind])}
            fallback={readCharges(platform?.[kind]) ?? []}
            canEdit={canEdit}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * One list (platform default or one organizer's override) for events or trips.
 * [stored] null = the organizer has no override for this kind ([fallback] applies).
 */
function ChargeEditor({
  scope,
  kind,
  stored,
  fallback,
  loading,
  canEdit,
}: {
  scope: string;
  kind: ChargeKind;
  stored: ChargeDraft[] | null;
  fallback?: ChargeDraft[];
  loading: boolean;
  canEdit: boolean;
}) {
  const toast = useToast();
  const book = useRef(new RequestIdBook(`charges-${scope}-${kind}`));
  const isPlatform = scope === "platform";
  const storedKey = JSON.stringify(stored === null ? null : toChargePayload(stored));
  const [rows, setRows] = useState<ChargeDraft[] | null>(stored);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  // A live change (another admin, or our own save) resets the editor.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setRows(stored), [storedKey]);

  const overriding = rows !== null;
  const editing = rows ?? fallback ?? [];
  const problem = overriding ? chargesProblem(rows) : null;
  const dirty = !sameCharges(rows, stored);
  const [ticket, people] = kind === "events" ? [1_000, 2] : [16_800, 2];
  const preview = previewCharges(editing, ticket, people);

  const update = (i: number, patch: Partial<ChargeDraft>) => setRows((editing.map((r, j) => (j === i ? { ...r, ...patch } : r))));
  const save = async () => {
    if (problem || reason.trim().length < 3) return;
    setSaving(true);
    try {
      await setCustomerCharges({
        requestId: book.current.idFor(`${storedKey}|${JSON.stringify(rows === null ? null : toChargePayload(rows))}`),
        scope,
        kind,
        charges: rows === null ? null : toChargePayload(rows),
        note: reason.trim(),
      });
      book.current.reset();
      setReason("");
      toast.show({
        tone: "ok",
        title: `${KIND_LABEL[kind]} charges saved`,
        body: rows === null ? "This organizer now uses the platform default." : `${rows.length} charge${rows.length === 1 ? "" : "s"} for new bookings.`,
      });
    } catch (e) {
      toast.show({ tone: "err", title: "Couldn't save", body: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };
  const field = "field h-10 rounded-control px-3 text-[14px] text-text";

  return (
    <Card className="flex flex-col gap-4 p-5" data-testid={`charges-${scope}-${kind}`}>
      <div className="flex items-center gap-2">
        <ReceiptText aria-hidden className="h-4 w-4 text-text-3" />
        <h3 className="mr-auto font-display text-[16px] font-bold text-text">{KIND_LABEL[kind]}</h3>
        {loading ? null : isPlatform ? (
          <Badge tone={editing.length ? "ok" : "muted"}>{editing.length ? `${editing.length} charge${editing.length === 1 ? "" : "s"}` : "No charges"}</Badge>
        ) : overriding ? (
          <Badge tone="info">Own charges</Badge>
        ) : (
          <Badge tone="muted">Platform default</Badge>
        )}
      </div>

      {!isPlatform && !overriding ? (
        <div className="flex flex-col gap-3 rounded-control border border-dashed border-line px-4 py-3">
          <p className="text-[13px] text-text-2">
            Uses the platform default:{" "}
            {editing.length ? editing.map((c) => `${c.label} (${describeCharge(c)})`).join(", ") : "no charges"}.
          </p>
          {canEdit ? (
            <div>
              <Button variant="ghost" icon={<Plus />} onClick={() => setRows(fallback?.map((c) => ({ ...c })) ?? [])}>
                Set charges for this organizer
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
                  Use platform default
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}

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
          <label className="flex flex-col gap-1.5 text-[13px] text-text-2">
            Reason (for the audit trail)
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="Launch pricing approved by finance" className={field} />
          </label>
          <div className="flex items-center justify-end gap-3">
            {problem ? <span className="mr-auto text-[12px] text-warn">{problem}</span> : reason.trim().length < 3 ? <span className="mr-auto text-[12px] text-text-3">Add a reason to save.</span> : null}
            <Button variant="ghost" onClick={() => setRows(stored)}>Discard</Button>
            <Button variant="volt" onClick={save} loading={saving} disabled={!!problem || reason.trim().length < 3}>
              Save {KIND_LABEL[kind].toLowerCase()} charges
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
