// Outreach Manager: every call goes to the outreach-admin edge function, which runs the database
// checks as the signed-in administrator. The browser never holds a server key and never names
// the reviewer: the server takes it from the login.
import { callStaffFunction } from '@/integrations/supabase/callStaffFunction';

export type ConsentStatus = 'opted_in' | 'opted_out' | 'unknown';
export type ConsentChannel =
  'website_form' | 'phone_call' | 'email_request' | 'written_agreement' | 'other';
export type ImportView = 'awaiting' | 'authorized' | 'reserved' | 'imported' | 'failed' | 'reconciliation';
/** Why a contact may be emailed: genuine recorded consent, or the verified B2B policy rules. */
export type EmailBasis = 'documented_consent' | 'b2b_policy';
export type PolicyStatus = 'unverified' | 'verified' | 'rejected';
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
  email_eligible: number;
  eligible_by_basis: Record<EmailBasis, number>;
  phone_eligible_leads: number;
  policy: { ready: boolean; required: number; verified: number };
  active_batch: { id: string; created_by: string; expires_at: string; items: number } | null;
  approved_leads: number;
  content_pending: number;
  content_approved: number;
  content_auto_approved: number;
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
  email_basis: EmailBasis | null;
  phone_eligible: boolean;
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
  email_basis: EmailBasis | null;
  source_class: string;
  evidence: ConsentEvidence[];
}

export interface EligibilityCondition {
  key: string;
  ok: boolean;
}

/** The database's email decision for one contact (email_outreach.email_eligibility). */
export interface EmailEligibility {
  eligible: boolean;
  basis: EmailBasis | null;
  contact_source_class: string | null;
  checks: EligibilityCondition[];
}

/** The separate decision for Alejandro's manual calls (never an auto-dialer). */
export interface PhoneEligibility {
  eligible: boolean;
  channel: 'manual_call_only';
  checks: EligibilityCondition[];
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
  eligibility: {
    primary_contact_id: string | null;
    conditions: EligibilityCondition[];
    email: EmailEligibility;
    phone: PhoneEligibility;
  };
  phone_do_not_call: boolean;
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
  source_class: string;
  email_basis: EmailBasis | null;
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
  auto_approved: boolean;
  rule_failures: string[];
  email_eligible: boolean;
  email_basis: EmailBasis | null;
  batch_id: string | null;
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

export interface PreviewStep {
  delay: number | null;
  delayUnit: string;
  /** html is Instantly's body with this lead's values filled in: render it only through EmailPreview. */
  variants: { subject: string; html: string; text: string; disabled: boolean; unavailable: string[] }[];
}

export interface CampaignCheck {
  key: string;
  label: string;
  value: string;
  state: 'ok' | 'attention' | 'advice';
}

export interface ContentPreview {
  previewOnly: true;
  template:
    | { status: 'not_configured' | 'unavailable' }
    | {
        status: 'available' | 'empty';
        campaignStatus: string;
        variants: PreviewVariant[];
        // Absent from a server deployed before follow-up and HTML previews.
        steps?: PreviewStep[];
        checks?: CampaignCheck[];
        valuesFrom?: 'instantly_lead' | 'database' | 'database_lead_unreadable';
      };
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

export interface PolicyCheck {
  key: string;
  kind: 'requirement' | 'lead_source' | 'contact_source';
  label: string;
  status: PolicyStatus;
  required: boolean;
  decidable: boolean;
  records: number;
  evidence_reference: string | null;
  notes: string | null;
  decided_by: string | null;
  decided_at: string | null;
}

export interface ImportBatch {
  id: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  notes: string;
  revoked_by: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  state: 'active' | 'expired' | 'revoked';
  items: { review_id: string; business_name: string | null; email: string; review_status: string; import_status: string }[];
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

/** Funnel: replied (no decision yet) → the latest decision. A call is handed over only through createCallback. */
export type FunnelStage = 'replied' | 'interested' | 'qualifying' | 'not_interested' | 'call_agreed';
export type FunnelView = 'needs_decision' | FunnelStage;
export type FunnelDecisionStage = 'interested' | 'qualifying' | 'not_interested';

export interface FunnelReply {
  received_at: string;
  subject: string;
  snippet: string;
  unibox_url: string | null;
  signal: 'reply' | 'ambiguous';
}

export interface FunnelRow {
  contact_id: string;
  lead_id: string;
  business_name: string | null;
  email: string;
  full_name: string | null;
  city: string | null;
  state: string | null;
  stage: FunnelStage;
  /** A reply arrived after the last decision (or there is no decision yet). */
  needs_decision: boolean;
  is_internal_test: boolean;
  emailed: boolean;
  suppressed: boolean;
  opted_out: boolean;
  reply_count: number;
  replies: FunnelReply[];
  decisions: {
    stage: Exclude<FunnelStage, 'replied'>;
    notes: string;
    decided_by: string;
    decided_at: string;
    callback_due_at: string | null;
  }[];
  /** Phone eligibility of the listed number, plus the call center's own do-not-call list. */
  call: PhoneEligibility & { phone: string | null };
  callback: {
    prospect_id: string;
    followup_id: string;
    due_at: string;
    phone: string;
    completed: boolean;
  } | null;
}

export interface FunnelPage extends Page<FunnelRow> {
  counts: Record<FunnelView, number>;
  unmatched: (FunnelReply & { email: string })[];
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
  policyChecks: () => call<{ ready: boolean; rows: PolicyCheck[] }>('policy_checks'),
  decidePolicy: (input: { key: string; status: PolicyStatus; evidenceReference?: string; notes: string }) =>
    call<{ requirements_ready: boolean }>('decide_policy', dropEmpty(input)),
  runQualification: () => call<{ checked: number; qualified: number }>('run_qualification'),
  listBatches: async () => {
    const rows: unknown = await call<unknown>('list_batches');
    return Array.isArray(rows) ? (rows as ImportBatch[]) : [];
  },
  createBatch: (input: { reviewIds: string[]; expiresHours: number; notes: string }) =>
    call<{ batch_id: string; items: number; expires_at: string }>('create_batch', input),
  revokeBatch: (batchId: string, reason: string) =>
    call<{ in_flight: number; imported: number }>('revoke_batch', { batchId, reason }),
  recordDoNotCall: (leadId: string, reason: string) => call('record_do_not_call', { leadId, reason }),
  listFunnel: (filters: { stage?: FunnelView | ''; page: number }) =>
    call<FunnelPage>('list_funnel', dropEmpty(filters)),
  setFunnelStage: (contactId: string, stage: FunnelDecisionStage, notes: string) =>
    call('set_funnel_stage', { contactId, stage, notes }),
  createCallback: (input: { contactId: string; dueAt: string; phone?: string; notes: string }) =>
    call<{ prospect_id: string; due_at: string; phone: string }>('create_callback', dropEmpty(input)),
  reconcileImport: (reviewId: string, instantlyLeadId: string) =>
    call('reconcile_import', { reviewId, instantlyLeadId: instantlyLeadId.trim().toLowerCase() }),
};

/** The server refuses unknown fields; empty filters are simply left out. */
function dropEmpty(body: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(body).filter(([, value]) => value !== undefined && value !== '')
  );
}
