import { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { colors, radius, spacing } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import { getAdminGrowth, getAdminOverview, type AdminMonth, type AdminOverview } from '@/services/superAdminService';
import { GateFallback, PageHeader, Panel, Tile, ui, useSuperAdminGate } from '@/components/admin/AdminUI';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Super Admin · Reports: growth over time and usage / health numbers. */
export default function AdminReportsScreen() {
  const allowed = useSuperAdminGate();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [growth, setGrowth] = useState<AdminMonth[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [o, g] = await Promise.all([getAdminOverview(), getAdminGrowth(6)]);
      setOverview(o);
      setGrowth(g);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load reports.');
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (allowed) load();
    }, [allowed, load]),
  );

  if (!allowed) return <GateFallback allowed={allowed} />;

  const max = Math.max(1, ...growth.map((g) => Math.max(g.newUsers, g.newCompanies)));

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <PageHeader title="Reports" subtitle="Growth over time and how Pockit is being used." />

      {error ? (
        <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} />
      ) : !overview ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xl }} />
      ) : (
        <>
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

          <Text style={styles.group}>Accounts</Text>
          <View style={ui.tiles}>
            <Tile icon="people-outline" label="Total users" value={overview.users} sub={`${overview.newUsers30d} new in 30 days`} />
            <Tile icon="pulse-outline" label="Signed in (30 days)" value={overview.usersSignedIn30d} />
            <Tile icon="ban-outline" label="Suspended" value={overview.suspendedUsers + overview.suspendedCompanies} sub={`${overview.suspendedUsers} users · ${overview.suspendedCompanies} companies`} />
          </View>

          <Text style={styles.group}>Service health</Text>
          <View style={ui.tiles}>
            <Tile icon="scan-outline" label="Cards read on the website (30 days)" value={overview.ocrSuccess30d} sub={`${overview.ocrFailure30d} failed`} />
            <Tile icon="sync-outline" label="Sync failures (30 days)" value={overview.syncFailure30d} />
          </View>
          <Text style={ui.note}>Cards read in the Android app happen on the phone and aren't counted here.</Text>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  group: { fontSize: 13, fontWeight: '700', color: colors.textMuted, textTransform: 'uppercase', letterSpacing: 0.6, marginBottom: -spacing.sm },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: spacing.lg },
  dot: { width: 10, height: 10, borderRadius: 5 },
  chart: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.md, height: 220, padding: spacing.lg },
  chartCol: { flex: 1, alignItems: 'center', height: '100%' },
  bars: { flex: 1, width: '100%', flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'center', gap: 4 },
  bar: { width: '30%', maxWidth: 24, minHeight: 2, borderTopLeftRadius: radius.sm, borderTopRightRadius: radius.sm },
  chartLabel: { fontSize: 12, fontWeight: '600', color: colors.text, marginTop: 6 },
});
