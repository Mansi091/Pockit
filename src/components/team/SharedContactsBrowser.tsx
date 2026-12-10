import { useMemo, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, radius, spacing, typography } from '@/constants/theme';
import Avatar from '@/components/Avatar';
import { groupByCategory, type SharedContact } from '@/services/teamService';
import { ADDRESS_LABEL_TEXT, LABEL_TEXT } from '@/types/contact';

type IconName = keyof typeof Ionicons.glyphMap;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (iso: string) => {
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};

/**
 * Contacts shared with a company, with category chips ("All · Clients 3 ·
 * No category 1") and a search box. Used by the company admin's Team page and
 * by the Super Admin's company page — both see exactly the same shared contacts.
 */
export default function SharedContactsBrowser({
  list,
  ownerName,
  showCategories = true,
}: {
  list: SharedContact[];
  /** Set when contacts come from several people: each card says who shared it. */
  ownerName?: (id: string) => string;
  showCategories?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [cat, setCat] = useState<string | null>(null); // null = all
  const groups = useMemo(() => groupByCategory(list), [list]);
  const hasCategories = groups.some((g) => g.key !== '');

  const shown = useMemo(() => {
    const inCat = cat === null ? list : (groups.find((g) => g.key === cat)?.contacts ?? []);
    const q = query.trim().toLowerCase();
    if (!q) return inCat;
    return inCat.filter((c) =>
      [c.personName, c.companyName, c.designation, ...c.emails, ...c.phones.map((p) => p.number), ...c.events, ...c.categories.map((x) => x.name)]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [list, groups, cat, query]);

  return (
    <>
      {showCategories && hasCategories && (
        <View style={styles.chips} accessibilityRole="tablist">
          <Chip label="All" count={list.length} on={cat === null} onPress={() => setCat(null)} />
          {groups.map((g) => (
            <Chip key={g.key || 'none'} label={g.name} count={g.contacts.length} color={g.color} on={cat === g.key} onPress={() => setCat(g.key)} />
          ))}
        </View>
      )}
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder={`Search ${list.length} shared contact${list.length === 1 ? '' : 's'}…`}
        placeholderTextColor={colors.textSubtle}
        style={styles.search}
      />
      {shown.length === 0 && <Text style={styles.notice}>{query ? `No contact matches "${query}".` : 'No contacts here.'}</Text>}
      <View style={{ gap: spacing.md }}>
        {shown.map((c) => (
          <SharedContactCard key={c.id} c={c} sharedBy={ownerName?.(c.ownerId)} />
        ))}
      </View>
    </>
  );
}

function Chip({ label, count, color, on, onPress }: { label: string; count: number; color?: string | null; on: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      style={({ hovered }) => [styles.chip, on && styles.chipOn, !on && hovered && { backgroundColor: colors.surfaceMuted }]}
      accessibilityRole="tab"
      accessibilityState={{ selected: on }}
    >
      {color ? <View style={[styles.chipDot, { backgroundColor: color }]} /> : null}
      <Text style={[styles.chipText, on && { color: colors.textOnPrimary }]}>{label}</Text>
      <Text style={[styles.chipCount, on && { color: colors.textOnPrimary }]}>{count}</Text>
    </Pressable>
  );
}

/**
 * One shared contact, always in the same order:
 * Name (+ designation) → Company → Contact number → Email → Website → Address.
 * Every row is shown; "—" marks a detail the card didn't have.
 */
export function SharedContactCard({ c, sharedBy }: { c: SharedContact; sharedBy?: string }) {
  const url = (w: string) => (/^https?:\/\//i.test(w) ? w : `https://${w}`);
  return (
    <View style={styles.card}>
      <View style={styles.cardHead}>
        <Avatar name={c.personName} size={42} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.rowTitle} numberOfLines={1} selectable>{c.personName}</Text>
          {!!c.designation && <Text style={styles.rowSub} numberOfLines={2}>{c.designation}</Text>}
        </View>
        <View style={{ alignItems: 'flex-end', gap: 2 }}>
          <Text style={styles.saved}>Saved {day(c.savedAt)}</Text>
          {sharedBy ? <Text style={styles.saved}>by {sharedBy}</Text> : null}
        </View>
      </View>
      {c.categories.length > 0 && (
        <View style={styles.tagRow}>
          {c.categories.map((x) => (
            <View key={x.id} style={[styles.tag, { borderColor: x.color }]}>
              <View style={[styles.chipDot, { backgroundColor: x.color }]} />
              <Text style={styles.tagText}>{x.name}</Text>
            </View>
          ))}
        </View>
      )}
      <View style={styles.fields}>
        <Field icon="business-outline" label="Company" values={c.companyName ? [{ text: c.companyName }] : []} />
        <Field icon="call-outline" label="Contact number" values={c.phones.map((p) => ({ text: p.number, tag: LABEL_TEXT[p.label] }))} />
        <Field icon="mail-outline" label="Email" values={c.emails.map((e) => ({ text: e, onPress: () => Linking.openURL(`mailto:${e}`) }))} />
        <Field
          icon="globe-outline"
          label="Website"
          values={c.website ? [{ text: c.website, onPress: () => Linking.openURL(url(c.website!)) }] : []}
        />
        <Field
          icon="location-outline"
          label="Address"
          values={c.addresses.map((a) => ({ text: a.fullAddress, tag: a.label === 'other' ? undefined : ADDRESS_LABEL_TEXT[a.label] }))}
        />
        {c.events.length > 0 && <Field icon="calendar-outline" label="Met at" values={[{ text: c.events.join(', ') }]} />}
      </View>
    </View>
  );
}

type FieldValue = { text: string; tag?: string; onPress?: () => void };

function Field({ icon, label, values }: { icon: IconName; label: string; values: FieldValue[] }) {
  return (
    <View style={styles.field}>
      <View style={styles.fieldHead}>
        <Ionicons name={icon} size={15} color={colors.textMuted} />
        <Text style={styles.fieldLabel}>{label}</Text>
      </View>
      <View style={styles.fieldValues}>
        {values.length === 0 ? (
          <Text style={styles.fieldEmpty}>—</Text>
        ) : (
          values.map((v, i) => (
            <Text key={i} style={styles.fieldValue} selectable>
              <Text style={v.onPress && { color: colors.accent }} onPress={v.onPress}>
                {v.text}
              </Text>
              {v.tag ? <Text style={styles.fieldTag}>{`  ${v.tag}`}</Text> : null}
            </Text>
          ))
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  notice: { ...typography.caption, color: colors.warning },
  rowTitle: { fontSize: 15, fontWeight: '700', color: colors.text },
  rowSub: { fontSize: 13, color: colors.textMuted, marginTop: 2 },
  search: {
    minHeight: 46,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    fontSize: 15,
    color: colors.text,
  },
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, padding: spacing.lg, gap: spacing.md },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  saved: { fontSize: 12, color: colors.textSubtle },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 36, paddingHorizontal: 12, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  chipOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  chipDot: { width: 9, height: 9, borderRadius: 5 },
  chipText: { fontSize: 13, fontWeight: '600', color: colors.text },
  chipCount: { fontSize: 12, fontWeight: '700', color: colors.textMuted },
  tagRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: -4 },
  tag: { flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 },
  tagText: { fontSize: 12, fontWeight: '600', color: colors.text },
  fields: { gap: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: spacing.md },
  field: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', columnGap: spacing.md, rowGap: 2 },
  fieldHead: { flexDirection: 'row', alignItems: 'center', gap: 8, width: 150, paddingTop: 1 },
  fieldLabel: { fontSize: 13, color: colors.textMuted },
  fieldValues: { flex: 1, minWidth: 200, gap: 2 },
  fieldValue: { fontSize: 14, color: colors.text, lineHeight: 20 },
  fieldTag: { fontSize: 12, color: colors.textSubtle },
  fieldEmpty: { fontSize: 14, color: colors.textSubtle },
});
