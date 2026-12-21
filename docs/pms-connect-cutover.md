# Rukiye Zara managed PMS Connect

Deploy with RukiyeZara/rukiye-zara PR #99.

## CRM migration history

Migration 100 was already applied on the CRM project as
`20261220175608_crm_commercial_reservation_parity`. Its SQL matches
the recorded database statement exactly. The repository now uses that
version and filename. Do not revert the history entry or replay the SQL.

Before deploying the new CRM workers, check out the reviewed release
branch and confirm the linked project is CRM (`ideibnrtszjdrxsusnwc`).
Use the Supabase CLI v3 workflow:

```sh
npx supabase migration list --remote
npx supabase db push --remote --include-all --dry-run
```

For the current CRM database, the only expected pending migration is
`20261221120000_managed_pms_credentials.sql` (formerly 102).
If the dry run lists any other migration or reports drift, stop and
investigate. If it lists only this file, run:

```sh
npx supabase db push --remote --include-all
npx supabase migration list --remote
```

The historical versions 001–053 and 54–99 are retained exactly as
registered. Because 54–99 sort after normal timestamps, `--include-all`
includes the new migration despite the mixed historical order. Do not
renumber historical files, run migration repair, or use db pull to
replace the reviewed SQL.

## Application cutover and cleanup

Set `RZ_PMS_SSO_KEY_ID` and `RZ_PMS_SSO_SECRET` to the existing SSO
credentials. `RZ_PMS_API_BASE_URL` must use HTTPS. Keep private provisioning
and webhook secrets. No global PMS data key is used. Reprovision existing
enabled installations from the PMS release script, then reconcile and
verify events. Do not expose the managed credential table or RPCs to
browser roles.

After the replacement CRM workers are deployed and no old worker remains
active, promote `supabase/post-migrations/101_remove_legacy_guest_reconciliation.sql`
to a new timestamped standard migration in a follow-up release and push
it with the same CLI workflow. Do not apply 101 before the cutover.
It removes the unused rotating guest reconciliation RPC, not historical
guest/contact/event data.

## Local replay and CI

On a disposable local database only, with Docker and the pinned CLI
available on PATH, run `bash supabase/ci/replay-migrations.sh`. This
rebuilds the local schema: baseline 001–99 first, then timestamped files
through the CLI, without changing any checked-out migration file.
Do not use plain `supabase db reset` with the mixed versions. CI runs this
script and separately exercises the deferred cleanup 101.
