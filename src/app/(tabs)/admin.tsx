import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, radius, spacing, typography } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import Avatar from '@/components/Avatar';
import {
  getAdminActivity, getAdminAuditEvents, getAdminCompanies, getAdminGrowth, getAdminOverview, getAdminUsers,
  isSuperAdmin, setCompanyCreationAccess, setCompanySuspension, setUserSuspension,
  type AdminActivity, type AdminAuditEvent, type AdminCompany, type AdminMonth, type AdminOverview, type AdminUser,
  type SuspensionReason,
} from '@/services/superAdminService';

type Tab = 'overview' | 'users' | 'companies' | 'audit' | 'activity' | 'security';
type Action =
  | { kind: 'user_status'; user: AdminUser; suspend: boolean }
  | { kind: 'company_status'; company: AdminCompany; suspend: boolean }
  | { kind: 'company_creation'; user: AdminUser; enabled: boolean };

const REASONS: { value: SuspensionReason; label: string }[] = [
  { value: 'policy_violation', label: 'Policy violation' },
  { value: 'security_risk', label: 'Security risk' },
  { value: 'billing_review', label: 'Billing review' },
  { value: 'legal_request', label: 'Legal request' },
  { value: 'user_requested', label: 'User requested' },
  { value: 'other', label: 'Other approved reason' },
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const reasonText = (value: string | null) => REASONS.find((item) => item.value === value)?.label ?? 'N/A';
const words = (value: string) => value.replaceAll('_', ' ');

function ago(iso: string | null) {
  if (!iso) return 'Never';
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 30) return `${days} days ago`;
  const date = new Date(iso);
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

export default function SuperAdminScreen() {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [growth, setGrowth] = useState<AdminMonth[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [companies, setCompanies] = useState<AdminCompany[]>([]);
  const [audit, setAudit] = useState<AdminAuditEvent[]>([]);
  const [activity, setActivity] = useState<AdminActivity[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [reason, setReason] = useState<SuspensionReason>('policy_violation');
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    const isAllowed = await isSuperAdmin();
    setAllowed(isAllowed);
    if (!isAllowed) return;
    try {
      const [o, g, u, c, a, events] = await Promise.all([
        getAdminOverview(), getAdminGrowth(), getAdminUsers(), getAdminCompanies(), getAdminAuditEvents(), getAdminActivity(),
      ]);
      setOverview(o); setGrowth(g); setUsers(u); setCompanies(c); setAudit(a); setActivity(events);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the Super Admin dashboard.');
    }
  }, []);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const filteredUsers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? users.filter((u) => [u.email, u.fullName, u.company].filter(Boolean).join(' ').toLowerCase().includes(q)) : users;
  }, [users, query]);
  const filteredCompanies = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? companies.filter((c) => c.name.toLowerCase().includes(q)) : companies;
  }, [companies, query]);
  const filteredAudit = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? audit.filter((e) => [e.action, e.actor_id, e.target_id, e.target_type, e.outcome, e.reason_code].join(' ').toLowerCase().includes(q)) : audit;
  }, [audit, query]);

  const submitAction = async () => {
    if (!action) return;
    setBusy(true); setActionError(null);
    try {
      if (action.kind === 'user_status') await setUserSuspension(action.user.userId, action.suspend, reason);
      else if (action.kind === 'company_status') await setCompanySuspension(action.company.orgId, action.suspend, reason);
      else await setCompanyCreationAccess(action.user.userId, action.enabled, reason);
      setAction(null);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'The action could not be completed.');
    } finally {
      setBusy(false);
    }
  };

  const loadMoreAudit = async () => {
    const last = audit.at(-1);
    if (!last || loadingMore) return;
    setLoadingMore(true);
    try {
      const more = await getAdminAuditEvents({ occurred_at: last.occurred_at, event_id: last.event_id });
      setAudit((current) => [...current, ...more]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load more audit entries.');
    } finally { setLoadingMore(false); }
  };

  if (allowed === null) return <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xxl }} />;
  if (!allowed) return <EmptyState icon="help-circle-outline" title="Page not found" message="This page does not exist." action={<CustomButton title="Go to Home" variant="outline" onPress={() => router.replace('/')} />} />;

  const tabs: { key: Tab; label: string; count?: number }[] = [
    { key: 'overview', label: 'Overview' }, { key: 'users', label: 'Users', count: users.length },
    { key: 'companies', label: 'Companies', count: companies.length }, { key: 'audit', label: 'Audit' },
    { key: 'activity', label: 'Activity' }, { key: 'security', label: 'Security' },
  ];

  return (
    <>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.hero}>
          <Text style={styles.badge}>SUPER ADMIN</Text>
          <Text style={styles.title}>Platform control center</Text>
          <Text style={styles.subtitle}>Manage account and company access, review platform activity and audit history. Private contact details, card images, notes and follow-ups are not shown here.</Text>
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tabScroll} contentContainerStyle={styles.tabStrip}>
          {tabs.map((item) => <Pressable key={item.key} onPress={() => { setTab(item.key); setQuery(''); }} style={[styles.tab, tab === item.key && styles.tabOn]} accessibilityRole="tab" accessibilityState={{ selected: tab === item.key }}>
            <Text style={[styles.tabText, tab === item.key && styles.tabTextOn]}>{item.label}{item.count ? ` (${item.count})` : ''}</Text>
          </Pressable>)}
        </ScrollView>

        {error ? <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} /> : !overview ? <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xl }} /> : (
          <>
            {tab === 'overview' && <View style={{ gap: spacing.md }}>
              <View style={styles.tiles}>
                <Tile label="Total users" value={overview.users} detail={`${overview.newUsers30d} new in 30 days`} />
                <Tile label="Active users" value={overview.activeUsers} detail={`${overview.suspendedUsers} suspended`} />
                <Tile label="Companies" value={overview.companies} detail={`${overview.activeCompanies} active; ${overview.suspendedCompanies} suspended`} />
                <Tile label="Users signed in" value={overview.usersSignedIn30d} detail="Unique accounts in the last 30 days" />
                <Tile label="OCR completed" value={overview.ocrSuccess30d} detail={`${overview.ocrFailure30d} failures in 30 days`} />
                <Tile label="Sync failures" value={overview.syncFailure30d} detail="Last 30 days" />
              </View>
              <View style={styles.list}>
                <Text style={styles.sectionTitle}>Growth by month</Text>
                {growth.map((item) => <Text key={item.month} style={styles.rowSub}>{MONTHS[Number(item.month.slice(5, 7)) - 1]} {item.month.slice(0, 4)} | {item.newUsers} users | {item.newCompanies} companies</Text>)}
              </View>
            </View>}

            {tab === 'users' && <View style={styles.stack}>
              <Search value={query} onChange={setQuery} placeholder="Search name, email or company" />
              {filteredUsers.map((u) => <View key={u.userId} style={styles.entity}>
                <Avatar name={u.fullName ?? u.email} size={38} />
                <View style={styles.main}>
                  <Text style={styles.rowTitle}>{u.fullName ?? u.email.split('@')[0]}</Text>
                  <Text style={styles.rowSub}>{u.email} | {roleLabel(u)}{u.company ? ` at ${u.company}` : ''} | joined {ago(u.createdAt)}</Text>
                  <Text style={styles.rowSub}>Status: {u.status}{u.suspensionReason ? ` | ${reasonText(u.suspensionReason)}` : ''}{u.authSyncState !== 'in_sync' ? ` | Auth: ${words(u.authSyncState)}` : ''}</Text>
                </View>
                {!u.isSuperAdmin && <View style={styles.actions}>
                  <ActionButton label={u.authSyncState !== 'in_sync' ? `Retry ${u.pendingDesiredState === 'suspended' ? 'suspension' : 'reactivation'}` : u.status === 'active' ? 'Suspend' : 'Reactivate'} onPress={() => setAction({ kind: 'user_status', user: u, suspend: u.authSyncState !== 'in_sync' ? u.pendingDesiredState === 'suspended' : u.status === 'active' })} />
                  {!u.company && <ActionButton label={u.canCreateCompany ? 'Remove company access' : 'Enable company creation'} onPress={() => setAction({ kind: 'company_creation', user: u, enabled: !u.canCreateCompany })} />}
                </View>}
              </View>)}
              <Text style={styles.note}>Account metadata only; no contact contents or card images are returned.</Text>
            </View>}

            {tab === 'companies' && <View style={styles.stack}>
              <Search value={query} onChange={setQuery} placeholder="Search companies" />
              {filteredCompanies.map((c) => <View key={c.orgId} style={styles.entity}>
                <View style={styles.main}><Text style={styles.rowTitle}>{c.name}</Text><Text style={styles.rowSub}>{c.members} members | {c.admins} admins | {c.sharedContacts} shared contacts</Text><Text style={styles.rowSub}>Status: {c.status}{c.suspensionReason ? ` | ${reasonText(c.suspensionReason)}` : ''}</Text></View>
                <ActionButton label={c.status === 'active' ? 'Suspend company' : 'Reactivate'} onPress={() => setAction({ kind: 'company_status', company: c, suspend: c.status === 'active' })} />
              </View>)}
              <Text style={styles.note}>Only contacts employees explicitly shared are counted. This module cannot open contact records.</Text>
            </View>}

            {tab === 'audit' && <View style={styles.stack}>
              <Search value={query} onChange={setQuery} placeholder="Filter action, actor, target or reason" />
              {filteredAudit.map((event) => <View key={event.event_id} style={styles.auditRow}>
                <Text style={styles.rowTitle}>{words(event.action)} | {event.outcome}</Text>
                <Text style={styles.rowSub}>Actor: {event.actor_role === 'system' ? 'System' : actorName(event.actor_id, users)}</Text>
                <Text style={styles.rowSub}>Target: {targetName(event, users, companies)}</Text>
                <Text style={styles.rowSub}>{new Date(event.occurred_at).toLocaleString()} | Reason: {reasonText(event.reason_code)}</Text>
              </View>)}
              {audit.length >= 50 && <CustomButton title={loadingMore ? 'Loading...' : 'Load older events'} variant="outline" onPress={loadMoreAudit} loading={loadingMore} />}
              <Text style={styles.note}>Append-only audit entries contain approved reason codes and no contact data or free-form notes.</Text>
            </View>}

            {tab === 'activity' && <View style={styles.stack}>
              {activity.map((item) => <View key={`${item.source}-${item.event_type}`} style={styles.entity}>
                <View style={styles.main}><Text style={styles.rowTitle}>{words(item.event_type)}</Text><Text style={styles.rowSub}>Source: {item.source} | Last event: {ago(item.last_occurred_at)}</Text></View>
                <Text style={styles.count}>{item.event_count}</Text>
              </View>)}
              <Text style={styles.note}>Sign-in totals are unique accounts with a successful sign-in during the last 30 days. Failed sign-in history depends on Supabase Auth audit-log settings.</Text>
            </View>}

            {tab === 'security' && <View style={styles.stack}>
              <Info title="Three modules" body="Individual, Company Admin and Super Admin. No separate Platform Admin role exists." />
              <Info title="Backend permissions" body="Restrictive RLS policies and guarded database functions enforce access. Hiding a screen is not the security boundary." />
              <Info title="Private data" body="Super Admin views account/company metadata, aggregate counts and system events only. Private contacts, cards, notes and follow-ups are excluded." />
              <Info title="Deployment" body="This screen depends on migration 0010 and the admin-user-status Edge Function. Neither has been deployed from this workspace." />
            </View>}
          </>
        )}
      </ScrollView>

      <Modal visible={!!action} transparent animationType="fade" onRequestClose={() => { if (!busy) setAction(null); }}>
        <View style={styles.backdrop}><View style={styles.modal}>
          <Text style={styles.modalTitle}>{actionTitle(action)}</Text>
          <Text style={styles.note}>Choose the reason to record in the audit trail.</Text>
          {REASONS.map((item) => <Pressable key={item.value} onPress={() => setReason(item.value)} style={styles.reason} accessibilityRole="radio" accessibilityState={{ selected: reason === item.value }}>
            <Text style={styles.reasonText}>{reason === item.value ? '(x)' : '( )'} {item.label}</Text>
          </Pressable>)}
          {actionError && <Text style={styles.error}>{actionError}</Text>}
          <View style={styles.buttons}><CustomButton title="Cancel" variant="outline" disabled={busy} onPress={() => setAction(null)} style={{ flex: 1 }} /><CustomButton title={busy ? 'Saving...' : 'Confirm'} loading={busy} disabled={busy} onPress={submitAction} style={{ flex: 1 }} /></View>
        </View></View>
      </Modal>
    </>
  );
}

function Tile({ label, value, detail }: { label: string; value: number; detail: string }) { return <View style={styles.tile}><Text style={styles.tileLabel}>{label}</Text><Text style={styles.tileValue}>{value.toLocaleString()}</Text><Text style={styles.tileDetail}>{detail}</Text></View>; }
function Search({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) { return <TextInput value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={colors.textSubtle} style={styles.search} />; }
function ActionButton({ label, onPress }: { label: string; onPress: () => void }) { return <Pressable onPress={onPress} style={styles.action}><Text style={styles.actionText}>{label}</Text></Pressable>; }
function Info({ title, body }: { title: string; body: string }) { return <View style={styles.list}><Text style={styles.rowTitle}>{title}</Text><Text style={styles.rowSub}>{body}</Text></View>; }
function actorName(id: string | null, users: AdminUser[]) { return users.find((u) => u.userId === id)?.email ?? shortId(id); }
function roleLabel(user: AdminUser) { return user.isSuperAdmin ? 'Super Admin' : user.companyRole === 'admin' ? 'Company Admin' : 'Individual'; }
function targetName(event: AdminAuditEvent, users: AdminUser[], companies: AdminCompany[]) {
  if (!event.target_id) return event.target_type;
  if (event.target_type === 'user') return users.find((u) => u.userId === event.target_id)?.email ?? shortId(event.target_id);
  if (event.target_type === 'company') return companies.find((c) => c.orgId === event.target_id)?.name ?? shortId(event.target_id);
  return event.target_type;
}
function shortId(id: string | null) { return id ? `${id.slice(0, 8)}...` : 'System'; }
function actionTitle(action: Action | null) {
  if (!action) return '';
  if (action.kind === 'user_status') return `${action.suspend ? 'Suspend' : 'Reactivate'} ${action.user.email}?`;
  if (action.kind === 'company_status') return `${action.suspend ? 'Suspend' : 'Reactivate'} ${action.company.name}?`;
  return `${action.enabled ? 'Enable' : 'Remove'} company creation for ${action.user.email}?`;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background }, content: { padding: spacing.lg, paddingBottom: spacing.xxl },
  hero: { marginBottom: spacing.lg }, badge: { alignSelf: 'flex-start', color: colors.textOnPrimary, backgroundColor: colors.primary, paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, fontSize: 10, fontWeight: '800', marginBottom: spacing.sm },
  title: typography.title, subtitle: { ...typography.body, color: colors.textMuted, marginTop: spacing.xs, lineHeight: 21 },
  tabScroll: { flexGrow: 0, marginBottom: spacing.lg }, tabStrip: { flexDirection: 'row', gap: spacing.xs, backgroundColor: colors.surfaceMuted, padding: 4, borderRadius: radius.md },
  tab: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.sm }, tabOn: { backgroundColor: colors.surface }, tabText: { color: colors.textMuted, fontSize: 13, fontWeight: '600' }, tabTextOn: { color: colors.text },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md }, tile: { flexGrow: 1, flexBasis: 190, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, padding: spacing.lg },
  tileLabel: { color: colors.textMuted, fontSize: 13, fontWeight: '600' }, tileValue: { color: colors.text, fontSize: 32, fontWeight: '700', marginTop: spacing.sm }, tileDetail: { color: colors.textMuted, fontSize: 12, marginTop: 3 },
  stack: { gap: spacing.md }, list: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.sm }, sectionTitle: typography.heading,
  search: { color: colors.text, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  entity: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md }, main: { flex: 1, minWidth: 0 }, rowTitle: { color: colors.text, fontSize: 14, fontWeight: '700' }, rowSub: { color: colors.textMuted, fontSize: 12, lineHeight: 18, marginTop: 3 }, actions: { alignItems: 'flex-end', gap: spacing.xs }, action: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, paddingHorizontal: spacing.sm, paddingVertical: 7, backgroundColor: colors.surface }, actionText: { color: colors.primary, fontSize: 11, fontWeight: '700' }, note: { color: colors.textMuted, fontSize: 12, lineHeight: 18 },
  auditRow: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md }, count: { color: colors.text, fontWeight: '800', fontSize: 20 },
  backdrop: { flex: 1, backgroundColor: '#0008', justifyContent: 'center', padding: spacing.lg }, modal: { width: '100%', maxWidth: 560, alignSelf: 'center', backgroundColor: colors.surface, borderRadius: radius.lg, padding: spacing.lg }, modalTitle: { ...typography.heading, color: colors.text }, reason: { paddingVertical: spacing.sm }, reasonText: { color: colors.text, fontSize: 14 }, buttons: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.md }, error: { color: colors.danger, fontSize: 13, marginTop: spacing.sm },
});
