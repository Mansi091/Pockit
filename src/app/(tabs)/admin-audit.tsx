import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, radius, spacing } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import { reasonText } from '@/components/admin/ConfirmDialog';
import {
  Badge, FilterChips, GateFallback, PageHeader, Panel, SearchBox, SmallButton, dateTime, ui, useSuperAdminGate,
} from '@/components/admin/AdminUI';
import { auditCategory, describeAudit, getAuditFeed, type AuditEntry } from '@/services/superAdminService';
import { downloadCsv } from '@/services/teamService';

type Filter = 'all' | 'companies' | 'members' | 'users' | 'system';
type IconName = keyof typeof Ionicons.glyphMap;

const ICON: Record<Exclude<Filter, 'all'>, IconName> = {
  companies: 'business-outline',
  members: 'people-outline',
  users: 'person-circle-outline',
  system: 'construct-outline',
};

const ROLE: Record<AuditEntry['actorRole'], string> = {
  super_admin: 'Super Admin',
  company_admin: 'Company admin',
  member: 'Member',
  system: 'System',
};

/** CSV cell: neutralise formulas (= + - @) and quote when needed. */
const cell = (v: string) => {
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * Super Admin · Audit logs. Every recorded platform action, newest first:
 * companies created / renamed / suspended, people joining, leaving or being
 * removed, role changes, invite codes, manager appointments, account
 * suspensions. Entries can't be edited or deleted by anyone.
 */
export default function AdminAuditScreen() {
  const allowed = useSuperAdminGate();
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');

  const load = useCallback(async () => {
    setError(null);
    try {
      const first = await getAuditFeed();
      setEntries(first);
      setMore(first.length >= 50);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the audit logs.');
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (allowed) load();
    }, [allowed, load]),
  );

  const loadMore = async () => {
    const last = entries?.at(-1);
    if (!last || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await getAuditFeed({ occurredAt: last.occurredAt, eventId: last.eventId });
      setEntries((cur) => [...(cur ?? []), ...next]);
      setMore(next.length >= 50);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load older entries.');
    } finally {
      setLoadingMore(false);
    }
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (entries ?? []).filter(
      (e) =>
        (filter === 'all' || auditCategory(e.action) === filter) &&
        (!q || [describeAudit(e), e.actorEmail, e.targetEmail, e.companyName].filter(Boolean).join(' ').toLowerCase().includes(q)),
    );
  }, [entries, query, filter]);

  if (!allowed) return <GateFallback allowed={allowed} />;

  const count = (f: Filter) => (entries ?? []).filter((e) => f === 'all' || auditCategory(e.action) === f).length;

  const exportCsv = () => {
    const head = ['When', 'What happened', 'Done by', 'Done by (email)', 'Role', 'Company', 'Person affected', 'Reason', 'Result'];
    const rows = shown.map((e) =>
      [
        dateTime(e.occurredAt), describeAudit(e), e.actorName ?? '', e.actorEmail ?? '', ROLE[e.actorRole], e.companyName ?? '',
        e.targetType === 'user' ? (e.targetEmail ?? e.targetName ?? '') : '', e.reasonCode ? reasonText(e.reasonCode) : '', e.outcome,
      ].map(cell).join(','),
    );
    downloadCsv(`pockit-audit-${new Date().toISOString().slice(0, 10)}.csv`, '﻿' + [head.join(','), ...rows].join('\r\n'));
  };

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <PageHeader
        title="Audit logs"
        subtitle="Who did what, and when. Entries are permanent: nobody, including you, can edit or delete them."
        right={Platform.OS === 'web' && shown.length > 0 ? <SmallButton label="Download (Excel)" icon="download-outline" onPress={exportCsv} /> : undefined}
      />

      {error && !entries ? (
        <EmptyState icon="warning-outline" title="Could not load" message={error} action={<CustomButton title="Try again" variant="outline" onPress={load} />} />
      ) : !entries ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xl }} />
      ) : (
        <>
          <SearchBox value={query} onChange={setQuery} placeholder="Search a person, email or company…" />
          <FilterChips<Filter>
            value={filter}
            onChange={setFilter}
            options={[
              { key: 'all', label: 'All', count: count('all') },
              { key: 'companies', label: 'Companies', count: count('companies') },
              { key: 'members', label: 'Joins & team changes', count: count('members') },
              { key: 'users', label: 'Accounts & managers', count: count('users') },
            ]}
          />
          <Panel>
            {shown.length === 0 ? (
              <Text style={ui.empty}>
                {entries.length ? 'No entry matches.' : 'Nothing recorded yet. Entries appear when companies are created, people join or leave, and admins take action.'}
              </Text>
            ) : (
              shown.map((e, i) => {
                const cat = auditCategory(e.action);
                return (
                  <View key={e.eventId} style={[ui.row, i > 0 && ui.divider, { alignItems: 'flex-start' }]}>
                    <View style={styles.icon}>
                      <Ionicons name={ICON[cat]} size={17} color={colors.textMuted} />
                    </View>
                    <View style={ui.rowMain}>
                      <Text style={styles.what}>{describeAudit(e)}</Text>
                      <Text style={ui.rowSub}>
                        {dateTime(e.occurredAt)}
                        {e.actorRole !== 'system' && e.actorEmail ? ` · by ${e.actorEmail}` : ''}
                        {e.reasonCode ? ` · reason: ${reasonText(e.reasonCode)}` : ''}
                      </Text>
                    </View>
                    <View style={{ alignItems: 'flex-end', gap: 4 }}>
                      <Badge label={ROLE[e.actorRole]} tone={e.actorRole === 'super_admin' ? 'dark' : 'neutral'} />
                      {e.outcome !== 'succeeded' && <Badge label={e.outcome === 'failed' ? 'Failed' : 'Pending'} tone="bad" />}
                    </View>
                  </View>
                );
              })
            )}
          </Panel>
          {more && entries.length > 0 && (
            <CustomButton title="Load older entries" variant="outline" loading={loadingMore} onPress={loadMore} />
          )}
          {error && <Text style={[ui.note, { color: colors.danger }]}>{error}</Text>}
          <Text style={ui.note}>
            Recorded from the day each type of logging was installed — earlier activity was never captured, so it can't be shown. Sign-ins are not logged here yet.
          </Text>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  icon: { width: 32, height: 32, borderRadius: radius.md, backgroundColor: colors.surfaceMuted, alignItems: 'center', justifyContent: 'center', marginTop: 2 },
  what: { fontSize: 14, fontWeight: '600', color: colors.text, lineHeight: 20 },
});
