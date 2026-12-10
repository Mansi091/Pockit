# POCKIT three-module verification boundary

**Date:** 27 November 2026  
**Method:** Local source inspection. No production database query, migration, secret access, or deployment was performed.

## Confirmed from the repository

| Item | Local finding |
|---|---|
| Modules | Individual, Company Admin (`organization_members.role='admin'`), and Super Admin (`platform_admins` allowlist). No Platform Admin role is used. |
| Company creation | Migration 0009 currently restricts `create_organization` to Super Admin. The local 0010 draft changes this to a one-use Super Admin granted capability that turns the creator into a Company Admin. |
| Super Admin UI | Existing dashboard was previously overview/company/people; local implementation now adds users, companies, audit, activity, and security sections. |
| Local SQL | Migrations 0001–0010 exist in this checkout. 0010 is an unapplied draft. |
| Local Edge Functions | `scan-card` and the new `admin-user-status` source exist. Neither current local source nor file existence establishes deployed remote versions. |
| Company privacy | Source RLS limits Company Admin contact reads to explicitly shared contacts; notes and follow-ups remain private. Super Admin RPCs return metadata/aggregates, not contact contents. |
| Supabase project | Owner previously showed project ref `vwajietuzpiiqwgkljax`; it is not independently confirmed from a linked CLI session. |

## Still needs verification in staging

- Live migration history, `pg_policies`, grants, table ownership/columns and deployed function versions.
- Super Admin user IDs and Auth provider/MFA/audit-log configuration.
- SQL execution and complete role/security regression matrix.
- Supabase Auth ban/unban API behavior and partial-failure reconciliation.
- OCR, sync, login and company flows on deployed functions and real devices.

Supabase documents the Auth Admin ban API by user ID. The global Admin sign-out method requires the target user JWT, which the admin workflow does not have. The implementation therefore does not claim it revokes every existing refresh session; deny-first database/RLS checks and `scan-card` status checks enforce application access immediately while Auth ban controls subsequent authentication.

## Safe next verification steps

1. Use a non-production Supabase project with synthetic users and contacts.
2. Inspect its migration history and exact live RLS policy/grant catalog before applying 0010.
3. Run the role and failure matrix in `SUPER_ADMIN_PHASE_A_TEST_PLAN.md`.
4. Verify the trusted Edge function's environment secrets exist without printing values, then test Auth ban/unban behavior.
5. Only after review and explicit authorization, plan a production migration/deployment.
