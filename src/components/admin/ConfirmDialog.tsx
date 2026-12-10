import { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, radius, spacing, typography } from '@/constants/theme';
import CustomButton from '@/components/CustomButton';
import type { SuspensionReason } from '@/services/superAdminService';

export const REASONS: { value: SuspensionReason; label: string }[] = [
  { value: 'policy_violation', label: 'Policy violation' },
  { value: 'security_risk', label: 'Security risk' },
  { value: 'billing_review', label: 'Billing review' },
  { value: 'legal_request', label: 'Legal request' },
  { value: 'user_requested', label: 'Requested by the user' },
  { value: 'other', label: 'Other' },
];

export const reasonText = (value: string | null) => REASONS.find((r) => r.value === value)?.label ?? '—';

/**
 * Confirmation for Super Admin actions. Optional reason picker (recorded in the
 * audit log) or text field (rename). Shows the server's error inline.
 */
export default function ConfirmDialog({
  visible,
  title,
  message,
  confirmLabel = 'Confirm',
  danger,
  askReason,
  textInput,
  onConfirm,
  onClose,
}: {
  visible: boolean;
  title: string;
  message?: string;
  confirmLabel?: string;
  danger?: boolean;
  askReason?: boolean;
  textInput?: { label: string; initial: string };
  onConfirm: (input: { reason: SuspensionReason; text: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState<SuspensionReason>('policy_violation');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setReason('policy_violation');
      setText(textInput?.initial ?? '');
      setError(null);
      setBusy(false);
    }
  }, [visible, textInput?.initial]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm({ reason, text });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The action could not be completed.');
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={() => {
        if (!busy) onClose();
      }}>
      <View style={styles.backdrop}>
        <View style={styles.card} accessibilityRole="alert">
          <Text style={styles.title}>{title}</Text>
          {message ? <Text style={styles.message}>{message}</Text> : null}

          {textInput && (
            <View style={{ gap: 6 }}>
              <Text style={styles.label}>{textInput.label}</Text>
              <TextInput value={text} onChangeText={setText} style={styles.input} autoFocus editable={!busy} />
            </View>
          )}

          {askReason && (
            <View style={{ gap: 2 }}>
              <Text style={styles.label}>Reason (saved in the audit log)</Text>
              {REASONS.map((r) => {
                const on = reason === r.value;
                return (
                  <Pressable key={r.value} onPress={() => setReason(r.value)} style={styles.reason} accessibilityRole="radio" accessibilityState={{ selected: on }}>
                    <Ionicons name={on ? 'radio-button-on' : 'radio-button-off'} size={18} color={on ? colors.primary : colors.textSubtle} />
                    <Text style={styles.reasonText}>{r.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          )}

          {error && <Text style={styles.error}>{error}</Text>}

          <View style={styles.buttons}>
            <CustomButton title="Cancel" variant="outline" disabled={busy} onPress={onClose} style={{ flex: 1 }} />
            <CustomButton
              title={confirmLabel}
              variant={danger ? 'danger' : 'primary'}
              loading={busy}
              disabled={busy || (!!textInput && text.trim().length < 2)}
              onPress={confirm}
              style={{ flex: 1 }}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: spacing.lg },
  card: { width: '100%', maxWidth: 480, alignSelf: 'center', backgroundColor: colors.surface, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.md },
  title: typography.heading,
  message: { ...typography.body, color: colors.textMuted, lineHeight: 21 },
  label: { ...typography.label },
  input: { minHeight: 46, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: spacing.md, fontSize: 15, color: colors.text, backgroundColor: colors.background },
  reason: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: 6 },
  reasonText: { fontSize: 14, color: colors.text },
  error: { color: colors.danger, fontSize: 13 },
  buttons: { flexDirection: 'row', gap: spacing.sm },
});
