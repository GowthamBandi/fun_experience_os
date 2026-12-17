# Experience OS: client ↔ backend contract (v1)

This is the canonical callable API used by Chozo (Flutter) and the Operations Console.

**Implementation location:** `firebase/functions/src/{identity,catalog,commerce}`.

**Common conventions**
- **Region:** `asia-south1`. The legacy governance callables (`decideCase`, `setMarketplaceEntityStatus`, `setOperatorAccess`, `checkHealth`) stay in `us-central1` for the console.
- **App Check:** enforced outside the emulator.
- **Errors:** an `HttpsError` whose `details` is `{ code, message, nextStep }`. `message` is always safe to show to users.
- **`requestId`:** every mutating call takes a client-generated key of 8–128 characters `[A-Za-z0-9_-]`. The same key always produces the same outcome, exactly once, so network retries are safe.
- **Money:** integer paise (`amountMinor`) plus `currency: "INR"`.
- **Timestamps in responses:** ISO-8601 strings.

---

## Identity (`src/identity`)

| Callable | Caller | Input | Output / effect |
| --- | --- | --- | --- |
| `updateMyProfile` | phone user | `{ displayName, bio?, birthDate: "YYYY-MM-DD", gender: "woman"\|"man"\|"non-binary"\|"prefer-not" }` | Upserts `publicProfiles/{uid}` (displayName, bio) and `customerSafety/{uid}` (birthDate, gender), plus `users/{uid}` with phone and createdAt. Age must be 13+. Returns `{ ok: true }` |
| `exportMyData` | phone user | `{}` | "Download my data" (DPDP right to access). Returns `{ format: "chozo-data-export", version: 1, generatedAt, account: { uid, phone }, profile, publicProfile, blocks, organizerApplication, memberships, bookings, payments, refunds, tripBookings, tripPayments, tripRefunds, waitlists: { events, trips }, reviews, follows, inbox, support }`: only the caller's own records, up to 500 per section, timestamps as ISO text. Ticket codes, hashes, signatures, internal safety reviews and operator ids are left out. Shares the `updateMyProfile` rate limit. |
| `myAccess` | phone user | `{}` | `{ profileComplete, organizer: { applicationStatus, activationPending, orgId? }, memberships: [{ orgId, orgName, role, permissions, eventScope }], pendingStaffInvites: [{ inviteId, orgName, expiresAt }] }`. Tells the app which code prompts to show. It never reveals codes |
| `submitOrganizerApplication` | phone user | `{ requestId, kind: "individual"\|"business", displayName, legalName, city, categories: string[], about, contactEmail? }` | `organizerApplications/{uid}` status `submitted`, plus a `governanceCases` document of kind `organizer-kyc` with `targetCollection: "organizerApplications"`. Resubmitting after `changes-requested` is allowed |
| `redeemOrganizerCode` | phone user | `{ code }` | Rate limited to 5 per hour. On success: `memberships/{orgId}__{uid}` (owner), `publicOrganizers/{orgId}`, and the activation is burned. Returns `{ orgId }` |
| `inviteStaff` | member with `staff.manage` | `{ requestId, orgId, phone, title, permissions: string[], eventScope: "all"\|string[] }` | `{ inviteId, code, expiresAt }`. **The code is returned only here, only once.** Grants are capped by the caller's own grants |
| `listStaff` | `staff.manage` | `{ orgId }` | `{ members: [{ uid, displayName, title, role, status, permissions, eventScope }], invites: [{ inviteId, phoneMasked, title, permissions, eventScope, expiresAt, status }] }` |
| `redeemStaffCode` | phone user | `{ code }` | Must match the caller's **verified phone** and an unexpired invite. Rate limited to 5 per hour. Returns `{ orgId }`. The real code of a lapsed invite (including one the retention sweep marked `expired`) is refused `PRECONDITION` "This code has expired." and charges no pending invite an attempt |
| `updateStaff` | `staff.manage` | `{ requestId, orgId, uid, permissions?, eventScope?, title? }` | Updated membership. You can't edit owners or grant beyond your own permissions |
| `revokeStaff` | `staff.manage` | `{ requestId, orgId, uid? , inviteId?, reason }` | Membership becomes `revoked` (or the invite is cancelled). **Refused** if the member is the primary responsible person for a published event |
| `reissueStaffCode` | `staff.manage` | `{ requestId, orgId, inviteId }` | `{ code, expiresAt }`; the old code dies. Works for `pending` (incl. lapsed, for 7 days) and `locked` invites; after the retention sweep marks an invite `expired`, send a new invite |
| `registerPushToken` | phone user | `{ token (20–4096 chars), platform: "android"\|"ios" }` | Adds the FCM token to `users/{uid}.pushTokens`, most-recent last, **capped at 10** (oldest dropped; re-registering moves a token to the end). In the same transaction the token is removed from every OTHER user's `pushTokens`, so a shared device stops receiving the previous account's pushes. Push payloads carry FCM data `{ notificationId, kind, linkType?, linkId? }` (all strings; the link fields mirror the inbox entry's `link` and are omitted when it has none). Returns `{ ok: true, tokens }` |
| `unregisterPushToken` | any signed-in user | `{ token }` | Removes the token (call on sign-out / notification opt-out). Idempotent. Returns `{ ok: true }` |

**Console (admin claims):**
- `decideCase` is extended. For an `organizer-kyc` case with outcome `approved`, the response includes `{ organizerCode, orgId, codeExpiresAt }`, returned **once**.
- `resetOperatorAuthenticator({ uid, reason })` (us-central1, **platform-owner only**, reason 10–1000 chars, audited `access.operator-mfa-reset`): removes every second factor from a console operator's account and revokes their sessions; at the next sign-in they enrol a new authenticator. Refused on yourself and on non-operators. If the only Platform Owner loses their phone: `npm run reset:operator-authenticator -- --project <id> --uid <uid> --reason "..."` with the project owner's login.
- `reissueOrganizerCode({ requestId, applicantUid, reason })` (reason ≥ 10 chars, audited) returns a new code and invalidates the old one.

## Catalog (`src/catalog`)

| Callable | Permission | Input | Output / effect |
| --- | --- | --- | --- |
| `saveExperience` | `experiences.edit` | `{ requestId, orgId, experienceId?, title, tagline, category, activity, description, highlights[], format, genderRule, ageMin, ageMax?, idRequired, rules[], bring[], safety: { level, measures[] }, cancellationPolicy: "flexible"\|"moderate"\|"strict", config?: {…category fields} , coverStyle?: { seed:int } , mediaPaths?: string[] }` | `{ experienceId, status: "draft" }`. Only `draft` and `changes-requested` experiences are editable; edits after approval create a new draft version |
| `submitExperience` | `experiences.submit` | `{ requestId, orgId, experienceId }` | `submitted` + `governanceCase` of kind `experience-approval` |
| `saveEvent` | `events.edit` (scope) | `{ requestId, orgId, eventId?, experienceId, arenaId?, venue: { name, area, city, address, lat?, lng? }, startsAt, durationMinutes, capacity: { max, min, blocked?:0 }, priceMinor, currency:"INR", primaryUid, staffUids?: string[] }` | `{ eventId, status: "draft" }`. The experience must belong to the organizer; `primaryUid` must hold active `events.operate` for this event. Drafts save in any city; a live edit (approved / published / booking-closed) that sends the event back for review is refused with the service-city `PRECONDITION` when its venue city isn't an active service city (checked before it is un-published) |
| `submitEvent` | `events.submit` (scope) | `{ requestId, orgId, eventId }` | `submitted` + `event-approval` case. The venue city must be an active service city (`appConfig/cities`, below), else `PRECONDITION` "Chozo isn't available in <city> yet. Choose one of the cities Chozo serves." |
| `publishEvent` | `events.publish` (scope) | `{ requestId, orgId, eventId }` | Allowed only when the event and experience are `approved`, the organizer is `active`, an approved commercial agreement exists, the responsibility holds, and the start is in the future. Result: `published` |
| `setEventResponsibility` | `events.edit` (scope) | `{ requestId, orgId, eventId, primaryUid, staffUids? }` | Keeps the invariant |
| `setEventPhase` | `events.operate` (scope) | `{ requestId, orgId, eventId, phase: "booking-closed"\|"live"\|"completed" }` | Moves the lifecycle forward only |
| `cancelEvent` | `events.cancel` (scope) or admin | `{ requestId, orgId, eventId, reason }` | `cancelled`; queues full refunds for every confirmed booking (commerce) and notifies attendees |
| `submitReview` | ticket holder | `{ requestId, eventId, rating: 1..5, comment? }` | Only if the caller holds a **used** ticket (checked in) for the event, the event is `completed` or has ended, and within 30 days. One review per person per event (`reviews/{eventId}__{uid}`); editing within the window replaces it. Rate limited |
| `adminCancelEvent` (admin) | admin claims | `{ requestId, eventId, reason }` | Emergency intervention: `cancelled` + full refunds (commerce trigger), audited |
| `setTripBoarding` (trips) | `tickets.scan` | `{ requestId, orgId, departureId, bookingId, boarded: boolean }` | Confirmed booking on that departure; departure not cancelled; from 24 h before the start to 30 days after the end. Sets `boardedAt` / `boardedBy` (null when unmarked); `getTripManifest` entries carry `boarded`. Audited. Returns `{ bookingId, boarded }` |
| `submitTripReview` | boarded traveller | `{ requestId, bookingId, rating: 1..5, comment? }` | Own `confirmed` trip booking with `boardedAt` set (setTripBoarding), departure ended and not cancelled, within 30 days, not an organizer team member. `reviews/{departureId}__{uid}` (`kind: "trip"`); counts in `publicOrganizers/{orgId}` and `trips/{tripId}` ratings; public copy in `publicReviews`. Same comment rules and rate limit as `submitReview`. Returns `{ reviewId, status, version }` |
| `getOrganizerHistory` | signed in | `{ orgId }` | `{ orgId, items: [{ kind: "event"\|"trip", id, experienceId, tripId, title, category, place, startsAt, endsAt, ratingCount, ratingAverage, reviews: [{ authorName, rating, comment, createdAt }] }], ratingCount, ratingAverage }`: past events that ran and past departures with travellers, newest first (max 30, 3 reviews each) |
| `moderateReview` (admin) | admin claims | `{ requestId, reviewId, status: "published"\|"hidden", reason }` | Event or trip review (`kind: "trip"`). Audited |

## Commerce (`src/commerce`)

| Callable | Caller | Input | Output / effect |
| --- | --- | --- | --- |
| `reserveSeat` | phone user, profile complete | `{ requestId, eventId, spots: 1..4, alias }` | `{ bookingId, status: "held"\|"confirmed", holdExpiresAt, amountMinor, currency }`. Checks: eligibility (age from birth date vs the experience's age rule; gender rule), organizer active, event `published`, one live booking per person per event, capacity (ADR-0002). A free event is confirmed at once and tickets are issued |
| `createPaymentOrder` | booking owner | `{ requestId, bookingId }` | `{ paymentId, provider: "razorpay", providerOrderId, keyId, amountMinor, currency }`. Idempotent per booking; refused if the hold has expired |
| `confirmPayment` | booking owner | `{ paymentId, providerPaymentId, providerSignature }` | The server verifies the signature, then runs the same settlement as the webhook. Returns `{ bookingId, status: "confirmed", ticketIds }` |
| `razorpayWebhook` (HTTP POST) | Razorpay | raw body + `X-Razorpay-Signature` | Verifies the signature over the raw body; deduplicates by `x-razorpay-event-id` |
| `cancelBooking` | booking owner | `{ requestId, bookingId }` | `{ refund: { refundId, amountMinor, status } \| null }`. Uses the policy quote; a hold is simply released |
| `quoteCancellation` | booking owner | `{ bookingId }` | `{ percent, amountMinor, reason }` |
| `requestRefund` | member with `refunds.request` (scope) | `{ requestId, orgId, bookingId, amountMinor, reason }` | `under-review` refund. Organizers never approve |
| `decideRefund` | admin | `{ requestId, refundId, decision: "approve"\|"reject", note }` | Above ₹10,000 it needs two different admins |
| `scanTicket` | member with `tickets.scan` (scope) | `{ requestId, eventId, payload }`: the rotating pass code (`PX2.…`, see "At the door"), the older fixed QR (`PX1.…`) or the booking reference printed on the pass (`PLS-XXXXXX`, any case or spacing). A reference is looked up among this event's tickets only (otherwise `invalid`) and admits the next valid spot per request (`checkInMethod: "reference"`) | `{ result: "checked-in"\|"already-used"\|"cancelled"\|"refunded"\|"expired"\|"wrong-event"\|"invalid"\|"stale-code"\|"outdated-pass", ticket?: { ticketId, alias, spotsLabel, checkedInAt } }` |
| `checkInManually` | member with `tickets.scan` (scope) | `{ requestId, eventId, ticketId, reason: 10..300 chars }` | Same result set and `ticket` shape as `scanTicket` (never `invalid`: an unknown ticket or a ticket of another event is `wrong-event`). Moves `valid → used` once, records `checkInMethod: "manual"` + `checkInReason` on the ticket, audits `ticket.checked-in-manually` with the reason. Idempotent per (caller, requestId) via `commandReceipts`; shares the scanner's rate limit with `scanTicket`. There is no undo |
| `listEventAttendees` | member with `attendees.view` (scope) | `{ orgId, eventId }` | `{ attendees: [{ bookingId, ticketId, alias, status: "valid"\|"used"\|"cancelled"\|"refunded"\|"expired", checkedInAt, spotsLabel, bookedAt }] }` for confirmed/completed/cancelled bookings. Aliases and ids only — never the customer uid, phone, age or gender. An event of another organizer is `NOT_FOUND` |
| `buildSettlement` | admin | `{ requestId, orgId, periodEnd }` | Builds a settlement from unsettled ledger entries of completed events |
| `decideSettlement` | admin | `{ requestId, settlementId, action: "approve"\|"hold"\|"mark-paid"\|"release-hold", note, payoutReference? }` | Dual control above ₹50,000 |
| `proposeCommercialAgreement` | admin | `{ requestId, orgId, commissionBps (0–5000), payoutCadence: "weekly"\|"fortnightly"\|"monthly", note }` | Creates a `pending-approval` version |
| `decideCommercialAgreement` | admin | `{ requestId, agreementId, action: "approve"\|"reject", note }` | Always dual control (proposer can't decide); approving supersedes the previous approved version |

**Scheduled jobs** (asia-south1, Asia/Kolkata; each run summarised in `jobRuns/{job}_{YYYY-MM-DD}`, see `docs/runbooks/OBSERVABILITY.md`)
- `releaseExpiredHolds` runs every 5 minutes: expires up to 500 lapsed holds, then retries up to 50 `approved` refunds whose provider call failed.
- `sendEventReminders` runs every 15 minutes. It sends a 24-hour reminder and a 2-hour reminder, deduplicated; bounded to 200 events / 2,000 reminders per run, the rest go out next run.
- `runDataRetention` runs daily at 03:17 IST (`docs/runbooks/DATA_RETENTION.md`).

**Triggers**
- `onEventCancelled` fans out refunds. Retried on failure (idempotent); events older than 24 h are dropped with an ERROR log.
- `onExperienceRevisionApproved` merges an approved revision. Retried on failure (idempotent).
- `deliverNotifications` runs on `userNotifications` create and sends a push when an FCM token exists. Otherwise the notification stays in-app. Not retried (a retry could push twice); tokens FCM reports dead are removed.

**Notifications.** Every `userNotifications` document carries `kind`, `title`, `body`, `read`, `createdAt` and a deep link `link: { type: "event"|"booking"|"ticket"|"organizer"|"application"|"experience", id }`. The recipient may flip only `read` (rules).

## Organizer status and approved terms (marketplace trust)

- **Organizer status** (`organizers/{orgId}.status`, set by admins with `setMarketplaceEntityStatus`), checked in `requirePermission` for every team action:
  - `paused`: nothing new is sold or listed. Refused (`PRECONDITION`, `details.facts.reason: "organizer-paused"`): `experiences.submit`, `events.submit`, `events.publish` (so also `addTripDeparture`), raising `setDepartureSeats`, reopening sales (`setSalesClosed` with `closed: false`), and `inviteStaff`. `reserveSeat` / `reserveTripSeats` are `SESSION_NOT_BOOKABLE`. The team still runs existing bookings: scan, check-in, boarding, manifest, attendee list, departure updates.
  - `blocked`: every team action is refused (`reason: "organizer-blocked"`), including `setPayoutAccount` and cancelling; nothing sells. Chozo cancels and refunds from the console (`adminCancelEvent`).
  - Events are no longer given `paused` / `blocked` / `active` statuses (`setMarketplaceEntityStatus` with `entityType: "event"` is `PRECONDITION`); an event left in one of those statuses can be cancelled (with refunds) by `adminCancelEvent`.
- **Bookings keep the terms they were sold with.** Trip bookings store `refundPolicy` at reservation; cancellation uses it (older bookings fall back to the trip's current policy). Event bookings already froze their cancellation rules.
- **Booked trip dates can't move.** `submitTrip` and `reviewTrip` (approval) refuse a revision that changes the start or end (by a minute or more) of a departure with seats taken (`details.departureIds`). Cancel that date (full refunds) and add a new one instead.
- **Approved limits.** `setDepartureSeats` can't go above the trip's approved `groupMax`. `addTripDeparture` requires a `priceDelta` within the range of the trip's open approved dates, the same length as one of them (±1 h), and a start at most 18 months ahead. A published event's `capacity.max` may grow to max(120%, +5) of `approvedCapacityMax` (recorded at the first live edit); beyond that it is a material change: refused once booked, otherwise back to review.
- **Listing photos.** `orgMedia` URLs must point to this project's own Storage bucket (`FIREBASE_CONFIG.storageBucket`, else `{project}.appspot.com` / `{project}.firebasestorage.app`); Storage rules make `orgMedia` files write-once (no client update or delete).
- **Staff invites** are checked against the sender at redemption: if the sender is no longer an active member who could grant that invite now, it is cancelled and redemption is `PRECONDITION` ("invite withdrawn").
- **Gender** is set once, like the date of birth (`updateMyProfile` → `NOT_PERMITTED` on a change; support corrects it).
- **Rejected organizer applicants.** A rejection stores `rejectedApplicants/{HMAC(CODE_PEPPER, phone)}` (`caseId`, `rejectedAt`, `expiresAt` = +365 days; no phone, no uid; server-only). `submitOrganizerApplication` (now bound to `CODE_PEPPER`) refuses that phone until `expiresAt`, even from a new account.
- **Payout accounts.** Every change notifies the owner ("Your payout account was changed"); replacing a `verified` account raises a `payout-account-replaced` risk alert (high). `PAYOUT_ENCRYPTION_KEY` may hold `"new,old"`: new data uses the first key, older data still opens, and the daily `rewrapPayoutSecrets` job (03:30 IST) re-encrypts it under the first (`keyId` on each `payoutSecrets` doc).

## At the door, app updates and maintenance

- **Rotating pass codes.** Every ticket has a pass key (`ticketSecrets/{id}.rotKey`, holder-readable; derived from the ticket signing key). The pass shows `PX2.<ticketId>.<step>.<mac>`: `step` = floor(unix seconds / 30), `mac` = first 16 base64url characters of HMAC-SHA256(rotKey, `"PX2|ticketId|step"`). The app makes it offline too, with the server-corrected clock. `scanTicket` takes it within ±2 steps (about a minute); a genuine older one is `stale-code` (a screenshot) and admits nobody. Older tickets get their key from the daily retention job (`passKeys` step).
- **Fixed codes.** `PX1` codes (apps before build 2) are `outdated-pass` once `appConfig/mobile.minBuild` reaches 2, except for a ticket that has no pass key yet. Booking references keep working.
- **`getDoorList`** (member with `tickets.scan` on the event; audited `ticket.door-list-downloaded`): `{ eventId, requestId? }` → `{ eventId, orgId, generatedAt, fixedCodesAccepted, tickets: [{ ticketId, reference, alias, spotsLabel, status, checkedInAt, rotKey, sig }] }` (up to 3,000 spots). The scanner app keeps it per account and checks codes against it with no signal.
- **`syncDoorCheckIns`** (same permission): `{ eventId, entries: [{ ticketId, at (ISO), requestId, method: "qr"|"reference" }] }` (1–100) → `{ results: [{ ticketId, result, checkedInAt }] }`. The first check-in of a spot wins (`checkInMethod: "offline"`/`"offline-reference"`, `checkedInAt` = the door's time, kept between a day before the start and now). A spot already used elsewhere is `already-used` with the first time, and a spot cancelled or refunded meanwhile returns that status; both are audited `ticket.offline-conflict` for follow-up. Replays (same scanner, same requestId) answer `checked-in` again.
- **Forced update and maintenance, server-side.** The app sends `_app: { build }` with every call (stripped before the handler). With `appConfig/mobile.minBuild` above the caller's build (no `_app` = build 1) every callable is `UPDATE_REQUIRED` (`failed-precondition`); with `maintenance` on it is `MAINTENANCE` (`unavailable`, message = `maintenanceMessage`). Platform operators (`roleId` claim) are exempt. Each function instance re-reads the switches at most every 30 s.
- **Trips: no booking amount set** (`deposit` 0) means pay in full; the first payment is never ₹0.
- **Share page** (`/e/{id}`): spots come from the live booking counters, so a full event says "Sold out" (and `SoldOut` in schema.org); `booking-closed` says so; "✓ Verified" shows only for a verified host that isn't paused or blocked.

## Money recovery and owner moves (operations)

- **Refund retries.** A refund whose Razorpay call fails stays `approved` and is retried at the next sweep, then after 15 min, 45 min, 2 h, 4 h, 8 h and 8 h (`nextAttemptAt`; about 23 h, 8 tries). After the 8th it becomes `needs-attention`: it leaves the sweepers' queries (newer refunds are never held up), a `refund-needs-attention` risk alert opens and `refund.needs-attention` is logged. Same for trip refunds (`tripRefunds`). A Razorpay `refund.processed` for a `needs-attention` refund still completes it; one naming a provider refund that was replaced since is ignored.
- **`recoverRefund`** (admin): `{ requestId, kind: "event"|"trip", refundId, action: "resend"|"settle", note, reference? }` → `{ refundId, kind, status }`. Only for `needs-attention` or `failed` (else `CONFLICT`). `resend`: back to `approved` with `sendRound` + 1 and sent at once; the Razorpay idempotency key becomes `<refundId>-r<sendRound>`, and a live (not failed) Razorpay refund already made for it is adopted instead. `settle`: `reference` (4–80) required; `completed` with `settledManually: { by, reference, note, at }`, the customer is told. Audited `refund.resent` / `refund.settled-manually`.
- **Chargebacks.** The webhook handles `payment.dispute.created|under_review|action_required|won|lost|closed` into `paymentDisputes/{disputeId}` (admins read): `{ kind, paymentId, providerPaymentId, orgId, bookingId, eventId|tripId+departureId, customerUid, amountMinor, reasonCode, status: open|won|lost|closed, holdsPayout, paidOutBefore, decision }`. Tickets stay valid. While `holdsPayout` (open, or lost and undecided) settlements skip the booking's earnings. Won/closed lift the hold; a status never goes back to open. Risk alerts `payment-disputed` and `payment-dispute-lost`.
- **`decideDispute`** (admin): `{ requestId, disputeId, action: "recover"|"cancel"|"absorb", note }` → `{ disputeId, action, recoveredMinor }`; lost disputes only (`PRECONDITION` otherwise, `CONFLICT` once decided). `recover` posts a refund-shaped ledger reversal `dsp_<id>` (at most what is unrefunded) and adds it to the payment's `refundedMinor` (`disputedMinor`), so the organizer's payable shrinks or the next payout claws it back. `cancel` (event bookings only) also cancels the booking (`cancelReason: "chargeback"`), its unused tickets and frees the seats. `absorb` lifts the hold; Chozo bears it.
- **Stuck payments** (`checkStuckPayments`, every 15 min): payments still `creating`/`created` 20 min to 3 days after checkout are checked against Razorpay's payments for the order; a captured one is settled as the webhook would (`payment.stuck` logged).
- **Seat drift** (`checkOccupancyDrift`, daily 04:10 IST): upcoming published events' counters vs their bookings; a mismatch logs `occupancy.drift` and opens an `occupancy-drift` risk alert. Nothing is changed.
- **Owner moves** (`ownershipTransfers/{id}`, admins read). `proposeOwnerTransfer` (admin) `{ requestId, orgId, toUid, identityCheck (10–500), note }` → `{ transferId, status: "proposed" }`; the new owner must exist with a phone and not be paused or blocked; one open move per organizer (`CONFLICT`). `approveOwnerTransfer` (a **different** admin, else `NOT_PERMITTED`) `{ requestId, transferId, note }` → `{ status: "waiting", effectiveAt }` (+48 h); both owners get a `safety` notification. `cancelOwnerTransfer` (any admin) and `objectOwnerTransfer` (the current owner, phone sign-in; `{ transferId, reason }`, opens an `owner-transfer-objected` alert) stop it. `myOwnerMoves` (phone sign-in, no input) → `{ moves: [{ transferId, orgId, orgName, effectiveAt }] }`: the caller's organizers in their objection window, for the app's Object banner (no new-owner id or support notes). The hourly `completeOwnerTransfers` job then sets `organizers/{orgId}.ownerUid`, gives the new owner the owner membership and revokes the old owner's; if the owner changed meanwhile it cancels instead. All steps audited `organizer.owner-transfer-*`.
- **Lists past fixed limits.** Follower notices, event and trip waitlist alerts and the trip balance sweep read every page (no more 5,000 / 500 / 300 cut-offs).

## Privacy and personal data

- **Events need sign-in to read**, and their team-only fields live in `eventPrivate/{eventId}` (server-written; read by admins and members with `events.view` on that event): `responsibility` (`{ primaryUid, staffUids, primaryIsOwner }`), `createdBy`, `updatedBy`, `publishedBy`, `cancelledBy`, `cancelledByRole`, `cancelReason`, `governanceCaseId`, `organizerAgreement`, plus copies of `orgId` and `status` for queries. The event document stays the source of truth for everything else. Older events are moved by the one-time clean-up below.
- **Team access.** Staff (owners included) no longer read `bookings` or `tickets` directly: the attendee list, manifests and scans go through callables. `organizers/{orgId}` (the legal record) is read only by its owner and admins.
- **Profiles.** `publicProfiles/{uid}` opens by id for signed-in users; listing is admins only. Display names that pass for Chozo (`chozo`/`pulse` anywhere, or the words support, official, admin, moderator, helpdesk, team, staff) are refused by `updateMyProfile` and the rules.
- **What the customer ticked.** `reserveSeat` and `reserveTripSeats` accept optional `acknowledgements: string[]` (events: `age`, `gender`, `id`, `rules`, `risk`, `no-cancel`; trips: `itinerary-and-policy`, `fitness`; unknown ids dropped), stored on the booking as `acknowledgements: { items, at }`. Once `appConfig/mobile.minBuild` reaches 2 (the first app build that sends them), a booking missing a required one (events: `age`, `rules`, `risk`; trips: both) is `PRECONDITION` with `details.facts.missing`.
- **Consent.** `updateMyProfile` accepts optional `consent: { terms, privacy }` (document versions); a new version is stored as `users/{uid}.consent` (`acceptedAt`) and appended to `consentHistory`.
- **Account deletion** (`deleteMyAccount`) also removes: avatar files; KYC files and `kycDocuments` of someone who never hosted; staff invites to the phone; support threads (safety and harassment reports are kept, with `uid: null, accountDeleted: true`); event and trip waitlist entries; `tripTravellers`; traveller names (become "Traveller n") and the emergency contact on past trip bookings; the public review author name; an open organizer review case (cancelled). A **former host** (approved application or owner membership) keeps KYC for 5 years: `kycRetention/{uid}.deleteAfter`, purged by the daily retention job (step `kycFormerHosts`); a legal hold always wins.
- **One-time clean-up** (retention step `privacyBackfill`, cursor in `jobState/privacyBackfill_v1`, then a no-op): moves older events' team-only fields to `eventPrivate`, re-keys public review copies still stored under the review id, and removes the replying operator's uid from older support replies.
- **On the phone.** Signing out or deleting the account clears that account's local data, and the next app start clears the offline Firestore cache.

## Platform (`src/platform`)

| Callable | Caller | Input | Output / effect |
| --- | --- | --- | --- |
| `setServiceCities` (asia-south1) | admin claims (platform-owner / super-admin), like `setAppConfig` | `{ cities: [{ name: 2..60, state: 2..60, active?: boolean (default true), lat?, lng? }] (1..200), reason: 3..200 chars }` | `{ cities: [{ key, name, state, active, lat?, lng? }] }`. Writes `appConfig/cities` = `{ cities, updatedAt, updatedBy }` (public read through the `appConfig` rule). `key` = `cityKey(name)` (old names are the same city: "Bangalore" = "Bengaluru"); two entries with one key are `INVALID_INPUT`, never merged; lat and lng come together or not at all. Audited `platform.service-cities-set` (before/after: count, active keys, inactive keys). **Enforcement:** `submitEvent`, live-edit `saveEvent` and `submitTrip` (trip `startCity`, including live-trip revisions) refuse a city that isn't active on the list. No `appConfig/cities` document → every city is allowed |
| `setLegalHold` (asia-south1) | admin claims (platform-owner / super-admin) | `{ requestId, subjectType: "user", subjectId, action: "place"\|"release", reason: 10..1000 chars, reference?: ≤200 chars }` | `{ holdId, status: "active"\|"released", version }`. Writes `legalHolds/{subjectType}_{subjectId}`; audited `legal-hold.placed` / `legal-hold.released`. Placing an active hold is `CONFLICT`; releasing a non-active one is `PRECONDITION`. While active, retention never deletes that user's KYC documents |

## Rate limits (per uid, fixed window, `rateLimits/{bucket}`; refusal is `RATE_LIMITED`)

| Endpoint(s) | Limit |
| --- | --- |
| `reserveSeat` / `createPaymentOrder` / `cancelBooking` | 20 per 10 min each |
| `confirmPayment` | 30 per 10 min |
| `scanTicket` + `checkInManually` (shared) | 120 per minute |
| `getDoorList` | 20 per 10 min |
| `syncDoorCheckIns` | 60 per 10 min |
| `quoteCancellation` | 120 per 10 min |
| `requestRefund` | 20 per hour |
| `redeemOrganizerCode`, `redeemStaffCode` | 5 per hour each (reset on success) |
| `submitOrganizerApplication` | 5 per day |
| `inviteStaff` | 30 per hour |
| `reissueStaffCode` | 30 per hour |
| `updateStaff` + `revokeStaff` (shared) | 60 per hour |
| `submitReview` | 10 per hour |
| `saveExperience` + `saveEvent` (shared) | 600 per 10 min (sized for Chozo autosave, ~700 ms after each edit) |
| `submitExperience` + `submitEvent` (shared) | 30 per hour |
| `publishEvent` + `setEventPhase` + `setEventResponsibility` (shared) | 60 per 10 min |
| `cancelEvent` | 10 per hour |
| `updateMyProfile` | 20 per hour |
| `registerPushToken` + `unregisterPushToken` (shared) | 30 per hour |

`listEventAttendees` is not rate limited: it is a read gated by `attendees.view` and bounded to one event, and the Chozo host workspace calls it once per event on every refresh (a per-uid budget locked hosts out and serialised the parallel calls on one bucket document). Admin-only callables are not rate limited (few, audited, behind verified-email claims). `razorpayWebhook` verifies the HMAC signature first (cheap, constant-time) and does no other work for an unsigned request.

---

## Read models used directly by clients (Firestore, under the rules)

| Who | Reads |
| --- | --- |
| Customer | `events` where `status == "published"` (commission terms are never on the event; they live in `eventCommercials`, readable only by admins, auditors and org-wide `earnings.view`); `experiences` where `status == "approved"`; `publicOrganizers`; `publicProfiles`; their own `bookings`, `tickets` and `ticketSecrets/{ticketId}` (QR payload, for offline display), `payments`, `refunds` and `userNotifications`; their own `reviews` (reviews carry the author uid, so others see only the rating aggregates on `experiences` and `publicOrganizers`) |
| Organizer / staff | Their org's `experiences`, `events`, `bookings`, `tickets`, `refunds`, `ledgerEntries` and `settlements`, filtered by `orgId` (and `eventId`) per permission |
