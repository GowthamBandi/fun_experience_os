#!/usr/bin/env bash
# Creates (or updates) the log-based metrics described in
# docs/runbooks/OBSERVABILITY.md. Idempotent: re-running updates filters.
#
#   usage: firebase/scripts/create-log-metrics.sh <gcp-project-id> [log-retention-days]
#
# Also sets how long logs are kept (the _Default bucket; default 365 days,
# was Google's 30) so an incident can be investigated months later.
#
# Needs gcloud authenticated as someone with roles/logging.configWriter.
# Alert policies on these metrics are created afterwards (see the runbook);
# this script only defines the metrics.
set -euo pipefail

PROJECT="${1:?usage: $0 <gcp-project-id> [log-retention-days]}"
RETENTION_DAYS="${2:-365}"
case "$PROJECT" in demo-*) echo "refusing demo project $PROJECT" >&2; exit 1 ;; esac

BASE='resource.type="cloud_function"'
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# metric <name> <description> <filter> [label=jsonPath ...]   (Cloud Functions logs)
metric() { local n="$1" d="$2" f="$3"; shift 3; metric_on "$BASE AND $f" "$n" "$d" "$@"; }

# metric_on <full filter> <name> <description> [label=jsonPath ...]
metric_on() {
  local full="$1" name="$2" desc="$3"; shift 3
  local file="$TMP/$name.yaml"
  {
    echo "name: $name"
    echo "description: \"$desc\""
    echo "filter: '$full'"
    echo "metricDescriptor:"
    echo "  metricKind: DELTA"
    echo "  valueType: INT64"
    if [ "$#" -gt 0 ]; then
      echo "  labels:"
      for kv in "$@"; do echo "  - key: ${kv%%=*}"; echo "    valueType: STRING"; done
      echo "labelExtractors:"
      for kv in "$@"; do echo "  ${kv%%=*}: EXTRACT(${kv#*=})"; done
    fi
  } >"$file"
  if gcloud logging metrics describe "$name" --project="$PROJECT" >/dev/null 2>&1; then
    gcloud logging metrics update "$name" --project="$PROJECT" --config-from-file="$file" >/dev/null
    echo "updated  $name"
  else
    gcloud logging metrics create "$name" --project="$PROJECT" --config-from-file="$file" >/dev/null
    echo "created  $name"
  fi
}

metric job_failures "Background job step failed or a retried trigger gave up" \
  'jsonPayload.event="job.failed"' job=jsonPayload.job
metric job_completed "Background job finished cleanly (for absence alerts)" \
  'jsonPayload.event="job.completed"' job=jsonPayload.job
metric callable_internal_errors "Unexpected (non-domain) callable errors" \
  'jsonPayload.event="callable.internal-error"' fn=jsonPayload.fn
metric security_permission_denied "NOT_PERMITTED refusals" \
  'jsonPayload.event="security.permission-denied"' fn=jsonPayload.fn
metric security_rate_limited "RATE_LIMITED refusals" \
  'jsonPayload.event="security.rate-limited"' fn=jsonPayload.fn
metric security_code_failed "Failed organizer/staff code redemptions" \
  'jsonPayload.event="security.code-failed"' purpose=jsonPayload.purpose reason=jsonPayload.reason
metric security_webhook_signature_rejected "Razorpay webhook with a bad signature" \
  'jsonPayload.event="security.webhook-signature-rejected"'
metric security_payment_signature_rejected "confirmPayment with a bad checkout signature" \
  'jsonPayload.event="security.payment-signature-rejected"'
metric webhook_handler_failed "Signed webhook whose handler failed (Razorpay will retry)" \
  'jsonPayload.event="webhook.handler-failed"'
metric refund_provider_errors "Refund could not be sent to the provider" \
  'jsonPayload.event="refund.provider-error"'
metric refund_stuck "Approved refund that cannot be executed (no provider payment)" \
  'jsonPayload.event="refund.stuck"'
metric booking_capacity_exhausted "SOLD_OUT / VENUE_FULL refusals (oversell attempts)" \
  'jsonPayload.event="booking.capacity-exhausted"' fn=jsonPayload.fn
metric push_send_failed "FCM push failures" \
  'jsonPayload.event="push.send-failed"'

metric payment_captured "Razorpay payment captured (webhook)" \
  'jsonPayload.event="payment.captured"' method=jsonPayload.method
metric payment_failed "Razorpay payment failed (webhook)" \
  'jsonPayload.event="payment.failed"' method=jsonPayload.method
metric privileged_actions "Admin console actions (any platform operator audit event)" \
  'jsonPayload.event="audit.privileged"' action=jsonPayload.action
metric refund_needs_attention "Refund gave up after its retries; an admin must re-send or settle it" \
  'jsonPayload.event="refund.needs-attention"'
metric payment_disputed "Customer disputed a payment with their bank (chargeback)" \
  'jsonPayload.event="payment.disputed"'
metric payment_stuck "Customer paid but the booking is still not confirmed" \
  'jsonPayload.event="payment.stuck"'
metric occupancy_drift "Seat counters disagree with the bookings" \
  'jsonPayload.event="occupancy.drift"'
# Phone sign-in SMS sent by Firebase Auth. Needs Data Access audit logs for
# identitytoolkit.googleapis.com (DATA_WRITE) switched on; check-operations.sh checks it.
metric_on 'protoPayload.serviceName="identitytoolkit.googleapis.com" AND protoPayload.methodName:"SendVerificationCode"' \
  sms_sent "Phone sign-in SMS sent (Firebase Auth)"

echo "Keeping logs $RETENTION_DAYS days…"
gcloud logging buckets update _Default --location=global --retention-days="$RETENTION_DAYS" --project="$PROJECT" >/dev/null
echo "done. Now create the alert policies: firebase/scripts/create-alert-policies.sh $PROJECT <channel-id>"
