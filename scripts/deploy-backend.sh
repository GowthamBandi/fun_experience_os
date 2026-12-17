#!/usr/bin/env bash
# Deploys rules, indexes, storage rules and functions to ONE named environment.
#
#   scripts/deploy-backend.sh staging
#   scripts/deploy-backend.sh production
#   scripts/deploy-backend.sh staging --only functions:foo,firestore:rules
#     (staging only: a partial deploy, e.g. while Razorpay secrets are not
#     set there. Every check below still applies; Firebase itself refuses a
#     listed function whose secret is missing.)
#
# Refuses to run unless:
#   - the alias exists in .firebaserc and passes the release guardrails
#     (staging and production are distinct, non-demo, correctly named);
#   - the working tree is clean (what is deployed is what is committed);
#   - the commit is pushed, and production deploys only from main;
#   - CI passed on this exact commit (GitHub Actions "ci" workflow, via gh);
#   - every required secret exists in that project's Secret Manager;
#   - for production, the operator types the project id back.
# It never creates projects, secrets or keys; those are owner actions.
set -euo pipefail

ENV_NAME="${1:-}"
case "$ENV_NAME" in
  staging|production) ;;
  *) echo "usage: $0 staging|production [--only <targets>]" >&2; exit 2 ;;
esac
ONLY=""
if [[ "${2:-}" == "--only" ]]; then
  ONLY="${3:?--only needs a target list}"
  [[ "$ENV_NAME" == "staging" ]] || { echo "ABORT: partial deploys are for staging only; production always deploys everything." >&2; exit 1; }
fi

cd "$(dirname "$0")/.."

node scripts/check-release-guardrails.mjs
npm run -s check:indexes

PROJECT_ID="$(node -e 'const p=JSON.parse(require("fs").readFileSync(".firebaserc","utf8")).projects||{};process.stdout.write(p[process.argv[1]]||"")' "$ENV_NAME")"
if [[ -z "$PROJECT_ID" ]]; then
  echo "ABORT: .firebaserc has no \"$ENV_NAME\" alias. Add it with: firebase use --add (see docs/runbooks/ENVIRONMENTS_AND_DEPLOYMENT.md)" >&2
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "ABORT: working tree has uncommitted changes; deploy only committed code." >&2
  exit 1
fi

SHA="$(git rev-parse HEAD)"
git fetch --quiet origin
if [[ -z "$(git branch -r --contains "$SHA" 2>/dev/null)" ]]; then
  echo "ABORT: commit ${SHA:0:7} is not pushed; push it (and let CI run) first." >&2
  exit 1
fi
if [[ "$ENV_NAME" == "production" ]] && ! git merge-base --is-ancestor "$SHA" origin/main; then
  echo "ABORT: production deploys only commits on main (merge the branch first)." >&2
  exit 1
fi

# CI must have passed on this exact commit. No flaky-test exceptions: rerun CI instead.
if ! command -v gh >/dev/null 2>&1; then
  echo "ABORT: the GitHub CLI (gh) is needed to confirm CI passed on ${SHA:0:7}." >&2
  exit 1
fi
CI_STATE="$(gh run list --commit "$SHA" --workflow ci.yml --json conclusion,status --jq '[.[] | select(.status=="completed")] | (map(.conclusion) | if index("success") then "success" elif length==0 then "none" else .[0] end)' 2>/dev/null || echo error)"
if [[ "$CI_STATE" != "success" ]]; then
  echo "ABORT: CI on ${SHA:0:7} is '$CI_STATE', not a pass. Wait for it, or fix and rerun it." >&2
  exit 1
fi

REQUIRED_SECRETS=(CODE_PEPPER TICKET_SIGNING_KEY PAYOUT_ENCRYPTION_KEY RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET RAZORPAY_WEBHOOK_SECRET)
# A partial staging deploy may skip the Razorpay ones (Firebase checks per function).
[[ -n "$ONLY" ]] && REQUIRED_SECRETS=(CODE_PEPPER TICKET_SIGNING_KEY PAYOUT_ENCRYPTION_KEY)
missing=()
for s in "${REQUIRED_SECRETS[@]}"; do
  if ! firebase functions:secrets:get "$s" --project "$ENV_NAME" >/dev/null 2>&1; then missing+=("$s"); fi
done
if (( ${#missing[@]} )); then
  echo "ABORT: missing secrets in $PROJECT_ID: ${missing[*]}" >&2
  echo "Set each with: firebase functions:secrets:set <NAME> --project $ENV_NAME" >&2
  exit 1
fi

if [[ "$ENV_NAME" == "production" ]]; then
  read -r -p "Type the production project id ($PROJECT_ID) to deploy: " typed
  [[ "$typed" == "$PROJECT_ID" ]] || { echo "ABORT: confirmation did not match." >&2; exit 1; }
fi

echo "Deploying commit $(git rev-parse --short HEAD) to $ENV_NAME ($PROJECT_ID)…"
firebase deploy --project "$ENV_NAME" --only "${ONLY:-firestore:rules,firestore:indexes,storage,functions}"
echo "Deployed. Next: run the post-deploy smoke list (runbook §6) against $ENV_NAME."
echo "Then confirm backups and alerts are on: scripts/check-operations.sh $ENV_NAME"
