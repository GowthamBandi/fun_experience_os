# Chozo backend + super admin console — handoff (read this first)

Last updated 18 Nov 2026. The Flutter app lives in
[GowthamBandi/exprerience_os](https://github.com/GowthamBandi/exprerience_os) — read its `HANDOFF.md`
first (product overview, how to run the app, legal pages). Work on `main` in both repos.

## Renamed: PULSE → Chozo (30 Nov 2026, branch `claude/rename-chozo`)

User-facing text, push titles, error hints, console title, logo (the "C" mark) and the policy
list say Chozo. The Organizer Event Agreement is now `ORG-EVENT-1.1` (the brand is in its text):
deploy these functions together with the matching app build. Code names (`components/pulse`,
`ease-pulse`, `PULSE_ENV`, `@pulse.test` seed logins, `from: "pulse"` in stored support messages)
stay on purpose. Details in the app repo's `HANDOFF.md`.

## Launch fixes (1 Dec 2026, branch `claude/launch-fixes`, on top of `claude/rename-chozo`)

- `resetOperatorAuthenticator` (us-central1, Platform Owner only, audited `access.operator-mfa-reset`)
  + console Operators drawer "Reset authenticator"; out-of-band: `npm run reset:operator-authenticator`.
- **Booking references are `CHZ-XXXXXX` / trips `CHZ-TR-XXXX`** (were `PLS-`). The door scan and console search still accept old `PLS-` codes; a bare 6-character code tries `CHZ-` then `PLS-`. Payout bank-file references are `CHOZO-…`.
- `exportMyData` (asia-south1, phone user): "Download my data" JSON, own records only, no ticket codes
  or hashes (`identity/dataExport.ts`).
- `npm audit --omit=dev --audit-level=high` is clean in functions and console (console overrides
  `@grpc/grpc-js` to ^1.14.7).
- Console uses the new Chozo logo (`apps/operations-web/public/brand/chozo-mark.png`, `app/icon.png`).
Deploy: functions `resetOperatorAuthenticator`, `exportMyData` with the app build that calls them.

## Operations (17 Dec 2026, branch `claude/operations`, stacked on `claude/door-reliability`)

Money that goes wrong after the fact now has a way out. Refunds retry with growing gaps for about a day (8 tries), then wait for an admin ("Refunds that need you" on the Refunds page: re-send, or record as paid another way). Chargebacks keep the tickets, hold that booking's payout and open a case; a lost one is recovered from the organizer, cancelled too, or absorbed by Chozo. A 15-minute check settles payments whose webhook never came; a daily check reports seat counters that drifted. Follower and waitlist notices and the trip balance sweep no longer stop at 5,000 / 500 / 300. An organizer can be moved to a new owner (lost phone, sale): one admin proposes with how identity was checked, a different admin approves, the old owner has 48 hours to object (Team tab of the organizer). Details: `docs/API_CONTRACT.md` → "Money recovery and owner moves".

Safety nets: a weekly login-accounts backup (`runAuthBackup` → `backups/auth/`), 34 alert policies (new: every scheduled job's absence, payment failure rate, admin-action bursts, SMS volume, rules denials, stuck refunds, chargebacks, stuck payments, seat drift), logs kept 365 days, and `scripts/check-operations.sh <env>` (read-only) to confirm backups, alerts, retention and secrets are really on. `deploy-backend.sh` now refuses an unpushed commit or one without green CI, production only from `main`, and has `--only` for partial staging deploys. `PAYOUT_ENCRYPTION_KEY` is created by provisioning and needs an offline copy (`docs/runbooks/BACKUP_AND_RECOVERY.md`). npm advisories left: `docs/runbooks/DEPENDENCY_ADVISORIES.md`.

Deploy (when approved): all functions (new callables `recoverRefund`, `decideDispute`, owner-move ×4; new schedules `checkStuckPayments`, `checkOccupancyDrift`, `completeOwnerTransfers`, `runAuthBackup`), `firestore.rules` and indexes (payments / tripPayments status+createdAt, paymentDisputes), then rerun `create-log-metrics.sh` and `create-alert-policies.sh`, switch on Data Access audit logs (DATA_WRITE) for Identity Toolkit, add the dispute events to the Razorpay webhook, and run `check-operations.sh`.

## Marketplace trust (16 Dec 2026, branch `claude/marketplace-trust`)

Organizer status now matters everywhere: **paused** = runs existing bookings, sells and lists nothing new; **blocked** = no team action, Chozo cancels and refunds from the console. Bookings keep the refund terms they were sold with; booked trip dates can't move; seats, new dates' prices and event capacity stay within what was approved (bigger changes go to review). Listing photos must be in our own bucket and are write-once. Staff invites die with their sender's access. Gender is set once. Rejected organizer applicants are remembered for 12 months by a peppered phone hash. Payout account changes notify the owner and flag the verifier; the payout key can be rotated. Details: `docs/API_CONTRACT.md` → "Organizer status and approved terms".

Deploy (when approved): all functions (permissions changed), `storage.rules`, plus the new scheduled `rewrapPayoutSecrets`; `submitOrganizerApplication` now binds `CODE_PEPPER`.
App follow-ups: the privacy policy needs a line on keeping a one-way hash of a rejected applicant's phone for 12 months; consider asking for a recent sign-in before changing the payout account.

## Door and checkout reliability (16 Dec 2026, branch `claude/door-reliability`, stacked on `claude/privacy-data`)

Passes show a code that changes every 30 seconds (screenshots go stale) and work with no signal; scanners download the event's door list and keep checking people in offline, syncing when the signal is back (first check-in wins, clashes are audited). The minimum build and maintenance switch are now enforced by every callable, not only by the app. Trips with no booking amount are paid in full. The share page shows "Sold out" and "Verified" truthfully. Details: `docs/API_CONTRACT.md` → "At the door, app updates and maintenance".

Deploy (when approved): all functions (the retention job now needs `TICKET_SIGNING_KEY`), hosting from the app repo (new `apple-app-site-association` header; run `scripts/app-links.mjs hosting` first), with the app build `+2`. Before raising `minBuild` to 2, check `jobState/passKeyBackfill_v1.done` is true (older tickets need their pass key, or their holders keep showing fixed codes). The new door callables need no index.

## Privacy and personal data (16 Dec 2026, branch `claude/privacy-data`, stacked on `claude/marketplace-trust`)

Events need sign-in, and who runs, created or cancelled an event (and why) moved to the team-only `eventPrivate` record. Staff no longer read bookings or tickets directly, and only the owner reads the organizer's legal record. Profiles can't be listed; names that pass for Chozo are refused. Bookings record what the customer ticked (required once the minimum build is raised to 2); the accepted Terms and Privacy Policy versions are stored. Account deletion clears much more (KYC of former hosts kept 5 years, then purged); if Storage is unavailable the account is still deleted and its identity files are queued for a retry by the retention job. A one-time clean-up moves older records. Details: `docs/API_CONTRACT.md` → "Privacy and personal data".

Deploy (when approved): `firestore.rules`, `firestore.indexes.json` (new `eventPrivate` index; build it before the functions), all functions, the console, and the app build that reads `eventPrivate` and sends the ticks, together: the current app reads the responsible person from the event and would lose it. Then raise `minBuild` to 2 only once that build (`+2`) is out.
App / legal follow-ups: the privacy policy needs lines on keeping former hosts' identity documents 5 years after they stop hosting, and a one-way hash of a rejected applicant's phone for 12 months.

## Where work stopped (27 Nov 2026)

Read the app repo's `HANDOFF.md` section "Where work stopped" (the open task list and the
paused live staging test live there; the app repo is private, this one is public).
`deleteMyAccount` fix (`getAuth(app())`) deployed to staging on 27 Nov from `main` a9e3294.
Never commit the local dev tweak in `apps/operations-web/lib/firebase/app-check.ts`.

**Console operators need an authenticator app (TOTP second factor).** Server (`requireActor`),
Firestore and Storage rules refuse an operator session without it. Switch on TOTP multi-factor for
the project (Identity Platform) and ship the console before deploying those rules/functions.
Locally, the seeded `@pulse.test` logins are exempt (demo- emulator only; the Auth emulator has no TOTP).

**Customer charges and payouts (29–30 Nov, not deployed).**
- `commerce/charges.ts`: what customers pay on top of the ticket, per kind (events / trips): platform
  default (+ GST rate `${kind}GstBps`, 0 = off), category overrides for events (`cat_{category}`),
  organizer overrides (`org_{orgId}`); precedence organizer > category > platform. Percent charges may
  have a floor/cap. Every change is a proposal (`customerChargeChanges`, `proposeCustomerCharges`)
  that a DIFFERENT admin approves (`decideCustomerCharges`); a future `effectiveFrom` waits as
  "scheduled" until the hourly `applyScheduledCharges`. `setFeeWaiver` makes one event / trip fee-free.
  Charges freeze on each booking, post to the `platform_charges` ledger account (never the organizer),
  commission comes from the ticket part only; GST is one line per charge with its refundability.
- `commerce/settlements.ts`: deductions (−) / credits (+) via `adjustSettlement` (add, remove, confirm:
  lines above ₹10,000 need a second admin before approval); settlements at ₹0 or less can be
  `carry-forward`ed and the next build takes the balance over automatically; payout taxes
  (`settlementConfig/taxes`, `setPayoutTaxes`, Platform Owner, 0 = off until the CA confirms) are added
  as GST TCS / income-tax TDS lines on every new settlement. Organizers get a notification
  (`payout`) for every decision and adjustment.
- `commerce/settlementCycle.ts`: `runSettlementCycle` (daily 06:00 IST) builds each organizer's
  settlement on its cadence (weekly Monday / fortnightly 1st+16th / monthly 1st);
  `buildPayoutFile` (Platform Owner, audited) gives a bank bulk-transfer CSV for approved payouts.
- `trips/bookings.ts` `decideTripRefund`: approve (two admins above ₹10,000) or reject a duplicate
  trip payment's refund. Support requests may link a `settlement`.
- Console: Money → Charges (approvals, history, GST, caps, categories, fee-free list, payout taxes),
  Settlements (Adjustments with confirm, Carry forward, Carried tab, Export CSV, Bank transfer file,
  Print statement), Refunds (trip payments taken twice), Revenue (Customer charges tile).

Deploy together, in this order: `firestore:indexes` (customerChargeChanges status+effectiveFrom,
settlements orgId+status) → functions (`proposeCustomerCharges`, `decideCustomerCharges`, `setFeeWaiver`,
`applyScheduledCharges`, `adjustSettlement`, `setPayoutTaxes`, `buildPayoutFile`, `runSettlementCycle`,
`decideTripRefund`, plus the payment / refund / trip functions once Razorpay keys exist) →
`firestore:rules` (customerCharges, customerChargeChanges, settlementConfig) → console → app.
Emulator tip: never run two emulator suites for this project at once (the CLI crashes with
"An unexpected error has occurred"); tests use `--config firebase.verify.json`.

**Deployed to staging 29 Nov (from 4db7f6c / app 69b9287):** TOTP two-factor allowed on staging
Auth (Identity Platform, TOTP provider ENABLED; SMS MFA stays off) → firestore:indexes → 105 functions
(everything that was on staging + proposeCustomerCharges, decideCustomerCharges, setFeeWaiver,
applyScheduledCharges, adjustSettlement, setPayoutTaxes, buildPayoutFile, runSettlementCycle) →
firestore:rules + storage rules → hosting (legal pages). This also put the A1 admin two-factor and the
P0 payment fixes live on staging. Still NOT deployed: the Razorpay-bound functions and decideTripRefund
(need RAZORPAY_* secrets). The Platform Owner must set up an authenticator app at the next console
sign-in (the console shows a one-time setup screen). Charges, GST and payout taxes are empty/off on
staging until an admin sets them.

## What's here

| Path | What |
| --- | --- |
| `firebase/functions/` | Cloud Functions (TypeScript, Node 22). Callables in `asia-south1`; governance + `checkHealth` in `us-central1`. |
| `firebase/firestore/` | `firestore.rules`, `firestore.indexes.json`, rules tests. |
| `firebase/storage/` | Storage rules. |
| `firebase/scripts/` | `seed-emulator.ts` (full local data set), `check-indexes.mjs` (every query must be declared + indexed), `qa-emulator.mjs` helpers. |
| `apps/operations-web/` | Super admin console (Next.js 15, React, Tailwind). |
| `HUMAN_FINAL_ACTIVATION_CHECKLIST.md` | Owner's account/billing/legal steps per environment. |

Ignore the Flutter scaffold at this repo's root (`lib/ android/ ios/ …`): unused leftover.

## Run locally

```bash
cd firebase/functions && npm ci && npm run build && cd ../..
npx firebase emulators:start --project demo-experience-os --only auth,firestore,functions,storage
# another terminal:
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199 npm run seed:emulator
# console (http://localhost:5290): copy the emulator env file once, then run
cd apps/operations-web && npm ci && cp .env.example .env.local && npx next dev -p 5290
```
Console logins (local emulator only): `admin@pulse.test` / `PulseAdmin#2026`, `ops@pulse.test` / `PulseOps#2026`.

## Tests

```bash
# backend (needs auth + functions emulators for the health/fuzz tests)
npx firebase emulators:exec --project demo-experience-os --only firestore,auth,functions "cd firebase/functions && npx jest"
# rules (needs storage emulator too)
npx firebase emulators:exec --project demo-experience-os --only firestore,storage "cd firebase/firestore && npx jest --runInBand"
# console
cd apps/operations-web && npx tsc --noEmit -p . && npx vitest run
# index inventory
node firebase/scripts/check-indexes.mjs
```
Current (24 Nov): backend 520/520 (`I1 occupancy` is a known random-sequence flake), rules 80/80, console 441/441.
If the default emulator ports are busy, run tests with a spare config (e.g. Firestore on 8181) via
`--config`.

## Staging

Project `experience-os-staging` (owner account frameingos@gmail.com). Deployed: all non-payment
functions, rules, indexes, storage rules. Not deployed: the 14 Razorpay-bound functions
(`createPaymentOrder`, `confirmPayment`, `razorpayWebhook`, `cancelBooking`, `decideRefund`, trip
payment functions, `releaseExpiredHolds`, `sweepTripBalances`, …) — they need `RAZORPAY_*` secrets.
Console is **not hosted** yet (needs Firebase App Hosting + GitHub connection + reCAPTCHA Enterprise
key: owner step).

Deploy rules of thumb:
- Always deploy through `scripts/deploy-backend.sh` (clean tree, pushed commit, CI green on that commit, secrets present; production only from `main`). Never call `firebase deploy` directly. While staging has no Razorpay secrets, deploy part of it with
  `scripts/deploy-backend.sh staging --only functions:<name>,firestore:rules,firestore:indexes` (same checks).
- A failing test is fixed or the CI run is re-run; there is no accepted-flaky exception.
- After a deploy, `scripts/check-operations.sh <env>` confirms backups, alerts and secrets are really on.
- Functions with a retry policy (Firestore triggers) need `--force` the first time (Firebase asks you
  to acknowledge retries). With `--only`, `--force` touches only the listed functions.
- Secret `PAYOUT_ENCRYPTION_KEY` (staging) encrypts organizer bank/UPI details: **never rotate it
  without re-encrypting `payoutSecrets`**.
- Never run the rules test suite against the emulators you're using for app QA (it wipes them).

## Key features to know (all built and on staging)

- Organizer Event Agreement required on `submitExperience` / `submitEvent` / `submitTrip`
  (`catalog/agreement.ts`, version `ORG-EVENT-1.0`; keep in step with the app).
- Support: `support/requests.ts` (auto 48-hour acknowledgement, `resolveBy` = 30 days, console
  flags overdue); blocks `support/blocks.ts` (`userBlocks/{uid}`).
- Event day `catalog/eventDay.ts` (+ `messageEventAttendees`, 5/day); follows `catalog/follows.ts`
  (+ trigger notifying followers on publish); public reviews `publicReviews/` projection.
- Payout accounts (encrypted) + KYC documents: `commerce/payoutAccounts.ts`, `identity/kycDocuments.ts`.
- App switches `platform/appConfig.ts` (min build, maintenance) and broadcasts
  `platform/broadcast.ts` (FCM topics `all` / `city_<key>`, 3/day) — both on the console System page.
- Service cities `platform/serviceCities.ts` (`appConfig/cities`, `setServiceCities`, console System
  page "Service cities" card): the app's city pickers list only active cities; `submitEvent`,
  live-edit `saveEvent` and `submitTrip` refuse other cities. No document → every city allowed.
- Notification center + account controls (24 Nov, spec `docs/NOTIFICATION_CENTER_CONTRACT.md`):
  announcements `platform/announcements.ts`, audiences `platform/audience.ts`, sends + templates
  `platform/adminNotifications.ts`, pause/block `platform/accountControls.ts` (enforcement in
  `platform/accountStatus.ts`, the `callable()` wrapper and `requireCustomerAction()`), jobs
  `platform/notificationJobs.ts` (`runNotificationJobs` 5 min, `expireAccountStatuses` daily).
  Console: Notifications area (`/notifications/*`), Account card on Customer 360, organizer status
  message in the pause/block sheet. Not deployed.
- Console pages: Command Center, Live, Approvals, Trips, Categories (cover images), Organizers
  (360 with money, team, trust stats), Experiences & Events (360 with Safety & messages tab),
  Customers, Risk, Support, Reviews, Revenue, Refunds, Settlements, Commercials, Audit, Policies,
  Legal holds, System health, Operator access.

## Open work

See `exprerience_os/docs/LAUNCH_GAP_REPORT.md`. Waiting on the owner: Razorpay, production project,
console hosting, a CA's answer on GST TCS / TDS (then build payout deductions, invoices, statements),
a lawyer's review of terms and the organizer agreement.
