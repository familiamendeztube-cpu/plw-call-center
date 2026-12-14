/*
  # email_outreach baseline (MIRROR ONLY - NEVER RUN ON LIVE)

  1. Summary
    - The outreach schema, its n8n role and the public.plw_outreach_* functions were created on the live
      project with the SQL editor, outside this repo and outside the migration history.
    - This file mirrors them exactly as they were on 2026-12-14, generated from the live catalog, so the
      local test databases can replay them and the schema is under version control.
    - On live it is only recorded (supabase migration repair --status applied 20261214120000), never run.
      The guard below aborts if the schema already exists.

  2. Security
    - Grants, column grants, RLS and policies are the live ones: the n8n role has its own policies,
      service_role has narrow table/column grants, the admin functions run only as postgres.
    - scripts/outreach-drift-check.mjs compares this mirror with live.
*/

DO $guard$
BEGIN
  IF to_regnamespace('email_outreach') IS NOT NULL THEN
    RAISE EXCEPTION 'email_outreach already exists: this mirror must not run on live (use migration repair)';
  END IF;
END
$guard$;

DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'plw_n8n_outreach') THEN
    CREATE ROLE plw_n8n_outreach NOLOGIN NOINHERIT;
  END IF;
END
$role$;

CREATE SCHEMA email_outreach;
REVOKE ALL ON SCHEMA email_outreach FROM PUBLIC;
GRANT USAGE ON SCHEMA email_outreach TO plw_n8n_outreach;
GRANT USAGE ON SCHEMA email_outreach TO service_role;

CREATE TABLE email_outreach.leads (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  google_place_id text,
  business_name text NOT NULL,
  business_category text,
  website text,
  domain text,
  phone text,
  address text,
  city text,
  state text,
  country text DEFAULT 'US'::text,
  rating numeric,
  review_count integer,
  has_online_booking boolean,
  source text DEFAULT 'outscraper'::text,
  language text,
  lead_score integer,
  ai_analysis jsonb DEFAULT '{}'::jsonb,
  personalized_pitch text,
  status text DEFAULT 'discovered'::text NOT NULL,
  approved_for_outreach boolean DEFAULT false NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now()
);

CREATE TABLE email_outreach.contacts (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  lead_id uuid NOT NULL,
  email text NOT NULL,
  full_name text,
  job_title text,
  source text,
  verification_status text DEFAULT 'PENDING'::text NOT NULL,
  verification_details text,
  verified_at timestamp with time zone,
  consent_status text DEFAULT 'unknown'::text NOT NULL,
  is_primary boolean DEFAULT false NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now()
);

CREATE TABLE email_outreach.consent_evidence (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  contact_id uuid NOT NULL,
  email text NOT NULL,
  consent_channel text NOT NULL,
  consent_scope text DEFAULT 'email_marketing'::text NOT NULL,
  consent_statement text NOT NULL,
  evidence_reference text NOT NULL,
  consent_given_at timestamp with time zone NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamp with time zone DEFAULT now() NOT NULL,
  revoked_at timestamp with time zone,
  revocation_reason text
);

CREATE TABLE email_outreach.content_reviews (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  contact_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  business_name text NOT NULL,
  email text NOT NULL,
  domain text NOT NULL,
  personalized_opening text NOT NULL,
  evidence_used jsonb DEFAULT '[]'::jsonb NOT NULL,
  validation_warnings jsonb DEFAULT '[]'::jsonb NOT NULL,
  word_count integer NOT NULL,
  review_status text DEFAULT 'pending_review'::text NOT NULL,
  reviewed_by text,
  reviewed_at timestamp with time zone,
  review_notes text,
  import_status text DEFAULT 'not_imported'::text NOT NULL,
  instantly_lead_id text,
  imported_at timestamp with time zone,
  import_error text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  import_reservation_id uuid,
  import_reserved_at timestamp with time zone
);

CREATE TABLE email_outreach.suppressions (
  email text NOT NULL,
  reason text NOT NULL,
  source text,
  created_at timestamp with time zone DEFAULT now()
);

CREATE TABLE email_outreach.lead_approvals (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  lead_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  reviewed_by text NOT NULL,
  review_notes text NOT NULL,
  reviewed_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE email_outreach.leads ADD CONSTRAINT leads_google_place_id_key UNIQUE (google_place_id);
ALTER TABLE email_outreach.leads ADD CONSTRAINT leads_lead_score_check CHECK (((lead_score >= 0) AND (lead_score <= 100)));
ALTER TABLE email_outreach.leads ADD CONSTRAINT leads_pkey PRIMARY KEY (id);
ALTER TABLE email_outreach.contacts ADD CONSTRAINT contacts_email_check CHECK ((email = lower(btrim(email))));
ALTER TABLE email_outreach.contacts ADD CONSTRAINT contacts_email_key UNIQUE (email);
ALTER TABLE email_outreach.contacts ADD CONSTRAINT contacts_pkey PRIMARY KEY (id);
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_check CHECK ((consent_given_at <= recorded_at));
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_check1 CHECK (((revoked_at IS NULL) OR (revoked_at >= consent_given_at)));
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_check2 CHECK (((revoked_at IS NULL) OR (length(TRIM(BOTH FROM COALESCE(revocation_reason, ''::text))) > 0)));
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_consent_channel_check CHECK ((consent_channel = ANY (ARRAY['website_form'::text, 'phone_call'::text, 'email_request'::text, 'written_agreement'::text, 'other'::text])));
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_consent_scope_check CHECK ((consent_scope = 'email_marketing'::text));
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_consent_statement_check CHECK ((length(TRIM(BOTH FROM consent_statement)) > 0));
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_email_check CHECK ((email = lower(TRIM(BOTH FROM email))));
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_evidence_reference_check CHECK ((length(TRIM(BOTH FROM evidence_reference)) > 0));
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_pkey PRIMARY KEY (id);
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_recorded_by_check CHECK ((length(TRIM(BOTH FROM recorded_by)) > 0));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_campaign_id_contact_id_key UNIQUE (campaign_id, contact_id);
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_campaign_id_domain_key UNIQUE (campaign_id, domain);
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_campaign_id_email_key UNIQUE (campaign_id, email);
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_check CHECK ((split_part(email, '@'::text, 2) = domain));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_check1 CHECK (((review_status = 'pending_review'::text) OR ((reviewed_by IS NOT NULL) AND (length(TRIM(BOTH FROM reviewed_by)) > 0) AND (reviewed_at IS NOT NULL))));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_check2 CHECK (((import_status = 'not_imported'::text) OR (review_status = 'approved'::text)));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_check3 CHECK (((import_status <> 'imported'::text) OR ((instantly_lead_id IS NOT NULL) AND (imported_at IS NOT NULL))));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_domain_check CHECK ((domain = lower(TRIM(BOTH FROM domain))));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_email_check CHECK ((email = lower(TRIM(BOTH FROM email))));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_evidence_used_check CHECK ((jsonb_typeof(evidence_used) = 'array'::text));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_import_reservation_id_key UNIQUE (import_reservation_id);
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_import_status_check CHECK ((import_status = ANY (ARRAY['not_imported'::text, 'importing'::text, 'imported'::text, 'import_failed'::text])));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_instantly_lead_id_key UNIQUE (instantly_lead_id);
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_personalized_opening_check CHECK ((length(TRIM(BOTH FROM personalized_opening)) > 0));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_pkey PRIMARY KEY (id);
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_review_status_check CHECK ((review_status = ANY (ARRAY['pending_review'::text, 'approved'::text, 'rejected'::text])));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_validation_warnings_check CHECK ((jsonb_typeof(validation_warnings) = 'array'::text));
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_word_count_check CHECK (((word_count >= 1) AND (word_count <= 40)));
ALTER TABLE email_outreach.suppressions ADD CONSTRAINT suppressions_email_check CHECK ((email = lower(btrim(email))));
ALTER TABLE email_outreach.suppressions ADD CONSTRAINT suppressions_pkey PRIMARY KEY (email);
ALTER TABLE email_outreach.lead_approvals ADD CONSTRAINT lead_approvals_pkey PRIMARY KEY (id);
ALTER TABLE email_outreach.contacts ADD CONSTRAINT contacts_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES email_outreach.leads(id);
ALTER TABLE email_outreach.consent_evidence ADD CONSTRAINT consent_evidence_contact_id_fkey FOREIGN KEY (contact_id) REFERENCES email_outreach.contacts(id) ON DELETE RESTRICT;
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_contact_id_fkey FOREIGN KEY (contact_id) REFERENCES email_outreach.contacts(id) ON DELETE RESTRICT;
ALTER TABLE email_outreach.lead_approvals ADD CONSTRAINT lead_approvals_contact_id_fkey FOREIGN KEY (contact_id) REFERENCES email_outreach.contacts(id);
ALTER TABLE email_outreach.lead_approvals ADD CONSTRAINT lead_approvals_lead_id_fkey FOREIGN KEY (lead_id) REFERENCES email_outreach.leads(id);

CREATE INDEX idx_outreach_consent_contact ON email_outreach.consent_evidence USING btree (contact_id, email) WHERE (revoked_at IS NULL);
CREATE INDEX outreach_contacts_lead_idx ON email_outreach.contacts USING btree (lead_id);
CREATE INDEX idx_outreach_content_review_status ON email_outreach.content_reviews USING btree (review_status, import_status);
CREATE INDEX outreach_leads_status_idx ON email_outreach.leads USING btree (status);
CREATE INDEX outreach_leads_score_idx ON email_outreach.leads USING btree (lead_score DESC);

ALTER TABLE email_outreach.leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outreach.contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outreach.consent_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outreach.content_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outreach.suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outreach.lead_approvals ENABLE ROW LEVEL SECURITY;

CREATE POLICY n8n_contacts_access ON email_outreach.contacts AS PERMISSIVE FOR ALL TO plw_n8n_outreach USING (true) WITH CHECK (true);
CREATE POLICY n8n_leads_access ON email_outreach.leads AS PERMISSIVE FOR ALL TO plw_n8n_outreach USING (true) WITH CHECK (true);
CREATE POLICY n8n_suppressions_insert ON email_outreach.suppressions AS PERMISSIVE FOR INSERT TO plw_n8n_outreach WITH CHECK (true);
CREATE POLICY n8n_suppressions_read ON email_outreach.suppressions AS PERMISSIVE FOR SELECT TO plw_n8n_outreach USING (true);

REVOKE ALL ON TABLE email_outreach.leads FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON TABLE email_outreach.leads TO plw_n8n_outreach;
GRANT INSERT, SELECT ON TABLE email_outreach.leads TO service_role;
REVOKE ALL ON TABLE email_outreach.contacts FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT, UPDATE ON TABLE email_outreach.contacts TO plw_n8n_outreach;
GRANT INSERT, SELECT ON TABLE email_outreach.contacts TO service_role;
GRANT UPDATE (consent_status, updated_at) ON TABLE email_outreach.contacts TO service_role;
REVOKE ALL ON TABLE email_outreach.consent_evidence FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE email_outreach.consent_evidence TO service_role;
GRANT UPDATE (revoked_at, revocation_reason) ON TABLE email_outreach.consent_evidence TO service_role;
REVOKE ALL ON TABLE email_outreach.content_reviews FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE email_outreach.content_reviews TO service_role;
GRANT INSERT (contact_id, campaign_id, business_name, email, domain, personalized_opening, evidence_used, validation_warnings, word_count) ON TABLE email_outreach.content_reviews TO service_role;
GRANT UPDATE (import_status, instantly_lead_id, imported_at, import_error, updated_at, import_reservation_id, import_reserved_at) ON TABLE email_outreach.content_reviews TO service_role;
REVOKE ALL ON TABLE email_outreach.suppressions FROM PUBLIC, anon, authenticated, service_role;
GRANT INSERT, SELECT ON TABLE email_outreach.suppressions TO plw_n8n_outreach;
GRANT SELECT ON TABLE email_outreach.suppressions TO service_role;
GRANT INSERT (email, reason, source) ON TABLE email_outreach.suppressions TO service_role;
REVOKE ALL ON TABLE email_outreach.lead_approvals FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION email_outreach.has_active_email_consent(p_contact_id uuid, p_email text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT EXISTS (
        SELECT 1
        FROM email_outreach.consent_evidence e
        WHERE e.contact_id = p_contact_id
          AND e.email = lower(trim(p_email))
          AND e.consent_scope = 'email_marketing'
          AND e.revoked_at IS NULL
          AND e.consent_given_at <= now()
          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.consent_evidence r
              WHERE r.contact_id = e.contact_id
                AND r.email = e.email
                AND r.revoked_at >= e.consent_given_at
          )
          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.suppressions s
              WHERE s.email = e.email
          )
    );
$function$;

REVOKE ALL ON FUNCTION email_outreach.has_active_email_consent(p_contact_id uuid, p_email text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION email_outreach.has_active_email_consent(p_contact_id uuid, p_email text) TO service_role;

CREATE OR REPLACE FUNCTION email_outreach.approve_lead(p_lead_id uuid, p_contact_id uuid, p_reviewer text, p_notes text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_lead email_outreach.leads%ROWTYPE;
    v_contact email_outreach.contacts%ROWTYPE;
BEGIN

    IF COALESCE(trim(p_reviewer), '') = ''
       OR COALESCE(trim(p_notes), '') = ''
    THEN
        RAISE EXCEPTION 'Reviewer and notes required';
    END IF;

    SELECT *
    INTO v_lead
    FROM email_outreach.leads
    WHERE id = p_lead_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Lead not found';
    END IF;

    IF v_lead.status <> 'pending_review'
       OR v_lead.approved_for_outreach
       OR COALESCE(v_lead.lead_score, 0) < 60
       OR v_lead.source = 'manual_e2e_test'
    THEN
        RAISE EXCEPTION 'Lead is not eligible';
    END IF;

    SELECT *
    INTO v_contact
    FROM email_outreach.contacts
    WHERE id = p_contact_id
      AND lead_id = p_lead_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Contact not found';
    END IF;

    IF v_contact.is_primary IS NOT TRUE
       OR v_contact.verification_status
          IS DISTINCT FROM 'RECEIVING'
       OR COALESCE(
           lower(v_contact.verification_details), ''
       ) NOT IN ('verified', 'smtp validated')
       OR v_contact.consent_status
          IS DISTINCT FROM 'opted_in'
       OR lower(split_part(v_contact.email, '@', 2))
          IS DISTINCT FROM lower(v_lead.domain)
    THEN
        RAISE EXCEPTION 'Contact is not eligible';
    END IF;

    IF (
        SELECT count(*)
        FROM email_outreach.contacts
        WHERE lead_id = p_lead_id
          AND is_primary = true
    ) <> 1 THEN
        RAISE EXCEPTION 'Exactly one primary contact required';
    END IF;

    IF NOT email_outreach.has_active_email_consent(
        v_contact.id,
        v_contact.email
    ) THEN
        RAISE EXCEPTION 'Active consent evidence required';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM email_outreach.suppressions
        WHERE email = v_contact.email
    ) THEN
        RAISE EXCEPTION 'Contact is suppressed';
    END IF;

    UPDATE email_outreach.leads
    SET
        approved_for_outreach = true,
        status = 'approved',
        updated_at = now()
    WHERE id = p_lead_id;

    INSERT INTO email_outreach.lead_approvals (
        lead_id,
        contact_id,
        reviewed_by,
        review_notes
    )
    VALUES (
        p_lead_id,
        p_contact_id,
        trim(p_reviewer),
        trim(p_notes)
    );

    RETURN jsonb_build_object(
        'status', 'success',
        'lead_id', p_lead_id,
        'contact_id', p_contact_id,
        'approved_for_outreach', true,
        'sending_enabled', false
    );

END;
$function$;

REVOKE ALL ON FUNCTION email_outreach.approve_lead(p_lead_id uuid, p_contact_id uuid, p_reviewer text, p_notes text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION email_outreach.record_email_consent(p_contact_id uuid, p_channel text, p_statement text, p_evidence_reference text, p_consent_given_at timestamp with time zone, p_recorded_by text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_email text;
    v_evidence_id uuid;
BEGIN
    SELECT email
    INTO v_email
    FROM email_outreach.contacts
    WHERE id = p_contact_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Contact not found';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM email_outreach.suppressions
        WHERE email = v_email
    ) THEN
        RAISE EXCEPTION 'Contact is suppressed';
    END IF;

    IF p_consent_given_at IS NULL
       OR p_consent_given_at > now()
    THEN
        RAISE EXCEPTION 'Invalid consent date';
    END IF;

    IF COALESCE(trim(p_statement), '') = ''
       OR COALESCE(trim(p_evidence_reference), '') = ''
       OR COALESCE(trim(p_recorded_by), '') = ''
    THEN
        RAISE EXCEPTION 'Consent evidence is required';
    END IF;

    INSERT INTO email_outreach.consent_evidence (
        contact_id,
        email,
        consent_channel,
        consent_statement,
        evidence_reference,
        consent_given_at,
        recorded_by
    )
    VALUES (
        p_contact_id,
        v_email,
        p_channel,
        trim(p_statement),
        trim(p_evidence_reference),
        p_consent_given_at,
        trim(p_recorded_by)
    )
    RETURNING id INTO v_evidence_id;

    IF NOT email_outreach.has_active_email_consent(
        p_contact_id, v_email
    ) THEN
        RAISE EXCEPTION 'Consent is not active';
    END IF;

    UPDATE email_outreach.contacts
    SET consent_status = 'opted_in',
        updated_at = now()
    WHERE id = p_contact_id;

    RETURN jsonb_build_object(
        'status', 'success',
        'evidence_id', v_evidence_id,
        'contact_id', p_contact_id,
        'consent_status', 'opted_in',
        'sending_enabled', false
    );
END;
$function$;

REVOKE ALL ON FUNCTION email_outreach.record_email_consent(p_contact_id uuid, p_channel text, p_statement text, p_evidence_reference text, p_consent_given_at timestamp with time zone, p_recorded_by text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION email_outreach.review_content(p_review_id uuid, p_decision text, p_reviewer text, p_notes text, p_expected_opening text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_review record;
BEGIN
    IF p_decision IS NULL
       OR p_decision NOT IN ('approved', 'rejected')
    THEN
        RAISE EXCEPTION 'Invalid review decision';
    END IF;

    IF COALESCE(trim(p_reviewer), '') = ''
       OR COALESCE(trim(p_notes), '') = ''
    THEN
        RAISE EXCEPTION
            'Reviewer and review notes are required';
    END IF;

    SELECT *
    INTO v_review
    FROM email_outreach.content_reviews
    WHERE id = p_review_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Review not found';
    END IF;

    IF v_review.review_status <> 'pending_review'
       OR v_review.import_status <> 'not_imported'
    THEN
        RAISE EXCEPTION 'Review already processed';
    END IF;

    IF v_review.personalized_opening
       IS DISTINCT FROM p_expected_opening
    THEN
        RAISE EXCEPTION 'Review content has changed';
    END IF;

    IF p_decision = 'approved' AND NOT EXISTS (
        SELECT 1
        FROM email_outreach.contacts c
        JOIN email_outreach.leads l
            ON l.id = c.lead_id
        WHERE c.id = v_review.contact_id
          AND c.email = v_review.email
          AND lower(l.domain) = v_review.domain
          AND l.business_name = v_review.business_name
          AND l.approved_for_outreach = true
          AND l.status = 'approved'
          AND l.lead_score >= 60
          AND c.is_primary = true
          AND c.consent_status = 'opted_in'
         AND email_outreach.has_active_email_consent(
             c.id, c.email
         )
          AND c.verification_status = 'RECEIVING'
          AND lower(c.verification_details)
              IN ('smtp validated', 'verified')
          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.suppressions s
              WHERE s.email = c.email
          )
    ) THEN
        RAISE EXCEPTION 'Contact is no longer eligible';
    END IF;

    UPDATE email_outreach.content_reviews
    SET
        review_status = p_decision,
        reviewed_by = trim(p_reviewer),
        reviewed_at = now(),
        review_notes = trim(p_notes),
        updated_at = now()
    WHERE id = p_review_id;

    RETURN jsonb_build_object(
        'status', 'success',
        'review_id', p_review_id,
        'review_status', p_decision,
        'import_status', 'not_imported',
        'sending_enabled', false
    );
END;
$function$;

REVOKE ALL ON FUNCTION email_outreach.review_content(p_review_id uuid, p_decision text, p_reviewer text, p_notes text, p_expected_opening text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION email_outreach.revoke_email_consent(p_contact_id uuid, p_reason text, p_recorded_by text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_email text;
BEGIN
    IF COALESCE(trim(p_reason), '') = ''
       OR COALESCE(trim(p_recorded_by), '') = ''
    THEN
        RAISE EXCEPTION 'Reason and recorder are required';
    END IF;

    SELECT email
    INTO v_email
    FROM email_outreach.contacts
    WHERE id = p_contact_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Contact not found';
    END IF;

    UPDATE email_outreach.consent_evidence
    SET revoked_at = now(),
        revocation_reason = trim(p_reason)
    WHERE contact_id = p_contact_id
      AND email = v_email
      AND revoked_at IS NULL;

    UPDATE email_outreach.contacts
    SET consent_status = 'opted_out',
        updated_at = now()
    WHERE id = p_contact_id;

    INSERT INTO email_outreach.suppressions (
        email,
        reason,
        source
    )
    VALUES (
        v_email,
        trim(p_reason),
        'manual_revocation:' || trim(p_recorded_by)
    )
    ON CONFLICT (email) DO NOTHING;

    RETURN jsonb_build_object(
        'status', 'success',
        'contact_id', p_contact_id,
        'consent_status', 'opted_out',
        'suppressed', true,
        'sending_enabled', false
    );
END;
$function$;

REVOKE ALL ON FUNCTION email_outreach.revoke_email_consent(p_contact_id uuid, p_reason text, p_recorded_by text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.plw_outreach_check_leads(place_ids text[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'existing_place_ids',
        COALESCE(
            jsonb_agg(l.google_place_id),
            '[]'::jsonb
        )
    )
    FROM email_outreach.leads l
    WHERE l.google_place_id = ANY(place_ids);
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_check_leads(place_ids text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_check_leads(place_ids text[]) TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_get_approved_content()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'total_leads', COUNT(*),
        'sending_enabled', false,
        'leads', COALESCE(
            jsonb_agg(to_jsonb(eligible)),
            '[]'::jsonb
        )
    )
    FROM (
        SELECT
            r.id AS review_id,
            r.campaign_id,
            r.contact_id,
            l.id AS lead_id,
            r.email,
            r.domain,
            r.business_name,
            r.personalized_opening AS "personalizedOpening",
            r.review_status,
            r.reviewed_by,
            r.reviewed_at,
            r.import_status,
            c.full_name,
            c.job_title,
            c.verification_status,
            c.consent_status,
            l.business_category,
            l.city,
            l.state,
            l.lead_score,
            l.approved_for_outreach,
            true AS consent_evidence_valid,
            false AS sending_enabled

        FROM email_outreach.content_reviews r

        JOIN email_outreach.contacts c
            ON c.id = r.contact_id

        JOIN email_outreach.leads l
            ON l.id = c.lead_id

        WHERE r.campaign_id =
            '3ca4788a-d636-477d-af93-c67ae4425700'::uuid

          AND r.review_status = 'approved'
          AND r.reviewed_at IS NOT NULL
          AND r.reviewed_by IS NOT NULL
          AND r.import_status = 'not_imported'
          AND r.instantly_lead_id IS NULL

          AND l.approved_for_outreach = true
          AND l.status = 'approved'
          AND l.lead_score >= 60

          AND c.is_primary = true
          AND c.email = r.email
          AND lower(l.domain) = r.domain
          AND l.business_name = r.business_name

          AND c.verification_status = 'RECEIVING'
          AND lower(c.verification_details)
              IN ('smtp validated', 'verified')

          AND c.consent_status = 'opted_in'

          AND email_outreach.has_active_email_consent(
              c.id, c.email
          )

          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.suppressions s
              WHERE s.email = c.email
          )

        ORDER BY r.reviewed_at ASC, r.id

        LIMIT 5
    ) eligible;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_get_approved_content() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_get_approved_content() TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_get_approved_leads()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'total_leads', COUNT(*),
        'leads', COALESCE(
            jsonb_agg(to_jsonb(eligible)),
            '[]'::jsonb
        )
    )
    FROM (
        SELECT DISTINCT ON (lower(l.domain))
            l.id AS lead_id,
            c.id AS contact_id,
            l.business_name,
            l.business_category,
            l.website,
            l.domain,
            l.city,
            l.state,
            l.language,
            l.lead_score,
            l.personalized_pitch,
            l.approved_for_outreach,
            c.email,
            c.full_name,
            c.job_title,
            c.verification_status,
            c.verification_details,
            c.consent_status

        FROM email_outreach.leads l

        JOIN email_outreach.contacts c
            ON c.lead_id = l.id

        WHERE l.approved_for_outreach = true
          AND l.status = 'approved'
          AND l.lead_score >= 60
          AND c.is_primary = true
          AND c.verification_status = 'RECEIVING'
          AND lower(c.verification_details)
              IN ('smtp validated', 'verified')
          AND c.consent_status = 'opted_in'
         AND email_outreach.has_active_email_consent(
             c.id, c.email
         )
          AND lower(split_part(c.email, '@', 2))
              = lower(l.domain)

          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.suppressions s
              WHERE s.email = c.email
          )

          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.content_reviews r
              WHERE r.campaign_id =
                  '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
                AND (
                    r.contact_id = c.id
                    OR r.email = lower(trim(c.email))
                    OR r.domain = lower(l.domain)
                )
          )

        ORDER BY lower(l.domain),
                 l.lead_score DESC,
                 l.id,
                 c.id

        LIMIT 5
    ) eligible;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_get_approved_leads() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_get_approved_leads() TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_get_suppressions()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'total_suppressions', count(*),
        'suppression_list',
        COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'email', email,
                    'reason', reason,
                    'created_at', created_at
                )
                ORDER BY email
            ),
            '[]'::jsonb
        ),
        'sending_enabled', false
    )
    FROM email_outreach.suppressions;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_get_suppressions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_get_suppressions() TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_health()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'database', 'PLW_Call_Center',
        'schema', 'email_outreach',
        'leads', (SELECT count(*) FROM email_outreach.leads),
        'contacts', (SELECT count(*) FROM email_outreach.contacts),
        'suppressions', (SELECT count(*) FROM email_outreach.suppressions)
    );
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_health() TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_record_import_result(p_review_id uuid, p_reservation_id uuid, p_outcome text, p_instantly_lead_id text, p_error text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_review record;
BEGIN

    IF p_outcome IS NULL
       OR p_outcome NOT IN ('imported', 'import_failed')
    THEN
        RAISE EXCEPTION 'Invalid import outcome';
    END IF;

    IF p_outcome = 'imported'
       AND (
           COALESCE(trim(p_instantly_lead_id), '') = ''
           OR length(p_instantly_lead_id) > 128
           OR p_error IS NOT NULL
       )
    THEN
        RAISE EXCEPTION 'Invalid successful import result';
    END IF;

    IF p_outcome = 'import_failed'
       AND (
           COALESCE(trim(p_error), '') = ''
           OR p_instantly_lead_id IS NOT NULL
       )
    THEN
        RAISE EXCEPTION 'Invalid failed import result';
    END IF;

    SELECT *
    INTO v_review
    FROM email_outreach.content_reviews
    WHERE id = p_review_id
      AND import_reservation_id = p_reservation_id
      AND campaign_id =
          '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
      AND review_status = 'approved'
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'status', 'blocked',
            'sending_enabled', false
        );
    END IF;

    IF v_review.import_status = 'imported'
       AND p_outcome = 'imported'
       AND v_review.instantly_lead_id =
           trim(p_instantly_lead_id)
    THEN
        RETURN jsonb_build_object(
            'status', 'already_recorded',
            'review_id', p_review_id,
            'import_status', 'imported',
            'instantly_lead_id',
                v_review.instantly_lead_id,
            'sending_enabled', false
        );
    END IF;

    IF v_review.import_status <> 'importing' THEN
        RETURN jsonb_build_object(
            'status', 'blocked',
            'review_id', p_review_id,
            'sending_enabled', false
        );
    END IF;

    UPDATE email_outreach.content_reviews
    SET
        import_status = p_outcome,

        instantly_lead_id = CASE
            WHEN p_outcome = 'imported'
            THEN trim(p_instantly_lead_id)
            ELSE NULL
        END,

        imported_at = CASE
            WHEN p_outcome = 'imported'
            THEN now()
            ELSE NULL
        END,

        import_error = CASE
            WHEN p_outcome = 'import_failed'
            THEN left(trim(p_error), 1000)
            ELSE NULL
        END,

        updated_at = now()

    WHERE id = p_review_id
      AND import_reservation_id = p_reservation_id;

    RETURN jsonb_build_object(
        'status', 'success',
        'review_id', p_review_id,
        'reservation_id', p_reservation_id,
        'import_status', p_outcome,
        'reconciliation_required',
            p_outcome = 'import_failed',
        'sending_enabled', false
    );

END;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_record_import_result(p_review_id uuid, p_reservation_id uuid, p_outcome text, p_instantly_lead_id text, p_error text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_record_import_result(p_review_id uuid, p_reservation_id uuid, p_outcome text, p_instantly_lead_id text, p_error text) TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_record_unsubscribe(p_email text, p_campaign_id uuid, p_event_type text, p_event_timestamp timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_email text;
    v_contacts_updated integer;
    v_evidence_revoked integer;

BEGIN

    v_email := lower(trim(p_email));

    IF p_event_type IS DISTINCT FROM
        'lead_unsubscribed'
    THEN
        RAISE EXCEPTION 'Unsupported webhook event';
    END IF;

    IF p_campaign_id IS DISTINCT FROM
        '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
    THEN
        RAISE EXCEPTION 'Unauthorized campaign';
    END IF;

    IF v_email IS NULL
       OR length(v_email) > 254
       OR v_email !~
          '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    THEN
        RAISE EXCEPTION 'Invalid email address';
    END IF;

    IF p_event_timestamp IS NULL
       OR p_event_timestamp >
          now() + interval '5 minutes'
    THEN
        RAISE EXCEPTION 'Invalid event timestamp';
    END IF;

    PERFORM id
    FROM email_outreach.contacts
    WHERE email = v_email
    FOR UPDATE;

    INSERT INTO email_outreach.suppressions (
        email,
        reason,
        source
    )
    VALUES (
        v_email,
        'unsubscribe',
        'instantly_webhook'
    )
    ON CONFLICT (email) DO NOTHING;

    UPDATE email_outreach.consent_evidence
    SET
        revoked_at = now(),
        revocation_reason = 'Instantly unsubscribe'
    WHERE email = v_email
      AND revoked_at IS NULL;

    GET DIAGNOSTICS
        v_evidence_revoked = ROW_COUNT;

    UPDATE email_outreach.contacts
    SET
        consent_status = 'opted_out',
        updated_at = now()
    WHERE email = v_email
      AND consent_status IS DISTINCT FROM 'opted_out';

    GET DIAGNOSTICS
        v_contacts_updated = ROW_COUNT;

    RETURN jsonb_build_object(
        'status', 'success',
        'email', v_email,
        'suppressed', true,
        'consent_status', 'opted_out',
        'contacts_updated', v_contacts_updated,
        'evidence_revoked', v_evidence_revoked,
        'event_timestamp', p_event_timestamp,
        'blocklist_sync_required', true,
        'sending_enabled', false
    );

END;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_record_unsubscribe(p_email text, p_campaign_id uuid, p_event_type text, p_event_timestamp timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_record_unsubscribe(p_email text, p_campaign_id uuid, p_event_type text, p_event_timestamp timestamp with time zone) TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_reserve_import(p_review_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_reservation_id uuid := gen_random_uuid();
    v_review record;

BEGIN

    UPDATE email_outreach.content_reviews r
    SET
        import_status = 'importing',
        import_reservation_id = v_reservation_id,
        import_reserved_at = now(),
        updated_at = now()

    WHERE r.id = p_review_id

      AND r.campaign_id =
        '3ca4788a-d636-477d-af93-c67ae4425700'::uuid

      AND r.review_status = 'approved'
      AND r.import_status = 'not_imported'
      AND r.instantly_lead_id IS NULL
      AND r.import_reservation_id IS NULL

      AND EXISTS (
          SELECT 1
          FROM email_outreach.contacts c
          JOIN email_outreach.leads l
              ON l.id = c.lead_id

          WHERE c.id = r.contact_id
            AND c.email = r.email
            AND lower(l.domain) = r.domain
            AND l.business_name = r.business_name

            AND l.approved_for_outreach = true
            AND l.status = 'approved'
            AND l.lead_score >= 60

            AND c.is_primary = true
            AND c.verification_status = 'RECEIVING'
            AND lower(c.verification_details)
                IN ('smtp validated', 'verified')

            AND c.consent_status = 'opted_in'

            AND email_outreach.has_active_email_consent(
                c.id, c.email
            )

            AND NOT EXISTS (
                SELECT 1
                FROM email_outreach.suppressions s
                WHERE s.email = c.email
            )
      )

    RETURNING
        r.id,
        r.contact_id,
        r.campaign_id,
        r.email,
        r.domain,
        r.business_name,
        r.personalized_opening
    INTO v_review;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'status', 'not_reserved',
            'review_id', p_review_id,
            'import_reserved', false,
            'ready_for_import', false,
            'sending_enabled', false
        );
    END IF;

    RETURN jsonb_build_object(
        'status', 'reserved',
        'review_id', v_review.id,
        'contact_id', v_review.contact_id,
        'campaign_id', v_review.campaign_id,
        'reservation_id', v_reservation_id,
        'email', v_review.email,
        'domain', v_review.domain,
        'business_name', v_review.business_name,
        'personalizedOpening',
            v_review.personalized_opening,
        'import_status', 'importing',
        'import_reserved', true,
        'ready_for_import', false,
        'sending_enabled', false
    );

END;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_reserve_import(p_review_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_reserve_import(p_review_id uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_store_content(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_contact_id uuid;
    v_campaign_id uuid :=
        '3ca4788a-d636-477d-af93-c67ae4425700';

    v_contact record;
    v_opening text;
    v_word_count integer;
    v_review_id uuid;

BEGIN
    IF payload IS NULL
       OR jsonb_typeof(payload) <> 'object'
    THEN
        RAISE EXCEPTION 'Invalid payload';
    END IF;

    IF payload->>'test_mode' IS DISTINCT FROM 'false'
       OR payload->>'content_validated' IS DISTINCT FROM 'true'
       OR payload->>'content_approved' IS DISTINCT FROM 'false'
       OR payload->>'sending_enabled' IS DISTINCT FROM 'false'
       OR payload->>'requires_manual_review' IS DISTINCT FROM 'true'
       OR payload->>'ready_for_import' IS DISTINCT FROM 'false'
    THEN
        RAISE EXCEPTION 'Content safety checks failed';
    END IF;

    IF payload->>'campaign_id'
       IS DISTINCT FROM v_campaign_id::text
    THEN
        RAISE EXCEPTION 'Invalid campaign';
    END IF;

    v_contact_id := (payload->>'contact_id')::uuid;

    v_opening := trim(
        COALESCE(payload->>'personalizedOpening', '')
    );

    IF length(v_opening) = 0
       OR length(v_opening) > 1000
    THEN
        RAISE EXCEPTION 'Invalid personalized opening';
    END IF;

    v_word_count := cardinality(
        regexp_split_to_array(v_opening, '\s+')
    );

    IF v_word_count NOT BETWEEN 1 AND 40 THEN
        RAISE EXCEPTION 'Invalid word count';
    END IF;

    IF v_opening ~* 'https?://|www\.|[<>]|\{\{|\}\}'
       OR v_opening ~ E'[\\r\\n]'
    THEN
        RAISE EXCEPTION 'Disallowed content';
    END IF;

    IF jsonb_typeof(payload->'evidence_used')
           IS DISTINCT FROM 'array'
       OR jsonb_typeof(payload->'validation_warnings')
           IS DISTINCT FROM 'array'
    THEN
        RAISE EXCEPTION 'Invalid validation metadata';
    END IF;

    IF jsonb_array_length(payload->'evidence_used') = 0 THEN
        RAISE EXCEPTION 'Missing supporting evidence';
    END IF;

    SELECT
        c.id AS contact_id,
        c.email,
        l.business_name,
        lower(l.domain) AS domain
    INTO v_contact
    FROM email_outreach.contacts c
    JOIN email_outreach.leads l
        ON l.id = c.lead_id

    WHERE c.id = v_contact_id
      AND l.approved_for_outreach = true
      AND l.status = 'approved'
      AND l.lead_score >= 60
      AND c.is_primary = true
      AND c.consent_status = 'opted_in'
         AND email_outreach.has_active_email_consent(
             c.id, c.email
         )
      AND c.verification_status = 'RECEIVING'
      AND lower(c.verification_details)
          IN ('smtp validated', 'verified')
      AND lower(split_part(c.email, '@', 2))
          = lower(l.domain)
      AND NOT EXISTS (
          SELECT 1
          FROM email_outreach.suppressions s
          WHERE s.email = c.email
      );

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Contact is not eligible';
    END IF;

    INSERT INTO email_outreach.content_reviews (
        contact_id,
        campaign_id,
        business_name,
        email,
        domain,
        personalized_opening,
        evidence_used,
        validation_warnings,
        word_count
    )
    VALUES (
        v_contact.contact_id,
        v_campaign_id,
        v_contact.business_name,
        lower(trim(v_contact.email)),
        v_contact.domain,
        v_opening,
        payload->'evidence_used',
        payload->'validation_warnings',
        v_word_count
    )
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_review_id;

    IF v_review_id IS NULL THEN
        RETURN jsonb_build_object(
            'status', 'duplicate',
            'contact_id', v_contact_id,
            'ready_for_import', false,
            'sending_enabled', false
        );
    END IF;

    RETURN jsonb_build_object(
        'status', 'success',
        'review_id', v_review_id,
        'contact_id', v_contact_id,
        'review_status', 'pending_review',
        'content_approved', false,
        'ready_for_import', false,
        'sending_enabled', false
    );

END;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_store_content(payload jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_store_content(payload jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_store_lead(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    new_lead_id uuid;
    contact jsonb;
    contact_email text;
    contacts_saved integer := 0;
    affected integer;
BEGIN
    IF nullif(btrim(payload->>'google_place_id'), '') IS NULL
       OR nullif(btrim(payload->>'business_name'), '') IS NULL
    THEN
        RAISE EXCEPTION 'Missing required business information';
    END IF;

    INSERT INTO email_outreach.leads (
        google_place_id,
        business_name,
        business_category,
        website,
        domain,
        phone,
        address,
        city,
        state,
        country,
        rating,
        review_count,
        has_online_booking,
        source,
        language,
        lead_score,
        ai_analysis,
        personalized_pitch,
        status,
        approved_for_outreach
    )
    VALUES (
        payload->>'google_place_id',
        payload->>'business_name',
        payload->>'business_category',
        payload->>'website',
        payload->>'domain',
        payload->>'phone',
        payload->>'address',
        payload->>'city',
        payload->>'state',
        payload->>'country',
        (payload->>'rating')::numeric,
        (payload->>'review_count')::integer,
        (payload->>'has_online_booking')::boolean,
        'outscraper',
        payload->>'language',
        (payload->>'lead_score')::integer,
        jsonb_build_object(
            'qualification', payload->'ai_analysis',
            'working_hours', payload->'working_hours',
            'service_options', payload->'service_options',
            'company_details', payload->'company_details',
            'site_data', payload->'site_data'
        ),
        payload->>'personalized_pitch',
        CASE
            WHEN payload->>'status' IN (
                'low_priority',
                'no_eligible_contact',
                'pending_review',
                'qualification_error'
            )
            THEN payload->>'status'
            ELSE 'pending_review'
        END,
        false
    )
    ON CONFLICT (google_place_id) DO NOTHING
    RETURNING id INTO new_lead_id;

    IF new_lead_id IS NULL THEN
        RETURN jsonb_build_object(
            'status', 'duplicate',
            'business_name', payload->>'business_name',
            'contacts_saved', 0
        );
    END IF;

    FOR contact IN
        SELECT value
        FROM jsonb_array_elements(
            COALESCE(payload->'contacts', '[]'::jsonb)
        )
    LOOP
        contact_email := lower(
            btrim(contact->>'email')
        );

        IF contact_email IS NULL
           OR contact_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
        THEN
            CONTINUE;
        END IF;

        INSERT INTO email_outreach.contacts (
            lead_id,
            email,
            full_name,
            job_title,
            source,
            verification_status,
            verification_details,
            verified_at,
            is_primary
        )
        VALUES (
            new_lead_id,
            contact_email,
            contact->>'full_name',
            contact->>'job_title',
            contact->>'source',
            COALESCE(
                contact->>'verification_status',
                'UNKNOWN'
            ),
            contact->>'verification_details',
            now(),
            COALESCE(
                contact_email = lower(payload->>'selected_email')
                AND contact->>'verification_status' = 'RECEIVING'
                AND lower(contact->>'verification_details')
                    IN ('smtp validated', 'verified')
                AND NOT EXISTS (
                    SELECT 1
                    FROM email_outreach.suppressions s
                    WHERE s.email = contact_email
                ),
                false
            )
        )
        ON CONFLICT (email) DO NOTHING;

        GET DIAGNOSTICS affected = ROW_COUNT;
        contacts_saved := contacts_saved + affected;
    END LOOP;

    RETURN jsonb_build_object(
        'status', 'success',
        'lead_id', new_lead_id,
        'business_name', payload->>'business_name',
        'contacts_saved', contacts_saved,
        'approved_for_outreach', false
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_store_lead(payload jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_store_lead(payload jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.plw_outreach_validate_import(p_review_id uuid, p_reservation_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_review record;

BEGIN

    SELECT
        r.id AS review_id,
        r.contact_id,
        r.campaign_id,
        r.import_reservation_id,
        r.email,
        r.domain,
        r.business_name,
        r.personalized_opening,
        r.import_reserved_at

    INTO v_review

    FROM email_outreach.content_reviews r

    JOIN email_outreach.contacts c
        ON c.id = r.contact_id

    JOIN email_outreach.leads l
        ON l.id = c.lead_id

    WHERE r.id = p_review_id

      AND r.import_reservation_id = p_reservation_id

      AND r.campaign_id =
        '3ca4788a-d636-477d-af93-c67ae4425700'::uuid

      AND r.review_status = 'approved'
      AND r.reviewed_by IS NOT NULL
      AND r.reviewed_at IS NOT NULL

      AND r.import_status = 'importing'
      AND r.instantly_lead_id IS NULL

      AND r.import_reserved_at
          >= now() - interval '10 minutes'

      AND r.import_reserved_at <= now()

      AND l.approved_for_outreach = true
      AND l.status = 'approved'
      AND l.lead_score >= 60

      AND c.is_primary = true
      AND c.email = r.email
      AND lower(l.domain) = r.domain
      AND l.business_name = r.business_name

      AND c.verification_status = 'RECEIVING'

      AND lower(c.verification_details)
          IN ('smtp validated', 'verified')

      AND c.consent_status = 'opted_in'

      AND email_outreach.has_active_email_consent(
          c.id, c.email
      )

      AND NOT EXISTS (
          SELECT 1
          FROM email_outreach.suppressions s
          WHERE s.email = c.email
      );

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'status', 'blocked',
            'review_id', p_review_id,
            'reservation_id', p_reservation_id,
            'final_eligibility_validated', false,
            'ready_for_import', false,
            'sending_enabled', false
        );
    END IF;

    RETURN jsonb_build_object(
        'status', 'validated',
        'review_id', v_review.review_id,
        'contact_id', v_review.contact_id,
        'campaign_id', v_review.campaign_id,
        'reservation_id', v_review.import_reservation_id,
        'email', v_review.email,
        'domain', v_review.domain,
        'business_name', v_review.business_name,
        'personalizedOpening',
            v_review.personalized_opening,
        'reservation_validated', true,
        'final_eligibility_validated', true,
        'ready_for_import', false,
        'sending_enabled', false
    );

END;
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_validate_import(p_review_id uuid, p_reservation_id uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_validate_import(p_review_id uuid, p_reservation_id uuid) TO service_role;
