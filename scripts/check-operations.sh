#!/usr/bin/env bash
# Read-only: confirms that an environment's safety nets are actually on.
# Changes nothing. Exit code 1 if anything is missing, so it can gate a deploy.
#
#   scripts/check-operations.sh staging
#   scripts/check-operations.sh production
#
# Checks: Firestore point-in-time recovery and a backup schedule (and that a
# backup exists from the last 2 days); the log-based metrics and alert
# policies (with a notification channel); log retention; Data Access audit
# logs for Firebase Auth (needed for the SMS-volume alert); every required
# secret; a recent login-accounts backup; the last restore drill on record.
# Needs gcloud and firebase logins with read access to the project.
set -uo pipefail

ENV_NAME="${1:-}"
case "$ENV_NAME" in staging|production) ;; *) echo "usage: $0 staging|production" >&2; exit 2 ;; esac
cd "$(dirname "$0")/.."
PROJECT_ID="$(node -e 'const p=JSON.parse(require("fs").readFileSync(".firebaserc","utf8")).projects||{};process.stdout.write(p[process.argv[1]]||"")' "$ENV_NAME")"
[[ -n "$PROJECT_ID" ]] || { echo "ABORT: no \"$ENV_NAME\" alias in .firebaserc" >&2; exit 1; }

FAIL=0
ok()   { echo "  ok    $*"; }
bad()  { echo "  MISSING $*"; FAIL=1; }

echo "== $ENV_NAME ($PROJECT_ID)"

echo "-- Firestore backups"
pitr="$(gcloud firestore databases describe --project "$PROJECT_ID" --database='(default)' --format='value(pointInTimeRecoveryEnablement)' 2>/dev/null)"
[[ "$pitr" == "POINT_IN_TIME_RECOVERY_ENABLED" ]] && ok "point-in-time recovery" || bad "point-in-time recovery (run scripts/enable-backups.sh $ENV_NAME)"
if gcloud firestore backups schedules list --project "$PROJECT_ID" --database='(default)' --format='value(name)' 2>/dev/null | grep -q .; then
  ok "daily backup schedule"
else
  bad "backup schedule (run scripts/enable-backups.sh $ENV_NAME)"
fi
recent="$(gcloud firestore backups list --project "$PROJECT_ID" --format='value(snapshotTime)' 2>/dev/null | sort | tail -1)"
if [[ -n "$recent" ]] && node -e 'process.exit(Date.now()-Date.parse(process.argv[1]) < 2*86400e3 ? 0 : 1)' "$recent"; then
  ok "latest backup $recent"
else
  bad "a backup from the last 2 days (latest: ${recent:-none})"
fi

echo "-- Login accounts backup (runAuthBackup, weekly)"
BUCKET="$(gcloud storage buckets list --project "$PROJECT_ID" --format='value(name)' 2>/dev/null | grep -E "^${PROJECT_ID}\.(firebasestorage\.app|appspot\.com)$" | head -1)"
latest_auth="$( [[ -n "$BUCKET" ]] && gcloud storage ls "gs://$BUCKET/backups/auth/" 2>/dev/null | sort | tail -1)"
day="$(sed -nE 's#.*/([0-9]{4}-[0-9]{2}-[0-9]{2})\.jsonl\.gz$#\1#p' <<<"$latest_auth")"
if [[ -n "$day" ]] && node -e 'process.exit(Date.now()-Date.parse(process.argv[1]+"T00:00:00Z") < 8*86400e3 ? 0 : 1)' "$day"; then
  ok "login accounts backup $day"
else
  bad "a login accounts backup from the last 8 days (latest: ${day:-none})"
fi

echo "-- Logs and alerts"
days="$(gcloud logging buckets describe _Default --location=global --project "$PROJECT_ID" --format='value(retentionDays)' 2>/dev/null)"
[[ -n "$days" && "$days" -ge 90 ]] && ok "logs kept $days days" || bad "log retention ≥ 90 days (now: ${days:-unknown}; firebase/scripts/create-log-metrics.sh)"
metrics="$(gcloud logging metrics list --project "$PROJECT_ID" --format='value(name)' 2>/dev/null)"
for m in job_failures job_completed callable_internal_errors payment_failed payment_captured privileged_actions refund_needs_attention payment_disputed payment_stuck occupancy_drift sms_sent; do
  grep -qx "$m" <<<"$metrics" && ok "metric $m" || bad "metric $m (firebase/scripts/create-log-metrics.sh $PROJECT_ID)"
done
policies="$( (gcloud monitoring policies list --project "$PROJECT_ID" --format='value(displayName,notificationChannels.len())' 2>/dev/null || gcloud alpha monitoring policies list --project "$PROJECT_ID" --format='value(displayName,notificationChannels.len())' 2>/dev/null) | grep 'Experience OS' )"
count="$(grep -c . <<<"$policies")"
[[ "$count" -ge 34 ]] && ok "$count alert policies" || bad "alert policies: $count of 34 (firebase/scripts/create-alert-policies.sh $PROJECT_ID <channel>)"
silent="$(awk -F'\t' '$2=="" || $2=="0" {print $1}' <<<"$policies")"
[[ -z "$silent" ]] && ok "every alert has a notification channel" || bad "alerts with nobody notified: $(tr '\n' ';' <<<"$silent")"
if gcloud projects get-iam-policy "$PROJECT_ID" --format=json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=(JSON.parse(s).auditConfigs||[]).find(c=>c.service==="identitytoolkit.googleapis.com"||c.service==="allServices");process.exit(a&&(a.auditLogConfigs||[]).some(l=>l.logType==="DATA_WRITE")?0:1)})'; then
  ok "Firebase Auth data-write audit logs (SMS volume)"
else
  bad "Data Access audit logs (DATA_WRITE) for identitytoolkit.googleapis.com: IAM & Admin → Audit Logs"
fi

echo "-- Secrets"
for s in CODE_PEPPER TICKET_SIGNING_KEY PAYOUT_ENCRYPTION_KEY RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET RAZORPAY_WEBHOOK_SECRET; do
  firebase functions:secrets:get "$s" --project "$ENV_NAME" >/dev/null 2>&1 && ok "secret $s" || bad "secret $s"
done
echo "   (PAYOUT_ENCRYPTION_KEY must also have an offline copy: docs/runbooks/BACKUP_AND_RECOVERY.md)"

echo "-- Restore drill"
last="$(awk '/What was restored/{t=1;next} t' docs/runbooks/BACKUP_AND_RECOVERY.md 2>/dev/null | grep -E "^\| *[0-9]{4}-[0-9]{2}-[0-9]{2} *\| *$ENV_NAME *\|" | tail -1 | awk -F'|' '{gsub(/ /,"",$2); print $2}')"
if [[ -n "$last" ]] && node -e 'process.exit(Date.now()-Date.parse(process.argv[1]) < 100*86400e3 ? 0 : 1)' "$last"; then
  ok "restore drill on $last"
else
  bad "a restore drill in the last 100 days on record (docs/runbooks/BACKUP_AND_RECOVERY.md; last: ${last:-never})"
fi

if (( FAIL )); then echo "== NOT READY: fix the MISSING lines above."; exit 1; fi
echo "== all safety nets on."
