import { describe, expect, it } from "vitest";
import { chargesProblem, describeCharge, emptyCharge, previewCharges, readCharges, sameCharges, toChargePayload, type ChargeDraft } from "@/lib/customer-charges";
import { canAdjustSettlement, toSettlementRow } from "@/lib/money-views";

const fee: ChargeDraft = { id: null, label: "Platform fee", basis: "percent", value: "5", refundable: false };
const conv: ChargeDraft = { id: null, label: "Convenience fee", basis: "per-person", value: "20", refundable: true };

describe("customer charges", () => {
  it("round-trips the server shape", () => {
    const payload = toChargePayload([fee, conv]);
    expect(payload).toEqual([
      { label: "Platform fee", basis: "percent", bps: 500, refundable: false },
      { label: "Convenience fee", basis: "per-person", amountMinor: 2_000, refundable: true },
    ]);
    expect(readCharges(payload)?.map((r) => [r.label, r.value])).toEqual([["Platform fee", "5"], ["Convenience fee", "20"]]);
    expect(readCharges(null)).toBeNull();
    expect(readCharges(undefined)).toBeNull();
    expect(sameCharges([fee], readCharges(toChargePayload([fee])))).toBe(true);
    expect(sameCharges(null, [])).toBe(false);
  });

  it("previews with the server's rounding (each line to whole rupees)", () => {
    // 5% of ₹1,998 = ₹99.90 → ₹100; ₹20 × 2.
    expect(previewCharges([fee, conv], 1_998, 2)).toMatchObject({ charges: 140, total: 2_138 });
    expect(previewCharges([], 1_000, 2)).toMatchObject({ charges: 0, total: 1_000, lines: [] });
  });

  it("refuses what the server would refuse", () => {
    expect(chargesProblem([fee, conv])).toBeNull();
    expect(chargesProblem([{ ...fee, value: "21" }])).toMatch(/between 0.01% and 20%/);
    expect(chargesProblem([{ ...conv, value: "10.5" }])).toMatch(/whole rupees/);
    expect(chargesProblem([fee, { ...fee }])).toMatch(/different name/);
    expect(chargesProblem([{ ...emptyCharge(), label: "X", value: "1" }])).toMatch(/2 to 40/);
    expect(chargesProblem(Array.from({ length: 6 }, (_, i) => ({ ...conv, label: `Fee ${i}` })))).toMatch(/at most 5/);
    expect(describeCharge(fee)).toBe("5% of the ticket");
    expect(describeCharge(conv)).toBe("₹20 per person");
  });
});

describe("settlement adjustments", () => {
  it("reads lines and says when they can change", () => {
    const row = toSettlementRow("stl_1", {
      status: "pending-approval",
      netMinor: 85_000,
      adjustmentsMinor: -5_000,
      adjustments: [{ id: "adj_1", label: "Marketing fee", amountMinor: -5_000, reason: "Featured slot" }, { bad: true }],
    });
    expect(row.adjustments).toEqual([expect.objectContaining({ id: "adj_1", label: "Marketing fee", amountMinor: -5_000, reason: "Featured slot" })]);
    expect(row.adjustmentsMinor).toBe(-5_000);
    expect(canAdjustSettlement(row)).toBe(true);
    expect(canAdjustSettlement({ ...row, status: "approved" })).toBe(false);
    expect(canAdjustSettlement({ ...row, status: "held" })).toBe(true);
    expect(toSettlementRow("stl_2", {}).adjustments).toEqual([]);
  });
});
