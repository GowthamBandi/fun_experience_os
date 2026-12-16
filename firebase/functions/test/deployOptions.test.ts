/**
 * What `firebase deploy` reads from this code. The CLI loads it on the
 * deployer's machine, so the options must not change with that shell's
 * environment, and every function must carry an instance cap.
 */
process.env.GCLOUD_PROJECT = "demo-experience-os";

type Endpoint = { maxInstances?: number | null; secretEnvironmentVariables?: { key: string }[] };
type Exported = Record<string, { __endpoint?: Endpoint } | undefined>;

function loadIndex(env: Record<string, string | undefined>): Exported {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    let mod: Exported = {};
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require("../src/index") as Exported;
    });
    return mod;
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const secretsOf = (m: Exported, name: string) => (m[name]?.__endpoint?.secretEnvironmentVariables ?? []).map((s) => s.key).sort();

describe("deploy options", () => {
  test("ATTACK: a leftover emulator variable in the deploying shell doesn't strip secrets", () => {
    const m = loadIndex({ FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", FUNCTIONS_EMULATOR: undefined, K_SERVICE: undefined, FUNCTION_TARGET: undefined });
    expect(secretsOf(m, "confirmPayment")).toEqual(["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "TICKET_SIGNING_KEY"]);
    expect(secretsOf(m, "razorpayWebhook")).toContain("RAZORPAY_WEBHOOK_SECRET");
    expect(secretsOf(m, "confirmTripPayment")).toEqual(["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"]);
    expect(secretsOf(m, "revealPayoutAccount").length).toBeGreaterThan(0);
  });

  test("only the Functions emulator gets the relaxed build", () => {
    const m = loadIndex({ FUNCTIONS_EMULATOR: "true" });
    expect(secretsOf(m, "confirmPayment")).toEqual([]);
  });

  test("every function has an instance cap", () => {
    const m = loadIndex({});
    const fns = Object.entries(m).filter(([, v]) => v?.__endpoint);
    expect(fns.length).toBeGreaterThan(100);
    const uncapped = fns.filter(([, v]) => !(Number(v?.__endpoint?.maxInstances) > 0)).map(([k]) => k);
    expect(uncapped).toEqual([]);
    expect(m.eventPage?.__endpoint?.maxInstances).toBe(10);
    expect(m.reserveSeat?.__endpoint?.maxInstances).toBe(60);
  });
});
