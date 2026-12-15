import { useState } from 'react';
import { Alert, StyleSheet, Text, TextInput, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, radius, spacing } from '@/constants/theme';
import CustomButton from '@/components/CustomButton';
import { useAuth } from '@/auth/AuthProvider';
import { fullNameOf } from '@/auth/userName';
import {
  createTeamManagementApi,
  joinOrganization,
  normaliseInviteCode,
  TeamApiError,
  validateInviteCode,
} from '@/services/orgService';
import { isPockitApiConfigured } from '@/config/env';

/**
 * "Join your company" — shown on Home to anyone who is not in a company.
 * The only way in is the 8-character invite code a company admin created:
 * the server accepts it only if that code exists for that company, is not
 * revoked and has not expired. Any other code is refused.
 */
export default function JoinCompanyCard() {
  const { session } = useAuth();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const myName = fullNameOf(session) ?? session?.user.email?.split('@')[0] ?? 'Member';

  const join = async () => {
    const problem = validateInviteCode(code);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (session?.access_token && isPockitApiConfigured) {
        try {
          const joined = await createTeamManagementApi(session.access_token).joinTeam(code, myName);
          setCode('');
          Alert.alert(
            `You joined ${joined.team.name}`,
            `Company: ${joined.company.name}. Your contacts remain private until you choose to share them.`,
          );
          return;
        } catch (e) {
          if (!(e instanceof TeamApiError) || (e.status !== null && e.status !== 404)) throw e;
          // Existing company invite codes remain supported during migration.
        }
      }
      const org = await joinOrganization(code, myName);
      setCode('');
      Alert.alert(
        `You joined ${org.name}`,
        'Your contacts are still private. Share the ones you choose with your company from each contact, or when you save a new card.',
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not join. Check the code and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <View style={styles.icon}>
          <Ionicons name="business-outline" size={22} color={colors.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>Join your company</Text>
          <Text style={styles.sub}>Enter the invite code your manager or team lead sent you.</Text>
        </View>
      </View>

      <TextInput
        value={code}
        onChangeText={(t) => {
          setCode(normaliseInviteCode(t).slice(0, 8));
          setError(null);
        }}
        placeholder="8-character code, e.g. 7F3A9C21"
        placeholderTextColor={colors.textSubtle}
        autoCapitalize="characters"
        autoCorrect={false}
        maxLength={12}
        editable={!busy}
        style={styles.input}
        accessibilityLabel="Invite code"
        onSubmitEditing={join}
        returnKeyType="go"
      />
      {error && <Text style={styles.error}>{error}</Text>}
      <CustomButton title="Join company" icon="log-in-outline" onPress={join} loading={busy} disabled={busy || code.length < 8} />
      <Text style={styles.note}>Only a valid code from your company works. Your contacts stay private until you choose to share them.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, padding: spacing.lg, gap: spacing.md },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  icon: { width: 44, height: 44, borderRadius: radius.md, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Manrope_700Bold', color: colors.text, fontSize: 16 },
  sub: { fontFamily: 'Manrope_400Regular', color: colors.textMuted, fontSize: 13, lineHeight: 18, marginTop: 2 },
  input: {
    minHeight: 50,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: 3,
    color: colors.text,
    backgroundColor: colors.background,
  },
  error: { color: colors.danger, fontSize: 13 },
  note: { fontSize: 12, color: colors.textSubtle, lineHeight: 17 },
});
