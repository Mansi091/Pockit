/**
 * The tables the app syncs, and the only columns the API reads or writes.
 * MUST match src/sync/tables.ts in the app (a test checks this). Image
 * columns hold the storage path (<user-uuid>/<contact-id>[_back].jpg).
 */
const TS = ['created_at', 'updated_at', 'deleted_at'] as const;

export const SYNC_TABLES: Record<string, readonly string[]> = {
  contacts: [
    'person_name', 'company_name', 'designation', 'phone', 'email', 'website', 'address',
    'raw_ocr_text', 'is_favourite', 'shared_with_org', 'card_image_path', 'card_back_image_path', ...TS,
  ],
  categories: ['name', 'color', 'icon', 'position', ...TS],
  events: ['name', 'location', 'starts_on', 'ends_on', ...TS],
  contact_phones: ['contact_id', 'label', 'country_iso', 'calling_code', 'national_number', 'e164', 'raw_input', 'needs_review', 'extension', 'position', ...TS],
  contact_emails: ['contact_id', 'label', 'address', 'position', ...TS],
  contact_addresses: ['contact_id', 'label', 'full_address', 'city', 'state', 'country', 'postal_code', 'position', ...TS],
  contact_categories: ['contact_id', 'category_id', ...TS],
  event_contacts: ['event_id', 'contact_id', ...TS],
  interactions: ['contact_id', 'occurred_on', 'place', 'notes', ...TS],
  reminders: ['contact_id', 'title', 'due_at', 'completed_at', ...TS],
};

export const isSyncTable = (t: string): t is keyof typeof SYNC_TABLES => Object.hasOwn(SYNC_TABLES, t);
