import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, type Href } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, radius, spacing } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import Avatar from '@/components/Avatar';
import OptionSheet from '@/components/OptionSheet';
import ConfirmDialog from '@/components/admin/ConfirmDialog';
import { Badge, GateFallback, PageHeader, SearchBox, SmallButton, ago, shortDate, ui, useSuperAdminGate } from '@/components/admin/AdminUI';
import {
  getAdminUsers, getCompanyList, getCompanyMembers, removeCompanyMember, setCompanyCreationAccess, setCompanyMemberRole,
  setUserSuspension,
  type AdminCompanyMember, type AdminCompanyRow, type AdminUser, type SuspensionReason,
} from '@/services/superAdminService';

/** One person in the tree: account info + (if in a company) their membership. */
interface Person {
  user: AdminUser;
  member?: AdminCompanyMember;
  company?: AdminCompanyRow;
}

type MenuOption = 'open_company' | 'make_manager' | 'remove_manager' | 'make_admin' | 'make_member' | 'remove' | 'suspend' | 'reactivate';
type Pending = { option: MenuOption; person: Person };

const LABEL: Record<MenuOption, string> = {
  open_company: 'Open their company',
  make_manager: 'Make manager (can create a company)',
  remove_manager: 'Remove manager access',
  make_admin: 'Make company admin',
  make_member: 'Make regular member',
  remove: 'Remove from company',
  suspend: 'Suspend account',
  reactivate: 'Reactivate account',
};

/**
 * Super Admin · People, shown as a hierarchy:
 *   Pockit owner → Companies (manager first, then team) → Managers without a
 *   company yet → Individuals.
 * One "Manage" button per person; every action asks for confirmation and is
 * written to the audit log.
 */
export default function AdminPeopleScreen() {
  const allowed = useSuperAdminGate();
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [companies, setCompanies] = useState<AdminCompanyRow[]>([]);
  const [members, setMembers] = useState<Record<string, AdminCompanyMember[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ individuals: true });
  const [menuFor, setMenuFor] = useState<Person | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [u, c] = await Promise.all([getAdminUsers(), getCompanyList()]);
      const m = await Promise.all(c.map((x) => getCompanyMembers(x.orgId).then((list) => [x.orgId, list] as const)));
      setUsers(u);
      setCompanies(c);
      setMembers(Object.fromEntries(m));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load people.');
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (allowed) load();
    }, [allowed, load]),
  );

  const tree = useMemo(() => {
    const byId = new Map((users ?? []).map((u) => [u.userId, u]));
    const inCompany = new Set<string>();
    const q = query.trim().toLowerCase();
    const match = (u: AdminUser) => !q || [u.fullName, u.email, u.company].filter(Boolean).join(' ').toLowerCase().includes(q);

    const teams = companies
      .map((c) => {
        const people: Person[] = [];
        for (const m of members[c.orgId] ?? []) {
          inCompany.add(m.userId);
          const user = byId.get(m.userId);
          if (user) people.push({ user, member: m, company: c });
        }
        const companyMatches = !q || c.name.toLowerCase().includes(q);
        return { company: c, people: companyMatches ? people : people.filter((p) => match(p.user)) };
      })
      .filter((t) => !q || t.company.name.toLowerCase().includes(q) || t.people.length > 0);

    const rest = (users ?? []).filter((u) => !inCompany.has(u.userId));
    return {
      owners: rest.filter((u) => u.isSuperAdmin && match(u)),
      teams,
      managers: rest.filter((u) => !u.isSuperAdmin && u.canCreateCompany && match(u)).map((user) => ({ user })),
      individuals: rest.filter((u) => !u.isSuperAdmin && !u.canCreateCompany && match(u)).map((user) => ({ user })),
    };
  }, [users, companies, members, query]);

  if (!allowed) return <GateFallback allowed={allowed} />;

  const isOpen = (key: string) => (query ? true : !collapsed[key]);
  const toggle = (key: string) => setCollapsed((c) => ({ ...c, [key]: !isOpen(key) }));

  const optionsFor = (p: Person): MenuOption[] => {
    const o: MenuOption[] = [];
    if (p.company) o.push('open_company', p.member?.role === 'admin' ? 'make_member' : 'make_admin', 'remove');
    else o.push(p.user.canCreateCompany ? 'remove_manager' : 'make_manager');
    o.push(p.user.status === 'suspended' ? 'reactivate' : 'suspend');
    return o;
  };

  const choose = (p: Person, option: MenuOption) => {
    if (option === 'open_company' && p.company) {
      router.navigate({ pathname: '/admin-companies', params: { company: p.company.orgId } } as unknown as Href);
      return;
    }
    setPending({ option, person: p });
  };

  const run = async ({ option, person }: Pending, reason: SuspensionReason) => {
    const { user, company } = person;
    if (option === 'make_manager' || option === 'remove_manager') await setCompanyCreationAccess(user.userId, option === 'make_manager', reason);
    else if (option === 'suspend' || option === 'reactivate') await setUserSuspension(user.userId, option === 'suspend', reason);
    else if (company && (option === 'make_admin' || option === 'make_member')) await setCompanyMemberRole(company.orgId, user.userId, option === 'make_admin' ? 'admin' : 'member');
    else if (company && option === 'remove') await removeCompanyMember(company.orgId, user.userId);
    await load();
  };

  const name = (u: AdminUser) => u.fullName ?? u.email.split('@')[0];
  const needsReason = (o: MenuOption) => ['make_manager', 'remove_manager', 'suspend', 'reactivate'].includes(o);
  const danger = (o: MenuOption) => o === 'suspend' || o === 'remove';

  const PersonRow = ({ p, last }: { p: Person; last?: boolean }) => (
    <View style={[styles.person, !last && styles.personDivider]}>
      <Avatar name={name(p.user)} size={34} />
      <View style={ui.rowMain}>
        <View style={styles.line}>
          <Text style={styles.personName} numberOfLines={1}>{name(p.user)}</Text>
          {p.member?.role === 'admin' && <Badge label="Manager" tone="dark" />}
          {!p.company && p.user.canCreateCompany && <Badge label="Manager · no company yet" tone="dark" />}
          {p.user.status === 'suspended' && <Badge label="Suspended" tone="bad" />}
        </View>
        <Text style={ui.rowSub} numberOfLines={1}>
          {p.user.email} · joined {shortDate(p.member?.joinedAt ?? p.user.createdAt)} · last seen {ago(p.user.lastSignInAt).toLowerCase()}
        </Text>
      </View>
      {p.member && (
        <View style={ui.stat}>
          <Text style={ui.statValue}>{p.member.sharedContacts}</Text>
          <Text style={ui.statLabel}>shared</Text>
        </View>
      )}
      {!p.user.isSuperAdmin && <SmallButton label="Manage" icon="ellipsis-horizontal" onPress={() => setMenuFor(p)} />}
    </View>
  );

  const Section = ({ id, icon, title, count, hint, children }: { id: string; icon: keyof typeof Ionicons.glyphMap; title: string; count: number; hint?: string; children: React.ReactNode }) => (
    <View style={styles.section}>
      <Pressable onPress={() => toggle(id)} style={styles.sectionHead} accessibilityRole="button" accessibilityState={{ expanded: isOpen(id) }}>
        <Ionicons name={isOpen(id) ? 'chevron-down' : 'chevron-forward'} size={18} color={colors.textMuted} />
        <Ionicons name={icon} size={18} color={colors.text} />
        <Text style={styles.sectionTitle}>{title}</Text>
        <Text style={styles.sectionCount}>{count}</Text>
        {hint ? <Text style={styles.sectionHint} numberOfLines={1}>{hint}</Text> : null}
      </Pressable>
      {isOpen(id) && <View style={styles.sectionBody}>{children}</View>}
    </View>
  );

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <PageHeader title="People & teams" subtitle="Who belongs where: each company with its manager and team, then managers without a company and individual users." />

      {error ? (
        <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} />
      ) : !users ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xl }} />
      ) : (
        <>
          <SearchBox value={query} onChange={setQuery} placeholder="Find a person or company…" />

          {/* Level 0: the platform owner */}
          <View style={styles.root}>
            <Ionicons name="shield-checkmark" size={18} color={colors.textOnPrimary} />
            <Text style={styles.rootTitle}>Pockit</Text>
            <Text style={styles.rootSub} numberOfLines={1}>
              Super Admin: {tree.owners.map((u) => name(u)).join(', ') || '—'}
            </Text>
          </View>

          {/* Level 1: companies → level 2: their people */}
          <Section id="companies" icon="business-outline" title="Companies" count={tree.teams.length}>
            {tree.teams.length === 0 ? (
              <Text style={ui.empty}>No companies yet. Make someone a manager (below), then they create their company.</Text>
            ) : (
              tree.teams.map(({ company, people }) => {
                const key = `c:${company.orgId}`;
                const open = isOpen(key);
                return (
                  <View key={company.orgId} style={styles.company}>
                    <View style={styles.companyHead}>
                      <Pressable
                        onPress={() => toggle(key)}
                        style={{ flexDirection: 'row', alignItems: 'center', flex: 1, minWidth: 200, gap: spacing.md }}
                        accessibilityRole="button"
                        accessibilityState={{ expanded: open }}
                      >
                        <Ionicons name={open ? 'chevron-down' : 'chevron-forward'} size={16} color={colors.textMuted} />
                        <View style={ui.rowMain}>
                          <View style={styles.line}>
                            <Text style={styles.companyName} numberOfLines={1}>{company.name}</Text>
                            {company.status === 'suspended' && <Badge label="Suspended" tone="bad" />}
                          </View>
                          <Text style={ui.rowSub} numberOfLines={1}>
                            Manager: {company.adminNames ?? '—'} · created {shortDate(company.createdAt)}
                          </Text>
                        </View>
                      </Pressable>
                      <View style={ui.stat}><Text style={ui.statValue}>{company.members}</Text><Text style={ui.statLabel}>people</Text></View>
                      <View style={ui.stat}><Text style={ui.statValue}>{company.sharedContacts}</Text><Text style={ui.statLabel}>shared</Text></View>
                      <SmallButton
                        label="Open"
                        icon="open-outline"
                        onPress={() => router.navigate({ pathname: '/admin-companies', params: { company: company.orgId } } as unknown as Href)}
                      />
                    </View>
                    {open && (
                      <View style={styles.branch}>
                        {people.length === 0 ? (
                          <Text style={ui.rowSub}>Nobody in this company.</Text>
                        ) : (
                          people.map((p, i) => <PersonRow key={p.user.userId} p={p} last={i === people.length - 1} />)
                        )}
                      </View>
                    )}
                  </View>
                );
              })
            )}
          </Section>

          <Section id="managers" icon="briefcase-outline" title="Managers without a company yet" count={tree.managers.length} hint="they can create one">
            {tree.managers.length === 0 ? (
              <Text style={ui.rowSub}>None. Use "Manage → Make manager" on an individual below.</Text>
            ) : (
              tree.managers.map((p, i) => <PersonRow key={p.user.userId} p={p} last={i === tree.managers.length - 1} />)
            )}
          </Section>

          <Section id="individuals" icon="person-outline" title="Individuals" count={tree.individuals.length} hint="not in any company">
            {tree.individuals.length === 0 ? (
              <Text style={ui.rowSub}>None.</Text>
            ) : (
              tree.individuals.map((p, i) => <PersonRow key={p.user.userId} p={p} last={i === tree.individuals.length - 1} />)
            )}
          </Section>

          <Text style={ui.note}>Every change here asks for confirmation and is recorded in the Audit logs.</Text>
        </>
      )}

      <OptionSheet<MenuOption>
        visible={!!menuFor}
        title={menuFor ? name(menuFor.user) : ''}
        options={menuFor ? optionsFor(menuFor) : []}
        labelOf={(o) => LABEL[o]}
        onSelect={(o) => {
          const p = menuFor;
          setMenuFor(null);
          if (p) setTimeout(() => choose(p, o), 200);
        }}
        onClose={() => setMenuFor(null)}
      />

      {pending && (
        <ConfirmDialog
          visible
          title={`${LABEL[pending.option]}: ${name(pending.person.user)}?`}
          message={
            {
              make_manager: 'They will see "Create a company" on their Company page. After creating it, they become its manager and can invite their team.',
              remove_manager: 'They will no longer be able to create a company.',
              make_admin: 'They will see this company\'s team and shared contacts and can invite or remove people.',
              make_member: 'They keep their contacts but lose manager access to this company.',
              remove: 'Their contacts stay theirs but are no longer shared with the company. They can rejoin only with a new invite code.',
              suspend: 'They are signed out and cannot use Pockit until you reactivate them.',
              reactivate: 'They can sign in and use Pockit again.',
              open_company: '',
            }[pending.option]
          }
          confirmLabel={LABEL[pending.option].split(' (')[0]}
          danger={danger(pending.option)}
          askReason={needsReason(pending.option)}
          onConfirm={({ reason }) => run(pending, reason)}
          onClose={() => setPending(null)}
        />
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, backgroundColor: colors.primary, borderRadius: radius.lg, paddingVertical: spacing.md, paddingHorizontal: spacing.lg },
  rootTitle: { fontSize: 16, fontWeight: '800', color: colors.textOnPrimary },
  rootSub: { flex: 1, fontSize: 13, color: '#D9DCD3' },
  section: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, overflow: 'hidden', marginLeft: spacing.lg },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.lg },
  sectionTitle: { fontSize: 16, fontWeight: '700', color: colors.text },
  sectionCount: { fontSize: 13, fontWeight: '700', color: colors.textMuted, backgroundColor: colors.surfaceMuted, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 1 },
  sectionHint: { flex: 1, fontSize: 13, color: colors.textSubtle },
  sectionBody: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, gap: spacing.sm },
  company: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, overflow: 'hidden' },
  companyHead: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.md, padding: spacing.md, backgroundColor: colors.background },
  companyName: { fontSize: 15, fontWeight: '700', color: colors.text },
  branch: { marginLeft: spacing.xl, borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: spacing.md, paddingVertical: spacing.sm },
  person: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.md, paddingVertical: spacing.sm },
  personDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  personName: { fontSize: 14, fontWeight: '700', color: colors.text },
  line: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.sm },
});
