# Super Admin and three-module implementation summary

**State:** Local code and SQL draft only. No production migration, Supabase setting, data, secret, or Edge deployment was changed.

## Three-module alignment

- Replaced previous Phase A proposal for a separate Platform Admin with exactly Individual, Company Admin, and Super Admin.
- Retained `platform_admins` only as the existing Super Admin allowlist.
- Individual account cannot create a company. Super Admin may grant a one-use company-creation capability; on creation, the account becomes that company's admin. This keeps company creation in the Company Admin module without exposing it to all Individuals.
- Company Admin remains company-scoped and sees only contacts explicitly shared by employees. Super Admin screens and RPCs omit card images, contact details, notes and follow-ups.

## Local implementation changes

- `src/app/(tabs)/admin.tsx`: expanded existing dashboard into Overview, Users, Companies, Audit, Activity and Security sections; added search, reason selection, user/company status controls, capability access controls, and composite-cursor audit pagination.
- `src/services/superAdminService.ts`: uses the new Super Admin RPCs and maps only account/company metadata, status, aggregates, audit fields and activity counts.
- `src/app/company.tsx`: displays company creation only when the backend capability RPC grants it; Individuals otherwise receive join-only UI.
- `supabase/functions/admin-user-status/index.ts`: authenticates the caller, requests a deny-first DB transition, calls Supabase Auth Admin ban/unban with a server-only key, and marks the operation complete only on confirmed Auth success. Failure is returned as failure and leaves database access suspended.
- `supabase/functions/scan-card/index.ts`: checks current active status before image processing/Gemini; logs only fixed OCR activity event values.
- `src/services/syncService.ts`: best-effort fixed-value sync activity events; metric failure does not interrupt sync.
- `supabase/migrations/0010_super_admin_control_center.sql`: unapplied local draft. Adds status/authorization/audit/activity tables, restrictive active-account/company guards, guarded company/user operations, composite-cursor audit RPCs and aggregate dashboards.

## Security/correctness decisions

- Existing permissive owner and shared-contact policies are preserved; the migration adds restrictive guards rather than dropping assumed policy names.
- Only Super Admin can change platform status, company status, or grant company creation. Company Admin cannot access platform audit RPCs.
- Reason values are restricted to fixed codes. Audit schema has no metadata JSON or free-text field that could capture secrets or contact content.
- Suspensions take effect in database checks before Auth reconciliation. Reactivation remains blocked until the trusted function confirms Auth unban and finalization. Partial failure is not displayed as success.
- Supabase Auth's supported admin ban/unban operation is by user ID. Global `auth.admin.signOut` requires a target user's JWT, unavailable to this workflow; the implementation does not claim to revoke all existing sessions. RLS and Edge active-status checks deny use of still-valid access JWTs for protected app data.
- OCR/sync events are safe aggregates; failed sign-in history is not fabricated. Sign-in totals use Auth `last_sign_in_at` and failed-login detail still depends on Auth audit-log configuration.

## Verification

- TypeScript typecheck: PASS after implementation edits.
- Jest: 28 suites / 239 tests passed, including five role-boundary/migration/scanner guard assertions and Super Admin service mapping/action tests.
- `git diff --check`: PASS.
- `npx expo lint`: NOT RUN TO COMPLETION. Expo reported no ESLint config and attempted automatic setup, which failed with `EACCES` in this network-restricted environment; no config was created.
- Migration parsing/local Supabase role tests: NOT RUN. This environment has no Docker, Deno, or PostgreSQL CLI available; no staging project was linked. Static regression checks pass but do not prove SQL execution.
- Physical-device and deployed Edge Function behavior: NOT VERIFIED.
- Production status: unchanged; migration 0010 and both Edge Function updates remain undeployed.

## Follow-up before approval/rollout

1. Verify live project, migration history, grants and `pg_policies`; the migration intentionally must not be applied if live definitions drift from the reviewed local source.
2. Run the test matrix in `SUPER_ADMIN_PHASE_A_TEST_PLAN.md` on disposable staging with synthetic records.
3. Verify Edge secrets exist without displaying values, deploy functions only after explicit approval, and verify OCR, login, company, sync and role regressions.
4. Add pagination for large user/company directories and decide whether company invitation/member changes need a complete audit trail.
