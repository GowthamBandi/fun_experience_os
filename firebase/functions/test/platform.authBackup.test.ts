/**
 * Weekly login-accounts backup (platform/authBackup.ts).
 *
 * Accounts come from the real Auth emulator. Storage is an in-memory bucket
 * (the suite runs with --only firestore,auth,functions, as in
 * platform.retention.test.ts), so the real backup code writes, lists and
 * prunes.
 */
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";

const files = new Map<string, { data: Buffer; meta: Record<string, unknown> }>();

jest.mock("firebase-admin/storage", () => ({
  getStorage: () => ({
    bucket: () => ({
      file: (name: string) => ({
        save: async (data: Buffer, meta: Record<string, unknown>) => {
          files.set(name, { data, meta });
        },
      }),
      getFiles: async ({ prefix }: { prefix: string }) => [
        [...files.keys()]
          .filter((n) => n.startsWith(prefix))
          .map((name) => ({ name, delete: async () => void files.delete(name) })),
      ],
    }),
  }),
}));

import { getAuth } from "firebase-admin/auth";
import { app } from "../src/platform/firestore";
import { AUTH_BACKUP_KEEP_DAYS, AUTH_BACKUP_PREFIX, backupAuthUsers } from "../src/platform/authBackup";
import { uniq } from "./commerce-helpers";

jest.setTimeout(120_000);

type Line = { uid: string; phoneNumber: string | null; email: string | null; customClaims: Record<string, unknown> | null; disabled: boolean; providers: string[] };

function linesOf(name: string): Line[] {
  const f = files.get(name);
  if (!f) throw new Error(`no file ${name}`);
  return gunzipSync(f.data).toString("utf8").trim().split("\n").map((l) => JSON.parse(l) as Line);
}

describe("login accounts backup", () => {
  beforeAll(() => {
    if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error("Run under firebase emulators:exec (needs the Auth emulator).");
  });

  test("every account, with its role claim and disabled flag, and no password data", async () => {
    const auth = getAuth(app());
    const phoneUser = await auth.createUser({ uid: uniq("bk-phone"), phoneNumber: `+9197${String(Date.now()).slice(-8)}` });
    const pw = randomBytes(12).toString("hex");
    const operator = await auth.createUser({ uid: uniq("bk-op"), email: `${uniq("op")}@ops.test`, password: pw });
    await auth.setCustomUserClaims(operator.uid, { roleId: "super-admin" });
    await auth.updateUser(operator.uid, { disabled: true });

    const now = new Date("2026-12-20T21:10:00Z");
    const out = await backupAuthUsers(now);
    expect(out.file).toBe(`${AUTH_BACKUP_PREFIX}2026-12-20.jsonl.gz`);
    const lines = linesOf(out.file);
    expect(out.accounts).toBe(lines.length);

    const p = lines.find((l) => l.uid === phoneUser.uid)!;
    expect(p).toMatchObject({ phoneNumber: phoneUser.phoneNumber, disabled: false, providers: ["phone"] });
    const o = lines.find((l) => l.uid === operator.uid)!;
    expect(o).toMatchObject({ customClaims: { roleId: "super-admin" }, disabled: true });
    const raw = gunzipSync(files.get(out.file)!.data).toString("utf8");
    expect(raw).not.toMatch(/passwordHash|passwordSalt/);
    expect(raw).not.toContain(pw);
    expect(files.get(out.file)!.meta).toMatchObject({ contentType: "application/gzip" });
  });

  test("reads past one page of accounts", async () => {
    const auth = getAuth(app());
    const before = (await backupAuthUsers(new Date("2026-12-21T00:00:00Z"))).accounts;
    // listUsers pages at 1000; make sure more than one page is walked.
    const need = Math.max(0, 1001 - before);
    for (let i = 0; i < need; i += 100) {
      await auth.importUsers(Array.from({ length: Math.min(100, need - i) }, (_, k) => ({ uid: uniq(`bk-many-${i + k}`) })));
    }
    const out = await backupAuthUsers(new Date("2026-12-22T00:00:00Z"));
    expect(out.accounts).toBeGreaterThan(1000);
    expect(new Set(linesOf(out.file).map((l) => l.uid)).size).toBe(out.accounts);
  });

  test(`copies older than ${AUTH_BACKUP_KEEP_DAYS} days are deleted; newer ones and other files stay`, async () => {
    const keep = `${AUTH_BACKUP_PREFIX}2026-11-01.jsonl.gz`;
    const old = `${AUTH_BACKUP_PREFIX}2026-08-01.jsonl.gz`;
    const other = `${AUTH_BACKUP_PREFIX}notes.txt`;
    for (const n of [keep, old, other]) files.set(n, { data: Buffer.from("x"), meta: {} });
    const out = await backupAuthUsers(new Date("2026-12-23T00:00:00Z"));
    expect(out.deletedOld).toBeGreaterThanOrEqual(1);
    expect(files.has(old)).toBe(false);
    expect(files.has(keep)).toBe(true);
    expect(files.has(other)).toBe(true);
    expect(files.has(out.file)).toBe(true);
  });
});
