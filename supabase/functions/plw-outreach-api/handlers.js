// plw-outreach-api request logic (n8n Workflows 01–04 and 07). Pure module: index.ts checks the n8n
// token and injects `rpc` (PostgREST with the server key), so scripts/lib/outreachApi*.test.mjs can
// run it with fakes or against the real database functions.
//
// Every answer is checked against the shape the database function must return; anything else is a
// 502, so a workflow never acts on an unexpected answer. Nothing here sends email or enables sending:
// sending_enabled is always false. Eligibility, batch authorization and content validation are
// decided in the database (migration 20261216120000), never here.

export const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
export const MAX_BODY_BYTES = 131072;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BASES = ['documented_consent', 'b2b_policy'];
const LEAD_SOURCES = ['outscraper', 'instantly_local_search'];
const DOMAIN = /^(?=.{1,253}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const reply = (body, status = 200) => ({ status, body });
const error = (message, status) => reply({ status: 'error', error: message }, status);
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const isUuid = (v) => typeof v === 'string' && UUID.test(v);
const text = (v) => typeof v === 'string' && v.trim().length > 0;
const unexpected = (message = 'Unexpected database response') => error(message, 502);

// path suffix → [method, database function, error when the database call fails]
const ROUTES = {
  '': ['GET', 'plw_outreach_health', 'Database health check failed'],
  '/health': ['GET', 'plw_outreach_health', 'Database health check failed'],
  '/leads': ['POST', 'plw_outreach_store_lead', 'Lead storage failed'],
  '/leads/check': ['POST', 'plw_outreach_check_leads', 'Duplicate check failed'],
  '/leads/approved': ['GET', 'plw_outreach_get_approved_leads', 'Approved lead retrieval failed'],
  '/content/reviews': ['POST', 'plw_outreach_store_content', 'Content review storage failed'],
  '/content/approved': ['GET', 'plw_outreach_get_approved_content', 'Approved content retrieval failed'],
  '/import/reserve': ['POST', 'plw_outreach_reserve_import', 'Import reservation failed'],
  '/import/validate': ['POST', 'plw_outreach_validate_import', 'Final eligibility check failed'],
  '/import/result': ['POST', 'plw_outreach_record_import_result', 'Import result recording failed'],
  '/suppressions/unsubscribe': ['POST', 'plw_outreach_record_unsubscribe', 'Unsubscribe recording failed'],
  '/suppressions/reply-optout': ['POST', 'plw_outreach_record_reply_optout', 'Reply opt-out recording failed'],
  '/suppressions': ['GET', 'plw_outreach_get_suppressions', 'Suppression retrieval failed'],
  '/replies': ['POST', 'plw_outreach_record_reply', 'Reply recording failed'],
};

export function routeFor(pathname) {
  const path = pathname.replace(/\/$/, '');
  const at = path.lastIndexOf('/plw-outreach-api');
  if (at < 0) return null;
  const suffix = path.slice(at + '/plw-outreach-api'.length);
  return Object.hasOwn(ROUTES, suffix) ? suffix : null;
}

// An opt-out body: exactly { event_type, campaign_id, email, event_timestamp }, or null.
function optOutArgs(p, eventType) {
  if (!isObject(p) || Object.keys(p).length !== 4 || p.event_type !== eventType || p.campaign_id !== CAMPAIGN_ID
    || typeof p.email !== 'string' || p.email.length > 254 || !EMAIL.test(p.email.trim())
    || typeof p.event_timestamp !== 'string' || !Number.isFinite(Date.parse(p.event_timestamp))
    || Date.parse(p.event_timestamp) > Date.now() + 300000) return null;
  return { p_email: p.email.trim().toLowerCase(), p_campaign_id: p.campaign_id, p_event_timestamp: new Date(p.event_timestamp).toISOString() };
}

// Each POST route: the validated database arguments for a parsed body, or an error answer.
const BUILD = {
  '/suppressions/unsubscribe': (p) => {
    const args = optOutArgs(p, 'lead_unsubscribed');
    if (!args) return error('Invalid unsubscribe payload', 400);
    return { p_email: args.p_email, p_campaign_id: args.p_campaign_id, p_event_type: p.event_type, p_event_timestamp: args.p_event_timestamp };
  },
  // A reply asking to stop (Workflow 07, n8n/07-detect-reply-optout.js). Same effect as an unsubscribe.
  '/suppressions/reply-optout': (p) => optOutArgs(p, 'reply_optout') ?? error('Invalid reply opt-out payload', 400),
  // Any other reply, for the funnel (Workflow 07, the `record` of n8n/07-flag-reply-for-person.js). Stored only.
  '/replies': (p) => {
    const keys = ['event_type', 'campaign_id', 'email', 'event_timestamp', 'subject', 'snippet', 'unibox_url', 'signal'];
    const args = isObject(p) && Object.keys(p).length === keys.length && keys.every((k) => Object.hasOwn(p, k))
      && optOutArgs({ event_type: p.event_type, campaign_id: p.campaign_id, email: p.email, event_timestamp: p.event_timestamp }, 'reply_received');
    if (!args || typeof p.subject !== 'string' || p.subject.length > 300 || typeof p.snippet !== 'string' || p.snippet.length > 2000
      || !(p.unibox_url === null || (typeof p.unibox_url === 'string' && p.unibox_url.length <= 500 && p.unibox_url.startsWith('https://app.instantly.ai/')))
      || !['reply', 'ambiguous', 'interested', 'demo', 'call'].includes(p.signal)) return error('Invalid reply payload', 400);
    return { ...args, p_subject: p.subject, p_snippet: p.snippet, p_unibox_url: p.unibox_url, p_signal: p.signal };
  },
  '/import/result': (p) => {
    if (!isObject(p) || Object.keys(p).length !== 5 || !isUuid(p.review_id) || !isUuid(p.reservation_id)
      || !['imported', 'import_failed'].includes(p.outcome)
      || (p.outcome === 'imported'
        ? !isUuid(p.instantly_lead_id) || p.error !== null
        : p.instantly_lead_id !== null || !text(p.error) || p.error.length > 1000)) return error('Invalid result payload', 400);
    return { p_review_id: p.review_id.toLowerCase(), p_reservation_id: p.reservation_id.toLowerCase(), p_outcome: p.outcome,
      p_instantly_lead_id: p.instantly_lead_id, p_error: p.error };
  },
  '/import/validate': (p) => {
    if (!isObject(p) || Object.keys(p).length !== 2 || !isUuid(p.review_id) || !isUuid(p.reservation_id)) {
      return error('Invalid reservation identifiers', 400);
    }
    return { p_review_id: p.review_id.toLowerCase(), p_reservation_id: p.reservation_id.toLowerCase() };
  },
  '/import/reserve': (p) => {
    if (!isObject(p) || Object.keys(p).length !== 1 || !isUuid(p.review_id)) return error('Invalid review ID', 400);
    return { p_review_id: p.review_id.toLowerCase() };
  },
  // requires_manual_review is the workflow's own flag: true always sends the opening to a person.
  '/content/reviews': (p) => {
    if (!isObject(p) || p.test_mode !== false || p.content_validated !== true || p.content_approved !== false
      || p.sending_enabled !== false || typeof p.requires_manual_review !== 'boolean' || p.ready_for_import !== false
      || p.campaign_id !== CAMPAIGN_ID || !isUuid(p.contact_id)
      || !text(p.personalizedOpening) || p.personalizedOpening.length > 1000
      || !Array.isArray(p.evidence_used) || p.evidence_used.length < 1 || p.evidence_used.length > 20
      || !Array.isArray(p.validation_warnings) || p.validation_warnings.length > 20
      || [...p.evidence_used, ...p.validation_warnings].some((v) => typeof v !== 'string' || v.length > 500)) {
      return error('Invalid review payload', 400);
    }
    return { payload: { contact_id: p.contact_id, campaign_id: p.campaign_id, personalizedOpening: p.personalizedOpening,
      evidence_used: p.evidence_used, validation_warnings: p.validation_warnings, test_mode: false, content_validated: true,
      content_approved: false, sending_enabled: false, requires_manual_review: p.requires_manual_review, ready_for_import: false } };
  },
  // domains (optional, migration 20261221120000): known website domains are reported too, so Workflow 01 skips a
  // business another source already found before it pays for its contacts. Passed on only when given, so a request
  // without domains still works against the previous database function.
  '/leads/check': (p) => {
    if (!isObject(p) || !Array.isArray(p.place_ids) || p.place_ids.length < 1 || p.place_ids.length > 100
      || p.place_ids.some((v) => typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(v))) {
      return error('Invalid place IDs (1 to 100 required)', 400);
    }
    if (p.domains !== undefined && (!Array.isArray(p.domains) || p.domains.length > 100
      || p.domains.some((v) => typeof v !== 'string' || !DOMAIN.test(v)))) return error('Invalid domains (at most 100)', 400);
    const placeIds = [...new Set(p.place_ids)];
    return p.domains?.length ? { place_ids: placeIds, domains: [...new Set(p.domains.map((d) => d.toLowerCase()))] } : { place_ids: placeIds };
  },
  // Qualification is decided by the database (auto_qualify_lead), never by the workflow.
  '/leads': (p) => {
    if (!isObject(p) || !text(p.google_place_id) || !text(p.business_name) || !Array.isArray(p.contacts)
      || p.contacts.length > 100 || p.contacts.some((c) => !isObject(c))) return error('Invalid lead', 400);
    if (p.lead_score != null && (!Number.isInteger(p.lead_score) || p.lead_score < 0 || p.lead_score > 100)) {
      return error('Invalid score', 400);
    }
    // The discovery source is stored as sent (migration 20261221120000), so it must be one Workflow 01 really uses.
    if (p.source != null && !LEAD_SOURCES.includes(p.source)) return error('Invalid lead source', 400);
    if (p.discovery != null && (!isObject(p.discovery) || JSON.stringify(p.discovery).length > 2000)) return error('Invalid discovery', 400);
    p.approved_for_outreach = false;
    if (isObject(p.ai_analysis)) p.ai_analysis.approved_for_outreach = false;
    if (p.status === 'pending_review' && (p.lead_score == null || p.lead_score < 60)) p.status = 'low_priority';
    return { payload: p };
  },
};

const eligibleShape = (l) => l.email_eligible === true && BASES.includes(l.eligibility_basis);
// Wider email rule (migration 20261223120000): the database decides which addresses may be emailed
// (email_outreach.contact_mail_route) and says so in email_eligible. Here only the verifier's answer is checked again:
// RECEIVING (own domain, any detail) or UNKNOWN (a free-mail address listed on the business's own website). Never INVALID.
const MAILABLE_STATUS = ['RECEIVING', 'UNKNOWN'];
// The database lists at most 25 a run for Workflows 02 and 03 (migration 20261225120000; 5 before 2026-12-18).
const RUN_MAX = 25;

// Each route: the checked answer for the database result. `args` are the arguments that were sent.
const ANSWER = {
  '': (r) => (r?.status !== 'success' ? unexpected()
    : reply({ status: 'success', database: r.database, schema: r.schema, leads: r.leads, contacts: r.contacts, suppressions: r.suppressions })),
  '/suppressions': (r) => {
    if (r?.status !== 'success' || r.sending_enabled !== false || !Array.isArray(r.suppression_list)
      || r.total_suppressions !== r.suppression_list.length
      || r.suppression_list.some((s) => !s || typeof s.email !== 'string' || s.email.length > 254 || s.email !== s.email.trim().toLowerCase()
        || !EMAIL.test(s.email) || !text(s.reason) || typeof s.created_at !== 'string' || !Number.isFinite(Date.parse(s.created_at)))
      || new Set(r.suppression_list.map((s) => s.email)).size !== r.suppression_list.length) return unexpected('Unexpected suppression response');
    return reply({ status: 'success', total_suppressions: r.total_suppressions, suppression_list: r.suppression_list, sending_enabled: false });
  },
  '/suppressions/unsubscribe': (r, args) => {
    if (r?.status !== 'success' || r.email !== args.p_email || r.suppressed !== true || r.consent_status !== 'opted_out'
      || r.sending_enabled !== false || r.blocklist_sync_required !== true || !Number.isInteger(r.contacts_updated) || r.contacts_updated < 0
      || !Number.isInteger(r.evidence_revoked) || r.evidence_revoked < 0
      || Date.parse(r.event_timestamp) !== Date.parse(args.p_event_timestamp)) return unexpected('Unexpected unsubscribe response');
    return reply({ status: 'success', email: r.email, suppressed: true, consent_status: 'opted_out', contacts_updated: r.contacts_updated,
      evidence_revoked: r.evidence_revoked, event_timestamp: r.event_timestamp, blocklist_sync_required: true, sending_enabled: false });
  },
  '/import/result': (r, args) => {
    if (!['success', 'blocked', 'already_recorded'].includes(r?.status) || r.sending_enabled !== false) return unexpected('Unexpected result response');
    if (r.status === 'blocked') return reply({ status: 'blocked', review_id: args.p_review_id, sending_enabled: false });
    if (r.review_id !== args.p_review_id || r.import_status !== args.p_outcome
      || (r.status === 'success' && (r.reservation_id !== args.p_reservation_id || r.reconciliation_required !== (args.p_outcome === 'import_failed')))
      || (r.status === 'already_recorded' && (args.p_outcome !== 'imported' || r.instantly_lead_id !== args.p_instantly_lead_id))) {
      return unexpected('Unexpected result response');
    }
    return reply({ status: r.status, review_id: args.p_review_id, reservation_id: args.p_reservation_id, import_status: args.p_outcome,
      reconciliation_required: args.p_outcome === 'import_failed', sending_enabled: false });
  },
  // A validated answer carries the batch that authorizes it and the basis the contact is emailed on.
  '/import/validate': (r, args) => {
    if (!['validated', 'blocked'].includes(r?.status) || r.review_id !== args.p_review_id || r.reservation_id !== args.p_reservation_id
      || r.sending_enabled !== false || r.ready_for_import !== false || r.final_eligibility_validated !== (r.status === 'validated')) {
      return unexpected('Unexpected validation response');
    }
    if (r.status === 'blocked') {
      return reply({ status: 'blocked', review_id: r.review_id, reservation_id: r.reservation_id, final_eligibility_validated: false,
        batch_authorized: false, ready_for_import: false, sending_enabled: false });
    }
    if (r.campaign_id !== CAMPAIGN_ID || r.reservation_validated !== true || !isUuid(r.batch_id) || r.batch_authorized !== true
      || !BASES.includes(r.eligibility_basis) || typeof r.contact_id !== 'string' || typeof r.email !== 'string'
      || typeof r.domain !== 'string' || typeof r.business_name !== 'string' || !text(r.personalizedOpening)) {
      return unexpected('Unexpected validation response');
    }
    return reply({ status: 'validated', review_id: r.review_id, contact_id: r.contact_id, campaign_id: r.campaign_id,
      reservation_id: r.reservation_id, batch_id: r.batch_id, batch_authorized: true, eligibility_basis: r.eligibility_basis,
      email: r.email, domain: r.domain, business_name: r.business_name, personalizedOpening: r.personalizedOpening,
      reservation_validated: true, final_eligibility_validated: true, ready_for_import: false, sending_enabled: false });
  },
  '/import/reserve': (r, args) => {
    if (!['reserved', 'not_reserved'].includes(r?.status) || r.sending_enabled !== false || r.ready_for_import !== false
      || r.review_id !== args.p_review_id || r.import_reserved !== (r.status === 'reserved') || typeof r.batch_authorized !== 'boolean') {
      return unexpected();
    }
    if (r.status === 'not_reserved') {
      return reply({ status: 'not_reserved', review_id: r.review_id, import_reserved: false, batch_authorized: r.batch_authorized,
        ready_for_import: false, sending_enabled: false });
    }
    if (r.campaign_id !== CAMPAIGN_ID || r.import_status !== 'importing' || !isUuid(r.reservation_id) || !isUuid(r.batch_id)
      || r.batch_authorized !== true || !BASES.includes(r.eligibility_basis) || typeof r.contact_id !== 'string'
      || typeof r.email !== 'string' || typeof r.domain !== 'string' || typeof r.business_name !== 'string' || !text(r.personalizedOpening)) {
      return unexpected('Unexpected reservation response');
    }
    return reply({ status: 'reserved', review_id: r.review_id, contact_id: r.contact_id, campaign_id: r.campaign_id,
      reservation_id: r.reservation_id, batch_id: r.batch_id, batch_authorized: true, eligibility_basis: r.eligibility_basis,
      email: r.email, domain: r.domain, business_name: r.business_name, personalizedOpening: r.personalizedOpening,
      import_status: 'importing', import_reserved: true, ready_for_import: false, sending_enabled: false });
  },
  // Only openings in an active, administrator-created batch, for contacts eligible right now.
  '/content/approved': (r) => {
    if (r?.status !== 'success' || r.sending_enabled !== false || !Array.isArray(r.leads) || r.leads.length > RUN_MAX
      || r.total_leads !== r.leads.length
      || r.leads.some((l) => !l || l.campaign_id !== CAMPAIGN_ID || l.review_status !== 'approved' || l.import_status !== 'not_imported'
        || l.approved_for_outreach !== true || !eligibleShape(l) || l.batch_authorized !== true || !isUuid(l.batch_id)
        || typeof l.consent_evidence_valid !== 'boolean' || l.consent_status === 'opted_out'
        || !MAILABLE_STATUS.includes(l.verification_status) || l.sending_enabled !== false || typeof l.review_id !== 'string'
        || typeof l.email !== 'string' || !text(l.personalizedOpening))) return unexpected();
    return reply({ status: 'success', total_leads: r.leads.length, sending_enabled: false, leads: r.leads });
  },
  // An opening that passes the automated rules comes back approved; any other waits for a person.
  '/content/reviews': (r) => {
    if (!['success', 'duplicate'].includes(r?.status) || r.ready_for_import !== false || r.sending_enabled !== false) return unexpected();
    if (r.status === 'duplicate') {
      return reply({ status: 'duplicate', contact_id: r.contact_id, content_approved: false, ready_for_import: false, sending_enabled: false });
    }
    const approved = r.review_status === 'approved';
    if (!['approved', 'pending_review'].includes(r.review_status) || typeof r.review_id !== 'string'
      || r.content_approved !== approved || r.auto_approved !== approved
      || !Array.isArray(r.validation_failures) || r.validation_failures.some((f) => typeof f !== 'string')
      || (approved !== (r.validation_failures.length === 0))) return unexpected();
    return reply({ status: 'success', contact_id: r.contact_id, review_id: r.review_id, review_status: r.review_status,
      content_approved: approved, auto_approved: approved, requires_manual_review: !approved,
      validation_failures: r.validation_failures, ready_for_import: false, sending_enabled: false });
  },
  '/leads/approved': (r) => {
    if (r?.status !== 'success' || r.sending_enabled !== false || !Array.isArray(r.leads) || r.leads.length > RUN_MAX
      || r.total_leads !== r.leads.length
      || r.leads.some((l) => !l || l.approved_for_outreach !== true || !eligibleShape(l) || l.consent_status === 'opted_out'
        || !MAILABLE_STATUS.includes(l.verification_status))) return unexpected();
    return reply({ status: 'success', total_leads: r.leads.length, sending_enabled: false, leads: r.leads });
  },
  '/leads/check': (r) => {
    const domains = r?.existing_domains ?? [];
    if (r?.status !== 'success' || !Array.isArray(r.existing_place_ids) || r.existing_place_ids.some((v) => typeof v !== 'string')
      || !Array.isArray(domains) || domains.some((v) => typeof v !== 'string')) return unexpected();
    return reply({ status: 'success', existing_place_ids: r.existing_place_ids, existing_domains: domains });
  },
  // excluded: a barbershop or spa, never stored. duplicate_of: 'place_id', or 'domain' when another source (or another
  // branch on the same website) was stored first.
  '/leads': (r) => {
    if (!['success', 'duplicate', 'excluded'].includes(r?.status)) return unexpected();
    const qualified = r.status === 'success' && r.auto_qualified === true && r.approved_for_outreach === true;
    return reply({ status: r.status, lead_id: r.lead_id ?? null, business_name: r.business_name, contacts_saved: r.contacts_saved,
      approved_for_outreach: qualified, auto_qualified: qualified,
      duplicate_of: r.status === 'duplicate' && ['place_id', 'domain'].includes(r.duplicate_of) ? r.duplicate_of : null });
  },
};
// handoff: an explicit agreement to a call from a contact this engine emailed goes to Alejandro (success), or stays in
// the Funnel tab for a person (refused, with the reason); not_applicable for other replies and duplicates.
ANSWER['/replies'] = (r, args) => {
  const h = r?.handoff;
  if (!['success', 'duplicate'].includes(r?.status) || r.email !== args.p_email || typeof r.matched !== 'boolean' || r.sending_enabled !== false
    || (r.status === 'success' ? !isUuid(r.reply_id) : r.reply_id !== null)
    || !['success', 'refused', 'not_applicable'].includes(h?.status) || (h.code !== null && typeof h.code !== 'string')
    || (r.status === 'duplicate' && h.status !== 'not_applicable')) return unexpected('Unexpected reply response');
  return reply({ status: r.status, reply_id: r.reply_id, email: r.email, matched: r.matched,
    handoff: { status: h.status, code: h.code }, sending_enabled: false });
};
ANSWER['/health'] = ANSWER[''];
ANSWER['/suppressions/reply-optout'] = ANSWER['/suppressions/unsubscribe'];

/**
 * One authenticated request. `rpc(name, args)` → { ok, data }.
 * `contentType`, `contentLength` and `readBody()` (the body text) are used only for POST routes.
 */
export async function handleApiRequest({ method, pathname, contentType, contentLength, readBody, rpc }) {
  const route = routeFor(pathname);
  if (route === null) return error('Not found', 404);
  const [expectedMethod, fn, failure] = ROUTES[route];
  if (method !== expectedMethod) return error('Method not allowed', 405);

  let args = {};
  if (expectedMethod === 'POST') {
    if (!contentType?.toLowerCase().startsWith('application/json')) return error('JSON required', 415);
    if (Number(contentLength || 0) > MAX_BODY_BYTES) return error('Payload too large', 413);
    const raw = await readBody();
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return error('Payload too large', 413);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return error('Invalid JSON', 400);
    }
    const built = BUILD[route](parsed);
    if (typeof built.status === 'number') return built; // an error answer, not arguments
    args = built;
  }

  const res = await rpc(fn, args);
  if (!res.ok) return error(failure, 502);
  return ANSWER[route](res.data, args);
}
