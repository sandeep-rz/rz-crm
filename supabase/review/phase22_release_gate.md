# Phase 22 coordinated release gate

Companion PMS PR: https://github.com/RukiyeZara/rukiye-zara/pull/40

## Review before any production rollout
- Do not merge/deploy either branch until TypeScript tests, lint, build, and the isolated CRM SQL replay pass.
- PMS review SQL is not a fresh-database bootstrap. Confirm function/view fingerprints, apply the production identity baseline only in environments needing parity; do not overwrite unrelated newer definitions.
- In an isolated CRM database, run migrations, then the three review SQL scripts in this order:
  1. supabase/review/phase22_guest_alias_and_event_guard.sql
  2. supabase/review/phase22_atomic_canonical_projection.sql
  3. supabase/review/phase22_contact_retirement_and_dispatch_guard.sql
  Run supabase/tests/phase22_identity_regression.sql and existing canonical reservation/automation tests. CI was extended to do the phase 22 SQL checks.
- Verify synthetic same-guest return, different-contact merge conflict, stale canonical snapshot, legacy alias replay, shared source timestamp ordering, explicit clears, reservation cancellation/reinstatement, and worker timeout/checkpoint retry.
- Pause CRM synchronization and guest-facing automation dispatch and confirm no in-flight work before applying database changes. Take both backups. Install CRM SQL before its application code; install PMS SQL before PMS app code. Coordinate PMS source and CRM consumer rollout. Do not blindly rerun reviewed SQL: guards intentionally reject changed baselines.
- Retired guest IDs are registered from scoped canonical PMS responses; the existing 13 manually reconciled aliases must be independently checked after the first complete reconciliation cycle (do not infer them from name/phone). Existing mappings remain as history. Differing CRM contacts require reviewed reconciliation rather than automatic merging.
- No new tables. Store verified retirement markers in the nullable `canonical_external_guest_id` column of `pms_contact_external_identities`. If neither external ID is mapped, registration waits until the atomic projection selects/creates its canonical contact; PMS remains authoritative for unmapped identities. Do not infer retirement from phone/email or create contacts merely to store aliases.
- Separate CRM contact retirement is deferred. Preserve existing redundant contact rows and all history; do not delete or hide contacts as part of this release. The third review script now only strengthens the automation eligibility gate.
- The same-integration latest authoritative guest source timestamp wins for a shared CRM contact. Cross-integration clocks are not assumed comparable. Existing mapped contacts are no longer enriched from reservation snapshots; versioned guest updates own field changes. Legacy provider paths remain a separate concurrency test concern.
- The reconciliation route has maxDuration=60s. Reads use 25s timeout, a 45s soft slice budget and a 5s checkpoint reserve before starting another request. Other provider clients retain existing defaults. This does not impose a hard wall-clock timeout on every DB operation.
- Verify production counts, verified retired identity mappings, contact consistency, both successful reconciliation watermarks and no duplicate automation occurrences before resuming normal processing. Do not reset a live checkpoint merely to force a retry.
- No historical cleanup DML, sends, production writes or deployment performed by these PRs.
