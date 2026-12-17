/**
 * Weekly backup of the login accounts (Firebase Auth), which Firestore's
 * backups and point-in-time recovery don't cover.
 *
 * Every account (uid, phone, email, custom claims such as an operator's
 * role, disabled flag, sign-in providers, created / last sign-in) goes to
 * `backups/auth/<YYYY-MM-DD>.jsonl.gz` in the project's default bucket.
 * Storage rules deny every client access to `backups/`. Copies older than
 * AUTH_BACKUP_KEEP_DAYS are deleted. Restore: docs/runbooks/BACKUP_AND_RECOVERY.md.
 * Passwords are not exported (operators set a new one after a restore);
 * phone sign-ins need none.
 */
import * as functions from "firebase-functions/v1";
import { getAuth } from "firebase-admin/auth";
import { getStorage } from "firebase-admin/storage";
import { gzipSync } from "node:zlib";
import { app } from "./firestore";
import { runJob } from "./jobs";

export const AUTH_BACKUP_PREFIX = "backups/auth/";
export const AUTH_BACKUP_KEEP_DAYS = 90;

export interface AuthBackupResult {
  accounts: number;
  file: string;
  deletedOld: number;
}

export async function backupAuthUsers(now: Date = new Date()): Promise<AuthBackupResult> {
  const lines: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await getAuth(app()).listUsers(1000, pageToken);
    for (const u of page.users) {
      lines.push(
        JSON.stringify({
          uid: u.uid,
          phoneNumber: u.phoneNumber ?? null,
          email: u.email ?? null,
          emailVerified: u.emailVerified,
          displayName: u.displayName ?? null,
          disabled: u.disabled,
          customClaims: u.customClaims ?? null,
          providers: u.providerData.map((p) => p.providerId),
          createdAt: u.metadata.creationTime ?? null,
          lastSignInAt: u.metadata.lastSignInTime ?? null,
        })
      );
    }
    pageToken = page.pageToken;
  } while (pageToken);

  const bucket = getStorage(app()).bucket();
  const file = `${AUTH_BACKUP_PREFIX}${now.toISOString().slice(0, 10)}.jsonl.gz`;
  await bucket.file(file).save(gzipSync(Buffer.from(lines.join("\n") + "\n", "utf8")), {
    contentType: "application/gzip",
    resumable: false,
    metadata: { metadata: { accounts: String(lines.length) } },
  });

  const cutoff = now.getTime() - AUTH_BACKUP_KEEP_DAYS * 86_400_000;
  const [files] = await bucket.getFiles({ prefix: AUTH_BACKUP_PREFIX });
  let deletedOld = 0;
  for (const f of files) {
    const day = /(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/.exec(f.name)?.[1];
    if (day && Date.parse(`${day}T00:00:00Z`) < cutoff) {
      await f.delete({ ignoreNotFound: true });
      deletedOld++;
    }
  }
  return { accounts: lines.length, file, deletedOld };
}

/** Sundays 02:40 IST. */
export const runAuthBackup = functions
  .region("asia-south1")
  .runWith({ timeoutSeconds: 540, memory: "512MB" })
  .pubsub.schedule("40 2 * * 0")
  .timeZone("Asia/Kolkata")
  .onRun(async () => {
    await runJob("authBackup", { backup: async () => ({ ...(await backupAuthUsers()) }) });
  });
