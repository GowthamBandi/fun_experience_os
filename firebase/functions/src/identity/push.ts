import * as functions from "firebase-functions/v1";
import { getMessaging } from "firebase-admin/messaging";
import { FieldValue } from "firebase-admin/firestore";
import { callable, obj, str } from "../platform/callable";
import { requirePhoneUser, requireUser } from "../platform/actors";
import { app, db, serverNow } from "../platform/firestore";
import { DomainError } from "../platform/errors";
import { isEmulator } from "../platform/security";
import { consumeLimit } from "../platform/rateLimit";
import { logWarn } from "../platform/log";
import { MAX_INSTANCES } from "../platform/limits";

/**
 * Push delivery for in-app notifications.
 *
 * The in-app inbox (`userNotifications`) is the source of truth and always
 * works. Push is best-effort: when the recipient has registered FCM tokens
 * (Chozo with firebase_messaging + APNs/FCM configured for the project) the
 * notification is sent and its `push.status` recorded; otherwise it stays
 * `no-device`. Nothing is ever reported as delivered that wasn't.
 */
/** A person rarely has more than a few devices; older tokens are dropped. */
export const MAX_PUSH_TOKENS = 10;

function parseToken(data: unknown): string {
  return str(obj(data).token, "token", 20, 4096);
}

export async function registerPushTokenService(uid: string, data: unknown) {
  const input = obj(data);
  const token = parseToken(input);
  const platform = input.platform === "ios" ? "ios" : input.platform === "android" ? "android" : null;
  if (!platform) throw new DomainError("INVALID_INPUT", "platform must be android or ios.");
  await consumeLimit("pushToken", uid);
  const ref = db().collection("users").doc(uid);
  const count = await db().runTransaction(async (tx) => {
    const current = ((await tx.get(ref)).data()?.pushTokens as unknown[] | undefined) ?? [];
    // A device token belongs to ONE account at a time: on a shared phone the
    // previous account must stop receiving pushes the moment someone else
    // registers the same device. (Automatic single-field array index.)
    const others = await tx.get(db().collection("users").where("pushTokens", "array-contains", token).limit(MAX_PUSH_TOKENS));
    // Most-recent last; a re-registered token moves to the end. Cap the list
    // so a buggy or hostile client can't grow the fan-out without bound.
    const tokens = [...current.filter((t): t is string => typeof t === "string" && t !== token), token].slice(-MAX_PUSH_TOKENS);
    const now = serverNow();
    for (const o of others.docs) {
      if (o.id !== uid) tx.update(o.ref, { pushTokens: FieldValue.arrayRemove(token), pushUpdatedAt: now });
    }
    tx.set(ref, { pushTokens: tokens, pushPlatform: platform, pushUpdatedAt: now }, { merge: true });
    return tokens.length;
  });
  return { ok: true, tokens: count };
}

/** Sign-out / notification opt-out: forget this device's token. Idempotent. */
export async function unregisterPushTokenService(uid: string, data: unknown) {
  const token = parseToken(data);
  await consumeLimit("pushToken", uid);
  await db()
    .collection("users")
    .doc(uid)
    .set({ pushTokens: FieldValue.arrayRemove(token), pushUpdatedAt: serverNow() }, { merge: true });
  return { ok: true };
}

/** Chozo: which kinds of updates to push (You → Notifications). */
export const setNotificationPreferences = callable(async (data, context) => {
  const actor = requirePhoneUser(context);
  await consumeLimit("profileUpdate", actor.uid);
  return setNotificationPrefs(actor.uid, data);
});

export const registerPushToken = callable(async (data, context) => {
  const actor = requirePhoneUser(context);
  return registerPushTokenService(actor.uid, data);
});

/**
 * Requires only a signed-in user (not a verified phone): the app calls it on
 * sign-out, possibly with a token whose phone claim is already stale.
 */
export const unregisterPushToken = callable(async (data, context) => {
  const actor = requireUser(context);
  return unregisterPushTokenService(actor.uid, data);
});

/** FCM errors that mean the token will never work again. */
const DEAD_TOKEN = new Set(["messaging/registration-token-not-registered", "messaging/invalid-registration-token"]);

/**
 * The FCM data payload: flat string values only (FCM rejects anything else).
 * `linkType` / `linkId` let Chozo route a cold-start tap; omitted when the
 * notification has no link.
 */
export function pushData(notificationId: string, data: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = { notificationId, kind: String(data.kind ?? "") };
  const link = data.link as { type?: unknown; id?: unknown } | null | undefined;
  if (link && typeof link.type === "string" && link.type && typeof link.id === "string" && link.id) {
    out.linkType = link.type;
    out.linkId = link.id;
  }
  // Console admin messages may open a web page instead (contract §2).
  if (typeof data.url === "string" && data.url) out.url = data.url;
  return out;
}

/** Customer-choosable push channels (Chozo → You → Notifications). */
export const PUSH_CHANNELS = ["booking", "reminders", "changes", "offers"] as const;
export type PushChannel = (typeof PUSH_CHANNELS)[number];

/** The channel a notification kind belongs to; null = always pushed (safety, support, organizer, money). */
export function channelOf(kind: string): PushChannel | null {
  if (kind === "event-reminder" || kind === "trip-balance") return "reminders";
  if (["event-changed", "event-cancelled", "trip-update", "trip-cancelled", "trip-waitlist"].includes(kind)) return "changes";
  if (["booking-confirmed", "ticket-issued", "trip-booking", "payment-failed", "refund-update"].includes(kind)) return "booking";
  if (kind === "offer") return "offers";
  return null;
}

/** Saves which channels the person wants pushed (the inbox always gets everything). */
export async function setNotificationPrefs(uid: string, data: unknown) {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const raw = (d.channels && typeof d.channels === "object" ? d.channels : {}) as Record<string, unknown>;
  const channels: Record<string, boolean> = {};
  for (const c of PUSH_CHANNELS) if (typeof raw[c] === "boolean") channels[c] = raw[c] as boolean;
  await db().collection("users").doc(uid).set({ notificationPrefs: channels, updatedAt: serverNow() }, { merge: true });
  return { channels };
}

export async function deliverNotification(notificationId: string, data: Record<string, unknown>) {
  const ref = db().collection("userNotifications").doc(notificationId);
  // An item whose push already went another way (a console send to the `all`
  // topic writes push.status "topic") must not be pushed again per device.
  const preset = (data.push as { status?: unknown } | undefined)?.status;
  if (typeof preset === "string" && preset !== "pending") return preset;
  const recipient = String(data.recipientUid ?? "");
  const user = recipient ? await db().collection("users").doc(recipient).get() : null;
  const channel = channelOf(String(data.kind ?? ""));
  const prefs = (user?.data()?.notificationPrefs ?? {}) as Record<string, unknown>;
  if (channel && prefs[channel] === false) {
    await ref.set({ push: { status: "muted", channel, at: serverNow() } }, { merge: true });
    return "muted";
  }
  const tokens: string[] = (user?.data()?.pushTokens as string[] | undefined) ?? [];
  if (tokens.length === 0) {
    await ref.set({ push: { status: "no-device", at: serverNow() } }, { merge: true });
    return "no-device";
  }
  if (isEmulator()) {
    // The emulator has no FCM backend; record honestly.
    await ref.set({ push: { status: "skipped-emulator", at: serverNow() } }, { merge: true });
    return "skipped-emulator";
  }
  let res;
  try {
    res = await getMessaging(app()).sendEachForMulticast({
      tokens,
      notification: {
        title: String(data.title ?? ""),
        body: String(data.body ?? ""),
        // Rich admin messages carry an https image (contract §2).
        ...(data.style === "rich" && typeof data.imageUrl === "string" && data.imageUrl.startsWith("https://") ? { imageUrl: data.imageUrl } : {}),
      },
      data: pushData(notificationId, data),
    });
  } catch (e) {
    // Whole-request failure (FCM outage, bad credentials). The inbox entry
    // stands; record the push outcome honestly and surface it in the logs.
    const code = String((e as { code?: unknown })?.code ?? "unknown");
    await ref.set({ push: { status: "failed", error: code.slice(0, 100), at: serverNow() } }, { merge: true });
    logWarn({ event: "push.send-failed", uid: recipient, notificationId, code });
    return "failed";
  }
  const dead = res.responses
    .map((r, i) => (!r.success && DEAD_TOKEN.has(r.error?.code ?? "") ? tokens[i] : null))
    .filter((t): t is string => !!t);
  if (dead.length) {
    await db().collection("users").doc(recipient).set({ pushTokens: FieldValue.arrayRemove(...dead) }, { merge: true });
  }
  const status = res.successCount > 0 ? "sent" : "failed";
  await ref.set({ push: { status, successCount: res.successCount, failureCount: res.failureCount, at: serverNow() } }, { merge: true });
  if (status === "failed") logWarn({ event: "push.send-failed", uid: recipient, notificationId, failureCount: res.failureCount, deadDevices: dead.length });
  return status;
}

/**
 * Best-effort push for each new inbox entry. Deliberately NOT retried
 * (no failurePolicy): a retry after a partial send would push twice, and the
 * inbox entry — the source of truth — is already written.
 */
export const deliverNotifications = functions
  .region("asia-south1")
  .runWith({ maxInstances: MAX_INSTANCES.delivery })
  .firestore.document("userNotifications/{id}")
  .onCreate(async (snap) => {
    await deliverNotification(snap.id, snap.data());
  });
