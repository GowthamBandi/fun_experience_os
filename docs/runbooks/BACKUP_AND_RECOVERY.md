# Backup and recovery

**Status:** prepared, **not active**. Nothing is backed up until the owner runs `scripts/enable-backups.sh` against a real project (see `HUMAN_FINAL_ACTIVATION_CHECKLIST.md`). `scripts/check-operations.sh <env>` (read-only) confirms what is really on, and `deploy-backend.sh` reminds you to run it after each deploy.

## What is protected, and how

| Data | Mechanism | Retention | Recovery point |
| --- | --- | --- | --- |
| Firestore (all collections) | Point-in-time recovery (PITR) | 7 days, 1-minute granularity | ≤ 1 minute |
| Firestore (all collections) | Scheduled daily backups | production 14 weeks, staging 2 weeks | ≤ 24 hours |
| Cloud Storage (KYC documents, evidence) | Object versioning + soft delete (bucket settings) | 30 days of non-current versions | last write |
| Money movement | Razorpay is the system of record; `payments`, `refunds` and `ledgerEntries` are reconciled against its reports | Razorpay retention | — |
| Login accounts (Firebase Auth) | `runAuthBackup` (weekly) writes every account to `backups/auth/<date>.jsonl.gz` in the default bucket (clients can't read `backups/`) | 90 days | ≤ 7 days |
| Secrets | Secret Manager keeps prior versions | until destroyed | pin a previous version |
| `PAYOUT_ENCRYPTION_KEY` | Secret Manager **plus an offline copy** (below): losing it makes every stored bank detail unreadable | forever | — |
| Code, rules, indexes | Git; deploys only from committed trees (`scripts/deploy-backend.sh`) | forever | any commit |

`auditEvents` and `ledgerEntries` are append-only by design (rules deny client writes; no service updates or deletes them). A restore never needs to "fix" them. Replay the gap from Razorpay instead (below).

## Activation (owner, once per environment)

```sh
gcloud auth login                         # the project owner's account
scripts/enable-backups.sh staging
scripts/enable-backups.sh production
# Storage bucket safety net:
gcloud storage buckets update gs://<bucket> --versioning --soft-delete-duration=30d
```

The script is idempotent. It enables PITR, creates exactly one daily schedule, and prints the resulting state.

## The payout encryption key (offline copy)

`provision-environment.sh` generates `PAYOUT_ENCRYPTION_KEY` once and never overwrites it. Right after, the owner:

1. Reads it once: `firebase functions:secrets:access PAYOUT_ENCRYPTION_KEY --project <env>`.
2. Stores it in the company password manager (vault "Chozo production keys", owner + one deputy) **and** on paper in a sealed envelope in the office safe. Never in git, chat or email.
3. Records the date and the key id (first 8 characters of `currentPayoutKeyId()`, shown on any payout account's `keyId`) here:

| Date | Env | Key id | Stored by |
| --- | --- | --- | --- |

When rotating (`rewrapPayoutSecrets` re-encrypts with the newest key), keep the old key's copy until the job reports zero accounts on it.

## Restore procedures

Always restore **into a new database first**. Inspect the result, then decide. Never overwrite production in place.

### A. Accidental writes or deletes in the last 7 days (PITR)

```sh
# 1. Freeze writes to the affected area if the cause is still active
#    (pause the organizer / admin-cancel the event from the console, or disable a callable).
# 2. Export the database as it was a minute before the incident (PITR export),
#    then import it into a new, empty database:
gcloud firestore export gs://<backup-bucket>/pitr-<yyyymmdd-hhmm> --project <project> \
  --database='(default)' --snapshot-time='<RFC3339, whole minute>'
gcloud firestore databases create --project <project> --database='restore-<yyyymmdd-hhmm>' --location=<firestore location>
gcloud firestore import gs://<backup-bucket>/pitr-<yyyymmdd-hhmm> --project <project> \
  --database='restore-<yyyymmdd-hhmm>'
# 3. Compare the affected documents and copy back only what was damaged
#    (small admin-SDK script, reviewed by a second engineer). Write an auditEvent
#    for each restored document with action "data.restored" and the incident id.
```

### B. Older damage or full loss (daily backup)

```sh
gcloud firestore backups list --project <project> --location=<firestore location>
gcloud firestore databases restore --project <project> \
  --source-backup=projects/<project>/locations/<loc>/backups/<backup-id> \
  --destination-database='restore-<yyyymmdd>'
```

Then either copy the needed documents back as in A, or, for total loss, re-point the functions at the restored database. That means a code change to `db()` naming the database id, deployed through the normal path.

### C. Money reconciliation after any restore

1. List Razorpay payments and refunds since the restore point (dashboard export or API).
2. For every captured payment with no `payments` doc in `captured` state, re-deliver the Razorpay webhook from the dashboard. `razorpayWebhook` is idempotent per event id, so re-delivery is safe.
3. Run the ledger balance check: every `txnId` must be balanced, and the per-org `organizer_payable` sum must equal the open settlements plus unsettled entries. Any difference becomes a `riskAlert` for an admin decision. Never edit ledger history; post a correcting entry through an admin decision.

### D. Login accounts (Firebase Auth)

1. Download the latest `gs://<bucket>/backups/auth/<date>.jsonl.gz` (owner account).
2. Convert to the `firebase auth:import` JSON format (uid, phoneNumber, email, emailVerified, disabled, customClaims as a JSON string) and import into the project: existing uids are kept, missing ones come back with their original uid, so every Firestore record still matches.
3. Operators set a new password (passwords aren't exported) and re-enrol their authenticator app. Phone users just sign in again.

## Drills

- **Quarterly:** restore the latest production backup into a scratch database (procedure B), run read checks against it, then delete it. Also import last week's login backup into the staging project (procedure D). Record each drill below; `check-operations.sh` fails when the last one is over 100 days old.

| Date | Env | What was restored | Result | By |
| --- | --- | --- | --- | --- |
- **After every restore:** hold a postmortem within 48 hours, per the incident process in `ENVIRONMENTS_AND_DEPLOYMENT.md` §9.

## Assumptions

- Firestore lives in one region (`asia-south1` recommended, chosen when the owner creates the database; it can't be changed later). There is no multi-region failover. A regional outage means waiting for Google's recovery, which is acceptable for v1.
- Cloud Functions are stateless and redeployable from git in minutes.
