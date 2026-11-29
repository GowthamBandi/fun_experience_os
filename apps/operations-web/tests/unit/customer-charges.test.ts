import { describe, expect, it } from "vitest";
import { chargesProblem, describeCharge, emptyCharge, previewCharges, readCharges, sameCharges, toChargePayload, type ChargeDraft } from "@/lib/customer-charges";
import { canAdjustSettlement, toSettlementRow } from "@/lib/money-views";

const fee: ChargeDraft = { id: null, label: "Platform fee", basis: "percent", value: "5", min: "", max: "", refundable: false };
const conv: ChargeDraft = { id: null, label: "Convenience fee", basis: "per-person", value: "20", min: "", max: "", refundable: true };

describe("customer charges", () => {
  it("round-trips the server shape", () => {
    const payload = toChargePayload([fee, conv]);
    expect(payload).toEqual([
      { label: "Platform fee", basis: "percent", bps: 500, minMinor: null, maxMinor: null, refundable: false },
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
    // Caps: 5% of ₹100 = ₹5 → at least ₹20; 5% of ₹10,000 = ₹500 → at most ₹50.
    const capped = { ...fee, min: "20", max: "50" };
    expect(previewCharges([capped], 100, 1).charges).toBe(20);
    expect(previewCharges([capped], 10_000, 1).charges).toBe(50);
    expect(toChargePayload([capped])[0]).toMatchObject({ minMinor: 2_000, maxMinor: 5_000 });
    expect(describeCharge(capped)).toBe("5% of the ticket (min ₹20, max ₹50)");
    // GST 18% per charge, same rounding as the server: ₹100 → ₹18, ₹40 → ₹7.
    const g = previewCharges([fee, conv], 1_998, 2, 18);
    expect(g.lines.map((l) => [l.label, l.rupees])).toEqual([["Platform fee", 100], ["Convenience fee", 40], ["GST on Platform fee", 18], ["GST on Convenience fee", 7]]);
  });

  it("refuses what the server would refuse", () => {
    expect(chargesProblem([fee, conv])).toBeNull();
    expect(chargesProblem([{ ...fee, value: "21" }])).toMatch(/between 0.01% and 20%/);
    expect(chargesProblem([{ ...conv, value: "10.5" }])).toMatch(/whole rupees/);
    expect(chargesProblem([fee, { ...fee }])).toMatch(/different name/);
    expect(chargesProblem([{ ...fee, label: "Fee A", value: "10" }, { ...fee, label: "Fee B", value: "10" }, { ...fee, label: "Fee C", value: "10" }])).toMatch(/more than 25%/);
    expect(chargesProblem([{ ...conv, value: "501" }])).toMatch(/₹500 per person/);
    expect(chargesProblem([{ ...emptyCharge(), label: "X", value: "1" }])).toMatch(/2 to 40/);
    expect(chargesProblem([{ ...fee, min: "60", max: "50" }])).toMatch(/minimum is above/);
    expect(chargesProblem([{ ...fee, label: "GST extra" }])).toMatch(/GST is set separately/);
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
