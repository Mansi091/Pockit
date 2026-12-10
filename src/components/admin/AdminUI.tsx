import { useCallback, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, radius, spacing, typography } from '@/constants/theme';
import EmptyState from '@/components/EmptyState';
import CustomButton from '@/components/CustomButton';
import { isSuperAdmin } from '@/services/superAdminService';

type IconName = keyof typeof Ionicons.glyphMap;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const shortDate = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};

export const dateTime = (iso: string) => {
  const d = new Date(iso);
  const hh = d.getHours();
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${shortDate(iso)}, ${((hh + 11) % 12) + 1}:${mm} ${hh < 12 ? 'AM' : 'PM'}`;
};

export const ago = (iso: string | null) => {
  if (!iso) return 'Never';
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 30) return `${days} days ago`;
  return shortDate(iso);
};

/** Super Admin pages: asks the database, shows "Page not found" to anyone else (nothing hints the page exists). */
export function useSuperAdminGate(): boolean | null {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  useFocusEffect(
    useCallback(() => {
      let live = true;
      isSuperAdmin().then((ok) => live && setAllowed(ok));
      return () => {
        live = false;
      };
    }, []),
  );
  return allowed;
}

export function GateFallback({ allowed }: { allowed: boolean | null }) {
  if (allowed === null) return <ActivityIndicator color={colors.primary} style={{ marginTop: spacing.xxl }} />;
  return (
    <EmptyState
      icon="help-circle-outline"
      title="Page not found"
      message="This page doesn't exist."
      action={<CustomButton title="Go to Home" variant="outline" onPress={() => router.replace('/')} />}
    />
  );
}

export function PageHeader({ title, subtitle, right }: { title: string; subtitle?: string; right?: ReactNode }) {
  return (
    <View style={ui.header}>
      <View style={{ flex: 1, minWidth: 240 }}>
        <Text style={ui.title}>{title}</Text>
        {subtitle ? <Text style={ui.subtitle}>{subtitle}</Text> : null}
      </View>
      {right}
    </View>
  );
}

export function Tile({ icon, label, value, sub, onPress }: { icon: IconName; label: string; value: number | string; sub?: string; onPress?: () => void }) {
  const body = (
    <>
      <View style={ui.tileTop}>
        <Text style={ui.tileLabel}>{label}</Text>
        <Ionicons name={icon} size={18} color={colors.textMuted} />
      </View>
      <Text style={ui.tileValue}>{typeof value === 'number' ? value.toLocaleString() : value}</Text>
      {sub ? <Text style={ui.tileSub}>{sub}</Text> : null}
    </>
  );
  return onPress ? (
    <Pressable onPress={onPress} style={({ hovered }) => [ui.tile, hovered && { borderColor: colors.textSubtle }]} accessibilityRole="button">
      {body}
    </Pressable>
  ) : (
    <View style={ui.tile}>{body}</View>
  );
}

export function Panel({ title, action, children }: { title?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <View style={ui.panel}>
      {(title || action) && (
        <View style={ui.panelHead}>
          {title ? <Text style={ui.panelTitle}>{title}</Text> : <View />}
          {action}
        </View>
      )}
      {children}
    </View>
  );
}

export function Badge({ label, tone = 'neutral' }: { label: string; tone?: 'neutral' | 'good' | 'bad' | 'dark' }) {
  const t = {
    neutral: { bg: colors.surfaceMuted, fg: colors.textMuted },
    good: { bg: colors.successSoft, fg: colors.success },
    bad: { bg: colors.dangerSoft, fg: colors.danger },
    dark: { bg: colors.primary, fg: colors.textOnPrimary },
  }[tone];
  return (
    <View style={[ui.badge, { backgroundColor: t.bg }]}>
      <Text style={[ui.badgeText, { color: t.fg }]}>{label}</Text>
    </View>
  );
}

export function SmallButton({ label, onPress, danger, icon }: { label: string; onPress: () => void; danger?: boolean; icon?: IconName }) {
  return (
    <Pressable
      onPress={onPress}
      style={({ hovered }) => [ui.small, danger && { borderColor: colors.dangerSoft }, hovered && { backgroundColor: danger ? colors.dangerSoft : colors.surfaceMuted }]}
      accessibilityRole="button"
    >
      {icon ? <Ionicons name={icon} size={14} color={danger ? colors.danger : colors.text} /> : null}
      <Text style={[ui.smallText, danger && { color: colors.danger }]}>{label}</Text>
    </Pressable>
  );
}

export function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <View style={ui.searchWrap}>
      <Ionicons name="search" size={16} color={colors.textSubtle} />
      <TextInput value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={colors.textSubtle} style={ui.searchInput} />
    </View>
  );
}

export function FilterChips<K extends string>({ options, value, onChange }: { options: { key: K; label: string; count?: number }[]; value: K; onChange: (k: K) => void }) {
  return (
    <View style={ui.chips} accessibilityRole="tablist">
      {options.map((o) => {
        const on = o.key === value;
        return (
          <Pressable key={o.key} onPress={() => onChange(o.key)} style={[ui.chip, on && ui.chipOn]} accessibilityRole="tab" accessibilityState={{ selected: on }}>
            <Text style={[ui.chipText, on && { color: colors.textOnPrimary }]}>
              {o.label}
              {o.count !== undefined ? ` ${o.count}` : ''}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export const ui = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.lg, paddingBottom: spacing.xxl, gap: spacing.lg },
  header: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: spacing.md },
  title: typography.title,
  subtitle: { ...typography.body, color: colors.textMuted, marginTop: 4, lineHeight: 21 },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  tile: { flexGrow: 1, flexBasis: 190, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, padding: spacing.lg },
  tileTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.sm },
  tileLabel: { fontSize: 13, fontWeight: '600', color: colors.textMuted, flexShrink: 1 },
  tileValue: { fontSize: 32, fontWeight: '700', letterSpacing: -1, color: colors.text, marginTop: spacing.sm },
  tileSub: { fontSize: 12, color: colors.textMuted, marginTop: 2 },
  panel: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, overflow: 'hidden' },
  panelHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: spacing.lg, paddingBottom: spacing.sm },
  panelTitle: typography.heading,
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.md, paddingVertical: spacing.md, paddingHorizontal: spacing.lg },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  rowMain: { flex: 1, minWidth: 200 },
  rowTitle: { fontSize: 15, fontWeight: '700', color: colors.text },
  rowSub: { fontSize: 13, color: colors.textMuted, marginTop: 2, lineHeight: 18 },
  rowActions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, alignItems: 'center' },
  stat: { minWidth: 70, alignItems: 'flex-end' },
  statValue: { fontSize: 17, fontWeight: '700', color: colors.text },
  statLabel: { fontSize: 11, color: colors.textMuted },
  empty: { padding: spacing.lg, fontSize: 14, color: colors.textMuted },
  note: { ...typography.caption, lineHeight: 17 },
  link: { fontSize: 13, fontWeight: '700', color: colors.accent },
  badge: { borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2, alignSelf: 'flex-start' },
  badgeText: { fontSize: 11, fontWeight: '700' },
  small: { flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, paddingHorizontal: 10, paddingVertical: 6, backgroundColor: colors.surface },
  smallText: { fontSize: 12, fontWeight: '700', color: colors.text },
  searchWrap: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 46, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: spacing.md },
  searchInput: { flex: 1, fontSize: 15, color: colors.text, paddingVertical: 10 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: { minHeight: 34, justifyContent: 'center', paddingHorizontal: 12, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  chipOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  chipText: { fontSize: 13, fontWeight: '600', color: colors.text },
  back: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 4 },
  backText: { fontSize: 14, fontWeight: '600', color: colors.text },
});
