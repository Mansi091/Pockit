import { requireSupabase } from '@/lib/supabase';
import { getMeta, META, setMeta } from '@/database/metaRepository';
import { getCurrentUserId } from '@/database/db';
import * as repo from '@/database/contactRepository';
import { emitContactsChanged } from '@/services/dataEvents';
import { requestSync } from '@/services/syncService';
import { env, isPockitApiConfigured } from '@/config/env';

/**
 * Companies (organisations) — see supabase/migrations/0005_organizations.sql.
 *
 *  • A user is in at most one company, as 'admin' (CEO / higher post) or 'member'.
 *  • Contacts are PRIVATE by default. A member shares a contact by choice; only
 *    then can the company's admins see it (on the web dashboard).
 *  • Membership lives in the cloud and needs an internet connection; a copy is
 *    cached in the local meta table so screens can show it offline.
 */

export type OrgRole = 'admin' | 'member';

export interface MyOrganization {
  id: string;
  name: string;
  role: OrgRole;
  displayName: string;
}

export interface MemberStats {
  userId: string;
  displayName: string;
  role: OrgRole;
  joinedAt: string;
  /** Only what the member chose to share. How many private contacts they keep is never shown (0008). */
  sharedContacts: number;
}

export interface CompanyTeam {
  id: string;
  name: string;
  memberCount: number;
  createdAt: string;
}

export interface CompanyTeamMember {
  userId: string;
  displayName: string;
  role: OrgRole;
  joinedAt: string;
}

export interface TeamInvite {
  code: string;
  expiresAt: string;
  teamId?: string;
  teamName?: string;
}

export interface TeamJoinResult {
  company: MyOrganization;
  team: { id: string; name: string };
}

/**
 * Frontend contract for the future Fastify team-management API.
 * No implementation is connected yet. Do not fall back to Supabase or sample
 * team data when one of these methods is called.
 */
export interface TeamManagementApi {
  listTeams(): Promise<CompanyTeam[]>;
  createTeam(name: string): Promise<CompanyTeam>;
  renameTeam(teamId: string, name: string): Promise<CompanyTeam>;
  listTeamMembers(teamId: string): Promise<CompanyTeamMember[]>;
  addTeamMember(teamId: string, userId: string): Promise<void>;
  removeTeamMember(teamId: string, userId: string): Promise<void>;
  createTeamInvite(teamId: string): Promise<TeamInvite>;
  getActiveTeamInvite(teamId: string): Promise<TeamInvite | null>;
  revokeTeamInvite(teamId: string, code: string): Promise<void>;
  joinTeam(code: string, displayName: string): Promise<TeamJoinResult>;
}

export class TeamApiError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}

async function teamApiRequest<T>(
  accessToken: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  if (!isPockitApiConfigured) {
    throw new TeamApiError('Team management API is not configured. The deployment team must provide EXPO_PUBLIC_POCKIT_API_URL.', null);
  }
  let response: Response;
  try {
    response = await fetch(`${env.pockitApiUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    });
  } catch {
    throw new TeamApiError('Could not reach the team management API. Check your connection and try again.', null);
  }
  if (response.status === 404) throw new TeamApiError('Team management endpoint is not available yet.', 404);
  if (response.status === 401) throw new TeamApiError('Your sign-in session is not valid for team management.', 401);
  if (response.status === 403) throw new TeamApiError('You are not authorized to manage this team.', 403);
  if (!response.ok) {
    let message = 'The team management request failed.';
    try {
      const body = await response.json() as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // Keep the generic status-based message.
    }
    throw new TeamApiError(message, response.status);
  }
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

export function createTeamManagementApi(accessToken: string): TeamManagementApi {
  return {
    listTeams: () => teamApiRequest<CompanyTeam[]>(accessToken, '/org/teams'),
    createTeam: (name) => teamApiRequest<CompanyTeam>(accessToken, '/org/teams', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
    renameTeam: (teamId, name) => teamApiRequest<CompanyTeam>(accessToken, `/org/teams/${encodeURIComponent(teamId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
    listTeamMembers: (teamId) => teamApiRequest<CompanyTeamMember[]>(accessToken, `/org/teams/${encodeURIComponent(teamId)}/members`),
    addTeamMember: (teamId, userId) => teamApiRequest<void>(accessToken, `/org/teams/${encodeURIComponent(teamId)}/members`, {
      method: 'POST',
      body: JSON.stringify({ userId }),
    }),
    removeTeamMember: (teamId, userId) => teamApiRequest<void>(
      accessToken,
      `/org/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),
    createTeamInvite: (teamId) => teamApiRequest<TeamInvite>(accessToken, `/org/teams/${encodeURIComponent(teamId)}/invites`, {
      method: 'POST',
    }),
    getActiveTeamInvite: (teamId) => teamApiRequest<TeamInvite | null>(accessToken, `/org/teams/${encodeURIComponent(teamId)}/invite`),
    revokeTeamInvite: (teamId, code) => teamApiRequest<void>(
      accessToken,
      `/org/teams/${encodeURIComponent(teamId)}/invites/${encodeURIComponent(normaliseInviteCode(code))}/revoke`,
      { method: 'POST' },
    ),
    joinTeam: (code, displayName) => teamApiRequest<TeamJoinResult>(accessToken, '/org/teams/join', {
      method: 'POST',
      body: JSON.stringify({ code: normaliseInviteCode(code), displayName }),
    }),
  };
}

const LIMITS = { orgName: [2, 80], displayName: [1, 80], teamName: [2, 80] } as const;

/** Postgres "relation/function does not exist" → the cloud update (0005) hasn't been run yet. */
function friendly(error: { message?: string; code?: string } | null): Error {
  const msg = error?.message ?? 'Something went wrong.';
  if (['PGRST202', 'PGRST205', '42P01', '42883'].includes(error?.code ?? '') || /could not find the function|does not exist/i.test(msg)) {
    return new Error('Company features need the latest cloud update (0005). Ask the app owner to run it in Supabase.');
  }
  if (/fetch|network/i.test(msg)) return new Error('No internet connection. Company features need to be online.');
  return new Error(msg);
}

export function validateOrgName(name: string): string | null {
  const n = name.trim().length;
  if (n < LIMITS.orgName[0]) return 'Enter the company name.';
  if (n > LIMITS.orgName[1]) return `Keep it under ${LIMITS.orgName[1]} characters.`;
  return null;
}

export function validateDisplayName(name: string): string | null {
  const n = name.trim().length;
  if (n < LIMITS.displayName[0]) return 'Enter your name as your team should see it.';
  if (n > LIMITS.displayName[1]) return `Keep it under ${LIMITS.displayName[1]} characters.`;
  return null;
}

export function validateTeamName(name: string): string | null {
  const n = name.trim().length;
  if (n < LIMITS.teamName[0]) return 'Enter a team name.';
  if (n > LIMITS.teamName[1]) return `Keep the team name under ${LIMITS.teamName[1]} characters.`;
  return null;
}

export function normaliseInviteCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function validateInviteCode(code: string): string | null {
  return /^[A-Z0-9]{8}$/.test(normaliseInviteCode(code)) ? null : 'Invite codes have 8 letters and numbers.';
}

// ── Local cache ───────────────────────────────────────────────────────

export async function getCachedOrganization(): Promise<MyOrganization | null> {
  try {
    const raw = await getMeta(META.organization);
    return raw ? (JSON.parse(raw) as MyOrganization) : null;
  } catch {
    return null;
  }
}

async function cache(org: MyOrganization | null) {
  await setMeta(META.organization, org ? JSON.stringify(org) : null);
  emitContactsChanged();
}

/** Fetches my membership from the cloud and refreshes the cache. Falls back to the cache offline. */
export async function refreshMyOrganization(): Promise<MyOrganization | null> {
  const sb = requireSupabase();
  const { data, error } = await sb
    .from('organization_members')
    .select('org_id, role, display_name, organizations(name)')
    .eq('user_id', getCurrentUserId())
    .maybeSingle();
  if (error) throw friendly(error);
  if (!data) {
    await cache(null);
    return null;
  }
  const orgName = (data.organizations as unknown as { name: string } | null)?.name ?? 'Company';
  const org: MyOrganization = { id: data.org_id, name: orgName, role: data.role as OrgRole, displayName: data.display_name };
  await cache(org);
  return org;
}

// ── Joining / leaving ─────────────────────────────────────────────────

export async function createOrganization(name: string, displayName: string): Promise<MyOrganization> {
  const problem = validateOrgName(name) ?? validateDisplayName(displayName);
  if (problem) throw new Error(problem);
  const { error } = await requireSupabase().rpc('create_organization', { p_name: name.trim(), p_display_name: displayName.trim() });
  if (error) throw friendly(error);
  return (await refreshMyOrganization())!;
}

export async function joinOrganization(code: string, displayName: string): Promise<MyOrganization> {
  const problem = validateInviteCode(code) ?? validateDisplayName(displayName);
  if (problem) throw new Error(problem);
  const { error } = await requireSupabase().rpc('join_organization', {
    p_code: normaliseInviteCode(code),
    p_display_name: displayName.trim(),
  });
  if (error) throw friendly(error);
  return (await refreshMyOrganization())!;
}

/** Leaves the company. The cloud un-shares all my contacts; we mirror that locally. */
export async function leaveOrganization(): Promise<void> {
  const { error } = await requireSupabase().rpc('leave_organization');
  if (error) throw friendly(error);
  await repo.clearAllSharedLocally();
  await setMeta(META.shareNewContacts, null);
  await cache(null);
  requestSync(0);
}

// ── Admin tools ───────────────────────────────────────────────────────

export async function createInvite(role: OrgRole = 'member'): Promise<string> {
  const { data, error } = await requireSupabase().rpc('create_org_invite', { p_role: role });
  if (error) throw friendly(error);
  return data as string;
}

export interface ActiveInvite {
  code: string;
  expiresAt: string;
}

/**
 * The newest member invite code of my company that still works (not revoked,
 * not expired), so admins can copy it again any time. Admins only — the
 * database (RLS on organization_invites) returns nothing to members.
 */
export async function getActiveInvite(orgId: string): Promise<ActiveInvite | null> {
  const { data, error } = await requireSupabase()
    .from('organization_invites')
    .select('code, expires_at')
    .eq('org_id', orgId)
    .eq('role', 'member')
    .is('revoked_at', null)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw friendly(error);
  return data ? { code: data.code as string, expiresAt: data.expires_at as string } : null;
}

/** Message to send a new employee. */
export function inviteMessage(orgName: string, code: string, link?: string): string {
  return (
    `Join ${orgName} on Pockit.\n\n` +
    `1. Open Pockit${link ? ` (${link})` : ''} and sign up or sign in.\n` +
    `2. Go to Company → Join with a code.\n` +
    `3. Enter the code: ${code}`
  );
}

export async function getMemberStats(): Promise<MemberStats[]> {
  const { data, error } = await requireSupabase().rpc('org_member_stats');
  if (error) throw friendly(error);
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    userId: r.user_id as string,
    displayName: r.display_name as string,
    role: r.role as OrgRole,
    joinedAt: r.joined_at as string,
    sharedContacts: Number(r.shared_contacts ?? 0),
  }));
}

export async function setMemberRole(userId: string, role: OrgRole): Promise<void> {
  const { error } = await requireSupabase().rpc('set_org_member_role', { p_user: userId, p_role: role });
  if (error) throw friendly(error);
}

export async function removeMember(userId: string): Promise<void> {
  const { error } = await requireSupabase().rpc('remove_org_member', { p_user: userId });
  if (error) throw friendly(error);
}

// ── Sharing (opt-in) ──────────────────────────────────────────────────

/** "Share new contacts with my company" — OFF unless the user turns it on. */
export async function getShareNewContacts(): Promise<boolean> {
  return (await getMeta(META.shareNewContacts)) === '1';
}

export async function setShareNewContacts(on: boolean): Promise<void> {
  await setMeta(META.shareNewContacts, on ? '1' : '0');
  emitContactsChanged();
}

/** Used by createContact: share only if I'm in a company AND I opted in. */
export async function shouldShareNewContact(): Promise<boolean> {
  return !!(await getCachedOrganization()) && (await getShareNewContacts());
}

export async function setContactShared(contactId: string, shared: boolean): Promise<void> {
  await repo.setSharedWithOrg(contactId, shared, new Date().toISOString());
  emitContactsChanged();
  requestSync();
}

export const countSharedContacts = () => repo.countShared();
