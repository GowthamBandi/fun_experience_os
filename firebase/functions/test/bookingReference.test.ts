/**
 * Booking references: new ones are CHZ-XXXXXX; passes from before the rename
 * to Chozo carry PLS-XXXXXX, and a typed code without a prefix can be either.
 */
import { bookingReference, parseBookingReferences } from "../src/commerce/tickets";
import { tripReference } from "../src/trips/model";

describe("booking references", () => {
  test("new references use the CHZ prefix", () => {
    expect(bookingReference()).toMatch(/^CHZ-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    expect(tripReference((n) => n - 1)).toMatch(/^CHZ-TR-[A-Z2-9]{4}$/);
  });

  test("typed references keep their prefix; a bare code tries CHZ first, then the old PLS", () => {
    expect(parseBookingReferences("chz k7q2mx")).toEqual(["CHZ-K7Q2MX"]);
    expect(parseBookingReferences("PLS-K7Q2MX")).toEqual(["PLS-K7Q2MX"]);
    expect(parseBookingReferences("k7q2mx")).toEqual(["CHZ-K7Q2MX", "PLS-K7Q2MX"]);
    expect(parseBookingReferences("XYZ-K7Q2MX")).toBeNull();
    expect(parseBookingReferences("K7Q2")).toBeNull();
  });
});
