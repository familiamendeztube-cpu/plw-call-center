/*
# reserve_remarker_test: admin test call for the remarker panel

1. Plain-English explanation
   - The prospects panel's remarker gets the same "llamada de prueba" the main dialer has: an
     admin dials any US number with Anna's follow-up opening without touching the round queue.
2. Changes
   - New function reserve_remarker_test(p_id uuid, p_phone text): inserts a prospect-less test
     row in prospect_remarker_calls (is_test true, a sentinel uuid prospect is NOT required —
     prospect_id must be NOT NULL, so the function creates/reuses a dedicated test prospect
     marked is_test to keep the foreign key valid and never appears in the real queue).
3. Security
   - is_admin() only; EXECUTE to authenticated + service_role; run under the caller's JWT from
     the panel (userDb), same pattern as reserve_us_test.
*/

CREATE OR REPLACE FUNCTION public.reserve_remarker_test(p_id uuid, p_phone text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
v_phone text := public.us_normalize_phone(p_phone);
r public.us_dialer_runtime%ROWTYPE;
c public.prospect_remarker_calls%ROWTYPE;
v_test_prospect uuid;
v_agent_id text;
BEGIN
IF NOT public.is_admin() THEN
RAISE EXCEPTION 'Solo administración.';
END IF;
IF v_phone IS NULL OR public.classify_us_phone(v_phone) <> 'us' THEN
RAISE EXCEPTION 'La llamada de prueba necesita un número de EE. UU. válido.';
END IF;
PERFORM pg_advisory_xact_lock(72104105);
SELECT * INTO c FROM public.prospect_remarker_calls WHERE id = p_id;
IF FOUND THEN
IF c.phone <> v_phone OR NOT c.is_test THEN
RAISE EXCEPTION 'Solicitud ya utilizada.';
END IF;
RETURN jsonb_build_object('claimed', false, 'call', jsonb_build_object('id', c.id, 'is_test', true, 'phone', c.phone), 'prospect', '{}'::jsonb);
END IF;
SELECT provider_agent_id INTO v_agent_id FROM public.us_dialer_runtime WHERE id = 1;
IF v_agent_id IS NULL THEN
RAISE EXCEPTION 'Configure la voz primero.';
END IF;
-- The test row needs a prospect for the foreign key: one shared is_test prospect, never queued.
SELECT id INTO v_test_prospect FROM public.prospects
WHERE is_test AND idempotency_key = 'remarker:test' LIMIT 1;
IF v_test_prospect IS NULL THEN
INSERT INTO public.prospects (business_name, contact_name, email, phone, source, is_test, idempotency_key, stage)
VALUES ('Prueba remarcador', '', '', v_phone, 'manual', true, 'remarker:test', 'new')
RETURNING id INTO v_test_prospect;
END IF;
INSERT INTO public.prospect_remarker_calls (id, prospect_id, round_no, phone, provider_agent_id, is_test)
VALUES (p_id, v_test_prospect, 0, v_phone, v_agent_id, true)
RETURNING * INTO c;
RETURN jsonb_build_object(
'claimed', true,
'call', jsonb_build_object('id', c.id, 'is_test', true, 'phone', c.phone),
'prospect', jsonb_build_object('business_name', 'Prueba remarcador', 'contact_name', '', 'business_category', '')
);
END $$;

REVOKE EXECUTE ON FUNCTION public.reserve_remarker_test(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reserve_remarker_test(uuid, text) TO authenticated, service_role;
