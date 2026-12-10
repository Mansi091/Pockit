import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, type Href } from 'expo-router';
import { colors, radius, spacing } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import {
  describeAudit, getAdminGrowth, getAdminOverview, getAdminUsers, getAuditFeed, getCompanyList,
  type AdminMonth, type AdminOverview, type AdminUser, type AuditEntry, type AdminCompanyRow,
} from '@/services/superAdminService';
import { Badge, GateFallback, PageHeader, Panel, Tile, dateTime, shortDate, ui, useSuperAdminGate } from '@/components/admin/AdminUI';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Super Admin · Dashboard. Platform KPIs, growth, the latest audit entries and
 * the newest companies. Companies, Users and Audit logs have their own pages.
 * Numbers only: no private contact data is loaded here.
 */
export default function SuperAdminDashboard() {
  const allowed = useSuperAdminGate();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [growth, setGrowth] = useState<AdminMonth[]>([]);
  const [companies, setCompanies] = useState<AdminCompanyRow[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [partial, setPartial] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setPartial(null);
    try {
      const [o, g, u] = await Promise.all([getAdminOverview(), getAdminGrowth(6), getAdminUsers()]);
      setOverview(o);
      setGrowth(g);
      setUsers(u);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the dashboard.');
      return;
    }
    // Company list + readable audit come from 0011; the KPIs above still work without it.
    try {
      const [c, a] = await Promise.all([getCompanyList(), getAuditFeed()]);
      setCompanies(c);
      setAudit(a);
    } catch (e) {
      setPartial(e instanceof Error ? e.message : 'Some sections could not load.');
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (allowed) load();
    }, [allowed, load]),
  );

  const kpi = useMemo(() => {
    const managers = users.filter((u) => u.companyRole === 'admin' || u.canCreateCompany).length;
    const inCompanies = companies.reduce((n, c) => n + c.members, 0);
    const shared = companies.reduce((n, c) => n + c.sharedContacts, 0);
    return { managers, inCompanies, shared };
  }, [users, companies]);

  if (!allowed) return <GateFallback allowed={allowed} />;

  const max = Math.max(1, ...growth.map((g) => Math.max(g.newUsers, g.newCompanies)));

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <PageHeader title="Dashboard" subtitle="Everything happening on Pockit at a glance." />

      {error ? (
        <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} />
      ) : !overview ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xl }} />
      ) : (
        <>
          <View style={ui.tiles}>
            <Tile icon="people-outline" label="Users" value={overview.users} sub={`${overview.newUsers30d} new in 30 days`} onPress={() => router.navigate('/admin-users' as Href)} />
            <Tile icon="pulse-outline" label="Signed in (30 days)" value={overview.usersSignedIn30d} sub={`${overview.suspendedUsers} suspended`} />
            <Tile icon="business-outline" label="Companies" value={overview.companies} sub={`${overview.suspendedCompanies} suspended`} onPress={() => router.navigate('/admin-companies' as Href)} />
            <Tile icon="briefcase-outline" label="Managers" value={kpi.managers} sub="can create or run a company" />
            <Tile icon="person-add-outline" label="People in companies" value={kpi.inCompanies} sub="joined with an invite code" />
            <Tile icon="share-social-outline" label="Shared contacts" value={kpi.shared} sub="shared with companies" />
            <Tile icon="scan-outline" label="Cards read (30 days)" value={overview.ocrSuccess30d} sub={`${overview.ocrFailure30d} failed · website only`} />
            <Tile icon="sync-outline" label="Sync failures (30 days)" value={overview.syncFailure30d} />
          </View>

          {partial && <Text style={[ui.note, { color: colors.warning }]}>{partial}</Text>}

          <View style={styles.twoCol}>
            <View style={styles.col}>
              <Panel title="Recent activity" action={<Pressable onPress={() => router.navigate('/admin-audit' as Href)}><Text style={ui.link}>All audit logs →</Text></Pressable>}>
                {audit.length === 0 ? (
                  <Text style={ui.empty}>Nothing recorded yet. Activity appears here as people create and join companies.</Text>
                ) : (
                  audit.slice(0, 8).map((e, i) => (
                    <View key={e.eventId} style={[ui.row, i > 0 && ui.divider]}>
                      <View style={ui.rowMain}>
                        <Text style={styles.event} numberOfLines={2}>{describeAudit(e)}</Text>
                        <Text style={ui.rowSub}>{dateTime(e.occurredAt)}</Text>
                      </View>
                    </View>
                  ))
                )}
              </Panel>
            </View>

            <View style={styles.col}>
              <Panel title="Newest companies" action={<Pressable onPress={() => router.navigate('/admin-companies' as Href)}><Text style={ui.link}>All companies →</Text></Pressable>}>
                {companies.length === 0 ? (
                  <Text style={ui.empty}>No companies yet.</Text>
                ) : (
                  companies.slice(0, 6).map((c, i) => (
                    <Pressable
                      key={c.orgId}
                      onPress={() => router.navigate({ pathname: '/admin-companies', params: { company: c.orgId } } as unknown as Href)}
                      style={({ hovered }) => [ui.row, i > 0 && ui.divider, hovered && { backgroundColor: colors.surfaceMuted }]}
                    >
                      <View style={ui.rowMain}>
                        <Text style={ui.rowTitle} numberOfLines={1}>{c.name}</Text>
                        <Text style={ui.rowSub} numberOfLines={1}>by {c.creatorName ?? c.creatorEmail ?? 'unknown'} · {shortDate(c.createdAt)}</Text>
                      </View>
                      <Text style={ui.rowSub}>{c.members} people</Text>
                      {c.status === 'suspended' && <Badge label="Suspended" tone="bad" />}
                    </Pressable>
                  ))
                )}
              </Panel>
            </View>
          </View>

          <Panel title="Growth · last 6 months">
            <View style={styles.legend}>
              <View style={[styles.dot, { backgroundColor: colors.primary }]} />
              <Text style={ui.rowSub}>New users</Text>
              <View style={[styles.dot, { backgroundColor: '#A7B79A', marginLeft: spacing.md }]} />
              <Text style={ui.rowSub}>New companies</Text>
            </View>
            <View style={styles.chart}>
              {growth.map((g) => (
                <View key={g.month} style={styles.chartCol}>
                  <View style={styles.bars}>
                    <View style={[styles.bar, { height: `${(g.newUsers / max) * 100}%`, backgroundColor: colors.primary }]} />
                    <View style={[styles.bar, { height: `${(g.newCompanies / max) * 100}%`, backgroundColor: '#A7B79A' }]} />
                  </View>
                  <Text style={styles.chartLabel}>{MONTHS[Number(g.month.slice(5, 7)) - 1]}</Text>
                  <Text style={ui.rowSub}>{g.newUsers} · {g.newCompanies}</Text>
                </View>
              ))}
            </View>
          </Panel>

          <Text style={ui.note}>
            You see account and company information and the contacts people shared with their companies — never private contacts, notes or follow-ups.
          </Text>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  twoCol: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.lg },
  col: { flexGrow: 1, flexBasis: 360, minWidth: 0 },
  event: { fontSize: 14, color: colors.text, fontWeight: '600', lineHeight: 20 },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: spacing.lg },
  dot: { width: 10, height: 10, borderRadius: 5 },
  chart: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.md, height: 190, padding: spacing.lg },
  chartCol: { flex: 1, alignItems: 'center', height: '100%' },
  bars: { flex: 1, width: '100%', flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'center', gap: 4 },
  bar: { width: '30%', maxWidth: 22, minHeight: 2, borderTopLeftRadius: radius.sm, borderTopRightRadius: radius.sm },
  chartLabel: { fontSize: 12, fontWeight: '600', color: colors.text, marginTop: 6 },
});
