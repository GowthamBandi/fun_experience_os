/**
 * Booking-tick enforcement and the forced-update/maintenance gate follow
 * appConfig/mobile, which some suites change. Keep both off by default so
 * that can't leak into unrelated tests; privacy.acknowledgements.test.ts and
 * door.test.ts switch them on per test.
 */
import { setAcknowledgementsEnforcedForTests } from "../src/bookings/acknowledgements";
import { forgetAppConfig, setAppGateEnforcedForTests } from "../src/platform/appGate";

beforeEach(() => {
  setAcknowledgementsEnforcedForTests(false);
  setAppGateEnforcedForTests(false);
  forgetAppConfig();
});
