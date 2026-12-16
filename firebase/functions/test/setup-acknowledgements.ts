/**
 * Booking-tick enforcement follows appConfig/mobile.minBuild, which some
 * suites change. Keep it off by default so that can't leak into unrelated
 * booking tests; privacy.acknowledgements.test.ts switches it on per test.
 */
import { setAcknowledgementsEnforcedForTests } from "../src/bookings/acknowledgements";

beforeEach(() => setAcknowledgementsEnforcedForTests(false));
