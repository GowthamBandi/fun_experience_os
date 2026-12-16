/** Experience photo links must point into the organizer's own media folder, in this project's bucket. */
import { isOrgMediaUrl, ownBuckets } from "../src/catalog/experiences";

const BUCKET = `${process.env.GCLOUD_PROJECT ?? "demo-experience-os"}.appspot.com`;
const url = (object: string, host = "https://firebasestorage.googleapis.com", bucket = BUCKET) =>
  `${host}/v0/b/${bucket}/o/${encodeURIComponent(object)}?alt=media&token=t`;

describe("isOrgMediaUrl", () => {
  test("accepts the org's own photos", () => {
    expect(ownBuckets()).toContain(BUCKET);
    expect(isOrgMediaUrl(url("orgMedia/org-1/abc123.jpg"), "org-1")).toBe(true);
  });
  test("refuses other orgs, other folders, traversal, other hosts and junk", () => {
    expect(isOrgMediaUrl(url("orgMedia/org-2/abc.jpg"), "org-1")).toBe(false);
    expect(isOrgMediaUrl(url("kyc/org-1/abc.jpg"), "org-1")).toBe(false);
    expect(isOrgMediaUrl(url("orgMedia/org-1/../kyc/x.pdf"), "org-1")).toBe(false);
    expect(isOrgMediaUrl(url("orgMedia/org-1/sub/abc.jpg"), "org-1")).toBe(false);
    expect(isOrgMediaUrl(url("orgMedia/org-1/abc.jpg", "https://evil.example.com"), "org-1")).toBe(false);
    expect(isOrgMediaUrl("not a url", "org-1")).toBe(false);
    expect(isOrgMediaUrl("javascript:alert(1)", "org-1")).toBe(false);
  });
  test("ATTACK: refuses the same path in someone else's bucket (its file could be swapped after review)", () => {
    expect(isOrgMediaUrl(url("orgMedia/org-1/abc.jpg", undefined, "attacker-project.appspot.com"), "org-1")).toBe(false);
  });
  test("FIREBASE_CONFIG's bucket wins when set", () => {
    expect(ownBuckets({ FIREBASE_CONFIG: JSON.stringify({ storageBucket: "experience-os-staging.firebasestorage.app" }) })).toEqual(["experience-os-staging.firebasestorage.app"]);
    expect(ownBuckets({ GCLOUD_PROJECT: "p1" })).toEqual(["p1.appspot.com", "p1.firebasestorage.app"]);
  });
});
