/**
 * Settlement exports kept free of React and Firebase so they can be unit-tested:
 * the CSV for accountants and a printable statement per settlement.
 */

import type { SettlementRow } from "@/lib/money-views";

const rupees = (minor: number | null) => (minor === null ? "" : (minor / 100).toFixed(2));
const day = (d: Date | null) => (d ? d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "");

/** RFC 4180 cell; a leading =, +, - or @ is defused so spreadsheets don't run it as a formula. */
export function csvCell(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? "" : String(v);
  const safe = /^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const SETTLEMENT_CSV_HEADER = [
  "Settlement ID", "Organizer", "Organizer ID", "Period end", "Status", "Gross (INR)", "Commission (INR)", "Refunds (INR)",
  "Adjustments (INR)", "Net payable (INR)", "Ledger entries", "Payout reference",
];

export function settlementsCsv(rows: SettlementRow[], names: Record<string, string | null>): string {
  const lines = [SETTLEMENT_CSV_HEADER.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.id, names[r.orgId ?? ""] ?? "", r.orgId ?? "", day(r.periodEnd), r.status ?? "", rupees(r.grossMinor), rupees(r.commissionMinor),
        rupees(r.refundsMinor), rupees(r.adjustmentsMinor), rupees(r.netMinor), r.entryCount ?? "", r.payoutReference ?? "",
      ].map(csvCell).join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const inr = (minor: number | null) =>
  minor === null ? "—" : `${minor < 0 ? "−" : ""}₹${(Math.abs(minor) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** A self-contained, printable HTML statement for one settlement (opened in a new window and printed / saved as PDF). */
export function statementHtml(r: SettlementRow, orgName: string, operator: { name: string; address: string }): string {
  const adj = r.adjustments
    .map((a) => `<tr><td>${esc(a.label)}<div class="why">${esc(a.reason)}</div></td><td class="n">${inr(a.amountMinor)}</td></tr>`)
    .join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Payout statement ${esc(r.id)}</title>
<style>
body{font:14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#14121c;margin:40px auto;max-width:720px;padding:0 24px}
h1{font-size:22px;margin:0}.muted{color:#6b6680}.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
table{width:100%;border-collapse:collapse;margin:20px 0}td,th{padding:10px 0;border-bottom:1px solid #e6e3ef;vertical-align:top}
th{text-align:left;font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#6b6680}
.total td{font-weight:700;font-size:16px;border-top:2px solid #14121c}.why{font-size:12px;color:#6b6680}
header{display:flex;justify-content:space-between;gap:24px;border-bottom:2px solid #14121c;padding-bottom:16px}
@media print{body{margin:0}}
</style></head><body>
<header><div><h1>Payout statement</h1><div class="muted">${esc(operator.name)}<br>${esc(operator.address)}</div></div>
<div class="n"><strong>${esc(orgName)}</strong><br><span class="muted">Earnings up to ${esc(day(r.periodEnd))}</span><br><span class="muted">Ref ${esc(r.id)}</span></div></header>
<table><thead><tr><th>Item</th><th class="n">Amount</th></tr></thead><tbody>
<tr><td>Sales (tickets and trips)</td><td class="n">${inr(r.grossMinor)}</td></tr>
<tr><td>Chozo commission</td><td class="n">${inr(r.commissionMinor === null ? null : -r.commissionMinor)}</td></tr>
<tr><td>Refunds to customers</td><td class="n">${inr(r.refundsMinor === null ? null : -r.refundsMinor)}</td></tr>
${adj}
<tr class="total"><td>${r.status === "paid" ? "Paid to you" : "Net payable"}</td><td class="n">${inr(r.netMinor)}</td></tr>
</tbody></table>
<p class="muted">Status: ${esc(r.status ?? "—")}${r.payoutReference ? ` · Bank reference ${esc(r.payoutReference)}` : ""}. Chozo's customer charges (platform fees paid by customers) are Chozo's and are not part of these sales.</p>
</body></html>`;
}
