// Prospect remarker runner (owner 2026-12-03): re-calls existing prospects with Anna and the
// same US line, follow-up opening, oldest first, only while the main dialer is paused/stopped,
// sharing the 10-line budget. Same mechanics as the main runner: claim -> dispatch -> sync.
import {
  businessNow,
  greetingFor,
  providerReason,
  usAsrKeywords,
  usBusinessType,
  usCallReason,
  usDeclinedOutcome,
  usVoicemailOutcome,
  usEndDetails,
  usLeadSource,
  usNegocioCorto,
  usPersonName,
} from './provider.js';
import { US_SCRIPT_VERSION } from './usScript.js';

const OUTBOUND_TIMEOUT_S = 45;
const STUCK_GIVE_UP_MS = 3 * 60_000;
const OPEN_CALL_GIVE_UP_MS = 8 * 60_000;

const INTERESTED_OUTCOMES = new Set([
  'APPOINTMENT_CONFIRMED',
  'INTERESTED_FOLLOW_UP',
  'EMAIL_INFO_REQUESTED',
  'CALLBACK_REQUESTED',
  'DEMO_SCHEDULED',
]);

async function checked(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

const setRuntime = (db, values) => checked(db.from('prospect_remarker_runtime').update(values).eq('id', 1));

/**
 * The remarker's first sentence: the owner's FOLLOW-UP opening (rule 2) with the lead's local
 * greeting, then the same question as the main dialer's first line (the person, or the business).
 * Since c9 Anna's agent speaks {{first_line}} as its first message, so a call without it fails
 * ("Missing required dynamic variables") — the remarker never sent it until 2026-12-04.
 */
export function remarkerFirstLine(greeting, negocioCorto, contactFirstName) {
  const saludo = String(greeting ?? '').trim() || 'Buenas tardes';
  const ask = contactFirstName
    ? `¿Hablo con ${contactFirstName}?`
    : `¿Es ${String(negocioCorto ?? '').trim() || 'su negocio'}?`;
  return `¡Hola, ${saludo}! Le habla Anna, de Professional Latino Workers; hablamos hace poco sobre contestar las llamadas de su negocio. ${ask}`;
}

// Anna (same agent and prompt as the main dialer) with the FOLLOW-UP opening (owner rule 2).
// Every variable the prompt and first message name must be sent, or ElevenLabs refuses the call;
// scripts/lib/usRemarker.test.mjs checks that against usPrompt() and US_FIRST_MESSAGE.
export function remarkerCallBody(prospect, at = new Date()) {
  const leadSource = usLeadSource('', '');
  // The prospect's own clock (its US lead's zone, looked up at dispatch), else Pacific.
  const timezone = prospect.timezone || 'America/Los_Angeles';
  const greeting = greetingFor(timezone, at);
  const negocioCorto = usNegocioCorto(prospect.business_name);
  return {
    conversation_initiation_client_data: {
      dynamic_variables: {
        business_name: prospect.business_name || 'su negocio',
        negocio_corto: negocioCorto || prospect.business_name || 'su negocio',
        contact_name: prospect.contact_name || '',
        business_type: usBusinessType('', prospect.business_name),
        business_now: businessNow(timezone, at),
        greeting,
        first_line: remarkerFirstLine(greeting, negocioCorto, usPersonName(prospect.contact_name)),
        plw_office: '',
        plw_remarker_call_id: prospect.call_id,
        plw_script_version: US_SCRIPT_VERSION,
        // The owner's follow-up opening replaces the cold-opening hook; the prompt's other
        // rules stay unchanged because the dynamic variables carry the same names.
        lead_source: leadSource,
        call_reason: 'ya habíamos hablado sobre contestar las llamadas de su negocio',
        remarker_follow_up: 'hola, le habla Anna de Professional Latino Workers; hablamos hace poco sobre contestar las llamadas de su negocio',
      },
      conversation_config_override: { asr: { keywords: usAsrKeywords(prospect.business_name) } },
    },
  };
}

/**
 * The prospect's US time zone, from the lead it came from (idempotency_key 'us:<lead id>'), for
 * the greeting and the business clock. Any miss (no lead, read error) falls back to Pacific: a
 * lookup must never stop a call.
 */
export async function prospectTimezone(db, prospectId) {
  try {
    const { data: prospect } = await db.from('prospects').select('idempotency_key').eq('id', prospectId).maybeSingle();
    const key = String(prospect?.idempotency_key ?? '');
    if (!key.startsWith('us:')) return 'America/Los_Angeles';
    const { data: lead } = await db.from('us_leads').select('timezone').eq('id', key.slice(3)).maybeSingle();
    return String(lead?.timezone ?? '').trim() || 'America/Los_Angeles';
  } catch {
    return 'America/Los_Angeles';
  }
}

export async function dispatchRemarkerCall(db, apiKey, claim, fetchImpl = fetch) {
  const { call, prospect } = claim;
  const runtime = await checked(db.from('prospect_remarker_runtime').select('*').eq('id', 1).maybeSingle());
  if (!runtime || runtime.paused || runtime.stop_requested) {
    await checked(
      db
        .from('prospect_remarker_calls')
        .update({ state: 'cancelled', error: 'Remarcador detenido antes del envío.', finished_at: new Date().toISOString() })
        .eq('id', call.id)
        .eq('state', 'reserved')
    );
    return;
  }
  const main = await checked(db.from('us_dialer_runtime').select('paused,stop_requested,scheduler_ready,config_verified_at,phone_number_id').eq('id', 1).maybeSingle());
  const blocked = await checked(
    db.from('ai_outbound_do_not_call').select('phone').eq('phone', call.phone).maybeSingle()
  );
  if (!main?.phone_number_id || blocked) {
    await checked(
      db
        .from('prospect_remarker_calls')
        .update({ state: 'cancelled', error: blocked ? 'Número bloqueado.' : 'Falta el número de EE. UU. en ElevenLabs.', finished_at: new Date().toISOString() })
        .eq('id', call.id)
        .eq('state', 'reserved')
    );
    return;
  }
  const anna = await checked(
    db.from('us_dialer_runtime').select('provider_agent_id').eq('id', 1).maybeSingle()
  );
  const agentId = anna?.provider_agent_id;
  if (!agentId) {
    await checked(
      db
        .from('prospect_remarker_calls')
        .update({ state: 'cancelled', error: 'Falta la voz de Anna.', finished_at: new Date().toISOString() })
        .eq('id', call.id)
        .eq('state', 'reserved')
    );
    return;
  }
  const timezone = await prospectTimezone(db, prospect.id);
  let result;
  try {
    result = await fetchImpl('https://api.elevenlabs.io/v1/convai/sip-trunk/outbound-call', {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_S * 1000),
      body: JSON.stringify({
        agent_id: agentId,
        agent_phone_number_id: main.phone_number_id,
        to_number: call.phone,
        ...remarkerCallBody({ ...prospect, call_id: call.id, timezone }),
      }),
    });
    result = { ok: result.ok, status: result.status, data: await result.json().catch(() => null) };
  } catch {
    result = { ok: false, status: 0, data: null };
  }
  const id = result.data?.conversation_id;
  const accepted =
    result.ok && result.data?.success === true && typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id);
  const rejected = (result.status >= 400 && result.status < 500) || (result.ok && result.data?.success === false);
  const reason = accepted ? '' : providerReason(result, OUTBOUND_TIMEOUT_S);
  await checked(
    db
      .from('prospect_remarker_calls')
      .update(
        accepted
          ? { state: 'started', conversation_id: id, provider_agent_id: agentId }
          : {
              state: rejected ? 'failed' : 'uncertain',
              error: rejected ? `El proveedor rechazó la llamada${reason}.` : `Resultado sin confirmar${reason}.`,
              ...(rejected ? { finished_at: new Date().toISOString() } : {}),
            }
      )
      .eq('id', call.id)
      .eq('state', 'reserved')
  );
}

export async function syncRemarkerCalls(db, apiKey, fetchImpl = fetch) {
  const cutoff = new Date(Date.now() - 120000).toISOString();
  const calls = await checked(
    db
      .from('prospect_remarker_calls')
      .select('id, prospect_id, phone, conversation_id, provider_agent_id, created_at, finished_at, error')
      .not('conversation_id', 'is', null)
      .or(`finished_at.is.null,finished_at.gt.${cutoff}`)
      .order('finished_at', { ascending: true, nullsFirst: true })
      .limit(8)
  );
  await Promise.all(
    calls.map(async (call) => {
      try {
        const response = await fetchImpl(
          `https://api.elevenlabs.io/v1/convai/conversations/${encodeURIComponent(call.conversation_id)}`,
          { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(18000) }
        );
        if (!response.ok) return;
        const data = await response.json().catch(() => null);
        if (
          data?.agent_id !== call.provider_agent_id ||
          data?.conversation_initiation_client_data?.dynamic_variables?.plw_remarker_call_id !== call.id
        )
          return;
        const now = new Date().toISOString();
        const transcript = (Array.isArray(data.transcript) ? data.transcript : [])
          .slice(0, 500)
          .map((t) => ({ role: t.role === 'agent' ? 'agent' : 'user', message: String(t.message ?? '').slice(0, 10000) }));
        const update = { transcript, synced_at: now };
        if (['done', 'failed'].includes(data.status)) {
          update.state = data.status === 'done' ? 'completed' : 'failed';
          update.finished_at = call.finished_at || now;
        } else if (
          !call.finished_at &&
          Date.now() - Date.parse(call.created_at) >
            (usEndDetails(data.metadata).call_result === 'no_answer' ? STUCK_GIVE_UP_MS : OPEN_CALL_GIVE_UP_MS)
        ) {
          update.state = 'failed';
          update.finished_at = now;
          update.error = 'ElevenLabs no cerró la llamada; se liberó la línea.';
        }
        await checked(db.from('prospect_remarker_calls').update(update).eq('id', call.id));
        if (!update.state) return;
        // Outcome from Anna's c5 data collection, else the line's result.
        const collected = data.analysis?.data_collection_results ?? {};
        const said = (id) => String(collected[id]?.value ?? '').trim();
        // 12-04: a soft "interested" whose client ended on a clear "no" and agreed to nothing is a no.
        const label = usVoicemailOutcome(String(collected.plw_outcome?.value ?? '') || null, usEndDetails(data.metadata));
        const outcome = usDeclinedOutcome(label, transcript, {
          contact_email: said('plw_contact_email'),
          callback_confirmed: said('plw_callback_confirmed'),
          text_requested: said('plw_text_requested'),
          email_requested: said('plw_email_requested'),
        });
        if (outcome) await checked(db.from('prospect_remarker_calls').update({ outcome }).eq('id', call.id));
        // Owner rule 4: a re-engaged prospect becomes "Interesado" with the captured email.
        if (outcome && INTERESTED_OUTCOMES.has(outcome)) {
          const email = String(collected.plw_contact_email?.value ?? '').trim();
          await checked(db.rpc('record_remarker_interest', { p_call_id: call.id, p_outcome: outcome, p_email: email }));
        }
        // A do-not-call said on this call never gets dialed again, here or in the main dialer.
        if (outcome === 'DO_NOT_CALL') {
          await checked(
            db
              .from('ai_outbound_do_not_call')
              .upsert({ phone: call.phone, reason: 'Solicitud de exclusión en remarcador' }, { onConflict: 'phone', ignoreDuplicates: true })
          );
        }
      } catch {
        /* Retain until the provider can be reconciled. */
      }
    })
  );
}

export async function reconcileRemarkerCalls(db, apiKey, fetchImpl = fetch, now = Date.now()) {
  const calls = await checked(
    db
      .from('prospect_remarker_calls')
      .select('id, state, provider_agent_id, created_at')
      .in('state', ['uncertain', 'reserved'])
      .is('conversation_id', null)
      .lt('created_at', new Date(now - 120_000).toISOString())
      .or(`synced_at.is.null,synced_at.lt.${new Date(now - 60_000).toISOString()}`)
      .order('created_at')
      .limit(2)
  );
  for (const call of calls) {
    let conversationId = null;
    let searched = false;
    try {
      conversationId = await findRemarkerConversation(apiKey, call, fetchImpl);
      searched = true;
    } catch {
      /* Provider unavailable: retry next tick. */
    }
    const stamp = new Date(now).toISOString();
    const update = conversationId
      ? { state: 'started', conversation_id: conversationId, error: '' }
      : searched && now - Date.parse(call.created_at) > STUCK_GIVE_UP_MS
        ? { state: 'failed', finished_at: stamp, error: 'Sin conversación en ElevenLabs después de 3 minutos.' }
        : {};
    await checked(
      db.from('prospect_remarker_calls').update({ ...update, synced_at: stamp }).eq('id', call.id).eq('state', call.state)
    );
  }
}

async function findRemarkerConversation(apiKey, call, fetchImpl) {
  const after = Math.floor(Date.parse(call.created_at) / 1000) - 120;
  const list = await fetchImpl(
    `https://api.elevenlabs.io/v1/convai/conversations?agent_id=${encodeURIComponent(call.provider_agent_id)}&call_start_after_unix=${after}&page_size=30`,
    { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(18000) }
  );
  if (!list.ok) throw new Error('Conversation list unavailable');
  const listData = await list.json().catch(() => null);
  const candidates = (listData?.conversations ?? [])
    .filter((c) => {
      const start = Number(c?.start_time_unix_secs);
      return /^[A-Za-z0-9_-]{1,100}$/.test(String(c?.conversation_id)) && start >= after && start <= after + 720;
    })
    .slice(0, 10);
  for (const c of candidates) {
    const r = await fetchImpl(
      `https://api.elevenlabs.io/v1/convai/conversations/${encodeURIComponent(c.conversation_id)}`,
      { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(18000) }
    );
    if (
      r.ok &&
      (await r.json().catch(() => null))?.conversation_initiation_client_data?.dynamic_variables
        ?.plw_remarker_call_id === call.id
    )
      return c.conversation_id;
  }
  return null;
}

// Claims and dispatches run in parallel; each dials as soon as its claim resolves (same
// fast-refill mechanics as the main runner). Bookkeeping (sync/reconcile) goes last.
export async function runRemarkerTick(db, apiKey, fetchImpl = fetch) {
  await setRuntime(db, { last_tick_at: new Date().toISOString() });
  const runtime = await checked(db.from('prospect_remarker_runtime').select('*').eq('id', 1).maybeSingle());
  if (!runtime || runtime.paused || runtime.stop_requested) {
    await syncRemarkerCalls(db, apiKey, fetchImpl).catch(() => {});
    return;
  }
  // Rule 5: the main dialer keeps the lines. While it runs, the remarker only watches.
  const main = await checked(db.from('us_dialer_runtime').select('paused,stop_requested,scheduler_ready,config_verified_at').eq('id', 1).maybeSingle());
  if (!main || (!main.paused && !main.stop_requested && main.scheduler_ready && main.config_verified_at)) {
    await syncRemarkerCalls(db, apiKey, fetchImpl).catch(() => {});
    await reconcileRemarkerCalls(db, apiKey, fetchImpl).catch(() => {});
    return;
  }
  const combined = async () => {
    const mainInFlight = await checked(
      db.from('us_calls').select('id', { count: 'exact', head: true }).in('state', ['reserved', 'started', 'uncertain'])
    );
    const mine = await checked(
      db.from('prospect_remarker_calls').select('id', { count: 'exact', head: true }).in('state', ['reserved', 'started', 'uncertain'])
    );
    return (main?.count ?? 0) + mine;
  };
  void combined;
  const claim = async () => {
    try {
      const c = await checked(db.rpc('claim_remarker_call'));
      if (c) await dispatchRemarkerCall(db, apiKey, c, fetchImpl);
    } catch (error) {
      console.error('remarker claim failed', error?.code ?? 'unknown');
    }
  };
  await Promise.all(Array.from({ length: runtime.max_lines }, claim));
  await Promise.all(Array.from({ length: runtime.max_lines }, claim));
  await syncRemarkerCalls(db, apiKey, fetchImpl);
  await reconcileRemarkerCalls(db, apiKey, fetchImpl).catch(() => {});
}
