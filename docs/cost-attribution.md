# Cost attribution: Supabase foundation

This change adds reporting storage to the self-hosted Supabase database. It does not change the dispatch workflow, impose limits, or depend on a Windows build.

- A finished Dev run with a persisted task ID and matching project is linked at a full share. Existing Dev runs can meet this test; orphaned or cross-project rows do not. Older role bot runs remain unlinked.
- Review runs have no exact attribution until an authenticated controller can prove the complete review list for a recorded run. A later worker protocol must bind reviews on the server, pass that complete list, and deduplicate webhook attempts. Do not infer exact links from time windows or treat caller-provided IDs as proof. Exact attribution is divided equally across distinct reviewed tickets, not across review records.
- Project budgets should count only exact shares. The totals function keeps estimated links separate, clamps cached input to input, weights tokens and reported/estimated USD by share, and counts an unpriced run once for a requested set of tickets.
- Status history starts with this migration, never retroactively. New tasks and changes to status capture the actual timestamp, starting/ending status, points and parent at the transition. Historical rows cannot be fabricated from current task status. Points-only or parent-only edits are not status transitions.
- The storage, helper RPCs and observation marker are service-role-only. Keep the service role key server-side.

Verified in disposable PostgreSQL: load the original schema, then the synthetic fixture in `scripts/cost-attribution-fixture.sql`, apply the migration twice, and run `scripts/check-run-cost-attribution.sql`. Neither fixture is a migration.
