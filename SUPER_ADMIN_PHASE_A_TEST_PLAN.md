# POCKIT three-module and Super Admin test plan

**Status:** Local automated checks have been run as noted in the implementation report. Staging database, real Supabase Auth ban/unban, mobile/web role flows, and physical-device behavior are not verified. Never use production contacts for the test matrix.

## Test identities

Use isolated staging accounts for: signed-out visitor, Individual, Company Admin, and Super Admin. Create at least two companies and one member in each. There is no Platform Admin identity or role.

## Automated local checks

| Check | Expected |
|---|---|
| `npm run typecheck` | No TypeScript errors. |
| `npm test -- --runInBand` | Unit suites pass, including Super Admin service RPC mapping, composite audit cursor, reason-bearing admin RPC calls, and Auth partial-failure handling. |
| `git diff --check` | No whitespace errors. |
| Supabase migration parse/reset | Not available unless local Supabase/Docker/Postgres is installed; do not substitute a production apply. |

## Role and route checks

| ID | Scenario | Expected |
|---|---|---|
| ROLE-01 | Sign into each account from the common login. | Individual, Company Admin, or Super Admin destination is selected from authenticated server role/membership. |
| ROLE-02 | Individual opens Company page without capability. | Join-only UI; no create-company control; `create_organization` RPC rejects direct attempts. |
| ROLE-03 | Super Admin grants company creation to an Individual using an approved reason. | Audit entry recorded; capability appears in user list. |
| ROLE-04 | Authorized Individual creates company. | Capability consumed once; creator becomes `organization_members.role='admin'`; company-created event recorded. |
| ROLE-05 | A Company Admin invites a member and manages own company. | Existing team dashboard, invite, role, and removal flows keep working only for that company. |
| ROLE-06 | Individual opts into sharing selected contacts. | Only explicitly shared contact data becomes available to that user's Company Admin. Unshared contacts, notes and follow-ups remain private. |
| ROLE-07 | Company Admin requests another company's members, invites, contacts, or shared files. | RLS/RPC returns no unauthorized records. |
| ROLE-08 | Non-Super Admin opens `/admin` or calls the new platform RPCs directly. | No platform data/action access; UI route concealment is not relied upon for security. |

## Dashboard and management checks

| ID | Scenario | Expected |
|---|---|---|
| DASH-01 | Compare dashboard totals to isolated staging Auth/company counts. | User/company active/suspended totals and growth match the source rows. |
| DASH-02 | Search users by name/email/company and companies by name. | Matching metadata only; no contact content or card image returned. |
| USER-01 | Super Admin suspends an Individual with a valid reason. | RLS status is set to suspended first; server Auth ban is attempted; UI reports success only after finalizer succeeds. |
| USER-02 | Repeat with missing/invalid reason or unauthenticated caller. | Rejected; no successful status change or unaudited path. |
| USER-03 | Attempt to suspend the current Super Admin. | Rejected by database; last-root lockout is prevented. |
| USER-04 | Make Auth ban endpoint fail after database request. | User stays database-denied; operation/audit shows failed reconciliation; frontend does not report success. |
| USER-05 | Reactivate while Auth unban fails. | Database remains suspended and UI reports failure. |
| USER-06 | Reactivate after successful Auth unban. | Finalizer activates DB row only for matching operation ID; ordinary account features work again. |
| COMPANY-01 | Suspend and reactivate a company with a valid reason. | Status change and audit event are atomic; duplicate state requests fail. |
| COMPANY-02 | Suspended company's manager/member uses company RPCs or a valid old invite. | Company data/actions and new joins are denied; personal contacts remain owner-scoped. |

## RLS, privacy, and audit checks

| ID | Scenario | Expected |
|---|---|---|
| RLS-01 | Before staging migration, inspect live `pg_policies`, table owners, grants and `user_id` columns for contacts, contact_phones, contact_emails, contact_addresses, categories, contact_categories, events, event_contacts, interactions, reminders and `storage.objects`. | Compare with source migrations 0001–0009; stop and revise the draft if live definitions differ. |
| RLS-02 | Add a permissive `USING (true)` policy in disposable staging for each protected table/storage. Suspend test user and attempt reads/writes. | New restrictive active-account policy still denies access; existing owner/shared policies were not dropped. |
| RLS-03 | As an active owner/Company Admin, exercise existing own-contact CRUD, selected shared-contact reads, upload, download and offline sync. | Existing active behavior remains unchanged and company reads stay opt-in. |
| PRIV-01 | Query Super Admin RPC responses and Edge logs after OCR failures and success. | Only metadata/count/event types appear. No names/phones/emails/addresses, OCR text, images, tokens or API keys in audit/metrics. |
| AUD-01 | Try direct audit select/insert/update/delete as all four identities. | No direct read/write. Updates/deletes are blocked by append-only trigger. |
| AUD-02 | Perform Super Admin user/company/capability action and Company Admin company creation. | Actor, action, target, timestamp, allowlisted reason when required, and outcome are recorded. |
| AUD-03 | Add multiple audit rows with identical `occurred_at`; paginate. | Composite `(occurred_at,event_id)` cursor returns each row once. |
| AUD-04 | Try unknown/free-form audit keys or sensitive data. | Schema/writer does not accept metadata or contact content. |

## Edge and operational checks

| ID | Scenario | Expected |
|---|---|---|
| EDGE-01 | Active user scans a web card with `scan-card`. | Existing OCR request/response contract still works; activity event has only `ocr_succeeded`/`ocr_failed`, source and actor ID. |
| EDGE-02 | Suspended user reuses a still-valid JWT against `scan-card`. | Denied before Gemini/image processing by active-status RPC. |
| EDGE-03 | Suspension status RPC is unavailable. | Scanner fails closed with a temporary access-check error; no Gemini call. |
| EDGE-04 | App sync succeeds/fails for active account. | Only fixed `sync_succeeded`/`sync_failed` event is recorded best-effort; sync behavior is not blocked by metrics. |
| EDGE-05 | Auth ban/unban or database completion returns an error. | Safe sanitized diagnostic only; client gets failure, never false success. |
| OPS-01 | Check successful sign-ins and registration metrics against Auth. | Sign-ins are derived from `last_sign_in_at`, not a complete history; verify Auth audit logs separately for failures/retention. |

## Production boundary

These checks are for disposable/staging only. This task does not apply migration 0010, deploy `admin-user-status`, deploy changed `scan-card`, modify secrets/settings, or edit production data. Production review and approval remain separate steps.
