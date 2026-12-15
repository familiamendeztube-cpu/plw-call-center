// Outreach Manager: every call goes to the outreach-admin edge function, which runs the database
// checks as the signed-in administrator. The browser never holds a server key and never names
// the reviewer: the server takes it from the login.
import { callStaffFunction } from '@/integrations/supabase/callStaffFunction';

export type ConsentStatus = 'opted_in' | 'opted_out' | 'unknown';
export type ConsentChannel =
  'website_form' | 'phone_call' | 'email_request' | 'written_agreement' | 'other';
export type ImportView = 'awaiting' | 'reserved' | 'imported' | 'failed' | 'reconciliation';
export type AuditKind =
  | 'lead_approval'
  | 'content_review'
  | 'consent_recorded'
  | 'consent_revoked'
  | 'import'
  | 'suppression'
  | 'admin_event';

export interface Overview {
  businesses: number;
  contacts: number;
  verified_contacts: number;
  leads_pending_review: number;
  contacts_with_active_consent: number;
  approved_leads: number;
  content_pending: number;
  content_approved: number;
  content_rejected: number;
  awaiting_import: number;
  importing: number;
  imported: number;
  import_failed: number;
  needs_reconciliation: number;
  suppressed: number;
  lead_status: Record<string, number>;
  excluded_internal_test: { leads: number; suppressions: number };
  generated_at: string;
}

export interface Page<T> {
  total: number;
  rows: T[];
}

export interface LeadRow {
  id: string;
  business_name: string | null;
  business_category: string | null;
  website: string | null;
  domain: string | null;
  city: string | null;
  state: string | null;
  lead_score: number | null;
  status: string;
  approved_for_outreach: boolean;
  created_at: string | null;
  contact_count: number;
  primary_count: number;
  last_approval_at: string | null;
  primary_contact: {
    id: string;
    email: string;
    full_name: string | null;
    verification_status: string | null;
    verification_details: string | null;
    consent_status: ConsentStatus;
    active_consent: boolean;
  } | null;
}

export interface ConsentEvidence {
  id: string;
  consent_channel: string;
  consent_scope?: string | null;
  consent_statement?: string | null;
  evidence_reference?: string | null;
  consent_given_at: string | null;
  recorded_by: string | null;
  recorded_at: string | null;
  revoked_at: string | null;
  revocation_reason: string | null;
}

export interface LeadContact {
  id: string;
  email: string;
  full_name: string | null;
  job_title: string | null;
  is_primary: boolean;
  verification_status: string | null;
  verification_details: string | null;
  consent_status: ConsentStatus;
  active_consent: boolean;
  suppressed: boolean;
  is_internal_test: boolean;
  evidence: ConsentEvidence[];
}

export interface EligibilityCondition {
  key: string;
  ok: boolean;
}

export interface LeadDetail {
  lead: Record<string, unknown> & {
    id: string;
    business_name: string | null;
    status: string;
    approved_for_outreach: boolean;
    is_internal_test: boolean;
  };
  contacts: LeadContact[];
  approvals: {
    id: string;
    contact_id: string;
    reviewed_by: string;
    reviewed_at: string;
    review_notes: string | null;
  }[];
  content: {
    id: string;
    review_status: string;
    import_status: string;
    personalized_opening: string;
    created_at: string;
  }[];
  eligibility: { primary_contact_id: string | null; conditions: EligibilityCondition[] };
}

export interface ContactRow {
  id: string;
  lead_id: string;
  email: string;
  full_name: string | null;
  job_title: string | null;
  verification_status: string | null;
  verification_details: string | null;
  consent_status: ConsentStatus;
  is_primary: boolean;
  active_consent: boolean;
  suppressed: boolean;
  evidence_count: number;
  last_evidence_at: string | null;
  business_name: string | null;
  city: string | null;
  state: string | null;
}

export interface ContentReview {
  id: string;
  campaign_id: string;
  contact_id: string;
  lead_id: string | null;
  business_name: string | null;
  business_category: string | null;
  city: string | null;
  state: string | null;
  website: string | null;
  rating: number | null;
  review_count: number | null;
  lead_score: number | null;
  contact_name: string | null;
  job_title: string | null;
  email: string;
  domain: string | null;
  personalized_opening: string;
  evidence_used: unknown;
  validation_warnings: unknown;
  word_count: number | null;
  recounted_words: number;
  review_status: 'pending_review' | 'approved' | 'rejected';
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_notes: string | null;
  import_status: string;
  instantly_lead_id: string | null;
  imported_at: string | null;
  import_error: string | null;
  import_reservation_id?: string | null;
  import_reserved_at: string | null;
  needs_reconciliation: boolean;
  reconcilable: boolean;
  created_at: string;
  is_internal_test: boolean;
}

export interface ContentPage extends Page<ContentReview> {
  counts: Record<'pending_review' | ImportView, number>;
}

export interface PreviewVariant {
  subject: string;
  body: string;
  disabled: boolean;
  unavailable: string[];
}

export interface ContentPreview {
  previewOnly: true;
  template:
    | { status: 'not_configured' | 'unavailable' }
    | { status: 'available' | 'empty'; campaignStatus: string; variants: PreviewVariant[] };
}

export interface SuppressionRow {
  email: string;
  reason: string | null;
  source: string | null;
  created_at: string | null;
  is_internal_test: boolean;
  business_name: string | null;
  revoked_consent: ConsentEvidence[];
}

export interface AuditRow {
  kind: AuditKind;
  at: string | null;
  actor: string | null;
  target_id: string | null;
  label: string | null;
  outcome: string | null;
  detail: Record<string, unknown>;
  is_internal_test: boolean;
}

const call = <T>(action: string, body: Record<string, unknown> = {}) =>
  callStaffFunction('outreach-admin', { action, ...body }) as Promise<T>;

export const outreachAdmin = {
  overview: () => call<Overview>('overview'),
  listLeads: (filters: {
    search?: string;
    status?: string;
    approval?: string;
    consent?: string;
    page: number;
  }) => call<Page<LeadRow>>('list_leads', dropEmpty(filters)),
  leadDetail: (leadId: string) => call<LeadDetail>('lead_detail', { leadId }),
  listContacts: (filters: { search?: string; consent?: string; page: number }) =>
    call<Page<ContactRow>>('list_contacts', dropEmpty(filters)),
  listContent: (filters: { reviewStatus?: string; importView?: ImportView; page: number }) =>
    call<ContentPage>('list_content', dropEmpty(filters)),
  preview: (reviewId: string) => call<ContentPreview>('content_preview', { reviewId }),
  listSuppressions: (filters: { search?: string; page: number }) =>
    call<Page<SuppressionRow>>('list_suppressions', dropEmpty(filters)),
  audit: async (kind?: AuditKind) => {
    const rows: unknown = await call<unknown>('audit', dropEmpty({ kind }));
    return Array.isArray(rows) ? (rows as AuditRow[]) : [];
  },
  approveLead: (leadId: string, contactId: string, notes: string) =>
    call('approve_lead', { leadId, contactId, notes }),
  recordConsent: (input: {
    contactId: string;
    channel: ConsentChannel;
    statement: string;
    evidenceReference: string;
    consentGivenAt: string;
  }) => call('record_consent', input),
  revokeConsent: (contactId: string, reason: string) =>
    call('revoke_consent', { contactId, reason }),
  reviewContent: (input: {
    reviewId: string;
    decision: 'approved' | 'rejected';
    notes: string;
    expectedOpening: string;
    evidenceGrounded: boolean;
    noUnsupportedClaims: boolean;
    noRepeatedPitch: boolean;
  }) => call('review_content', input),
  markForReconciliation: (input: {
    reviewId: string;
    reservationId: string;
    executionId: string;
    reason: string;
    executionStopped: boolean;
  }) => call('mark_for_reconciliation', input),
  reconcileImport: (reviewId: string, instantlyLeadId: string) =>
    call('reconcile_import', { reviewId, instantlyLeadId: instantlyLeadId.trim().toLowerCase() }),
};

/** The server refuses unknown fields; empty filters are simply left out. */
function dropEmpty(body: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(body).filter(([, value]) => value !== undefined && value !== '')
  );
}
