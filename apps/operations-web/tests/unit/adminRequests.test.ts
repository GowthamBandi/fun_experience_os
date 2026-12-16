import { describe, expect, it } from "vitest";
import { cancelEventToast } from "@/lib/events";
import { rolesAllowedFor } from "@/lib/console/capabilities";

describe("two-person admin requests in the console", () => {
  it("a cancel that waits for a second admin says so, not 'cancelled'", () => {
    const t = cancelEventToast({ pendingApproval: true, requestId: "r1", message: "Saved." }, "Box cricket night");
    expect(t.tone).toBe("info");
    expect(t.title).toContain("Waiting for a second admin");
    expect(t.title).not.toContain("cancelled");
  });

  it("a cancel that happened still reads as cancelled", () => {
    expect(cancelEventToast({ status: "cancelled" }, "Trek").title).toBe("Event cancelled · Trek");
  });

  it("only admins decide requests and open KYC documents", () => {
    expect(rolesAllowedFor("decideAdminRequest")).toEqual(["platform-owner", "super-admin"]);
    expect(rolesAllowedFor("openKycDocument")).toEqual(["platform-owner", "super-admin"]);
  });
});
