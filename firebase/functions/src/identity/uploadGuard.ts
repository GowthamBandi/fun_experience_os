/**
 * Storage rules can check one upload but can't count a user's files. This
 * trigger bounds the per-user KYC folder: once it holds more than
 * KYC_MAX_FILES_PER_USER files, the new upload is deleted and a risk alert
 * is raised (honest applicants upload a few documents and a few
 * replacements). Files already recorded in kycDocuments are never deleted
 * here.
 */
import * as functions from "firebase-functions/v1";
import { getStorage } from "firebase-admin/storage";
import { app, db } from "../platform/firestore";
import { raiseRiskAlert } from "../commerce/shared";
import { logInfo } from "../platform/log";
import { MAX_INSTANCES } from "../platform/limits";
import { KYC_COLLECTION, type KycDocumentEntry } from "./kycDocuments";

export const KYC_MAX_FILES_PER_USER = 30;

export interface FolderOps {
  list(prefix: string): Promise<string[]>;
  remove(path: string): Promise<void>;
}

const defaultOps: FolderOps = {
  async list(prefix) {
    const [files] = await getStorage(app()).bucket().getFiles({ prefix, maxResults: KYC_MAX_FILES_PER_USER + 5, autoPaginate: false });
    return files.map((f) => f.name);
  },
  async remove(path) {
    await getStorage(app()).bucket().file(path).delete({ ignoreNotFound: true });
  },
};

let ops: FolderOps = defaultOps;

/** Tests run without a Storage emulator: they inject the folder. */
export function setUploadGuardOpsForTests(fn: FolderOps | null): void {
  ops = fn ?? defaultOps;
}

/** Returns "removed" when [path] was over the limit and deleted. */
export async function guardKycUpload(path: string): Promise<"ok" | "removed" | "ignored"> {
  const m = /^kyc\/([A-Za-z0-9_-]{1,128})\/[^/]+$/.exec(path);
  if (!m) return "ignored";
  const uid = m[1];
  const files = await ops.list(`kyc/${uid}/`);
  if (files.length <= KYC_MAX_FILES_PER_USER) return "ok";
  const record = (await db().collection(KYC_COLLECTION).doc(uid).get()).data();
  const kept = new Set<string>([
    ...Object.values((record?.documents ?? {}) as Record<string, KycDocumentEntry>).map((d) => d.path),
    ...((record?.history ?? []) as KycDocumentEntry[]).map((d) => d.path),
  ]);
  if (kept.has(path)) return "ok";
  await ops.remove(path);
  await db().runTransaction(async (tx) => {
    raiseRiskAlert(tx, `kyc-upload-flood_${uid}`, {
      kind: "kyc-upload-flood",
      severity: "medium",
      summary: `This account kept uploading verification files past the limit of ${KYC_MAX_FILES_PER_USER}; extra uploads are deleted.`,
      detail: { uid, files: files.length, lastRemoved: path },
    });
  });
  logInfo({ event: "security.kyc-upload-removed", uid, files: files.length });
  return "removed";
}

export const onKycUpload = functions
  .region("asia-south1")
  .runWith({ maxInstances: MAX_INSTANCES.trigger })
  .storage.object()
  .onFinalize(async (object) => {
    if (object.name?.startsWith("kyc/")) await guardKycUpload(object.name);
  });
