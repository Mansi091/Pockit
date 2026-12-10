# Super Admin implementation status

## Step 0 — Source review and gap analysis

Done from the checked-in source. Individual and Company Admin modules are largely implemented; Super Admin had only overview, growth, company and people summaries. Missing were user/company suspension, guarded reasons and audit records, activity metrics, and a controlled company-creation path for Company Admin. Existing live Supabase state was not available for inspection.

## Step 1 — Role boundary

Exactly three modules are used: Individual, Company Admin and Super Admin. No Platform Admin role. `platform_admins` stays as the legacy Super Admin allowlist. A Super Admin can grant a one-use company creation capability; successful creation assigns Company Admin membership and consumes the capability.

## Step 2 — Local Super Admin implementation

Done locally: expanded dashboard sections, typed service RPCs, searchable users/companies, reason-required account/company actions, company creation access control, audit viewer/pagination, activity summaries, and security/private-data explanation. No Individual/Company Admin rebuild was started.

## Step 3 — Backend and Edge work

Draft/local only: migration 0010 adds restrictive status guards, role-checked RPCs, audit/activity storage and aggregate queries. `admin-user-status` performs server-only Auth ban/unban reconciliation. `scan-card` checks account status before OCR. Sync/OCR activity reporting is best effort and fixed-field.

## Step 4 — Verification

Typecheck passed. Jest passed at 28 suites / 239 tests; `git diff --check` passed. `npx expo lint` could not complete: no ESLint config existed and the automatic setup failed with a network `EACCES`. SQL execution/staging role tests and Edge Auth API tests remain unverified because no local Postgres/Docker/Deno runtime or verified staging connection is available. No deployment/migration occurred.

## Step 5 — Approval boundary

Stop before applying migration or deploying Edge Functions. After review, verify production project/schema/policies/secrets, test on disposable staging, and request explicit approval before any production mutation.
