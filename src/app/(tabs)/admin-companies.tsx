import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, spacing } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import Avatar from '@/components/Avatar';
import ConfirmDialog from '@/components/admin/ConfirmDialog';
import SharedContactsBrowser from '@/components/team/SharedContactsBrowser';
import {
  Badge, FilterChips, GateFallback, PageHeader, Panel, SearchBox, SmallButton, Tile, dateTime, shortDate, ui, useSuperAdminGate,
} from '@/components/admin/AdminUI';
import {
  describeAudit, getAuditFeed, getCompanyList, getCompanyMembers, removeCompanyMember, renameCompany,
  setCompanyMemberRole, setCompanySuspension,
  type AdminCompanyMember, type AdminCompanyRow, type AuditEntry, type SuspensionReason,
} from '@/services/superAdminService';
import { contactsToCsv, downloadCsv, exportFileName, getSharedContacts, type SharedContact } from '@/services/teamService';

type Filter = 'all' | 'active' | 'suspended';

/**
 * Super Admin · Companies. Every company with its creator, admins, members and
 * shared-contact count. Open one to manage it: rename, suspend / reactivate,
 * change roles, remove members, and read the contacts its team SHARED.
 */
export default function AdminCompaniesScreen() {
  const allowed = useSuperAdminGate();
  const { company } = useLocalSearchParams<{ company?: string }>();
  const [list, setList] = useState<AdminCompanyRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');

  const load = useCallback(async () => {
    setError(null);
    try {
      setList(await getCompanyList());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load companies.');
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (allowed) load();
    }, [allowed, load]),
  );

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (list ?? []).filter(
      (c) =>
        (filter === 'all' || c.status === filter) &&
        (!q || [c.name, c.creatorName, c.creatorEmail, c.adminNames].filter(Boolean).join(' ').toLowerCase().includes(q)),
    );
  }, [list, query, filter]);

  if (!allowed) return <GateFallback allowed={allowed} />;

  const selected = company && list ? list.find((c) => c.orgId === company) : undefined;
  if (company && selected) {
    return <CompanyDetail company={selected} onBack={() => router.setParams({ company: undefined })} onChanged={load} />;
  }

  const counts = {
    all: list?.length ?? 0,
    active: list?.filter((c) => c.status === 'active').length ?? 0,
    suspended: list?.filter((c) => c.status === 'suspended').length ?? 0,
  };

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <PageHeader title="Companies" subtitle="Every company created on Pockit, who created it and how many people joined. Click a company to manage it." />

      {error ? (
        <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} />
      ) : !list ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xl }} />
      ) : (
        <>
          <SearchBox value={query} onChange={setQuery} placeholder="Search company, creator or admin…" />
          <FilterChips<Filter>
            value={filter}
            onChange={setFilter}
            options={[
              { key: 'all', label: 'All', count: counts.all },
              { key: 'active', label: 'Active', count: counts.active },
              { key: 'suspended', label: 'Suspended', count: counts.suspended },
            ]}
          />
          <Panel>
            {shown.length === 0 ? (
              <Text style={ui.empty}>{list.length ? 'No company matches.' : 'No companies yet. A manager creates one from Company → Create a company.'}</Text>
            ) : (
              shown.map((c, i) => (
                <Pressable
                  key={c.orgId}
                  onPress={() => router.setParams({ company: c.orgId })}
                  style={({ hovered }) => [ui.row, i > 0 && ui.divider, hovered && { backgroundColor: colors.surfaceMuted }]}
                  accessibilityRole="button"
                >
                  <View style={ui.rowMain}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                      <Text style={ui.rowTitle} numberOfLines={1}>{c.name}</Text>
                      {c.status === 'suspended' && <Badge label="Suspended" tone="bad" />}
                    </View>
                    <Text style={ui.rowSub} numberOfLines={1}>
                      Created by {c.creatorName ?? '—'}{c.creatorEmail ? ` (${c.creatorEmail})` : ''} · {shortDate(c.createdAt)}
                    </Text>
                    <Text style={ui.rowSub} numberOfLines={1}>Admin: {c.adminNames ?? '—'}</Text>
                  </View>
                  <View style={ui.stat}><Text style={ui.statValue}>{c.members}</Text><Text style={ui.statLabel}>people</Text></View>
                  <View style={ui.stat}><Text style={ui.statValue}>{c.sharedContacts}</Text><Text style={ui.statLabel}>shared</Text></View>
                  <Ionicons name="chevron-forward" size={18} color={colors.textSubtle} />
                </Pressable>
              ))
            )}
          </Panel>
        </>
      )}
    </ScrollView>
  );
}

type Pending =
  | { kind: 'rename' }
  | { kind: 'suspend'; suspend: boolean }
  | { kind: 'role'; member: AdminCompanyMember; role: 'admin' | 'member' }
  | { kind: 'remove'; member: AdminCompanyMember };

function CompanyDetail({ company, onBack, onChanged }: { company: AdminCompanyRow; onBack: () => void; onChanged: () => Promise<void> }) {
  const [members, setMembers] = useState<AdminCompanyMember[] | null>(null);
  const [contacts, setContacts] = useState<SharedContact[] | null>(null);
  const [activity, setActivity] = useState<AuditEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const m = await getCompanyMembers(company.orgId);
      setMembers(m);
      const [c, a] = await Promise.all([
        getSharedContacts(m.map((x) => x.userId)),
        getAuditFeed().catch(() => [] as AuditEntry[]),
      ]);
      setContacts(c);
      setActivity(a.filter((e) => e.companyId === company.orgId).slice(0, 10));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this company.');
    }
  }, [company.orgId]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const nameOf = useCallback((id: string) => members?.find((m) => m.userId === id)?.displayName ?? 'Unknown', [members]);
  const suspended = company.status === 'suspended';

  const run = async (p: Pending, input: { reason: SuspensionReason; text: string }) => {
    if (p.kind === 'rename') await renameCompany(company.orgId, input.text);
    else if (p.kind === 'suspend') await setCompanySuspension(company.orgId, p.suspend, input.reason);
    else if (p.kind === 'role') await setCompanyMemberRole(company.orgId, p.member.userId, p.role);
    else await removeCompanyMember(company.orgId, p.member.userId);
    await onChanged();
    await load();
  };

  const dialog = pending && {
    rename: { title: `Rename ${company.name}`, confirmLabel: 'Save name', textInput: { label: 'Company name', initial: company.name } },
    suspend: pending.kind === 'suspend' && {
      title: `${pending.suspend ? 'Suspend' : 'Reactivate'} ${company.name}?`,
      message: pending.suspend
        ? 'Nobody in this company can use company features (team page, sharing, joining) until you reactivate it. Their own contacts are kept.'
        : 'The company and its team page work again.',
      confirmLabel: pending.suspend ? 'Suspend company' : 'Reactivate',
      danger: pending.suspend,
      askReason: true,
    },
    role: pending.kind === 'role' && {
      title: `Make ${pending.member.displayName} ${pending.role === 'admin' ? 'an admin' : 'a member'}?`,
      message: pending.role === 'admin' ? 'Admins see the team and its shared contacts and can invite or remove people.' : 'They keep their contacts but lose admin access.',
      confirmLabel: 'Change role',
    },
    remove: pending.kind === 'remove' && {
      title: `Remove ${pending.member.displayName} from ${company.name}?`,
      message: 'Their contacts stay theirs but are no longer shared with this company. They can rejoin only with a new invite code.',
      confirmLabel: 'Remove',
      danger: true,
    },
  }[pending.kind];

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <Pressable onPress={onBack} style={ui.back} accessibilityRole="button">
        <Ionicons name="arrow-back" size={18} color={colors.text} />
        <Text style={ui.backText}>All companies</Text>
      </Pressable>

      <PageHeader
        title={company.name}
        subtitle={`Created by ${company.creatorName ?? '—'}${company.creatorEmail ? ` (${company.creatorEmail})` : ''} on ${shortDate(company.createdAt)}`}
        right={
          <View style={ui.rowActions}>
            {suspended ? <Badge label="Suspended" tone="bad" /> : <Badge label="Active" tone="good" />}
            <SmallButton label="Rename" icon="create-outline" onPress={() => setPending({ kind: 'rename' })} />
            <SmallButton
              label={suspended ? 'Reactivate' : 'Suspend'}
              icon={suspended ? 'play-outline' : 'pause-outline'}
              danger={!suspended}
              onPress={() => setPending({ kind: 'suspend', suspend: !suspended })}
            />
          </View>
        }
      />

      <View style={ui.tiles}>
        <Tile icon="people-outline" label="People in this company" value={members?.length ?? company.members} />
        <Tile icon="share-social-outline" label="Shared contacts" value={contacts?.length ?? company.sharedContacts} />
        <Tile icon="briefcase-outline" label="Admins" value={members?.filter((m) => m.role === 'admin').length ?? 0} sub={company.adminNames ?? undefined} />
      </View>

      {error ? (
        <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} />
      ) : !members ? (
        <ActivityIndicator color={colors.primary} />
      ) : (
        <>
          <Panel title="Team members">
            {members.map((m, i) => (
              <View key={m.userId} style={[ui.row, i > 0 && ui.divider]}>
                <Avatar name={m.displayName} size={38} />
                <View style={ui.rowMain}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                    <Text style={ui.rowTitle} numberOfLines={1}>{m.displayName}</Text>
                    <Badge label={m.role === 'admin' ? 'Admin' : 'Member'} tone={m.role === 'admin' ? 'dark' : 'neutral'} />
                    {m.accessState === 'suspended' && <Badge label="Suspended" tone="bad" />}
                  </View>
                  <Text style={ui.rowSub} numberOfLines={1}>{m.email} · joined {shortDate(m.joinedAt)}</Text>
                </View>
                <View style={ui.stat}><Text style={ui.statValue}>{m.sharedContacts}</Text><Text style={ui.statLabel}>shared</Text></View>
                <View style={ui.rowActions}>
                  <SmallButton
                    label={m.role === 'admin' ? 'Make member' : 'Make admin'}
                    onPress={() => setPending({ kind: 'role', member: m, role: m.role === 'admin' ? 'member' : 'admin' })}
                  />
                  <SmallButton label="Remove" danger onPress={() => setPending({ kind: 'remove', member: m })} />
                </View>
              </View>
            ))}
          </Panel>

          <Panel
            title={`Shared contacts${contacts ? ` (${contacts.length})` : ''}`}
            action={
              Platform.OS === 'web' && contacts && contacts.length > 0 ? (
                <SmallButton
                  label="Download (Excel)"
                  icon="download-outline"
                  onPress={() => downloadCsv(exportFileName(company.name), contactsToCsv(contacts, nameOf))}
                />
              ) : undefined
            }
          >
            <View style={{ padding: spacing.lg, paddingTop: spacing.sm, gap: spacing.md }}>
              {!contacts ? (
                <ActivityIndicator color={colors.primary} />
              ) : contacts.length === 0 ? (
                <Text style={ui.rowSub}>Nobody in this company has shared a contact yet.</Text>
              ) : (
                <SharedContactsBrowser list={contacts} ownerName={nameOf} />
              )}
            </View>
          </Panel>

          <Panel title="Recent activity in this company">
            {activity.length === 0 ? (
              <Text style={ui.empty}>No recorded activity yet.</Text>
            ) : (
              activity.map((e, i) => (
                <View key={e.eventId} style={[ui.row, i > 0 && ui.divider]}>
                  <View style={ui.rowMain}>
                    <Text style={[ui.rowTitle, { fontWeight: '600', fontSize: 14 }]}>{describeAudit(e)}</Text>
                    <Text style={ui.rowSub}>{dateTime(e.occurredAt)}</Text>
                  </View>
                </View>
              ))
            )}
          </Panel>

          <Text style={ui.note}>Only contacts employees chose to share with this company are shown. Their private contacts, notes and follow-ups are never visible here.</Text>
        </>
      )}

      {pending && dialog && (
        <ConfirmDialog
          visible
          title={dialog.title}
          message={'message' in dialog ? dialog.message : undefined}
          confirmLabel={dialog.confirmLabel}
          danger={'danger' in dialog ? dialog.danger : false}
          askReason={'askReason' in dialog ? dialog.askReason : false}
          textInput={'textInput' in dialog ? dialog.textInput : undefined}
          onConfirm={(input) => run(pending, input)}
          onClose={() => setPending(null)}
        />
      )}
    </ScrollView>
  );
}
