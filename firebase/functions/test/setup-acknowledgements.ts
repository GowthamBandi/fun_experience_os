/**
 * Booking-tick enforcement and the forced-update/maintenance gate follow
 * appConfig/mobile, which some suites change (and so do fixed pass codes). Keep both off by default so
 * that can't leak into unrelated tests; privacy.acknowledgements.test.ts and
 * door.test.ts switch them on per test.
 */
import { setAcknowledgementsEnforcedForTests } from "../src/bookings/acknowledgements";
import { forgetAppConfig, setAppGateEnforcedForTests } from "../src/platform/appGate";
import { setFixedCodesAcceptedForTests } from "../src/commerce/scan";

beforeEach(() => {
  setAcknowledgementsEnforcedForTests(false);
  setAppGateEnforcedForTests(false);
  // Old fixed pass codes keep working unless a test (door.test.ts) follows the live config.
  setFixedCodesAcceptedForTests(true);
  forgetAppConfig();
});
