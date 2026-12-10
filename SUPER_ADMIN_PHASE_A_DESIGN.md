# POCKIT three-module access model and Super Admin design

**Status:** Local implementation and unapplied SQL draft. No production migration or Edge Function deployment has occurred. The live Supabase schema, policies, and secret configuration still require staging/production verification before rollout.

## The three modules

| Module | Source of authority | Scope |
|---|---|---|
| Individual | Authenticated account with no company membership/admin allowlist | Own contacts, categories, favourites, notes, follow-ups, planner, scanning/OCR, sync, and opt-in company sharing. May join with a valid invite. Cannot create a company. |
| Company Admin | `organization_members.role='admin'` | Individual features plus own company dashboard, membership, invites, and explicitly shared contacts. Never private contacts, notes, or follow-ups. |
| Super Admin | Existing `platform_admins.user_id` allowlist | Platform account/company metadata, aggregate system metrics, reasoned suspension actions, audit history, and operational events. No private contact/card/note/follow-up content. |

No Platform Admin role is introduced. The legacy table name `platform_admins` is retained only because migration 0006 already uses it as the Super Admin allowlist; no `role='platform_admin'` value or fourth module is added.

### Company creation transition

An Individual cannot create a company. Super Admin can grant a single-use `company_creation_authorizations` capability to an account. That account can create one company; the transaction consumes the capability and assigns `organization_members.role='admin'`, so the person enters the Company Admin module. Existing company managers continue to invite admins and members within their own company. This keeps the three-module model while allowing Company Admins to own company setup.

## Existing features retained

- Individual screens and local/offline contact database remain intact.
- Current company/team dashboard, invitation, membership and sharing functions remain the basis for Company Admin. Writes continue through existing SECURITY DEFINER RPCs.
- Existing `0006` Super Admin dashboard RPCs remain available; the new screen reads the new versioned RPCs from migration 0010.
- Existing shared-contact rules remain opt-in. Admin views return shared-contact counts/records only where already permitted; Super Admin RPCs return no contact rows or content.
- Existing Android ML Kit behavior is preserved. Web `scan-card` continues using the current Gemini pipeline with its existing response format.

## Super Admin sections implemented locally

1. **Platform dashboard:** user/company totals and active/suspended counts; registration and successful sign-in counts; six-month user/company growth; OCR and sync event totals.
2. **User management:** searchable account metadata, status, reason codes, suspend/reactivate action, and company-creation capability grant/revoke.
3. **Company management:** searchable company metadata and membership counts; reasoned suspend/reactivate action.
4. **Audit:** append-only administrative/security events with actor/target IDs, timestamp, reason code, outcome and `(occurred_at,event_id)` cursor.
5. **Activity:** aggregated OCR/sync events with source and latest event time.
6. **Security:** explains the three roles, backend controls, private-data boundaries, and unapplied deployment dependency.

The dashboard uses responsive horizontal section tabs. User and company search is client-side on the bounded RPC result set; pagination for large user/company directories remains a follow-up improvement before scaling.

## Database and RLS plan

`supabase/migrations/0010_super_admin_control_center.sql` is an unapplied local migration draft; it is also copied to `SUPER_ADMIN_PHASE_A_MIGRATION.sql` for review.

- Adds deny-first user status and company status fields.
- Adds restrictive authenticated-user policies to existing owner-scoped tables, `storage.objects`, and organization membership/invite data. Existing permissive owner and opt-in-sharing policies are retained; restrictive suspension/company guards AND with their OR result.
- Validates expected owner columns, RLS flags and an existing authenticated policy before adding user-table guards. Source policies were inspected in migrations 0001–0009. The live `pg_policies` catalog still must be checked because production drift cannot be inferred locally.
- Revokes direct client DML on role/platform control tables and organization tables; existing company writes use guarded RPCs.
- Uses Super Admin-only audited RPCs for account/company suspensions and company-creation grants. Company creation remains single-use and transactional.
- Stores only approved reason codes and fixed action fields in the append-only audit table. No JSON metadata/free-form field exists.
- Uses a composite audit cursor to avoid skipping events that share a timestamp.

## Auth and Edge Function reconciliation

`admin-user-status` is a local server-only function. It authenticates the caller, asks the database to start a deny-first status transition, bans/unbans the target with the Auth Admin API using a server-only service key, and calls the service-only completion RPC. It returns success only after Auth and database reconciliation both succeed. Partial failures leave database access suspended and are reported as failures.

Supabase documents `auth.admin.updateUserById` for ban/unban, while `auth.admin.signOut` requires a target user JWT. This administrative workflow has no target JWT and does not claim to revoke every existing refresh session. Database RLS immediately denies suspended users, Auth ban prevents new sign-ins while suspended, and active-status checks are added to `scan-card` before image/Gemini processing. Already-issued access JWTs can remain cryptographically valid until expiration; protected database/Edge operations must continue checking the database state. See [Auth Admin updateUserById](https://supabase.com/docs/reference/javascript/auth-admin-updateuserbyid), [signOut](https://supabase.com/docs/reference/javascript/auth-signout), and [user sessions](https://supabase.com/docs/guides/auth/sessions).

Only `scan-card` currently exists as an authenticated Edge Function. Any future authenticated Edge Function must use the same active-user guard before sensitive work. OCR event logging uses fixed event/source fields and contains no image, OCR text, or extracted personal information. Sync metrics are best-effort and contain only fixed event values and actor ID.

## Audit and activity access

- Super Admin-only RPCs return the complete platform audit stream.
- Company Admin and Individual have no platform audit RPC/table access.
- Company creation by the new Company Admin is recorded as a minimal `company_created` event. Company-level invite and membership history is not a complete audit stream yet and should be added if the company module requires it.
- Activity events represent completed/failed web OCR and sync. Successful sign-ins are approximated using Auth `last_sign_in_at`; failed sign-in histories and retention depend on Supabase Auth audit-log settings and are not fabricated by this app.

## Rollout constraints

No migration has been applied, no Edge Function has been deployed, and no production setting/data has been changed. Before any rollout: inspect the live project identity, migration history, policies, grants, function environment and Super Admin assignment; run the migration and role matrix only on disposable/staging data; verify active company/individual behavior and private-data isolation; then ask for production approval.
