# POCKIT role implementation audit

**Audit source:** checked-in app code and migrations 0001–0010. This is not a live production audit: no authenticated Supabase project connection was available, and migration 0010 is unapplied.

## Current role model

1. **Individual** — personal/offline contacts, OCR, categories, planner, notes/follow-ups and opt-in sharing; may join by invite. The current `0009` SQL prevents ordinary company creation.
2. **Company Admin** — existing organization-scoped `organization_members.role='admin'`; company dashboard, invite/member tools and reads of contacts employees explicitly shared.
3. **Super Admin** — current `platform_admins` allowlist and `0006` dashboard for platform counts, growth, user and company summaries.

There is no fourth Platform Admin module in the revised design. The `platform_admins` table name remains for backwards compatibility but is used only as the Super Admin allowlist.

## Feature comparison

| Area | Existing state | Gap addressed locally |
|---|---|---|
| Individual app | Contacts, scanning/OCR, categories/favourites, follow-ups/reminders, planner, sync, company join, selected sharing. | Company page previously exposed create-company only to Super Admin; now create requires a backend-granted one-use Company Admin capability. Individual remains join-only. |
| Company Admin | Own-company dashboard, invitations, membership changes, shared-contact view/export and existing membership/RLS functions. | Preserved; no cross-company/private access introduced. Company suspension guard is in the new draft migration. |
| Super Admin dashboard | Existing `0006` overview/growth/company/people read screens. | Added local UI sections for status management, audit, OCR/sync activity, and security; backed by new RPC names in migration 0010. |
| User/company statuses | Not in original `0006`. | Draft migration adds deny-first user suspension, company suspension, reason-coded audit and guarded operations. |
| Auth reconciliation | Not implemented previously. | Local server Edge Function initiates DB deny, calls Auth Admin ban/unban server-side, then finalizes only on success. Not deployed or remotely verified. |
| Audit/activity | No durable platform audit or OCR/sync activity view in earlier schema. | Draft append-only safe-field audit and aggregated activity events; OCR/sync instrumentation updated locally. Failed sign-in history still requires Auth audit-log configuration. |

## Privacy and security observations

- Existing organization RLS allows Company Admin reads only for contacts marked shared, and separate company admin policies; private notes/follow-ups/categories remain user-owned.
- Existing Super Admin analytics return account/company identity and aggregate counts, not contact content. New platform RPCs follow that boundary.
- New suspension policies are restrictive so they are ANDed with existing permissive owner/shared policy results. Migration keeps existing policies and checks expected owner columns/RLS state before adding guards.
- Production policy catalog, grants, role assignments, and function settings remain unknown. The migration must be reviewed against live `pg_policies` and tested on staging before application.
- Supabase Admin ban/unban is server-side. Revoking every refresh session by user ID is not available through the supported admin sign-out method used here, which requires the user's JWT. DB/RLS and `scan-card` status checks deny suspended users immediately; existing JWTs remain unexpired cryptographically until token expiration.
- Company Admin creation is a transition authorized by Super Admin rather than a fourth role: one-use capability → company create → organization role admin.

## Findings

**Already built:** Individual module, Company Admin module, shared login and role-dependent routing, initial Super Admin summary dashboard, owner-scoped contacts, opt-in sharing, OCR pipeline, offline synchronization.

**Incomplete before this implementation:** Super Admin controls for suspension/reactivation, administrative reasons/audit history, OCR/sync activity, and the exact three-role boundary for company creation.

**Local work now present:** expanded Super Admin UI/service, migration 0010 and matching Phase A SQL draft, server-only admin status function, active-status check in web OCR, best-effort fixed activity events, and updated design/test documentation.

**Not verified or deployed:** migration SQL execution, production policy compatibility, Auth ban/unban against the real project, function deployment, staged role matrix, and iPhone/Android regression behavior. Do not treat source presence as production availability.
