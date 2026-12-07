import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { callFromEvent, readLimited, shouldRouteToAgent, verifySignature } from './rules.js';

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  } });
}

// Reason codes and conversation IDs only: never headers, bodies, names or phone numbers.
async function logFailure(db: SupabaseClient, reason: string, conversationId: string | null = null) {
  console.error('elevenlabs-webhook', reason);
  try {
    await db.from('ai_webhook_failures').insert({ reason, conversation_id: conversationId });
  } catch {
    // The console line above is the fallback record.
  }
}

Deno.serve(async req => {
  if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405);
  // Each ElevenLabs account signs with its own secret: Costa Rica + clients, the US campaign,
  // and (2026-12-07) the account PLW USA — Recepción answers US inbound calls on.
  const secrets = [
    Deno.env.get('ELEVENLABS_WEBHOOK_SECRET'),
    Deno.env.get('ELEVENLABS_US_WEBHOOK_SECRET'),
    Deno.env.get('ELEVENLABS_INBOUND_WEBHOOK_SECRET'),
  ]
    .filter((secret): secret is string => (secret ?? '').length >= 16);
  // 503 so ElevenLabs retries instead of dropping calls while the secret is being set.
  if (!secrets.length) return reply({ error: 'Not configured' }, 503);

  const raw = await readLimited(req);
  if (raw === null) return reply({ error: 'Too large' }, 413);
  const signature = req.headers.get('ElevenLabs-Signature');
  let signed = false;
  for (const secret of secrets) signed ||= await verifySignature(signature, raw, secret);
  if (!signed) return reply({ error: 'Unauthorized' }, 401);

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    await logFailure(db, 'invalid_json');
    return reply({ error: 'Invalid JSON' }, 400);
  }

  const { data: usReception } = await db.from('settings').select('value').eq('key', 'us_reception_agent').maybeSingle();
  const usReceptionId = usReception?.value?.agent_id;
  const result = callFromEvent(event, typeof usReceptionId === 'string' ? [usReceptionId] : []);
  if (result.ignore) return reply({ ignored: result.ignore });
  if (result.invalid || !result.call) {
    await logFailure(db, result.invalid ?? 'malformed', result.conversationId ?? null);
    return reply({ error: 'Invalid event' }, 400);
  }

  const { data, error } = await db.rpc('record_ai_call', {
    p_call: result.call,
    p_route: shouldRouteToAgent(result.call),
  });
  if (error || typeof data !== 'string') {
    await logFailure(db, 'save_failed', result.call.conversation_id);
    // 5xx: ElevenLabs retries the identical delivery, and record_ai_call is idempotent.
    return reply({ error: 'Save failed' }, 500);
  }
  // US dialer line release (owner urgent pass 2026-12-03): a post_call_transcription event means
  // ElevenLabs already closed the conversation, so the line is freed the same second instead of
  // waiting for the runner's sync (mailboxes averaged 89 s of phantom occupancy). Final state
  // here; transcript/outcome refinement still comes from the sync, which owns those fields.
  await db.rpc('us_release_line', { p_conversation_id: result.call.conversation_id });
  // Saved, but none of the agent's collected fields could be read: flag it for admins.
  if (result.fieldsIssue) await logFailure(db, result.fieldsIssue, result.call.conversation_id);
  // 200 only after the database confirmed the write.
  return reply({ id: data, fields: result.fieldsIssue ?? 'ok' });
});
