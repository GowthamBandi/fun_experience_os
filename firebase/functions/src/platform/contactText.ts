/**
 * Text people write that others read (profile name and bio, organizer
 * messages to attendees) stays on Chozo: no phone numbers, links, email
 * addresses or UPI IDs. Those are how off-platform payment scams start, and
 * phone numbers are private. Mirrored by the publicProfiles rule and the app's
 * `contactProblem` (lib/src/core/contact_text.dart).
 */

/** 6+ digits, allowing spaces, dots, dashes or brackets between them (dates aside). */
const PHONE = /(?:\d[\s().-]*){6,}/;
const DATE = /\b\d{1,2}[-./]\d{1,2}[-./]\d{2,4}\b/g;
const LINK = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(?:t\.me|wa\.me|bit\.ly|tinyurl\.com)\b|\b[a-z0-9-]{2,}\.(?:com|in|net|org|io|me|co|ly|link|app|xyz|site|online|info|shop|store|biz)\b)/i;
/** Email addresses and UPI IDs (name@bank) alike. */
const HANDLE = /[a-z0-9._-]+@[a-z][a-z0-9.-]{1,}/i;

/**
 * [allowPhone]: a trip captain's number is a safety need on travel day, so
 * trip updates may carry one; links and payment IDs still can't.
 */
const RESERVED_ANYWHERE = /chozo|pulse/i;
const RESERVED_WORD = /(?:^|[^a-z])(?:support|official|admin|moderator|helpdesk|team|staff)(?:$|[^a-z])/i;

/** A display name that could pass for Chozo itself (mirrored in firestore.rules notReservedName). */
export function reservedNameProblem(name: string): string | null {
  return RESERVED_ANYWHERE.test(name) || RESERVED_WORD.test(name) ? "Choose a name that doesn't look like it's from Chozo." : null;
}

export function contactProblem(text: string, what: string, opts: { allowPhone?: boolean } = {}): string | null {
  if (!opts.allowPhone && PHONE.test(text.replace(DATE, " "))) return `Keep phone numbers out of ${what}. People reach each other through Chozo.`;
  if (LINK.test(text)) return `Links can't go in ${what}.`;
  if (HANDLE.test(text)) return `Email addresses and UPI IDs can't go in ${what}. Payments happen in Chozo only.`;
  return null;
}
