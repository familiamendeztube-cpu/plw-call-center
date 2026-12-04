// US dispatcher runner: same proven mechanics as the tourism runner (dispatch, sync,
// reconcile) against us_* tables, with E.164 destination numbers, IANA/DST-aware callback
// scheduling and the US outcome mapping. Never touches tourism or dental rows. Since
// 2026-11-27 the US agent has no transfer: the dispatcher needs no route, only the number.
import {
  businessNow,
  greetingFor,
  providerReason,
  usFirstLine,
  usNegocioCorto,
  usPersonName,
  usAsrKeywords,
  usBusinessType,
  usCallReason,
  usCallResults,
  usConfigFailures,
  usEndDetails,
  usEndedReason,
  usAgentConfig,
  usFallbackOutcome,
  isLineRefusal,
  usLeadSource,
  providerRequest,
  usRefusalKind,
  usRescuedOutcome,
  usDeclinedOutcome,
  usVoicemailOutcome,
} from './provider.js';
import { ensureUsReception, RECEPTION_VERSION, RECEPTION_SETTINGS_KEY } from './reception.js';
import { US_SCRIPT_VERSION, PLW_US_ADDRESS } from './usScript.js';
import {
  checkUsTrialHealth,
  ensureUsTrialAgents,
  readUsTrial,
  switchOffUsTrialArm,
  usCallHadNoConversation,
  usTrialArm,
} from './usTrial.js';

const OUTBOUND_TIMEOUT_S = 45;
// Owner c10 (2026-12-04): 88 lines sat stuck 3 minutes each ("Sin conversación en ElevenLabs
// después de 3 minutos"); 60 s frees the line faster. Failed calls never consume an attempt.
// Two users: (1) sync — ElevenLabs itself says no_answer: freed 60 s after the claim. (2) reconcile
// — the dial request never answered: reconcileUsStuckCalls only reads calls older than 120 s and
// searches ElevenLabs first, so in practice those lines free after ~2 min, never before a search.
// Its error text still says "3 minutos" ON PURPOSE: the c9 backfill (20261204152209) matches it.
const STUCK_GIVE_UP_MS = 60_000;
// A call ElevenLabs still has open is only given up early when ElevenLabs itself says nobody
// answered (every stuck call of 12-02/12-03: call_result no_answer, 0 s). Anything else may be
// a live conversation (up to 360 s after the answer, plus dialing and ringing): forcing it
// closed at 3 min lost the analysis of the longest calls, the interested ones.
const OPEN_CALL_GIVE_UP_MS = 8 * 60_000;
// A 403 channel limit is NOT a pause (owner 2026-12-02): the runner waits this long and retries
// with fewer lines, per Telnyx's own retry guidance.
const CHANNEL_BACKOFF_S = 30;

export const isPaused = (runtime) => runtime.paused === true;

/**
 * How many lines may claim a call right now: the dialer's own max_lines, capped by the
 * profile's concurrent_call_limit if Telnyx reports one. Owner 2026-12-03 urgent pass: with
 * ~91 s per call, a spare "courtesy" line averaged 5 busy lines out of 10 (~3.4 calls/min when
 * 6.6 were possible), so no line is subtracted anymore. A real Telnyx channel-limit 403 still
 * backs off briefly through channel_backoff_until; the profile cap itself is a hard ceiling,
 * not a guess.
 */
export function lineBudget(runtime, budget) {
  const max = Math.max(1, runtime?.max_lines ?? 1);
  if (!budget) return max;
  const profile = Number.isFinite(budget.profileLimit) && budget.profileLimit !== null ? Math.max(1, budget.profileLimit) : null;
  return Math.min(max, profile ?? max);
}

export async function telnyxLineBudget(fetchImpl = fetch, apiKey = globalThis.Deno?.env?.get('TELNYX_API_KEY') ?? '') {
  if (!apiKey) return null;
  const auth = { Authorization: `Bearer ${apiKey}` };
  const get = async (url) => {
    try {
      const res = await fetchImpl(url, { headers: auth, signal: AbortSignal.timeout(12000) });
      return res.ok ? await res.json().catch(() => null) : null;
    } catch {
      return null;
    }
  };
  const profiles = await get('https://api.telnyx.com/v2/outbound_voice_profiles?page_size=50');
  const list = Array.isArray(profiles?.data) ? profiles.data : [];
  const limits = list
    .map((p) => Number(p?.concurrent_call_limit))
    .filter((n) => Number.isFinite(n) && n > 0);
  const profileLimit = limits.length ? Math.min(...limits) : null;
  // No "active calls" read: that list lags minutes behind (channels release late) and starved
  // the dialer. claim_us_call's own DB count is the source of truth for lines in flight.
  return profileLimit === null ? null : { profileLimit };
}

async function checked(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

/**
 * The SINGLE builder of the ElevenLabs dispatch body. c9-fix2 (owner, 2026-12-04): the ONLY
 * per-call override this agent accepts is ASR keywords (platform_settings.overrides); anything
 * else — agent.first_message included — is rejected and kills the conversation before the first
 * word (339 calls lost on 2026-12-04). The `diag` action reports this body's shape, so a stale
 * redeploy (the 15:53 Publish rolled the runner back) is caught without dialing a single call.
 */
export function usDispatchBody(call, lead, runtime) {
  // Owner c9: the SHORT business name ({{negocio_corto}}), the person's first name when the
  // contact looks like a person, and the PRECOMPUTED first sentence — the agent's saved
  // first_message is {{first_line}} and the dynamic variable fills it at conversation start
  // (no model latency, no per-call override: ElevenLabs rejects unauthorized agent overrides).
  const negocioCorto = usNegocioCorto(lead.business_name);
  const contactFirst = usPersonName(lead.contact_name);
  const firstLine = usFirstLine(greetingFor(lead.timezone), negocioCorto, contactFirst);
  return {
    agent_id: call.provider_agent_id,
    agent_phone_number_id: runtime?.phone_number_id,
    // Full E.164 destination: the destination string is never truncated to its last digits.
    to_number: call.phone,
    conversation_initiation_client_data: {
      dynamic_variables: {
        business_name: lead.business_name || 'su negocio',
        // Owner 2026-12-04 c9: the SHORT name Anna says in the opening ("Lions Construction",
        // never "Lions Construction Services LLC"); falls back to the full name.
        negocio_corto: negocioCorto || lead.business_name || 'su negocio',
        contact_name: lead.contact_name || '',
        business_type: usBusinessType(lead.business_type, lead.business_name),
        business_now: businessNow(lead.timezone),
        // Owner 2026-12-04 c8 (point 1): {{greeting}} in the opener is computed per call from
        // the LEAD'S local clock (buenos días / buenas tardes / buenas noches).
        greeting: greetingFor(lead.timezone),
        // The lead's real source: "El Clasificado" only when true, else the prompt says
        // "vi su negocio en línea" (owner 2026-12-03).
        lead_source: leadSourceFrom(lead),
        call_reason: usCallReason(leadSourceFrom(lead), usBusinessType(lead.business_type, lead.business_name)),
        plw_office: PLW_US_ADDRESS,
        plw_us_call_id: call.id,
        plw_script_version: US_SCRIPT_VERSION,
        // Owner 2026-12-04 c9: the first sentence, spoken via the agent's first_message.
        first_line: firstLine,
        // Prompt trial (2026-12-04): the person's first name as usPersonName() decided it ('' = no
        // person), used by the lean prompts instead of the NOMBRE VÁLIDO rule; and which version
        // of Anna dials, saved back on the call as details.trial_arm.
        primer_nombre: contactFirst,
        plw_trial_arm: call.trial_arm ?? 'control',
      },
      // Only the override ElevenLabs allows for this agent. NEVER add agent.first_message here.
      conversation_config_override: {
        asr: { keywords: usAsrKeywords(lead.business_name) },
      },
    },
  };
}

/** Dry-run shape of the dispatch body (the `diag` action): nothing is dialed, nothing is sent. */
export function usDiagPayload(lead, runtime) {
  const body = usDispatchBody({ id: 'diag', is_test: true, provider_agent_id: runtime?.provider_agent_id ?? 'diag' }, lead, runtime ?? {});
  const clientData = body.conversation_initiation_client_data;
  return {
    override_keys: Object.keys(clientData.conversation_config_override ?? {}),
    dynamic_variable_keys: Object.keys(clientData.dynamic_variables ?? {}),
    first_line: clientData.dynamic_variables?.first_line ?? null,
    negocio_corto: clientData.dynamic_variables?.negocio_corto ?? null,
  };
}

// The lead's source needs the us_leads row (consent_ref); the diag action has no row, so the
// same generic reason the dispatcher uses on a failed read applies there.
function leadSourceFrom(lead) {
  return lead.__source ?? '';
}

export async function dispatchUsCall(db, apiKey, claim, fetchImpl = fetch, trial) {
  let { call } = claim;
  const leadIn = claim.lead ?? {};
  const runtime = await checked(db.from('us_dialer_runtime').select('*').eq('id', 1).maybeSingle());
  if (!call.is_test && (!runtime?.scheduler_ready || isPaused(runtime))) {
    await checked(
      db
        .from('us_calls')
        .update({ state: 'cancelled', error: 'Marcador pausado antes del envío.', finished_at: new Date().toISOString() })
        .eq('id', call.id)
        .eq('state', 'reserved')
    );
    return;
  }
  // Exclusión DNC antes de llamar (lista compartida de exclusiones).
  const blocked = await checked(
    db.from('ai_outbound_do_not_call').select('phone').eq('phone', call.phone).maybeSingle()
  );
  if (blocked) {
    await checked(
      db
        .from('us_calls')
        .update({ state: 'cancelled', error: 'Número bloqueado.', finished_at: new Date().toISOString() })
        .eq('id', call.id)
    );
    return;
  }
  let result;
  // The Telnyx number as imported in ElevenLabs (Configurar saves it). Never the Costa Rica line.
  if (!runtime?.phone_number_id) {
    await checked(
      db
        .from('us_calls')
        .update({ state: 'cancelled', error: 'Falta el número de EE. UU. en ElevenLabs.', finished_at: new Date().toISOString() })
        .eq('id', call.id)
        .eq('state', 'reserved')
    );
    return;
  }
  // Where PLW found the lead ("elclasificado.com · …") gives Anna her reason to call, with the
  // lead's REAL source only (owner 2026-12-03). A failed read only costs the generic reason.
  const { data: found } = leadIn.id
    ? await db.from('us_leads').select('consent_ref,consent_ref_note').eq('id', leadIn.id).maybeSingle()
    : { data: null };
  const lead = { ...leadIn, __source: usLeadSource(found?.consent_ref, found?.consent_ref_note) };
  // Prompt trial: some calls go to a trial agent. The call row gets that agent's id BEFORE
  // dialing, because sync and reconcile only accept a conversation of the call's own agent.
  const pick = usTrialArm(call.id, trial === undefined ? await readUsTrial(db).catch(() => null) : trial);
  if (pick) {
    const { error } = await db
      .from('us_calls')
      .update({ provider_agent_id: pick.agent_id })
      .eq('id', call.id)
      .eq('state', 'reserved');
    if (!error) call = { ...call, provider_agent_id: pick.agent_id, trial_arm: pick.arm };
  }
  try {
    result = await fetchImpl('https://api.elevenlabs.io/v1/convai/sip-trunk/outbound-call', {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_S * 1000),
      body: JSON.stringify(usDispatchBody(call, lead, runtime)),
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
      .from('us_calls')
      .update(
        accepted
          ? { state: 'started', conversation_id: id }
          : {
              state: rejected ? 'failed' : 'uncertain',
              error: rejected
                ? `El proveedor rechazó la llamada${reason}.`
                : `Resultado sin confirmar${reason}. Se buscará la conversación; no se volverá a marcar.`,
              ...(rejected ? { finished_at: new Date().toISOString() } : {}),
            }
      )
      .eq('id', call.id)
      .eq('state', 'reserved')
  );
  // A trial agent ElevenLabs refuses outright (HTTP 400/404/422: bad config, unknown agent, an
  // override it does not allow) is switched off at once — its calls go back to the live Anna —
  // and the lead gets its attempt back: the business never heard a ring. A line result (busy,
  // SIP 404/603, no credits, channel limit) comes back as success:false and never counts here.
  const trialRefused = Boolean(call.trial_arm) && [400, 404, 422].includes(result.status) && !usRefusalKind(reason);
  if (trialRefused) {
    // The tick's other dispatches share this object: they stop using the arm right away.
    if (trial?.arms?.[call.trial_arm]) trial.arms[call.trial_arm].ok = false;
    await switchOffUsTrialArm(db, call.trial_arm, `ElevenLabs rechazó la llamada${reason}`).catch(() => {});
  }
  if (rejected) {
    await recordUsResult(db, { ...call, error: `El proveedor rechazó la llamada${reason}.` }, reason);
    // Refused by our own side (lines full, daily limit, no credits): the business never heard a
    // ring, so the lead gets its attempt back and stays fresh (61 leads lost one on 12-03).
    if (usRefusalKind(reason) || trialRefused)
      await checked(db.rpc('us_give_back_refused_call', { p_call_id: call.id }));
    // 404/604 = the number does not exist anywhere: mark the lead so no later day redials it
    // (owner 2026-12-02; today's batch is already backfilled by migration). "wrong number" and
    // "does not exist" phrasings from Telnyx land in the same bucket (owner 2026-12-03 c4).
    if (/SIP (404|604)|does not exist|wrong number/i.test(reason) && call.lead_id)
      await checked(
        db
          .from('us_leads')
          .update({ excluded_reason: 'Telnyx 404/604: número inexistente', updated_at: new Date().toISOString() })
          .eq('id', call.lead_id)
      );
  }
}

export async function syncUsCalls(db, apiKey, fetchImpl = fetch) {
  const cutoff = new Date(Date.now() - 120000).toISOString();
  const calls = await checked(
    db
      .from('us_calls')
      .select('id, lead_id, phone, provider_agent_id, conversation_id, created_at, finished_at, is_test, error')
      .not('conversation_id', 'is', null)
      .or(`finished_at.is.null,finished_at.gt.${cutoff}`)
      .order('finished_at', { ascending: true, nullsFirst: true })
      .order('created_at')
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
          data?.conversation_initiation_client_data?.dynamic_variables?.plw_us_call_id !== call.id
        )
          return;
        const now = new Date().toISOString();
        const source = Array.isArray(data.transcript) ? data.transcript : [];
        const transcript = source.slice(0, 500).map((t) => ({
          role: t.role === 'agent' ? 'agent' : 'user',
          message: String(t.message ?? '').slice(0, 10000),
          time_in_call_secs: Number(t.time_in_call_secs) || 0,
        }));
        const update = {
          transcript,
          summary: String(data.analysis?.transcript_summary ?? '').slice(0, 6000),
          synced_at: now,
        };
        if (['done', 'failed'].includes(data.status)) {
          update.state = data.status === 'done' ? 'completed' : 'failed';
          update.finished_at = call.finished_at || now;
        } else if (
          !call.finished_at &&
          Date.now() - Date.parse(call.created_at) >
            (usEndDetails(data.metadata).call_result === 'no_answer' ? STUCK_GIVE_UP_MS : OPEN_CALL_GIVE_UP_MS)
        ) {
          // Calls end by 6 min (max_duration_seconds 360), but ElevenLabs sometimes never closes a
          // no-answer call (seen 12-02): it would hold one of the lines forever.
          update.state = 'failed';
          update.finished_at = now;
          update.error = 'ElevenLabs no cerró la llamada; se liberó la línea.';
        }
        await checked(db.from('us_calls').update(update).eq('id', call.id));
        // Calls run 08:00-16:00 business time, so the Pacific date is the same day on every US coast.
        const callDay = call.created_at
          ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(call.created_at))
          : null;
        const results = usCallResults(data.analysis, callDay);
        // Prompt trial: which version of Anna made this call (sent as a dynamic variable).
        const arm = data.conversation_initiation_client_data?.dynamic_variables?.plw_trial_arm;
        const details = {
          ...results.details,
          ...usEndDetails(data.metadata),
          ...(typeof arm === 'string' && /^[a-z]{1,20}$/.test(arm) ? { trial_arm: arm } : {}),
        };
        // Every finished call gets an outcome: the analysis code, else the line's result or HUNG_UP.
        // Owner c6 (point 10): a warm signal rescues HUNG_UP / NOT_INTERESTED as INTERESTED_FOLLOW_UP.
        // 12-04: and a soft "interested" whose client ended on a clear "no" is NOT_INTERESTED.
        // c10-2: ElevenLabs' own 'voicemail' line result relabels a machine call the model called
        // NO_ANSWER / IVR_NO_HUMAN / TECHNICAL_FAILURE (one IVR_NO_HUMAN stops a lead for good).
        const outcome = usDeclinedOutcome(
          usRescuedOutcome(
            usVoicemailOutcome(
              results.outcome ?? (update.state ? usFallbackOutcome(details.call_result, transcript) : null),
              details
            ),
            transcript
          ),
          transcript,
          details
        );
        if (outcome || Object.keys(details).length) {
          const { error } = await db
            .from('us_calls')
            .update({ outcome, details, ended_reason: usEndedReason(outcome) })
            .eq('id', call.id);
          if (error) console.error('us outcome not saved', error.code);
        }
        if (results.optOut)
          await checked(
            db
              .from('ai_outbound_do_not_call')
              .upsert(
                { phone: call.phone, reason: 'Solicitud de exclusión en llamada de EE. UU.' },
                { onConflict: 'phone', ignoreDuplicates: true }
              )
          );
        if (update.state) {
          if (update.state === 'failed' && isLineRefusal(call.error)) await recordUsResult(db, call);
          else if (update.state === 'completed') await recordUsResult(db, call, false);
          // Interested, transferred or callback calls land in Clientes for Alejandro, and an agreed
          // day and time becomes his follow-up; idempotent per conversation.
          const { error: customerError } = await db.rpc('us_call_to_customer', { p_call_id: call.id });
          if (customerError) console.error('us customer not created', customerError.code);
        }
      } catch {
        /* Retain reservations until the provider can be reconciled. */
      }
    })
  );
  // Owner 2026-12-04 (c9-fix2): three connected calls in a row with no conversation are the
  // signature of a rejected override — shout in the panel WITHOUT pausing the dialer.
  await checkUsConversationHealth(db).catch(() => {});
  await checkUsTrialHealth(db).catch(() => {});
}

/**
 * Owner 2026-12-04 (c9-fix2): if the three most recent connected calls all ended with no
 * conversation (empty transcript on a failed call, or ElevenLabs' "Override for field" death),
 * write a clear message into us_dialer_runtime.last_error AND raise a panel alert. The dialer is
 * NEVER paused or stopped here — only warned, exactly as the owner asked.
 */
export async function checkUsConversationHealth(db) {
  const { data, error } = await db
    .from('us_calls')
    .select('id,state,transcript,details')
    .not('conversation_id', 'is', null)
    .not('finished_at', 'is', null)
    .eq('is_test', false)
    .gte('finished_at', new Date(Date.now() - 30 * 60_000).toISOString())
    .order('finished_at', { ascending: false })
    .limit(8);
  if (error || !data || data.length < 3) return;
  let streak = 0;
  for (const call of data) {
    if (!usCallHadNoConversation(call)) break;
    streak += 1;
  }
  if (streak < 3) return;
  const reason =
    'AVISO: 3 llamadas conectadas seguidas terminaron sin conversación (sin transcripción). ' +
    'Suele ser un problema de configuración con ElevenLabs (por ejemplo, un override de first_message rechazado). ' +
    'El marcador NO se detuvo solo; revise la configuración antes de continuar.';
  const { data: recent } = await db
    .from('us_dialer_alerts')
    .select('id')
    .like('reason', 'AVISO: 3 llamadas%')
    .gte('created_at', new Date(Date.now() - 6 * 3600_000).toISOString())
    .limit(1);
  if (!recent?.length)
    await db.from('us_dialer_alerts').insert({ reason, evidence: { calls: data.slice(0, 3).map((call) => call.id) } });
  await setRuntime(db, { last_error: reason });
}

async function findUsConversation(apiKey, call, fetchImpl) {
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
        ?.plw_us_call_id === call.id
    )
      return c.conversation_id;
  }
  return null;
}

export async function reconcileUsStuckCalls(db, apiKey, fetchImpl = fetch, now = Date.now()) {
  const calls = await checked(
    db
      .from('us_calls')
      .select('id,state,provider_agent_id,created_at')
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
      conversationId = await findUsConversation(apiKey, call, fetchImpl);
      searched = true;
    } catch {
      /* Provider unavailable: retry next tick, never give up on a failed search. */
    }
    const stamp = new Date(now).toISOString();
    const update = conversationId
      ? { state: 'started', conversation_id: conversationId, error: '' }
      : searched && now - Date.parse(call.created_at) > STUCK_GIVE_UP_MS
        ? { state: 'failed', finished_at: stamp, error: 'Sin conversación en ElevenLabs después de 3 minutos. No se volverá a marcar.' }
        : {};
    await checked(
      db
        .from('us_calls')
        .update({ ...update, synced_at: stamp })
        .eq('id', call.id)
        .eq('state', call.state)
    );
  }
}

const setRuntime = (db, values) => checked(db.from('us_dialer_runtime').update(values).eq('id', 1));

/**
 * Owner c6: the receptionist (reception.js) must follow the same c6 rules without a manual
 * Reconfigurar and without pausing anything. Cheap version check per tick; PATCH in place only
 * when the saved version differs from RECEPTION_VERSION.
 */
async function ensureUsReceptionCurrent(db, apiKey, fetchImpl, crApiKey = apiKey) {
  const { data: row } = await db.from('settings').select('value').eq('key', RECEPTION_SETTINGS_KEY).maybeSingle();
  if (row?.value?.version === RECEPTION_VERSION) return;
  await ensureUsReception(db, apiKey, fetchImpl, crApiKey);
}

async function recordUsResult(db, call, dispatchError) {
  if (call.is_test) return;
  // The refusal KIND decides: 'daily' counts the streak (pause at 2), 'channel' only asks for
  // a 30 s backoff, anything else is the lead's own line and resets the streak.
  const kind = dispatchError !== undefined ? usRefusalKind(dispatchError) : usRefusalKind(call.error);
  // Counted in SQL under the row lock: 5 calls dispatched together report at the same moment.
  const { data: outcome, error: countError } = await db.rpc('record_us_line_result', { p_refusal: kind });
  if (countError) {
    console.error('us line result not saved', countError.code);
    return;
  }
  if (outcome === 'wait')
    await setRuntime(db, { channel_backoff_until: new Date(Date.now() + CHANNEL_BACKOFF_S * 1000).toISOString() });
  // Owner 2026-12-03 (c4): more than 10 "603 Network Blocked" in the hour is a carrier-side
  // block, not a lead problem — raise a panel alert (once per hour, no pause, no line change).
  if (/603 Network Blocked/i.test(String(dispatchError !== undefined ? dispatchError : call.error))) {
    const { count } = await db
      .from('us_calls')
      .select('id', { count: 'exact', head: true })
      .eq('state', 'failed')
      .like('error', '%603 Network Blocked%')
      .gt('created_at', new Date(Date.now() - 3_600_000).toISOString());
    if ((count ?? 0) > 10) {
      const { error: alertError } = await db.from('us_dialer_alerts').insert({
        reason: `Alerta: más de 10 llamadas en la última hora fueron bloqueadas por la red de Telnyx ("603 Network Blocked"). No es un problema de la lista ni del marcador; revisa la línea con Telnyx.`,
        evidence: { calls: [{ phone: call.phone, call_id: call.id, at: new Date().toISOString(), error: call.error ?? String(dispatchError) }] },
      });
      if (alertError) console.error('us 603 alert not saved', alertError.code);
    }
  }
  if (outcome === 'paused') {
    const why =
      kind === 'daily'
        ? 'Pausa automática: dos llamadas seguidas fueron rechazadas por el límite diario del perfil de salida de Telnyx ("Daily OB profile limit") o por falta de créditos. La campaña quedó pausada; revise el límite o los créditos antes de Iniciar.'
        : 'Pausa automática: dos llamadas seguidas fueron rechazadas antes de sonar (Telnyx SIP 403 o ElevenLabs sin créditos). La campaña quedó pausada; revise la línea y los créditos antes de Iniciar.';
    const { error } = await db.from('us_dialer_alerts').insert({
      reason: why,
      evidence: {
        calls: [
          { phone: call.phone, business: call.lead?.business_name ?? null, call_id: call.id, at: new Date().toISOString(), error: call.error ?? String(dispatchError) },
        ],
      },
    });
    if (error) console.error('us alert not saved', error.code);
  }
}

export async function runUsTick(db, apiKey, fetchImpl = fetch, crApiKey = apiKey) {
  await setRuntime(db, { last_tick_at: new Date().toISOString() });
  const runtime = await checked(db.from('us_dialer_runtime').select('*').eq('id', 1).maybeSingle());
  // Owner c6: keep the receptionist on the latest script version without pausing anything —
  // one settings read per tick; the ElevenLabs call happens only when the saved version differs.
  await ensureUsReceptionCurrent(db, apiKey, fetchImpl, crApiKey).catch((error) =>
    console.error('us reception update failed', error?.code ?? error?.message ?? 'unknown')
  );
  if (!runtime?.scheduler_ready || isPaused(runtime) || !runtime.provider_agent_id || !runtime.config_verified_at) {
    // Even paused, finished calls must be closed and their lines freed for the next Iniciar.
    await syncUsCalls(db, apiKey, fetchImpl);
    await reconcileUsStuckCalls(db, apiKey, fetchImpl).catch(() => {});
    return;
  }
  let failures;
  try {
    const config = await fetchImpl(
      `https://api.elevenlabs.io/v1/convai/agents/${encodeURIComponent(runtime.provider_agent_id)}`,
      { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(18000) }
    );
    failures = config.ok ? usConfigFailures(await config.json().catch(() => null), runtime) : ['provider_read'];
  } catch {
    failures = ['provider_read'];
  }
  if (failures.includes('provider_read')) {
    await setRuntime(db, { last_error: 'No se pudo verificar la voz en ElevenLabs; se reintentará. No se marca mientras tanto.' });
    return;
  }
  if (failures.length) {
    // Owner c6 (hard rule): update Anna by API WITHOUT pausing the dialer. A script/config drift
    // is remedied in place right here (PATCH with the new config, no transfer), then verification
    // re-runs and the tick keeps dialing. Only a failed PATCH skips this tick's dialing.
    if (failures.includes('agent_identity')) {
      await setRuntime(db, {
        config_verified_at: null,
        last_error: `La configuración de voz cambió (${failures.join(', ')}). Presione Reconfigurar.`,
      });
      return;
    }
    const patch = await providerRequest(
      apiKey,
      `/agents/${encodeURIComponent(runtime.provider_agent_id)}`,
      usAgentConfig('Alejandro', runtime),
      fetchImpl,
      'PATCH'
    );
    if (!patch.ok) {
      await setRuntime(db, {
        config_verified_at: null,
        last_error: `La configuración de voz cambió (${failures.join(', ')}). Presione Reconfigurar.`,
      });
      return;
    }
    let recheck = null;
    try {
      const verify = await fetchImpl(
        `https://api.elevenlabs.io/v1/convai/agents/${encodeURIComponent(runtime.provider_agent_id)}`,
        { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(18000) }
      );
      recheck = verify.ok ? await verify.json().catch(() => null) : null;
    } catch {
      recheck = null;
    }
    const remaining = recheck ? usConfigFailures(recheck, runtime) : ['provider_read'];
    if (remaining.length && !remaining.includes('provider_read')) {
      await setRuntime(db, {
        config_verified_at: null,
        last_error: `La configuración de voz cambió (${remaining.join(', ')}). Presione Reconfigurar.`,
      });
      return;
    }
    await setRuntime(db, { config_verified_at: new Date().toISOString(), last_error: '' });
    if (remaining.length) return;
  }
  if (runtime.last_error) await setRuntime(db, { last_error: '' });
  // Prompt trial: creates/updates the trial agents once per version. A failure here only means
  // every call stays on the live Anna.
  const trial = await ensureUsTrialAgents(db, apiKey, fetchImpl).catch((error) => {
    console.error('us trial agents not ready', error?.code ?? error?.message ?? 'unknown');
    return null;
  });
  if ((runtime.consecutive_403 ?? 0) >= 2) return;
  // 403 channel limit: wait 30 s and retry with fewer lines — never a pause (owner 2026-12-02).
  if (runtime.channel_backoff_until && Date.parse(runtime.channel_backoff_until) > Date.now()) return;
  // Telnyx's real ceilings, read-only: profile concurrent_call_limit and calls still open at
  // Telnyx (the DB can mark a line free while the provider has not closed it). On a read
  // failure the dialer keeps its own max_lines.
  const budget = await telnyxLineBudget(fetchImpl).catch(() => null);
  const lines = lineBudget(runtime, budget);
  if (lines <= 0) return;
  // Up to `lines` calls at once; claim_us_call enforces the limit under its lock and returns
  // nothing once the lines are full. Claims run IN PARALLEL and each call dials as soon as its
  // own claim resolves (owner urgent pass 2026-12-03): the slowest claim used to gate every
  // dispatch — 10 claims of several seconds each only dialed after all of them finished.
  const claimAndDispatch = async () => {
    try {
      const c = await checked(db.rpc('claim_us_call'));
      if (c) await dispatchUsCall(db, apiKey, c, fetchImpl, trial);
    } catch (error) {
      console.error('us claim failed', error?.code ?? 'unknown');
    }
  };
  await Promise.all(Array.from({ length: lines }, claimAndDispatch));
  // Lines freed while this batch was dialing are claimed again at once (claim_us_call still
  // caps at max_lines under its lock): a freed line is filled within seconds, not a tick later.
  await Promise.all(Array.from({ length: lines }, claimAndDispatch));
  // Owner urgent pass 2026-12-03: claims run FIRST so a freed line is filled this second;
  // sync and reconcile are bookkeeping and no longer delay the dispatches (a reconcile search
  // alone could hold the tick for minutes while 9 lines sat idle).
  await syncUsCalls(db, apiKey, fetchImpl);
  await reconcileUsStuckCalls(db, apiKey, fetchImpl).catch(() => {});
}
