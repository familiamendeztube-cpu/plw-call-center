/*
  # Outreach Manager admin API

  1. Summary
    - Server-side functions behind the admin Outreach Manager screen. They read the private
      email_outreach schema and run its existing admin functions (approve_lead, record_email_consent,
      revoke_email_consent, review_content); those functions and their rules are not changed.
    - One new state change: reconcile_import corrects an import_failed review to imported after the
      outreach-admin edge function has checked the lead in Instantly.
    - email_outreach.admin_events: append-only audit of every admin write, successful or rejected.
    - Internal test records (the PLW Internal Test lead, *@plw-fixture.invalid, the manual_sync_test
      suppression) are left out of counts and work queues, never deleted, and still shown in history.

  2. Security
    - Each public.plw_outreach_admin_* function needs two independent proofs (email_outreach.admin_actor):
        a. the administrator's own login: PostgREST verifies the JWT signature, then public.is_admin()
           checks the live, unrevoked session and the enabled admin profile. The reviewer recorded in
           the database is public.current_staff_id(), never a value from the request.
        b. the outreach gateway key: the x-plw-outreach-gateway header must hash (SHA-256) to the Vault
           secret outreach_admin_gateway_sha256. Only the outreach-admin edge function holds the key,
           so a signed-in browser calling these functions directly is refused, and reconciliation
           cannot skip the Instantly check.
    - EXECUTE is granted to authenticated only (the role PostgREST uses for a verified user JWT).
      Revoked from PUBLIC, anon and service_role: the shared service key cannot call them.
    - Remaining trust: platform owners (postgres, service/secret key, dashboard) can create sessions,
      read Vault or set request.* over a direct connection; anyone holding both the gateway key and a
      live admin login can call these functions. The database re-checks every state rule and every
      verified field, but cannot itself confirm what Instantly answered. See docs/OUTREACH-MANAGER.md.
    - SECURITY DEFINER, owned by postgres (the only role that may run the email_outreach admin
      functions), search_path = '', typed parameters, no dynamic SQL. Error text from the database is
      never returned: only fixed codes.
    - No grant, policy or function of the existing outreach objects or of any other table changes.
*/

-- 1. Append-only audit -------------------------------------------------------------------------

CREATE TABLE email_outreach.admin_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_id text NOT NULL CHECK (length(btrim(actor_id)) BETWEEN 1 AND 40),
  action text NOT NULL CHECK (action IN (
    'lead.approve', 'consent.record', 'consent.revoke', 'content.review', 'import.reconcile'
  )),
  target_id uuid,
  outcome text NOT NULL CHECK (outcome IN ('success', 'rejected')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object')
);

CREATE INDEX admin_events_occurred_idx ON email_outreach.admin_events (occurred_at DESC);

ALTER TABLE email_outreach.admin_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE email_outreach.admin_events FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION email_outreach.admin_events_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'admin_events is append-only';
END;
$$;

CREATE TRIGGER admin_events_no_update_delete
  BEFORE UPDATE OR DELETE ON email_outreach.admin_events
  FOR EACH ROW EXECUTE FUNCTION email_outreach.admin_events_append_only();
CREATE TRIGGER admin_events_no_truncate
  BEFORE TRUNCATE ON email_outreach.admin_events
  FOR EACH STATEMENT EXECUTE FUNCTION email_outreach.admin_events_append_only();

-- 2. Internal test records -----------------------------------------------------------------------

CREATE FUNCTION email_outreach.is_internal_test_lead(p_source text, p_business_name text, p_domain text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT COALESCE(p_source = 'manual_e2e_test', false)
      OR COALESCE(p_business_name = 'PLW Internal Test', false)
      OR COALESCE(lower(p_domain) = 'plw-fixture.invalid', false)
$$;

CREATE FUNCTION email_outreach.is_internal_test_email(p_email text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(lower(split_part(btrim(p_email), '@', 2)) = 'plw-fixture.invalid', false)
      OR EXISTS (
        SELECT 1
        FROM email_outreach.contacts c
        JOIN email_outreach.leads l ON l.id = c.lead_id
        WHERE c.email = lower(btrim(p_email))
          AND email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
      )
$$;

CREATE FUNCTION email_outreach.is_internal_test_suppression(p_email text, p_source text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(p_source = 'manual_sync_test', false) OR email_outreach.is_internal_test_email(p_email)
$$;

-- 3. Authorization, audit and error codes ---------------------------------------------------------

-- The administrator's staff id, or 42501. See the header: both the verified login and the gateway
-- key are required.
CREATE FUNCTION email_outreach.admin_actor()
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_key text;
  v_expected text;
  v_actor text;
BEGIN
  SELECT s.decrypted_secret INTO v_expected
  FROM vault.decrypted_secrets s
  WHERE s.name = 'outreach_admin_gateway_sha256';

  IF v_expected IS NULL OR v_expected !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'outreach_gateway_not_configured' USING ERRCODE = '42501';
  END IF;

  v_key := NULLIF(current_setting('request.headers', true), '')::jsonb ->> 'x-plw-outreach-gateway';
  IF v_key IS NULL
     OR length(v_key) NOT BETWEEN 32 AND 256
     OR encode(extensions.digest(v_key, 'sha256'), 'hex') <> v_expected
  THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;

  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;

  v_actor := public.current_staff_id();
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501';
  END IF;
  RETURN v_actor;
END;
$$;

-- Fixed codes for the fixed messages of the email_outreach admin functions. Anything else is just
-- 'rejected': database error text never leaves the database.
CREATE FUNCTION email_outreach.admin_reason(p_message text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_message
    WHEN 'Reviewer and notes required' THEN 'notes_required'
    WHEN 'Reviewer and review notes are required' THEN 'notes_required'
    WHEN 'Reason and recorder are required' THEN 'reason_required'
    WHEN 'Lead not found' THEN 'lead_not_found'
    WHEN 'Lead is not eligible' THEN 'lead_not_eligible'
    WHEN 'Contact not found' THEN 'contact_not_found'
    WHEN 'Contact is not eligible' THEN 'contact_not_eligible'
    WHEN 'Contact is no longer eligible' THEN 'contact_not_eligible'
    WHEN 'Exactly one primary contact required' THEN 'primary_contact_count'
    WHEN 'Active consent evidence required' THEN 'consent_required'
    WHEN 'Contact is suppressed' THEN 'contact_suppressed'
    WHEN 'Invalid consent date' THEN 'invalid_consent_date'
    WHEN 'Consent evidence is required' THEN 'consent_evidence_required'
    WHEN 'Consent is not active' THEN 'consent_not_active'
    WHEN 'Invalid review decision' THEN 'invalid_decision'
    WHEN 'Review not found' THEN 'review_not_found'
    WHEN 'Review already processed' THEN 'already_processed'
    WHEN 'Review content has changed' THEN 'content_changed'
    ELSE 'rejected'
  END
$$;

CREATE FUNCTION email_outreach.admin_record(
  p_actor text, p_action text, p_target uuid, p_outcome text, p_detail jsonb
)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $$
  INSERT INTO email_outreach.admin_events (actor_id, action, target_id, outcome, detail)
  VALUES (p_actor, p_action, p_target, p_outcome, COALESCE(p_detail, '{}'::jsonb))
$$;

-- Records a refused attempt and returns the answer the edge function maps to a message.
CREATE FUNCTION email_outreach.admin_reject(
  p_actor text, p_action text, p_target uuid, p_code text, p_detail jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  PERFORM email_outreach.admin_record(
    p_actor, p_action, p_target, 'rejected',
    COALESCE(p_detail, '{}'::jsonb) || jsonb_build_object('code', p_code)
  );
  RETURN jsonb_build_object('status', 'rejected', 'code', p_code, 'sending_enabled', false);
END;
$$;

-- The nine approval conditions for one lead, from the same predicates approve_lead uses.
CREATE FUNCTION email_outreach.lead_eligibility(p_lead_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH l AS (
    SELECT * FROM email_outreach.leads WHERE id = p_lead_id
  ),
  primaries AS (
    SELECT c.* FROM email_outreach.contacts c WHERE c.lead_id = p_lead_id AND c.is_primary
  ),
  p AS (
    SELECT * FROM primaries WHERE (SELECT count(*) FROM primaries) = 1
  )
  SELECT jsonb_build_object(
    'primary_contact_id', (SELECT id FROM p),
    'conditions', jsonb_build_array(
      jsonb_build_object('key', 'status_pending_review', 'ok',
        COALESCE((SELECT status = 'pending_review' AND NOT approved_for_outreach FROM l), false)),
      jsonb_build_object('key', 'score_at_least_60', 'ok',
        COALESCE((SELECT COALESCE(lead_score, 0) >= 60 FROM l), false)),
      jsonb_build_object('key', 'exactly_one_primary_contact', 'ok',
        (SELECT count(*) = 1 FROM primaries)),
      jsonb_build_object('key', 'contact_receiving', 'ok',
        COALESCE((SELECT verification_status = 'RECEIVING' FROM p), false)),
      jsonb_build_object('key', 'contact_verified', 'ok',
        COALESCE((SELECT lower(COALESCE(verification_details, '')) IN ('verified', 'smtp validated') FROM p), false)),
      jsonb_build_object('key', 'email_domain_matches', 'ok',
        COALESCE((SELECT lower(split_part(p.email, '@', 2)) = lower(l.domain) FROM p, l), false)),
      jsonb_build_object('key', 'active_consent', 'ok',
        COALESCE((SELECT consent_status = 'opted_in' AND email_outreach.has_active_email_consent(id, email) FROM p), false)),
      jsonb_build_object('key', 'not_suppressed', 'ok',
        COALESCE((SELECT NOT EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = p.email) FROM p), false)),
      jsonb_build_object('key', 'not_internal_test', 'ok',
        COALESCE((SELECT NOT email_outreach.is_internal_test_lead(source, business_name, domain) FROM l), false))
    )
  )
$$;

-- One content review with the lead data the reviewer compares the evidence against.
CREATE FUNCTION email_outreach.review_json(p_review email_outreach.content_reviews)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'id', p_review.id,
    'campaign_id', p_review.campaign_id,
    'contact_id', p_review.contact_id,
    'lead_id', l.id,
    'business_name', p_review.business_name,
    'business_category', l.business_category,
    'city', l.city,
    'state', l.state,
    'website', l.website,
    'rating', l.rating,
    'review_count', l.review_count,
    'lead_score', l.lead_score,
    'contact_name', c.full_name,
    'job_title', c.job_title,
    'email', p_review.email,
    'domain', p_review.domain,
    'personalized_opening', p_review.personalized_opening,
    'evidence_used', p_review.evidence_used,
    'validation_warnings', p_review.validation_warnings,
    'word_count', p_review.word_count,
    'recounted_words', cardinality(regexp_split_to_array(btrim(p_review.personalized_opening), '\s+')),
    'review_status', p_review.review_status,
    'reviewed_by', p_review.reviewed_by,
    'reviewed_at', p_review.reviewed_at,
    'review_notes', p_review.review_notes,
    'import_status', p_review.import_status,
    'instantly_lead_id', p_review.instantly_lead_id,
    'imported_at', p_review.imported_at,
    'import_error', p_review.import_error,
    'import_reservation_id', p_review.import_reservation_id,
    'import_reserved_at', p_review.import_reserved_at,
    'needs_reconciliation', p_review.import_status = 'import_failed'
      OR (p_review.import_status = 'importing' AND p_review.import_reserved_at < now() - interval '10 minutes'),
    'reconcilable', p_review.import_status = 'import_failed' AND p_review.review_status = 'approved',
    'created_at', p_review.created_at,
    'is_internal_test', COALESCE(email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain), false)
      OR p_review.business_name = 'PLW Internal Test'
      OR email_outreach.is_internal_test_email(p_review.email)
  )
  FROM (SELECT 1) one
  LEFT JOIN email_outreach.contacts c ON c.id = p_review.contact_id
  LEFT JOIN email_outreach.leads l ON l.id = c.lead_id
$$;

-- 4. Reads ----------------------------------------------------------------------------------------

CREATE FUNCTION public.plw_outreach_admin_overview()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM email_outreach.admin_actor();
  RETURN (
    WITH l AS (
      SELECT * FROM email_outreach.leads x
      WHERE NOT email_outreach.is_internal_test_lead(x.source, x.business_name, x.domain)
    ),
    c AS (
      SELECT x.* FROM email_outreach.contacts x JOIN l ON l.id = x.lead_id
      WHERE NOT email_outreach.is_internal_test_email(x.email)
    ),
    r AS (
      SELECT x.* FROM email_outreach.content_reviews x JOIN c ON c.id = x.contact_id
      WHERE x.business_name IS DISTINCT FROM 'PLW Internal Test'
    ),
    s AS (
      SELECT * FROM email_outreach.suppressions x
      WHERE NOT email_outreach.is_internal_test_suppression(x.email, x.source)
    )
    SELECT jsonb_build_object(
      'businesses', (SELECT count(*) FROM l),
      'contacts', (SELECT count(*) FROM c),
      'verified_contacts', (SELECT count(*) FROM c WHERE c.verification_status = 'RECEIVING'
        AND lower(COALESCE(c.verification_details, '')) IN ('verified', 'smtp validated')),
      'leads_pending_review', (SELECT count(*) FROM l WHERE l.status = 'pending_review'),
      'contacts_with_active_consent', (SELECT count(*) FROM c
        WHERE email_outreach.has_active_email_consent(c.id, c.email)),
      'approved_leads', (SELECT count(*) FROM l WHERE l.approved_for_outreach),
      'content_pending', (SELECT count(*) FROM r WHERE r.review_status = 'pending_review'),
      'content_approved', (SELECT count(*) FROM r WHERE r.review_status = 'approved'),
      'content_rejected', (SELECT count(*) FROM r WHERE r.review_status = 'rejected'),
      'awaiting_import', (SELECT count(*) FROM r WHERE r.review_status = 'approved' AND r.import_status = 'not_imported'),
      'importing', (SELECT count(*) FROM r WHERE r.import_status = 'importing'),
      'imported', (SELECT count(*) FROM r WHERE r.import_status = 'imported'),
      'import_failed', (SELECT count(*) FROM r WHERE r.import_status = 'import_failed'),
      'needs_reconciliation', (SELECT count(*) FROM r WHERE r.import_status = 'import_failed'
        OR (r.import_status = 'importing' AND r.import_reserved_at < now() - interval '10 minutes')),
      'suppressed', (SELECT count(*) FROM s),
      'lead_status', (SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb)
        FROM (SELECT l.status, count(*) AS n FROM l GROUP BY l.status) g),
      'excluded_internal_test', jsonb_build_object(
        'leads', (SELECT count(*) FROM email_outreach.leads x
          WHERE email_outreach.is_internal_test_lead(x.source, x.business_name, x.domain)),
        'suppressions', (SELECT count(*) FROM email_outreach.suppressions x
          WHERE email_outreach.is_internal_test_suppression(x.email, x.source))
      ),
      'generated_at', now()
    )
  );
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_list_leads(
  p_search text DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_approval text DEFAULT NULL,
  p_consent text DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_search text := NULLIF(lower(btrim(COALESCE(p_search, ''))), '');
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 1000000
     OR length(COALESCE(v_search, '')) > 100 OR length(COALESCE(p_status, '')) > 40
     OR (p_approval IS NOT NULL AND p_approval NOT IN ('approved', 'not_approved'))
     OR (p_consent IS NOT NULL AND p_consent NOT IN ('active', 'opted_in', 'opted_out', 'unknown'))
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH base AS (
      SELECT l.*, pc.id AS pc_id, pc.email AS pc_email, pc.full_name AS pc_name,
             pc.verification_status AS pc_status, pc.verification_details AS pc_details,
             pc.consent_status AS pc_consent,
             (pc.id IS NOT NULL AND email_outreach.has_active_email_consent(pc.id, pc.email)) AS pc_active,
             (SELECT count(*) FROM email_outreach.contacts k WHERE k.lead_id = l.id) AS contact_count,
             (SELECT count(*) FROM email_outreach.contacts k WHERE k.lead_id = l.id AND k.is_primary) AS primary_count,
             (SELECT max(a.reviewed_at) FROM email_outreach.lead_approvals a WHERE a.lead_id = l.id) AS last_approval_at
      FROM email_outreach.leads l
      LEFT JOIN LATERAL (
        SELECT c.* FROM email_outreach.contacts c
        WHERE c.lead_id = l.id AND c.is_primary
        ORDER BY c.created_at, c.id
        LIMIT 1
      ) pc ON true
      WHERE NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
        AND (p_status IS NULL OR l.status = p_status)
        AND (p_approval IS NULL OR l.approved_for_outreach = (p_approval = 'approved'))
        AND (p_consent IS NULL
             OR (p_consent = 'active' AND pc.id IS NOT NULL AND email_outreach.has_active_email_consent(pc.id, pc.email))
             OR (p_consent <> 'active' AND pc.consent_status = p_consent))
        AND (v_search IS NULL OR position(v_search IN lower(concat_ws(' ',
              l.business_name, l.business_category, l.city, l.state, l.domain, pc.email, pc.full_name))) > 0)
    ),
    page AS (
      SELECT * FROM base ORDER BY created_at DESC NULLS LAST, id LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM base),
      'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'business_name', business_name, 'business_category', business_category,
        'website', website, 'domain', domain, 'city', city, 'state', state, 'lead_score', lead_score,
        'status', status, 'approved_for_outreach', approved_for_outreach, 'created_at', created_at,
        'contact_count', contact_count, 'primary_count', primary_count, 'last_approval_at', last_approval_at,
        'primary_contact', CASE WHEN pc_id IS NULL THEN NULL ELSE jsonb_build_object(
          'id', pc_id, 'email', pc_email, 'full_name', pc_name, 'verification_status', pc_status,
          'verification_details', pc_details, 'consent_status', pc_consent, 'active_consent', pc_active) END
      ) ORDER BY created_at DESC NULLS LAST, id) FROM page), '[]'::jsonb)
    )
  );
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_lead_detail(p_lead_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_lead email_outreach.leads%ROWTYPE;
BEGIN
  PERFORM email_outreach.admin_actor();
  SELECT * INTO v_lead FROM email_outreach.leads WHERE id = p_lead_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'lead', to_jsonb(v_lead) || jsonb_build_object(
      'is_internal_test', email_outreach.is_internal_test_lead(v_lead.source, v_lead.business_name, v_lead.domain)),
    'contacts', COALESCE((
      SELECT jsonb_agg(to_jsonb(c) || jsonb_build_object(
        'active_consent', email_outreach.has_active_email_consent(c.id, c.email),
        'suppressed', EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = c.email),
        'is_internal_test', email_outreach.is_internal_test_email(c.email),
        'evidence', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', e.id, 'consent_channel', e.consent_channel, 'consent_scope', e.consent_scope,
            'consent_statement', e.consent_statement, 'evidence_reference', e.evidence_reference,
            'consent_given_at', e.consent_given_at, 'recorded_by', e.recorded_by,
            'recorded_at', e.recorded_at, 'revoked_at', e.revoked_at,
            'revocation_reason', e.revocation_reason) ORDER BY e.recorded_at DESC)
          FROM email_outreach.consent_evidence e WHERE e.contact_id = c.id), '[]'::jsonb)
      ) ORDER BY c.is_primary DESC, c.created_at, c.id)
      FROM email_outreach.contacts c WHERE c.lead_id = p_lead_id), '[]'::jsonb),
    'approvals', COALESCE((
      SELECT jsonb_agg(to_jsonb(a) ORDER BY a.reviewed_at DESC)
      FROM email_outreach.lead_approvals a WHERE a.lead_id = p_lead_id), '[]'::jsonb),
    'content', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', r.id, 'review_status', r.review_status, 'import_status', r.import_status,
        'personalized_opening', r.personalized_opening, 'created_at', r.created_at,
        'reviewed_by', r.reviewed_by, 'reviewed_at', r.reviewed_at) ORDER BY r.created_at DESC)
      FROM email_outreach.content_reviews r
      JOIN email_outreach.contacts c ON c.id = r.contact_id
      WHERE c.lead_id = p_lead_id), '[]'::jsonb),
    'eligibility', email_outreach.lead_eligibility(p_lead_id)
  );
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_list_contacts(
  p_search text DEFAULT NULL,
  p_consent text DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_search text := NULLIF(lower(btrim(COALESCE(p_search, ''))), '');
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 1000000
     OR length(COALESCE(v_search, '')) > 100
     OR (p_consent IS NOT NULL AND p_consent NOT IN ('active', 'opted_in', 'opted_out', 'unknown'))
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH base AS (
      SELECT c.*, l.business_name, l.city, l.state,
             email_outreach.has_active_email_consent(c.id, c.email) AS active_consent,
             EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = c.email) AS suppressed,
             (SELECT count(*) FROM email_outreach.consent_evidence e WHERE e.contact_id = c.id) AS evidence_count,
             (SELECT max(e.recorded_at) FROM email_outreach.consent_evidence e WHERE e.contact_id = c.id) AS last_evidence_at
      FROM email_outreach.contacts c
      JOIN email_outreach.leads l ON l.id = c.lead_id
      WHERE NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
        AND NOT email_outreach.is_internal_test_email(c.email)
        AND (p_consent IS NULL
             OR (p_consent = 'active' AND email_outreach.has_active_email_consent(c.id, c.email))
             OR (p_consent <> 'active' AND c.consent_status = p_consent))
        AND (v_search IS NULL OR position(v_search IN lower(concat_ws(' ',
              c.email, c.full_name, c.job_title, l.business_name, l.city, l.state))) > 0)
    ),
    page AS (
      SELECT * FROM base ORDER BY is_primary DESC, created_at DESC NULLS LAST, id LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM base),
      'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'lead_id', lead_id, 'email', email, 'full_name', full_name, 'job_title', job_title,
        'verification_status', verification_status, 'verification_details', verification_details,
        'consent_status', consent_status, 'is_primary', is_primary, 'active_consent', active_consent,
        'suppressed', suppressed, 'evidence_count', evidence_count, 'last_evidence_at', last_evidence_at,
        'business_name', business_name, 'city', city, 'state', state
      ) ORDER BY is_primary DESC, created_at DESC NULLS LAST, id) FROM page), '[]'::jsonb)
    )
  );
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_list_content(
  p_review_status text DEFAULT NULL,
  p_import_view text DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 1000000
     OR (p_review_status IS NOT NULL AND p_review_status NOT IN ('pending_review', 'approved', 'rejected'))
     OR (p_import_view IS NOT NULL AND p_import_view NOT IN ('awaiting', 'reserved', 'imported', 'failed', 'reconciliation'))
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH prod AS (
      SELECT r.*
      FROM email_outreach.content_reviews r
      JOIN email_outreach.contacts c ON c.id = r.contact_id
      JOIN email_outreach.leads l ON l.id = c.lead_id
      WHERE NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
        AND NOT email_outreach.is_internal_test_email(r.email)
        AND r.business_name IS DISTINCT FROM 'PLW Internal Test'
    ),
    base AS (
      SELECT * FROM prod r
      WHERE (p_review_status IS NULL OR r.review_status = p_review_status)
        AND (p_import_view IS NULL
          OR (p_import_view = 'awaiting' AND r.review_status = 'approved' AND r.import_status = 'not_imported')
          OR (p_import_view = 'reserved' AND r.import_status = 'importing'
              AND r.import_reserved_at >= now() - interval '10 minutes')
          OR (p_import_view = 'imported' AND r.import_status = 'imported')
          OR (p_import_view = 'failed' AND r.import_status = 'import_failed')
          OR (p_import_view = 'reconciliation' AND (r.import_status = 'import_failed'
              OR (r.import_status = 'importing' AND r.import_reserved_at < now() - interval '10 minutes'))))
    ),
    page AS (
      SELECT r.id FROM base r ORDER BY r.created_at, r.id LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM base),
      'counts', jsonb_build_object(
        'pending_review', (SELECT count(*) FROM prod WHERE review_status = 'pending_review'),
        'awaiting', (SELECT count(*) FROM prod WHERE review_status = 'approved' AND import_status = 'not_imported'),
        'reserved', (SELECT count(*) FROM prod WHERE import_status = 'importing'
          AND import_reserved_at >= now() - interval '10 minutes'),
        'imported', (SELECT count(*) FROM prod WHERE import_status = 'imported'),
        'failed', (SELECT count(*) FROM prod WHERE import_status = 'import_failed'),
        'reconciliation', (SELECT count(*) FROM prod WHERE import_status = 'import_failed'
          OR (import_status = 'importing' AND import_reserved_at < now() - interval '10 minutes'))
      ),
      'rows', COALESCE((SELECT jsonb_agg(email_outreach.review_json(r) ORDER BY r.created_at, r.id)
        FROM email_outreach.content_reviews r JOIN page ON page.id = r.id), '[]'::jsonb)
    )
  );
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_get_review(p_review_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_review email_outreach.content_reviews%ROWTYPE;
BEGIN
  PERFORM email_outreach.admin_actor();
  SELECT * INTO v_review FROM email_outreach.content_reviews WHERE id = p_review_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN email_outreach.review_json(v_review);
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_list_suppressions(
  p_search text DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_search text := NULLIF(lower(btrim(COALESCE(p_search, ''))), '');
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 1000000
     OR length(COALESCE(v_search, '')) > 100
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH base AS (
      SELECT s.* FROM email_outreach.suppressions s
      WHERE v_search IS NULL OR position(v_search IN lower(concat_ws(' ', s.email, s.reason, s.source))) > 0
    ),
    page AS (
      SELECT * FROM base ORDER BY created_at DESC NULLS LAST, email LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM base),
      'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'email', p.email, 'reason', p.reason, 'source', p.source, 'created_at', p.created_at,
        'is_internal_test', email_outreach.is_internal_test_suppression(p.email, p.source),
        'business_name', (SELECT l.business_name FROM email_outreach.contacts c
          JOIN email_outreach.leads l ON l.id = c.lead_id WHERE c.email = p.email LIMIT 1),
        'revoked_consent', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'consent_channel', e.consent_channel, 'consent_given_at', e.consent_given_at,
            'recorded_by', e.recorded_by, 'recorded_at', e.recorded_at,
            'revoked_at', e.revoked_at, 'revocation_reason', e.revocation_reason) ORDER BY e.revoked_at DESC)
          FROM email_outreach.consent_evidence e WHERE e.email = p.email AND e.revoked_at IS NOT NULL), '[]'::jsonb)
      ) ORDER BY p.created_at DESC NULLS LAST, p.email) FROM page p), '[]'::jsonb)
    )
  );
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_audit(p_kind text DEFAULT NULL, p_limit integer DEFAULT 100)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500
     OR (p_kind IS NOT NULL AND p_kind NOT IN (
       'lead_approval', 'content_review', 'consent_recorded', 'consent_revoked', 'import',
       'suppression', 'admin_event'))
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(to_jsonb(e) ORDER BY e.at DESC NULLS LAST)
    FROM (
      SELECT * FROM (
        SELECT 'lead_approval' AS kind, a.reviewed_at AS at, a.reviewed_by AS actor, a.lead_id::text AS target_id,
               l.business_name AS label, 'approved' AS outcome,
               jsonb_build_object('notes', a.review_notes, 'contact_id', a.contact_id) AS detail,
               email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain) AS is_internal_test
        FROM email_outreach.lead_approvals a JOIN email_outreach.leads l ON l.id = a.lead_id
        UNION ALL
        SELECT 'content_review', r.reviewed_at, r.reviewed_by, r.id::text, r.business_name, r.review_status,
               jsonb_build_object('notes', r.review_notes, 'email', r.email),
               r.business_name = 'PLW Internal Test' OR email_outreach.is_internal_test_email(r.email)
        FROM email_outreach.content_reviews r WHERE r.review_status <> 'pending_review'
        UNION ALL
        SELECT 'consent_recorded', e.recorded_at, e.recorded_by, e.contact_id::text, e.email, 'recorded',
               jsonb_build_object('channel', e.consent_channel, 'evidence_reference', e.evidence_reference,
                 'consent_given_at', e.consent_given_at),
               email_outreach.is_internal_test_email(e.email)
        FROM email_outreach.consent_evidence e
        UNION ALL
        SELECT 'consent_revoked', e.revoked_at, NULL, e.contact_id::text, e.email, 'revoked',
               jsonb_build_object('reason', e.revocation_reason),
               email_outreach.is_internal_test_email(e.email)
        FROM email_outreach.consent_evidence e WHERE e.revoked_at IS NOT NULL
        UNION ALL
        SELECT 'import', COALESCE(r.imported_at, r.updated_at), NULL, r.id::text, r.business_name, r.import_status,
               jsonb_build_object('instantly_lead_id', r.instantly_lead_id, 'error', r.import_error,
                 'reserved_at', r.import_reserved_at, 'reservation_id', r.import_reservation_id),
               r.business_name = 'PLW Internal Test' OR email_outreach.is_internal_test_email(r.email)
        FROM email_outreach.content_reviews r WHERE r.import_status IN ('imported', 'import_failed', 'importing')
        UNION ALL
        SELECT 'suppression', s.created_at, s.source, NULL, s.email, s.reason, '{}'::jsonb,
               email_outreach.is_internal_test_suppression(s.email, s.source)
        FROM email_outreach.suppressions s
        UNION ALL
        SELECT 'admin_event', v.occurred_at, v.actor_id, v.target_id::text, v.action, v.outcome, v.detail, false
        FROM email_outreach.admin_events v
      ) everything
      WHERE p_kind IS NULL OR everything.kind = p_kind
      ORDER BY everything.at DESC NULLS LAST
      LIMIT p_limit
    ) e
  ), '[]'::jsonb);
END;
$$;

-- 5. Writes ---------------------------------------------------------------------------------------
-- Each runs one existing email_outreach function. The administrator check sits outside the
-- EXCEPTION block, so a refused login is never turned into an audited "rejected" answer.

CREATE FUNCTION public.plw_outreach_admin_approve_lead(p_lead_id uuid, p_contact_id uuid, p_notes text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_notes text := btrim(COALESCE(p_notes, ''));
  v_detail jsonb := jsonb_build_object('contact_id', p_contact_id);
  v_code text;
BEGIN
  IF p_lead_id IS NULL OR p_contact_id IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'lead.approve', p_lead_id, 'invalid_request', v_detail);
  END IF;
  IF length(v_notes) NOT BETWEEN 3 AND 2000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'lead.approve', p_lead_id, 'notes_required', v_detail);
  END IF;

  BEGIN
    PERFORM email_outreach.approve_lead(p_lead_id, p_contact_id, v_actor, v_notes);
  EXCEPTION
    WHEN raise_exception THEN
      v_code := email_outreach.admin_reason(SQLERRM);
      IF EXISTS (SELECT 1 FROM email_outreach.leads WHERE id = p_lead_id AND approved_for_outreach) THEN
        v_code := 'already_approved';
      END IF;
      RETURN email_outreach.admin_reject(v_actor, 'lead.approve', p_lead_id, v_code, v_detail);
    WHEN unique_violation OR check_violation OR foreign_key_violation OR not_null_violation THEN
      RETURN email_outreach.admin_reject(v_actor, 'lead.approve', p_lead_id, 'constraint', v_detail);
  END;

  PERFORM email_outreach.admin_record(v_actor, 'lead.approve', p_lead_id, 'success', v_detail);
  RETURN jsonb_build_object('status', 'success', 'lead_id', p_lead_id, 'contact_id', p_contact_id,
    'reviewed_by', v_actor, 'sending_enabled', false);
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_record_consent(
  p_contact_id uuid,
  p_channel text,
  p_statement text,
  p_evidence_reference text,
  p_consent_given_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_statement text := btrim(COALESCE(p_statement, ''));
  v_reference text := btrim(COALESCE(p_evidence_reference, ''));
  v_email text;
  v_result jsonb;
  v_detail jsonb := jsonb_build_object('channel', p_channel);
BEGIN
  IF p_contact_id IS NULL
     OR p_channel IS NULL OR p_channel NOT IN ('website_form', 'phone_call', 'email_request', 'written_agreement', 'other')
  THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.record', p_contact_id, 'invalid_request', v_detail);
  END IF;
  IF length(v_statement) NOT BETWEEN 10 AND 2000 OR length(v_reference) NOT BETWEEN 3 AND 500 THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.record', p_contact_id, 'consent_evidence_required', v_detail);
  END IF;
  IF p_consent_given_at IS NULL OR p_consent_given_at > now() OR p_consent_given_at < timestamptz '2000-01-01' THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.record', p_contact_id, 'invalid_consent_date', v_detail);
  END IF;

  -- Serializes recordings for one contact; the second of two simultaneous requests sees the first.
  SELECT c.email INTO v_email FROM email_outreach.contacts c WHERE c.id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.record', p_contact_id, 'contact_not_found', v_detail);
  END IF;
  IF email_outreach.has_active_email_consent(p_contact_id, v_email) THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.record', p_contact_id, 'already_active', v_detail);
  END IF;

  BEGIN
    v_result := email_outreach.record_email_consent(
      p_contact_id, p_channel, v_statement, v_reference, p_consent_given_at, v_actor);
  EXCEPTION
    WHEN raise_exception THEN
      RETURN email_outreach.admin_reject(v_actor, 'consent.record', p_contact_id,
        email_outreach.admin_reason(SQLERRM), v_detail);
    WHEN unique_violation OR check_violation OR foreign_key_violation OR not_null_violation THEN
      RETURN email_outreach.admin_reject(v_actor, 'consent.record', p_contact_id, 'constraint', v_detail);
  END;

  PERFORM email_outreach.admin_record(v_actor, 'consent.record', p_contact_id, 'success',
    v_detail || jsonb_build_object('evidence_id', v_result ->> 'evidence_id'));
  RETURN jsonb_build_object('status', 'success', 'contact_id', p_contact_id,
    'evidence_id', v_result ->> 'evidence_id', 'consent_status', 'opted_in', 'recorded_by', v_actor,
    'sending_enabled', false);
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_revoke_consent(p_contact_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_contact email_outreach.contacts%ROWTYPE;
  v_active integer;
BEGIN
  IF p_contact_id IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.revoke', p_contact_id, 'invalid_request');
  END IF;
  IF length(v_reason) NOT BETWEEN 3 AND 1000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.revoke', p_contact_id, 'reason_required');
  END IF;

  SELECT * INTO v_contact FROM email_outreach.contacts WHERE id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.revoke', p_contact_id, 'contact_not_found');
  END IF;
  SELECT count(*) INTO v_active FROM email_outreach.consent_evidence
  WHERE contact_id = p_contact_id AND email = v_contact.email AND revoked_at IS NULL;
  IF v_contact.consent_status = 'opted_out' AND v_active = 0
     AND EXISTS (SELECT 1 FROM email_outreach.suppressions WHERE email = v_contact.email)
  THEN
    RETURN email_outreach.admin_reject(v_actor, 'consent.revoke', p_contact_id, 'already_revoked');
  END IF;

  BEGIN
    PERFORM email_outreach.revoke_email_consent(p_contact_id, v_reason, v_actor);
  EXCEPTION
    WHEN raise_exception THEN
      RETURN email_outreach.admin_reject(v_actor, 'consent.revoke', p_contact_id, email_outreach.admin_reason(SQLERRM));
    WHEN unique_violation OR check_violation OR foreign_key_violation OR not_null_violation THEN
      RETURN email_outreach.admin_reject(v_actor, 'consent.revoke', p_contact_id, 'constraint');
  END;

  PERFORM email_outreach.admin_record(v_actor, 'consent.revoke', p_contact_id, 'success',
    jsonb_build_object('evidence_revoked', v_active, 'reason', v_reason));
  -- The suppression row is written now; Instantly's blocklist follows on Workflow 04's schedule.
  RETURN jsonb_build_object('status', 'success', 'contact_id', p_contact_id, 'consent_status', 'opted_out',
    'suppression_recorded', true, 'instantly_sync', 'scheduled', 'evidence_revoked', v_active,
    'sending_enabled', false);
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_review_content(
  p_review_id uuid,
  p_decision text,
  p_notes text,
  p_expected_opening text,
  p_evidence_grounded boolean,
  p_no_unsupported_claims boolean,
  p_no_repeated_pitch boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_notes text := btrim(COALESCE(p_notes, ''));
  v_review email_outreach.content_reviews%ROWTYPE;
  v_words integer;
  v_detail jsonb := jsonb_build_object('decision', p_decision,
    'attestations', jsonb_build_object('evidence_grounded', p_evidence_grounded,
      'no_unsupported_claims', p_no_unsupported_claims, 'no_repeated_pitch', p_no_repeated_pitch));
BEGIN
  IF p_review_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') OR p_expected_opening IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id, 'invalid_request', v_detail);
  END IF;
  IF length(v_notes) NOT BETWEEN 3 AND 2000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id, 'notes_required', v_detail);
  END IF;

  SELECT * INTO v_review FROM email_outreach.content_reviews WHERE id = p_review_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id, 'review_not_found', v_detail);
  END IF;

  IF p_decision = 'approved' THEN
    IF p_evidence_grounded IS NOT TRUE OR p_no_unsupported_claims IS NOT TRUE OR p_no_repeated_pitch IS NOT TRUE THEN
      RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id, 'attestation_required', v_detail);
    END IF;
    v_words := cardinality(regexp_split_to_array(btrim(v_review.personalized_opening), '\s+'));
    IF v_words > 25 THEN
      RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id, 'too_many_words',
        v_detail || jsonb_build_object('words', v_words));
    END IF;
    IF v_review.personalized_opening ~* '(\mPLW\M|professional[[:space:]]+latino)' THEN
      RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id, 'repeated_pitch', v_detail);
    END IF;
    IF jsonb_typeof(v_review.evidence_used) <> 'array' OR jsonb_array_length(v_review.evidence_used) = 0 THEN
      RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id, 'evidence_missing', v_detail);
    END IF;
  END IF;

  BEGIN
    PERFORM email_outreach.review_content(p_review_id, p_decision, v_actor, v_notes, p_expected_opening);
  EXCEPTION
    WHEN raise_exception THEN
      RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id,
        email_outreach.admin_reason(SQLERRM), v_detail);
    WHEN unique_violation OR check_violation OR foreign_key_violation OR not_null_violation THEN
      RETURN email_outreach.admin_reject(v_actor, 'content.review', p_review_id, 'constraint', v_detail);
  END;

  PERFORM email_outreach.admin_record(v_actor, 'content.review', p_review_id, 'success', v_detail);
  RETURN jsonb_build_object('status', 'success', 'review_id', p_review_id, 'review_status', p_decision,
    'reviewed_by', v_actor, 'import_status', 'not_imported', 'sending_enabled', false);
END;
$$;

-- Records that a failed import did reach Instantly. Only the outreach-admin edge function can call
-- it (gateway key), after reading the lead from Instantly; the fields it read are re-checked here
-- against the locked review.
CREATE FUNCTION public.plw_outreach_admin_reconcile_import(
  p_review_id uuid,
  p_instantly_lead_id text,
  p_verified_lead_id text,
  p_verified_campaign_id uuid,
  p_verified_email text,
  p_verified_review_id uuid,
  p_verified_opening text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_campaign constant uuid := '3ca4788a-d636-477d-af93-c67ae4425700';
  v_review email_outreach.content_reviews%ROWTYPE;
  v_mismatch text[] := ARRAY[]::text[];
  v_detail jsonb := jsonb_build_object('instantly_lead_id', p_instantly_lead_id);
BEGIN
  IF p_review_id IS NULL OR p_instantly_lead_id IS NULL
     OR p_instantly_lead_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    RETURN email_outreach.admin_reject(v_actor, 'import.reconcile', p_review_id, 'invalid_request', v_detail);
  END IF;

  SELECT * INTO v_review FROM email_outreach.content_reviews WHERE id = p_review_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN email_outreach.admin_reject(v_actor, 'import.reconcile', p_review_id, 'review_not_found', v_detail);
  END IF;
  IF v_review.review_status <> 'approved' OR v_review.import_status <> 'import_failed'
     OR v_review.campaign_id <> v_campaign
  THEN
    RETURN email_outreach.admin_reject(v_actor, 'import.reconcile', p_review_id, 'not_reconcilable',
      v_detail || jsonb_build_object('import_status', v_review.import_status));
  END IF;

  IF p_verified_lead_id IS DISTINCT FROM p_instantly_lead_id THEN v_mismatch := array_append(v_mismatch, 'lead_id'); END IF;
  IF p_verified_campaign_id IS DISTINCT FROM v_review.campaign_id THEN v_mismatch := array_append(v_mismatch, 'campaign'); END IF;
  IF lower(btrim(p_verified_email)) IS DISTINCT FROM v_review.email THEN v_mismatch := array_append(v_mismatch, 'email'); END IF;
  IF p_verified_review_id IS DISTINCT FROM v_review.id THEN v_mismatch := array_append(v_mismatch, 'plw_review_id'); END IF;
  IF p_verified_opening IS DISTINCT FROM v_review.personalized_opening THEN
    v_mismatch := array_append(v_mismatch, 'personalized_opening');
  END IF;
  IF cardinality(v_mismatch) > 0 THEN
    RETURN email_outreach.admin_reject(v_actor, 'import.reconcile', p_review_id, 'verification_mismatch',
      v_detail || jsonb_build_object('mismatched', to_jsonb(v_mismatch)));
  END IF;

  BEGIN
    UPDATE email_outreach.content_reviews
    SET import_status = 'imported',
        instantly_lead_id = p_instantly_lead_id,
        imported_at = now(),
        import_error = NULL,
        updated_at = now()
    WHERE id = p_review_id;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN email_outreach.admin_reject(v_actor, 'import.reconcile', p_review_id, 'duplicate_instantly_lead', v_detail);
    WHEN check_violation OR not_null_violation THEN
      RETURN email_outreach.admin_reject(v_actor, 'import.reconcile', p_review_id, 'constraint', v_detail);
  END;

  -- The original failure stays in the audit history; the review row no longer carries it.
  PERFORM email_outreach.admin_record(v_actor, 'import.reconcile', p_review_id, 'success',
    v_detail || jsonb_build_object(
      'previous_import_status', v_review.import_status,
      'previous_import_error', v_review.import_error,
      'previous_reservation_id', v_review.import_reservation_id,
      'previous_reserved_at', v_review.import_reserved_at,
      'verified', jsonb_build_object('lead_id', true, 'campaign', true, 'email', true,
        'plw_review_id', true, 'personalized_opening', true),
      'imported_at_is_reconciliation_time', true));
  RETURN jsonb_build_object('status', 'success', 'review_id', p_review_id, 'import_status', 'imported',
    'instantly_lead_id', p_instantly_lead_id, 'sending_enabled', false);
END;
$$;

-- 6. Ownership and grants -------------------------------------------------------------------------

DO $grants$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'email_outreach'::regnamespace
      AND p.proname IN ('admin_events_append_only', 'is_internal_test_lead', 'is_internal_test_email',
        'is_internal_test_suppression', 'admin_actor', 'admin_reason', 'admin_record', 'admin_reject',
        'lead_eligibility', 'review_json')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', f);
  END LOOP;

  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'plw\_outreach\_admin\_%'
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO postgres', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, service_role', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
  END LOOP;
END
$grants$;
