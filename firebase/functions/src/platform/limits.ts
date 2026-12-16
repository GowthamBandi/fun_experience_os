/**
 * Upper bound on concurrent instances per function (v1: one request per
 * instance). A script hammering one endpoint scales it to this cap and no
 * further, so a flood shows up as throttled requests (and an alert), not as
 * a bill. Raise a value here, with a reason, when real traffic needs it.
 */
export const MAX_INSTANCES = {
  /** Console-only callables: a handful of operators. */
  console: 5,
  /** Ordinary signed-in callables. */
  standard: 20,
  /** Seat holds, payment and door scanning: a sell-out rush lands here. */
  checkout: 60,
  /** Firestore triggers (fan-out work). */
  trigger: 30,
  /** One inbox entry per push: broadcasts create many at once. */
  delivery: 50,
  /** Scheduled jobs: one run at a time, plus a spare for an overrun. */
  job: 2,
  /** Razorpay retries anything we refuse, so throttling loses nothing. */
  webhook: 20,
  /** Public share page (no sign-in): the easiest thing to flood. */
  publicPage: 10,
} as const;
