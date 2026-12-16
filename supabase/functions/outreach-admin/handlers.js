// Outreach Manager API logic. Pure module: index.ts injects `rpc` (PostgREST as the signed-in
// administrator, with the gateway key header), the Instantly reader and the logger, so
// scripts/lib/outreachAdminHandlers.test.mjs can run it with fakes.
//
// Every database call is a public.plw_outreach_admin_* function that checks the administrator's
// login and the gateway key itself; the reviewer is always the signed-in administrator. Bodies are
// validated here first and only the listed fields are passed on: an unknown field is refused.
import {
  INSTANTLY_PAYLOAD_FIELDS, campaignChecks, campaignTemplate, fillTemplate, htmlToText, leadTemplateValues, verifyInstantlyLead,
} from './instantly.js';

export const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNELS = ['website_form', 'phone_call', 'email_request', 'written_agreement', 'other'];
const CONSENT_FILTERS = ['active', 'opted_in', 'opted_out', 'unknown'];
const REVIEW_STATUSES = ['pending_review', 'approved', 'rejected'];
const IMPORT_VIEWS = ['awaiting', 'authorized', 'reserved', 'imported', 'failed', 'reconciliation'];
const POLICY_KEY = /^(requirement|lead_source|contact_source):[a-z0-9_]{1,40}$/;
const POLICY_STATUSES = ['verified', 'rejected', 'unverified'];
const FUNNEL_VIEWS = ['needs_decision', 'replied', 'interested', 'qualifying', 'not_interested', 'call_agreed'];
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const AUDIT_KINDS = ['lead_approval', 'content_review', 'consent_recorded', 'consent_revoked', 'import', 'suppression', 'admin_event'];

export const GENERIC_ERROR = 'Could not complete the request. Try again.';

// Fixed codes from the database (never its error text) to what the administrator reads.
const REJECTIONS = {
  already_approved: [409, 'This lead was already approved.'],
  already_processed: [409, 'This opening was already reviewed.'],
  content_changed: [409, 'The opening changed since you opened it. Reload and review it again.'],
  already_active: [409, 'This contact already has active consent on file.'],
  already_revoked: [409, 'Consent for this contact is already revoked and the address is suppressed.'],
  reservation_not_recoverable: [409, 'This reservation is no longer eligible for recovery. Reload and check its current status.'],
  not_reconcilable: [409, 'Only a failed import of an approved opening can be reconciled.'],
  duplicate_instantly_lead: [409, 'That Instantly lead is already linked to another review.'],
  lead_not_found: [404, 'Lead not found.'],
  review_not_found: [404, 'Opening not found.'],
  contact_not_found: [422, 'That contact does not exist or does not belong to this lead.'],
  lead_not_eligible: [422, 'The lead is not eligible: it must be pending review, score 60+, and not an internal test.'],
  contact_not_eligible: [422, 'The contact is not eligible: it must be the only primary, verified (RECEIVING), on the business domain, and not opted out.'],
  primary_contact_count: [422, 'The lead must have exactly one primary contact.'],
  consent_required: [422, 'Active, documented email marketing consent is required.'],
  contact_suppressed: [422, 'This address is suppressed.'],
  consent_not_active: [422, 'The consent could not be activated.'],
  invalid_consent_date: [422, 'The consent date must be a real date in the past.'],
  consent_evidence_required: [422, 'A consent statement (10+ characters) and an evidence reference are required.'],
  notes_required: [422, 'Review notes are required (at least 3 characters).'],
  reason_required: [422, 'A reason is required (at least 3 characters).'],
  attestation_required: [422, 'Confirm all three review checks before approving.'],
  too_many_words: [422, 'A personalized opening may have at most 25 words.'],
  repeated_pitch: [422, 'The opening repeats the PLW pitch; the template already has it.'],
  evidence_missing: [422, 'The opening has no supporting evidence.'],
  verification_mismatch: [422, 'The Instantly lead does not match this review.'],
  invalid_decision: [400, 'Invalid request.'],
  invalid_request: [400, 'Invalid request.'],
  evidence_required: [422, 'An evidence reference (3+ characters) is required to verify or reject a policy.'],
  policy_key_unknown: [404, 'That requirement does not exist.'],
  active_batch_exists: [409, 'An import batch is already active. Revoke it or wait for it to expire first.'],
  reviews_not_authorizable: [422, 'Some openings cannot be authorized: each must be approved, not yet imported or reserved, and its contact email-eligible now.'],
  batch_not_found: [404, 'Batch not found.'],
  batch_already_revoked: [409, 'This batch was already revoked.'],
  no_valid_phone: [422, 'This lead has no valid US phone number.'],
  already_do_not_call: [409, 'This number is already on the do-not-call list.'],
  not_emailed: [422, 'Only contacts this engine emailed (an imported opening) are in the funnel.'],
  no_reply: [422, 'This contact has not replied yet.'],
  contact_opted_out: [422, 'This contact opted out of email: do not continue by email.'],
  already_in_stage: [409, 'The contact is already at that stage.'],
  mark_interested_first: [422, 'Mark the contact interested before qualifying.'],
  invalid_due_at: [422, 'The call time must be between one hour ago and 45 days from now.'],
  callback_exists: [409, 'Alejandro already has an open callback for this contact.'],
  phone_not_eligible: [422, 'This number cannot be called: it must be a valid US number of a US business, not an internal test, and on neither do-not-call list.'],
  agent_unavailable: [409, 'Alejandro (agent-2) is not enabled. Nothing was created.'],
  phone_belongs_to_other_customer: [409, 'This number is already a customer in the call center. Handle the call there; nothing was created.'],
  constraint: [422, 'The database refused this change.'],
};

const fail = (status, error, extra = {}) => ({ status, body: { error, ...extra } });
const ok = (body) => ({ status: 200, body });

export function bearerToken(header) {
  return typeof header === 'string' && header.startsWith('Bearer ') && header.length < 8192 ? header.slice(7) : '';
}

const isUuid = (value) => typeof value === 'string' && UUID.test(value);
const text = (value, min, max) => typeof value === 'string' && value.trim().length >= min && value.length <= max;
const optionalText = (value, max) => value === undefined || value === null || (typeof value === 'string' && value.length <= max);
const optionalOneOf = (value, list) => value === undefined || value === null || list.includes(value);
const intIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

function page(body) {
  const pageSize = body.pageSize ?? 25;
  const pageNumber = body.page ?? 1;
  if (!intIn(pageSize, 1, 100) || !intIn(pageNumber, 1, 10000)) return null;
  return { p_limit: pageSize, p_offset: (pageNumber - 1) * pageSize };
}

const blank = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

// Each action: the fields it accepts and how a valid body becomes the database call.
const ACTIONS = {
  overview: { fields: [], build: () => ['plw_outreach_admin_overview', {}] },
  list_leads: {
    fields: ['search', 'status', 'approval', 'consent', 'page', 'pageSize'],
    build: (b) => {
      const paging = page(b);
      if (!paging || !optionalText(b.search, 100) || !optionalOneOf(b.approval, ['approved', 'not_approved'])
        || !optionalOneOf(b.consent, CONSENT_FILTERS)
        || !(b.status === undefined || b.status === null || (typeof b.status === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(b.status)))) return null;
      return ['plw_outreach_admin_list_leads', { p_search: blank(b.search), p_status: b.status ?? null,
        p_approval: b.approval ?? null, p_consent: b.consent ?? null, ...paging }];
    },
  },
  lead_detail: {
    fields: ['leadId'],
    build: (b) => (isUuid(b.leadId) ? ['plw_outreach_admin_lead_detail', { p_lead_id: b.leadId }] : null),
  },
  list_contacts: {
    fields: ['search', 'consent', 'page', 'pageSize'],
    build: (b) => {
      const paging = page(b);
      if (!paging || !optionalText(b.search, 100) || !optionalOneOf(b.consent, CONSENT_FILTERS)) return null;
      return ['plw_outreach_admin_list_contacts', { p_search: blank(b.search), p_consent: b.consent ?? null, ...paging }];
    },
  },
  list_content: {
    fields: ['reviewStatus', 'importView', 'page', 'pageSize'],
    build: (b) => {
      const paging = page(b);
      if (!paging || !optionalOneOf(b.reviewStatus, REVIEW_STATUSES) || !optionalOneOf(b.importView, IMPORT_VIEWS)) return null;
      return ['plw_outreach_admin_list_content', { p_review_status: b.reviewStatus ?? null, p_import_view: b.importView ?? null, ...paging }];
    },
  },
  list_suppressions: {
    fields: ['search', 'page', 'pageSize'],
    build: (b) => {
      const paging = page(b);
      if (!paging || !optionalText(b.search, 100)) return null;
      return ['plw_outreach_admin_list_suppressions', { p_search: blank(b.search), ...paging }];
    },
  },
  audit: {
    fields: ['kind', 'limit'],
    build: (b) => {
      const limit = b.limit ?? 200;
      if (!optionalOneOf(b.kind, AUDIT_KINDS) || !intIn(limit, 1, 500)) return null;
      return ['plw_outreach_admin_audit', { p_kind: b.kind ?? null, p_limit: limit }];
    },
  },
  approve_lead: {
    fields: ['leadId', 'contactId', 'notes'],
    build: (b) => (isUuid(b.leadId) && isUuid(b.contactId) && text(b.notes, 3, 2000)
      ? ['plw_outreach_admin_approve_lead', { p_lead_id: b.leadId, p_contact_id: b.contactId, p_notes: b.notes.trim() }]
      : null),
  },
  record_consent: {
    fields: ['contactId', 'channel', 'statement', 'evidenceReference', 'consentGivenAt'],
    build: (b, now) => {
      const at = typeof b.consentGivenAt === 'string' && ISO_TIME.test(b.consentGivenAt)
        ? Date.parse(b.consentGivenAt) : NaN;
      if (!isUuid(b.contactId) || !CHANNELS.includes(b.channel) || !text(b.statement, 10, 2000)
        || !text(b.evidenceReference, 3, 500) || !Number.isFinite(at) || at > now + 60_000 || at < Date.parse('2000-01-01T00:00:00Z')) return null;
      return ['plw_outreach_admin_record_consent', { p_contact_id: b.contactId, p_channel: b.channel,
        p_statement: b.statement.trim(), p_evidence_reference: b.evidenceReference.trim(),
        p_consent_given_at: new Date(at).toISOString() }];
    },
  },
  revoke_consent: {
    fields: ['contactId', 'reason'],
    build: (b) => (isUuid(b.contactId) && text(b.reason, 3, 1000)
      ? ['plw_outreach_admin_revoke_consent', { p_contact_id: b.contactId, p_reason: b.reason.trim() }]
      : null),
  },
  review_content: {
    fields: ['reviewId', 'decision', 'notes', 'expectedOpening', 'evidenceGrounded', 'noUnsupportedClaims', 'noRepeatedPitch'],
    build: (b) => {
      const checks = [b.evidenceGrounded, b.noUnsupportedClaims, b.noRepeatedPitch];
      if (!isUuid(b.reviewId) || !['approved', 'rejected'].includes(b.decision) || !text(b.notes, 3, 2000)
        || typeof b.expectedOpening !== 'string' || b.expectedOpening.length > 1000
        || checks.some((value) => typeof value !== 'boolean')) return null;
      return ['plw_outreach_admin_review_content', { p_review_id: b.reviewId, p_decision: b.decision,
        p_notes: b.notes.trim(), p_expected_opening: b.expectedOpening, p_evidence_grounded: checks[0],
        p_no_unsupported_claims: checks[1], p_no_repeated_pitch: checks[2] }];
    },
  },
  content_preview: { fields: ['reviewId'], build: (b) => (isUuid(b.reviewId) ? ['plw_outreach_admin_get_review', { p_review_id: b.reviewId }] : null) },
  mark_for_reconciliation: {
    fields: ['reviewId', 'reservationId', 'executionId', 'reason', 'executionStopped'],
    build: (b) => (isUuid(b.reviewId) && isUuid(b.reservationId)
      && typeof b.executionId === 'string' && /^[0-9]{1,40}$/.test(b.executionId.trim())
      && text(b.reason, 3, 1000) && b.executionStopped === true
      ? ['plw_outreach_admin_mark_for_reconciliation', {
          p_review_id: b.reviewId, p_reservation_id: b.reservationId,
          p_execution_id: b.executionId.trim(), p_reason: b.reason.trim(), p_execution_stopped: true,
        }]
      : null),
  },
  policy_checks: { fields: [], build: () => ['plw_outreach_admin_policy_checks', {}] },
  decide_policy: {
    fields: ['key', 'status', 'evidenceReference', 'notes'],
    build: (b) => (typeof b.key === 'string' && POLICY_KEY.test(b.key) && POLICY_STATUSES.includes(b.status)
      && text(b.notes, 3, 2000) && optionalText(b.evidenceReference, 500)
      ? ['plw_outreach_admin_decide_policy', { p_key: b.key, p_status: b.status,
          p_evidence_reference: blank(b.evidenceReference), p_notes: b.notes.trim() }]
      : null),
  },
  run_qualification: { fields: [], build: () => ['plw_outreach_admin_run_qualification', {}] },
  list_batches: {
    fields: ['limit'],
    build: (b) => (b.limit === undefined || intIn(b.limit, 1, 100) ? ['plw_outreach_admin_list_batches', { p_limit: b.limit ?? 20 }] : null),
  },
  create_batch: {
    fields: ['reviewIds', 'expiresHours', 'notes'],
    build: (b) => (Array.isArray(b.reviewIds) && b.reviewIds.length >= 1 && b.reviewIds.length <= 25
      && b.reviewIds.every(isUuid) && new Set(b.reviewIds.map((id) => id.toLowerCase())).size === b.reviewIds.length
      && intIn(b.expiresHours, 1, 24) && text(b.notes, 3, 2000)
      ? ['plw_outreach_admin_create_import_batch', { p_review_ids: b.reviewIds, p_expires_hours: b.expiresHours, p_notes: b.notes.trim() }]
      : null),
  },
  revoke_batch: {
    fields: ['batchId', 'reason'],
    build: (b) => (isUuid(b.batchId) && text(b.reason, 3, 1000)
      ? ['plw_outreach_admin_revoke_import_batch', { p_batch_id: b.batchId, p_reason: b.reason.trim() }]
      : null),
  },
  record_do_not_call: {
    fields: ['leadId', 'reason'],
    build: (b) => (isUuid(b.leadId) && text(b.reason, 3, 1000)
      ? ['plw_outreach_admin_record_do_not_call', { p_lead_id: b.leadId, p_reason: b.reason.trim() }]
      : null),
  },
  list_funnel: {
    fields: ['stage', 'page', 'pageSize'],
    build: (b) => {
      const paging = page(b);
      if (!paging || !optionalOneOf(b.stage, FUNNEL_VIEWS)) return null;
      return ['plw_outreach_admin_list_funnel', { p_stage: b.stage ?? null, ...paging }];
    },
  },
  set_funnel_stage: {
    fields: ['contactId', 'stage', 'notes'],
    build: (b) => (isUuid(b.contactId) && ['interested', 'qualifying', 'not_interested'].includes(b.stage) && text(b.notes, 3, 2000)
      ? ['plw_outreach_admin_set_funnel_stage', { p_contact_id: b.contactId, p_stage: b.stage, p_notes: b.notes.trim() }]
      : null),
  },
  // The prospect agreed to a call: a callback for Alejandro, if the number passes phone eligibility (checked by the database).
  create_callback: {
    fields: ['contactId', 'dueAt', 'phone', 'notes'],
    build: (b, now) => {
      const at = typeof b.dueAt === 'string' && ISO_TIME.test(b.dueAt) ? Date.parse(b.dueAt) : NaN;
      if (!isUuid(b.contactId) || !text(b.notes, 3, 2000) || !Number.isFinite(at) || at < now - 3_600_000 || at > now + 45 * 86_400_000
        || !(b.phone === undefined || b.phone === null || (typeof b.phone === 'string' && /^[0-9 ()+.-]{0,40}$/.test(b.phone)))) return null;
      return ['plw_outreach_admin_create_callback', { p_contact_id: b.contactId, p_due_at: new Date(at).toISOString(),
        p_phone: blank(b.phone), p_notes: b.notes.trim() }];
    },
  },
  reconcile_import: { fields: ['reviewId', 'instantlyLeadId'], build: (b) => (isUuid(b.reviewId) && isUuid(b.instantlyLeadId) ? ['plw_outreach_admin_get_review', { p_review_id: b.reviewId }] : null) },
};

/** A PostgREST error as an HTTP answer; only fixed codes are logged. */
function databaseError(error, httpStatus, log) {
  const code = typeof error?.code === 'string' ? error.code.slice(0, 12) : 'unknown';
  if (httpStatus === 401 || /^PGRST30/.test(code)) return fail(401, 'Session expired. Sign in again.');
  if (code === '42501') {
    if (error?.message === 'outreach_gateway_not_configured') {
      log('db_gateway_not_configured');
      return fail(503, 'Outreach Manager is not configured on the server yet.');
    }
    return fail(403, 'Not authorized.');
  }
  if (code === 'P0002') return fail(404, 'Not found.');
  if (code === '22023') return fail(400, 'Invalid request.');
  log(`db_${code}`);
  return fail(500, GENERIC_ERROR);
}

async function callDatabase(rpc, name, args, log) {
  const { data, error, status } = await rpc(name, args);
  if (error) return { answer: databaseError(error, status, log) };
  if (data && typeof data === 'object' && data.status === 'rejected') {
    const [httpStatus, message] = REJECTIONS[data.code] ?? [422, 'The request was refused.'];
    const extra = { code: typeof data.code === 'string' ? data.code : 'rejected' };
    if (Array.isArray(data.refused) && data.refused.every(isUuid)) extra.refused = data.refused;
    return { answer: fail(httpStatus, message, extra) };
  }
  return { data };
}

function previewValues(review) {
  const [firstName, ...rest] = typeof review.contact_name === 'string' ? review.contact_name.trim().split(/\s+/) : [];
  return {
    personalizedOpening: review.personalized_opening,
    companyName: review.business_name,
    firstName: firstName ?? '',
    lastName: rest.join(' '),
    jobTitle: review.job_title ?? '',
    website: review.website ?? '',
    email: review.email,
  };
}

/**
 * For an imported review the variables come from the Instantly lead itself, so the preview shows what
 * Instantly will really send (a field Workflow 03 did not map shows as unavailable). Before the import,
 * from the database, as Workflow 03 is expected to map them.
 */
async function templateValues(review, instantly, log) {
  if (review.import_status !== 'imported' || !isUuid(review.instantly_lead_id)) return { values: previewValues(review), valuesFrom: 'database' };
  const lead = await instantly.getLead(review.instantly_lead_id);
  if (lead.ok) return { values: leadTemplateValues(lead.data), valuesFrom: 'instantly_lead' };
  log(lead.code);
  return { values: previewValues(review), valuesFrom: 'database_lead_unreadable' };
}

async function contentPreview(review, instantly, log) {
  const base = { review, previewOnly: true, sendingEnabled: false };
  if (!instantly) return ok({ ...base, template: { status: 'not_configured' } });
  const campaign = await instantly.getCampaign(CAMPAIGN_ID);
  if (!campaign.ok) {
    log(campaign.code);
    return ok({ ...base, template: { status: 'unavailable' } });
  }
  const { campaignStatus, variants, steps } = campaignTemplate(campaign.data);
  const { values, valuesFrom } = await templateValues(review, instantly, log);
  return ok({
    ...base,
    template: {
      status: variants.length ? 'available' : 'empty',
      campaignStatus,
      variants: variants.map((variant) => {
        const subject = fillTemplate(variant.subject, values);
        const body = fillTemplate(variant.body, values);
        return { subject: subject.text, body: body.text, disabled: variant.disabled,
          unavailable: [...new Set([...subject.unavailable, ...body.unavailable])] };
      }),
      valuesFrom,
      steps: steps.map((step) => ({
        delay: step.delay,
        delayUnit: step.delayUnit,
        variants: step.variants.map((variant) => {
          const subject = fillTemplate(variant.subject, values);
          const html = fillTemplate(variant.html, values, { html: true });
          const text = fillTemplate(htmlToText(variant.html), values);
          return { subject: subject.text, html: html.text, text: text.text, disabled: variant.disabled,
            unavailable: [...new Set([...subject.unavailable, ...html.unavailable])] };
        }),
      })),
      checks: campaignChecks(campaign.data),
    },
  });
}

async function reconcile(review, instantlyLeadId, rpc, instantly, log) {
  if (!review.reconcilable) return fail(...REJECTIONS.not_reconcilable, { code: 'not_reconcilable' });
  if (!instantly) {
    return fail(503, 'Independent verification is unavailable: the Instantly read key is not configured. Nothing was changed.');
  }
  const lead = await instantly.getLead(instantlyLeadId);
  if (!lead.ok) {
    log(lead.code);
    if (lead.status === 404) return fail(422, 'Instantly has no lead with that ID. Nothing was changed.', { code: 'instantly_not_found' });
    return fail(502, 'Instantly could not be checked right now. Nothing was changed.', { code: 'instantly_unavailable' });
  }
  const mismatched = verifyInstantlyLead(lead.data, instantlyLeadId, review, CAMPAIGN_ID);
  if (mismatched.length) {
    return fail(422, 'The Instantly lead does not match this review. Nothing was changed.', { code: 'verification_mismatch', mismatched });
  }
  const { answer, data } = await callDatabase(rpc, 'plw_outreach_admin_reconcile_import', {
    p_review_id: review.id,
    p_instantly_lead_id: instantlyLeadId.toLowerCase(),
    p_verified_lead_id: lead.data.id.toLowerCase(),
    p_verified_campaign_id: lead.data.campaign.toLowerCase(),
    p_verified_email: lead.data.email.trim().toLowerCase(),
    p_verified_review_id: lead.data.payload[INSTANTLY_PAYLOAD_FIELDS.reviewId].toLowerCase(),
    p_verified_opening: lead.data.payload[INSTANTLY_PAYLOAD_FIELDS.opening],
  }, log);
  return answer ?? ok(data);
}

export async function handleOutreachRequest({ body, rpc, instantly, log = () => {}, now = Date.now() }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'Invalid request.');
  const spec = Object.hasOwn(ACTIONS, body.action) ? ACTIONS[body.action] : null;
  if (!spec) return fail(400, 'Unknown action.');
  if (Object.keys(body).some((key) => key !== 'action' && !spec.fields.includes(key))) return fail(400, 'Invalid request.');
  const call = spec.build(body, now);
  if (!call) return fail(400, 'Invalid request.');

  const { answer, data } = await callDatabase(rpc, call[0], call[1], log);
  if (answer) return answer;
  if (body.action === 'content_preview') return contentPreview(data, instantly, log);
  if (body.action === 'reconcile_import') return reconcile(data, body.instantlyLeadId, rpc, instantly, log);
  return ok(data);
}
