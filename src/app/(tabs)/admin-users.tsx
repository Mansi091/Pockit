import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native';
import { router, useFocusEffect, type Href } from 'expo-router';
import { colors, spacing } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import Avatar from '@/components/Avatar';
import ConfirmDialog, { reasonText } from '@/components/admin/ConfirmDialog';
import {
  Badge, FilterChips, GateFallback, PageHeader, Panel, SearchBox, SmallButton, ago, shortDate, ui, useSuperAdminGate,
} from '@/components/admin/AdminUI';
import {
  getAdminUsers, getCompanyList, setCompanyCreationAccess, setUserSuspension,
  type AdminCompanyRow, type AdminUser, type SuspensionReason,
} from '@/services/superAdminService';

type Filter = 'all' | 'managers' | 'members' | 'individuals' | 'suspended';
type Pending = { kind: 'suspend'; user: AdminUser; suspend: boolean } | { kind: 'manager'; user: AdminUser; enable: boolean };

const roleOf = (u: AdminUser): Exclude<Filter, 'all' | 'suspended'> | 'owner' =>
  u.isSuperAdmin ? 'owner' : u.companyRole === 'admin' || u.canCreateCompany ? 'managers' : u.companyRole === 'member' ? 'members' : 'individuals';

/**
 * Super Admin · Users. Everyone on Pockit with role, company, sign-up and last
 * sign-in. Make someone a manager (they may then create one company), suspend
 * or reactivate accounts. No contact data is loaded on this page.
 */
export default function AdminUsersScreen() {
  const allowed = useSuperAdminGate();
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [companies, setCompanies] = useState<AdminCompanyRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [pending, setPending] = useState<Pending | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setUsers(await getAdminUsers());
      setCompanies(await getCompanyList().catch(() => []));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load users.');
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (allowed) load();
    }, [allowed, load]),
  );

  const createdCount = useCallback((userId: string) => companies.filter((c) => c.creatorId === userId).length, [companies]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (users ?? []).filter((u) => {
      const okFilter = filter === 'all' || (filter === 'suspended' ? u.status === 'suspended' : roleOf(u) === filter);
      return okFilter && (!q || [u.fullName, u.email, u.company].filter(Boolean).join(' ').toLowerCase().includes(q));
    });
  }, [users, query, filter]);

  if (!allowed) return <GateFallback allowed={allowed} />;

  const count = (f: Filter) => (users ?? []).filter((u) => (f === 'all' ? true : f === 'suspended' ? u.status === 'suspended' : roleOf(u) === f)).length;

  const run = async (p: Pending, reason: SuspensionReason) => {
    if (p.kind === 'suspend') await setUserSuspension(p.user.userId, p.suspend, reason);
    else await setCompanyCreationAccess(p.user.userId, p.enable, reason);
    await load();
  };

  const name = (u: AdminUser) => u.fullName ?? u.email.split('@')[0];

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <PageHeader title="Users" subtitle="Everyone on Pockit. Make a person a manager so they can create their company, or suspend an account." />

      {error ? (
        <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} />
      ) : !users ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xl }} />
      ) : (
        <>
          <SearchBox value={query} onChange={setQuery} placeholder="Search name, email or company…" />
          <FilterChips<Filter>
            value={filter}
            onChange={setFilter}
            options={[
              { key: 'all', label: 'All', count: count('all') },
              { key: 'managers', label: 'Managers', count: count('managers') },
              { key: 'members', label: 'Team members', count: count('members') },
              { key: 'individuals', label: 'Individuals', count: count('individuals') },
              { key: 'suspended', label: 'Suspended', count: count('suspended') },
            ]}
          />
          <Panel>
            {shown.length === 0 ? (
              <Text style={ui.empty}>No user matches.</Text>
            ) : (
              shown.map((u, i) => {
                const role = roleOf(u);
                const made = createdCount(u.userId);
                return (
                  <View key={u.userId} style={[ui.row, i > 0 && ui.divider]}>
                    <Avatar name={name(u)} size={38} />
                    <View style={ui.rowMain}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm }}>
                        <Text style={ui.rowTitle} numberOfLines={1}>{name(u)}</Text>
                        {role === 'owner' && <Badge label="Owner" tone="dark" />}
                        {role === 'managers' && <Badge label={u.companyRole === 'admin' ? 'Company admin' : 'Manager · no company yet'} tone="dark" />}
                        {role === 'members' && <Badge label="Team member" />}
                        {u.status === 'suspended' && <Badge label={`Suspended · ${reasonText(u.suspensionReason)}`} tone="bad" />}
                        {u.authSyncState === 'reconciliation_failed' && <Badge label="Sign-in block failed — retry" tone="bad" />}
                      </View>
                      <Text style={ui.rowSub} numberOfLines={1}>{u.email}</Text>
                      <Text style={ui.rowSub} numberOfLines={1}>
                        {u.company ? (
                          <Text
                            style={ui.link}
                            onPress={() => {
                              const c = companies.find((x) => x.name === u.company);
                              if (c) router.navigate({ pathname: '/admin-companies', params: { company: c.orgId } } as unknown as Href);
                            }}
                          >
                            {u.company}
                          </Text>
                        ) : 'No company'}
                        {' · '}joined {shortDate(u.createdAt)} · last sign-in {ago(u.lastSignInAt).toLowerCase()}
                        {made ? ` · created ${made} ${made === 1 ? 'company' : 'companies'}` : ''}
                      </Text>
                    </View>
                    {!u.isSuperAdmin && (
                      <View style={ui.rowActions}>
                        {!u.company && (
                          <SmallButton
                            label={u.canCreateCompany ? 'Remove manager' : 'Make manager'}
                            icon="briefcase-outline"
                            onPress={() => setPending({ kind: 'manager', user: u, enable: !u.canCreateCompany })}
                          />
                        )}
                        <SmallButton
                          label={u.authSyncState !== 'in_sync' ? 'Retry' : u.status === 'active' ? 'Suspend' : 'Reactivate'}
                          danger={u.status === 'active' && u.authSyncState === 'in_sync'}
                          onPress={() =>
                            setPending({
                              kind: 'suspend',
                              user: u,
                              suspend: u.authSyncState !== 'in_sync' ? u.pendingDesiredState === 'suspended' : u.status === 'active',
                            })
                          }
                        />
                      </View>
                    )}
                  </View>
                );
              })
            )}
          </Panel>
          <Pressable onPress={() => router.navigate('/admin-audit' as Href)}>
            <Text style={ui.link}>See who did what in the Audit logs →</Text>
          </Pressable>
        </>
      )}

      {pending && (
        <ConfirmDialog
          visible
          title={
            pending.kind === 'suspend'
              ? `${pending.suspend ? 'Suspend' : 'Reactivate'} ${name(pending.user)}?`
              : pending.enable
                ? `Make ${name(pending.user)} a manager?`
                : `Remove ${name(pending.user)}'s manager access?`
          }
          message={
            pending.kind === 'suspend'
              ? pending.suspend
                ? 'They are signed out of Pockit and cannot sign in or use any data until you reactivate them.'
                : 'They can sign in and use Pockit again.'
              : pending.enable
                ? 'They will see "Create a company" on their Company page. After creating it, they become its admin and can invite their team.'
                : 'They will no longer be able to create a company.'
          }
          confirmLabel={pending.kind === 'suspend' ? (pending.suspend ? 'Suspend' : 'Reactivate') : pending.enable ? 'Make manager' : 'Remove access'}
          danger={pending.kind === 'suspend' && pending.suspend}
          askReason
          onConfirm={({ reason }) => run(pending, reason)}
          onClose={() => setPending(null)}
        />
      )}
    </ScrollView>
  );
}
