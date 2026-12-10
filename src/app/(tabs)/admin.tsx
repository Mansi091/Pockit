import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native';
import { router, useFocusEffect, type Href } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, spacing } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import { getAdminUsers, getCompanyList, type AdminCompanyRow, type AdminUser } from '@/services/superAdminService';
import { Badge, GateFallback, PageHeader, Panel, Tile, shortDate, ui, useSuperAdminGate } from '@/components/admin/AdminUI';

/**
 * Super Admin · Dashboard. Kept deliberately short: four numbers and the list
 * of companies. Activity lives in Audit logs; growth and technical numbers in
 * Reports.
 */
export default function SuperAdminDashboard() {
  const allowed = useSuperAdminGate();
  const [companies, setCompanies] = useState<AdminCompanyRow[] | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [c, u] = await Promise.all([getCompanyList(), getAdminUsers()]);
      setCompanies(c);
      setUsers(u);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the dashboard.');
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (allowed) load();
    }, [allowed, load]),
  );

  const kpi = useMemo(
    () => ({
      companies: companies?.length ?? 0,
      managers: users.filter((u) => !u.isSuperAdmin && (u.companyRole === 'admin' || u.canCreateCompany)).length,
      people: (companies ?? []).reduce((n, c) => n + c.members, 0),
      shared: (companies ?? []).reduce((n, c) => n + c.sharedContacts, 0),
    }),
    [companies, users],
  );

  if (!allowed) return <GateFallback allowed={allowed} />;

  const open = (c: AdminCompanyRow) => router.navigate({ pathname: '/admin-companies', params: { company: c.orgId } } as unknown as Href);

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <PageHeader title="Dashboard" />

      {error ? (
        <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} />
      ) : !companies ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xl }} />
      ) : (
        <>
          <View style={ui.tiles}>
            <Tile icon="business-outline" label="Companies" value={kpi.companies} onPress={() => router.navigate('/admin-companies' as Href)} />
            <Tile icon="briefcase-outline" label="Managers" value={kpi.managers} onPress={() => router.navigate('/admin-users' as Href)} />
            <Tile icon="people-outline" label="People in companies" value={kpi.people} onPress={() => router.navigate('/admin-users' as Href)} />
            <Tile icon="share-social-outline" label="Shared contacts" value={kpi.shared} />
          </View>

          <Panel title="Companies">
            {companies.length === 0 ? (
              <Text style={ui.empty}>No companies yet. Make someone a manager in People & teams; they then create their company.</Text>
            ) : (
              companies.map((c, i) => (
                <Pressable
                  key={c.orgId}
                  onPress={() => open(c)}
                  style={({ hovered }) => [ui.row, ui.divider, hovered && { backgroundColor: colors.surfaceMuted }]}
                  accessibilityRole="button"
                >
                  <View style={ui.rowMain}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
                      <Text style={ui.rowTitle} numberOfLines={1}>{c.name}</Text>
                      {c.status === 'suspended' && <Badge label="Suspended" tone="bad" />}
                    </View>
                    <Text style={ui.rowSub} numberOfLines={1}>Manager: {c.adminNames ?? '—'} · since {shortDate(c.createdAt)}</Text>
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
