# Dependency advisories

`npm audit --omit=dev --audit-level=high` runs in CI for the functions, rules tests and console. It passes. What is left, and why:

| Package | Where | Severity | Advisory | Why it stays |
| --- | --- | --- | --- | --- |
| `uuid` < 11.1.1 | functions runtime, through `firebase-admin` 13 → `@google-cloud/*` / `google-gax` | moderate | Missing buffer bounds check in v3/v5/v6 when a caller passes `buf` | Our code never calls `uuid`, and the Google libraries call `v4()` without `buf`. The fix arrives with `firebase-admin` 14 (a major upgrade). Revisit when upgrading. |
| dev-only (rules tests, console build tools) | not deployed | high | various | Never shipped to a server or browser; `npm audit fix` cannot fix them without breaking major upgrades. |

Re-check before each release: `npm audit --omit=dev` in `firebase/functions` and `apps/operations-web`.
