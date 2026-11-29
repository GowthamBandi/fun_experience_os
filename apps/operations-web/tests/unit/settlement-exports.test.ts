import { describe, expect, it } from "vitest";
import { settlementActionsFor } from "@/lib/console/actions";
import { settlementButtons, settlementTabOf, toSettlementRow } from "@/lib/money-views";
import { csvCell, settlementsCsv, statementHtml, SETTLEMENT_CSV_HEADER } from "@/lib/settlement-exports";

const row = toSettlementRow("stl_org1_auto", {
  orgId: "org1",
  status: "pending-approval",
  grossMinor: 100_000,
  commissionMinor: 10_000,
  refundsMinor: 0,
  netMinor: 84_400,
  adjustmentsMinor: -5_600,
  adjustments: [
    { id: "adj_1", label: "Marketing fee", amountMinor: -5_000, reason: "Featured <slot>", kind: "manual", needsConfirm: false },
    { id: "tax_tcs", label: "GST TCS (0.50%)", amountMinor: -500, reason: "By law", kind: "tax" },
    { id: "adj_2", label: "Big", amountMinor: -100, reason: "x", kind: "manual", needsConfirm: true, confirmedBy: null },
  ],
});

describe("settlement exports", () => {
  it("writes a safe CSV for accountants", () => {
    const csv = settlementsCsv([row], { org1: "Clay, Coffee & Co" });
    const [header, line] = csv.trim().split("\n");
    expect(header).toBe(SETTLEMENT_CSV_HEADER.join(","));
    expect(line).toContain('"Clay, Coffee & Co"');
    expect(line).toContain("1000.00,100.00,0.00,-56.00,844.00");
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-56.00")).toBe("-56.00");
  });

  it("prints a statement with every line, escaped", () => {
    const html = statementHtml(row, "Clay & Coffee", { name: "PULSE", address: "Hyderabad" });
    expect(html).toContain("Marketing fee");
    expect(html).toContain("Featured &lt;slot&gt;");
    expect(html).toContain("Clay &amp; Coffee");
    expect(html).toContain("₹844.00");
  });

  it("reads adjustment kinds and second-admin lines", () => {
    expect(row.adjustments.map((a) => [a.kind, a.awaitingSecond])).toEqual([["manual", false], ["tax", false], ["manual", true]]);
  });
});

describe("carry-forward", () => {
  it("is offered only when there is nothing to pay", () => {
    expect(settlementActionsFor("pending-approval", -100)).toEqual(["carry-forward", "hold"]);
    expect(settlementActionsFor("pending-approval", 0)).toEqual(["carry-forward", "hold"]);
    expect(settlementActionsFor("pending-approval", 100)).toEqual(["approve", "hold"]);
    expect(settlementActionsFor("held", -1)).toEqual(["release-hold", "carry-forward"]);
    expect(settlementButtons("pending-approval", -1).map((b) => b.label)).toEqual(["Put on hold", "Carry to next payout"]);
    expect(settlementTabOf({ ...row, status: "carried-forward" })).toBe("carried");
  });
});
