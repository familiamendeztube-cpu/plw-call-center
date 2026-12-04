/*
# c9 label corrections (owner rule 6, 2026-12-04)

1. Summary
   Corrects morning-of-Dec-4 call labels based on the owner's transcript review, and restores
   retry eligibility for leads whose calls died in a provider outage ("Sin conversación en
   ElevenLabs después de 3 minutos").

2. What changes
   - Delance Drywall & Painting: call 69c4232e-bda3-411d-abdc-6d281fb4c453 goes from
     INTERESTED_FOLLOW_UP to NOT_INTERESTED (the owner said "no, está bien, muchísimas gracias"
     = a decline). The followup b9287f28-1733-4c74-bc7d-d4a273278b00 is CLOSED (completed=true),
     never deleted, and the prospect keeps its 'lost' stage.
   - Voicemail mislabels: TECHNICAL_FAILURE / DMU / SCREENED calls whose transcript shows a real
     mailbox ("mailbox is full", "leave your message", "after the tone", "please leave a message",
     "we could not complete your call") become VOICEMAIL.
   - Disconnected numbers: TECHNICAL_FAILURE calls whose transcript says the service has been
     disconnected mark their LEAD as excluded (número desconectado) so nothing redials it.
   - Reactivation: leads whose only calls all carry the "Sin conversación en ElevenLabs después
     de 3 minutos" error get their attempt back (last_call_at cleared) so the dialer retries them.

3. Idempotency / safety
   - Every UPDATE re-checks its own condition, so re-running makes no further changes.
   - No deletes, no schema changes, no dialer pause: this touches rows, not the runtime.
*/

-- (1) Delance: the call, the open followup, and (defensively) nothing else.
UPDATE us_calls
SET outcome = 'NOT_INTERESTED',
    ended_reason = 'human',
    synced_at = now(),
    details = details || '{"label_fix": "c9: decline (no, está bien, muchísimas gracias)"}'::jsonb
WHERE id = '69c4232e-bda3-411d-abdc-6d281fb4c453'
  AND outcome = 'INTERESTED_FOLLOW_UP';

UPDATE followups
SET completed = true
WHERE id = 'b9287f28-1733-4c74-bc7d-d4a273278b00'
  AND completed = false;

-- Keep the prospect in 'lost' only if it drifted; an explicit no never re-opens it.
UPDATE prospects
SET stage = 'lost',
    updated_at = now()
WHERE id = '009cd95f-206b-415d-b54b-a603eb4049fb'
  AND stage NOT IN ('lost', 'descartado');

-- (2) Mailbox transcripts mislabeled as TECHNICAL_FAILURE / DMU / SCREENED → VOICEMAIL.
UPDATE us_calls
SET outcome = 'VOICEMAIL',
    ended_reason = 'voicemail',
    synced_at = now(),
    details = details || '{"label_fix": "c9: buzón de voz en la transcripción"}'::jsonb
WHERE outcome IN ('TECHNICAL_FAILURE', 'DECISION_MAKER_UNAVAILABLE', 'SCREENED')
  AND transcript::text ~* '(mailbox is full|leave your message|leave a message|leave your name|after the tone|you''ve reached|we could not complete your call|cannot leave a message|can''t leave a message|no se puede dejar|buzón|buzon|deje su mensaje|después del tono|despues del tono)'
  AND outcome IS DISTINCT FROM 'VOICEMAIL';

-- (3) Disconnected service: the number is dead, not a technical failure. The lead is excluded
-- so no later day redials it; the call keeps TECHNICAL_FAILURE (the line, not a person).
UPDATE us_leads
SET excluded_reason = 'c9: número desconectado (servicio fuera de servicio)',
    updated_at = now()
WHERE id IN (
  SELECT lead_id
  FROM us_calls
  WHERE outcome = 'TECHNICAL_FAILURE'
    AND transcript::text ~* 'service you''re attempting to use has been disconnected|number you dialed has been disconnected|has been disconnected|número desconnectado|número desconectado'
    AND lead_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM us_calls c2
      WHERE c2.lead_id = us_calls.lead_id
        AND c2.id <> us_calls.id
        AND c2.outcome IS NOT NULL
        AND c2.outcome <> 'TECHNICAL_FAILURE'
    )
)
  AND excluded_reason IS NULL;

-- (4) Reactivate leads whose calls all died in the provider outage: no usable attempt yet.
UPDATE us_leads
SET last_call_at = NULL,
    updated_at = now()
WHERE last_call_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM us_calls c
    WHERE c.lead_id = us_leads.id
      AND (c.conversation_id IS NOT NULL OR c.error IS NULL OR c.error = '')
  )
  AND EXISTS (
    SELECT 1 FROM us_calls c
    WHERE c.lead_id = us_leads.id
      AND c.error LIKE '%Sin conversación en ElevenLabs después de 3 minutos%'
  )
  AND excluded_reason IS NULL;

-- (5) The 30 outage calls themselves stop counting as leads' failures: they are marked so the
-- panel distinguishes them (outcome stays NULL; only the error text is made explicit).
UPDATE us_calls
SET details = details || '{"label_fix": "c9: sin conversación, reintentable"}'::jsonb,
    synced_at = now()
WHERE error LIKE '%Sin conversación en ElevenLabs después de 3 minutos%'
  AND (details IS NULL OR NOT (details ? 'label_fix'));
