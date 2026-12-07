// Prompt-size trial (owner, 2026-12-04: "do all, check which one works best for us").
// Calls are split by call id between three versions of Anna, so the same hours, leads and
// voicemail mix land on each one and their costs can be compared fairly:
//   control — the live c10 Anna (us_dialer_runtime.provider_agent_id), untouched by the trial;
//   lean    — a separate agent with the 30% shorter prompt (usScriptLean.js);
//   twostep — a separate agent whose base prompt is only the opening (~27% of c10); an
//             ElevenLabs workflow node adds the sales part once a live person speaks.
// Every call records its arm (details.trial_arm) and ElevenLabs' token counts (details.llm_tokens).
// The trial agents live in settings 'us_prompt_trial'. Safety: an arm that ElevenLabs rejects
// or whose calls die without a conversation is switched off by itself, and its calls go back to
// the live Anna. To stop the whole trial at once, set value.off = true in that settings row.
import { providerRequest, sanitizeProviderError, usAgentConfig } from './provider.js';
import { US_FIRST_MESSAGE, US_LLM } from './usScript.js';
import { usLeanPrompt, usOpeningPrompt, usSalesPrompt } from './usScriptLean.js';

export const TRIAL_SETTINGS_KEY = 'us_prompt_trial';
// Bump to re-create/PATCH the trial agents (also re-enables an arm that was switched off).
export const US_TRIAL_VERSION = 'trial-2026-12-07-t2';
// Share of the calls per trial arm; the rest stay on the live Anna ('control').
export const TRIAL_SHARES = { lean: 1 / 3, twostep: 1 / 3 };
export const TRIAL_ARMS = Object.keys(TRIAL_SHARES);
const SALES_MARKER = 'QUÉ OFRECE PLW';
// When the two-step agent moves from the opening to the sales part. Broad on purpose: a person
// sent to the sales node too early only costs tokens; one kept in the opening would get no pitch.
export const LIVE_PERSON_CONDITION =
  'A live person is talking with Anna: someone answered in their own words (for example "sí", "¿quién habla?", "hello", "dígame"), not a recording, voicemail greeting, automated menu, hold music or a call-screening assistant.';

const text = (value) => String(value ?? '').replace(/\r\n/g, '\n').trim();

function twoStepWorkflow() {
  return {
    nodes: {
      start_node: { type: 'start', edge_order: ['to_apertura'], position: { x: 0, y: 0 } },
      // The opening: the base agent as it is (its prompt is usOpeningPrompt). The first sentence
      // is already spoken as first_message, so it waits for the other side.
      apertura: {
        type: 'override_agent',
        label: 'Apertura',
        additional_prompt: '',
        additional_tool_ids: [],
        additional_knowledge_base: [],
        entry_behavior: 'wait_for_user',
        edge_order: ['to_venta'],
        position: { x: 0, y: 200 },
      },
      // The sales part is ADDED to the opening prompt (append, never replace), so every rule of
      // the opening (voicemail, menus, no second greeting, Spanish only) stays in force.
      venta: {
        type: 'override_agent',
        label: 'Venta',
        additional_prompt: usSalesPrompt(),
        additional_tool_ids: [],
        additional_knowledge_base: [],
        entry_behavior: 'generate_immediately',
        edge_order: [],
        position: { x: 0, y: 400 },
      },
    },
    edges: {
      to_apertura: { source: 'start_node', target: 'apertura', forward_condition: { type: 'unconditional' }, backward_condition: null },
      to_venta: {
        source: 'apertura',
        target: 'venta',
        forward_condition: { type: 'llm', condition: LIVE_PERSON_CONDITION },
        backward_condition: null,
      },
    },
  };
}

/** The full ElevenLabs config of a trial agent: the live Anna's config with the arm's prompt. */
export function usTrialAgentConfig(arm) {
  const config = usAgentConfig('Alejandro', {});
  config.name = `PLW EE. UU. · Anna · prueba ${arm} · ${US_TRIAL_VERSION}`;
  config.tags = ['plw-us', 'plw-us-trial'];
  const prompt = arm === 'twostep' ? usOpeningPrompt() : usLeanPrompt();
  config.conversation_config.agent.prompt.prompt = `${prompt}\nVersión: ${US_TRIAL_VERSION}-${arm}.`;
  if (arm === 'twostep') config.workflow = twoStepWorkflow();
  return config;
}

/** Read-back check of a trial agent; an empty list means it is safe to send calls to it. */
export function usTrialAgentFailures(config, arm, agentId) {
  if (!config || typeof config !== 'object') return ['provider_read'];
  if (config.agent_id !== agentId) return ['agent_identity'];
  const failures = [];
  const agent = config.conversation_config?.agent;
  const p = agent?.prompt;
  if (!text(p?.prompt).includes(`${US_TRIAL_VERSION}-${arm}`)) failures.push('script_version');
  if (agent?.first_message !== US_FIRST_MESSAGE) failures.push('first_message');
  if (p?.llm !== US_LLM) failures.push('llm');
  const built = p?.built_in_tools ?? {};
  if (!built.end_call) failures.push('end_call');
  if (!built.voicemail_detection) failures.push('voicemail_detection');
  if (!config.platform_settings?.data_collection?.plw_outcome) failures.push('extraction_fields');
  if (arm === 'twostep') {
    const workflow = config.workflow ?? {};
    if (!text(workflow.nodes?.venta?.additional_prompt).includes(SALES_MARKER)) failures.push('workflow_sales_node');
    if (workflow.edges?.to_venta?.forward_condition?.type !== 'llm') failures.push('workflow_edge');
  } else if (!text(p?.prompt).includes(SALES_MARKER)) failures.push('prompt_sales');
  return failures;
}

// FNV-1a: the same call id always lands in the same arm, and ids spread evenly.
function bucketOf(id) {
  let hash = 0x811c9dc5;
  for (const ch of String(id)) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return hash / 2 ** 32;
}

/** Which trial agent dials this call, or null for the live Anna (trial off, stale, or arm down). */
export function usTrialArm(callId, trial) {
  if (!trial || trial.off === true || trial.version !== US_TRIAL_VERSION) return null;
  const bucket = bucketOf(callId);
  let edge = 0;
  for (const [arm, share] of Object.entries(TRIAL_SHARES)) {
    edge += share;
    if (bucket < edge) {
      const state = trial.arms?.[arm];
      return state?.ok === true && typeof state.agent_id === 'string' ? { arm, agent_id: state.agent_id } : null;
    }
  }
  return null;
}

export async function readUsTrial(db) {
  const { data } = await db.from('settings').select('value').eq('key', TRIAL_SETTINGS_KEY).maybeSingle();
  return data?.value && typeof data.value === 'object' ? data.value : null;
}

async function saveUsTrial(db, value) {
  const { error } = await db
    .from('settings')
    .upsert({ key: TRIAL_SETTINGS_KEY, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
}

const transient = (result) => !result || result.status === 0 || result.status >= 500;

/**
 * Once per US_TRIAL_VERSION: creates (or PATCHes) each trial agent, reads it back and saves
 * which arms are safe. A 4xx or a failed read-back switches that arm off for this version (its
 * reason is saved in settings); an outage saves nothing, so the next tick tries again.
 */
export async function ensureUsTrialAgents(db, apiKey, fetchImpl = fetch) {
  const current = await readUsTrial(db);
  if (current?.version === US_TRIAL_VERSION) return current;
  const arms = {};
  let retry = false;
  for (const arm of TRIAL_ARMS) {
    let agentId = typeof current?.arms?.[arm]?.agent_id === 'string' ? current.arms[arm].agent_id : null;
    try {
      const config = usTrialAgentConfig(arm);
      let result = agentId
        ? await providerRequest(apiKey, `/agents/${encodeURIComponent(agentId)}`, config, fetchImpl, 'PATCH')
        : null;
      if (!result || result.status === 404) {
        result = await providerRequest(apiKey, '/agents/create', config, fetchImpl);
        agentId = typeof result.data?.agent_id === 'string' ? result.data.agent_id : null;
      }
      if (!result.ok || !agentId) {
        retry ||= transient(result);
        const detail = JSON.stringify(sanitizeProviderError(result.data)).slice(0, 300);
        arms[arm] = { agent_id: agentId, ok: false, error: `HTTP ${result.status}: ${detail}` };
        continue;
      }
      const back = await providerRequest(apiKey, `/agents/${encodeURIComponent(agentId)}`, undefined, fetchImpl);
      const failures = back.ok ? usTrialAgentFailures(back.data, arm, agentId) : ['provider_read'];
      retry ||= failures.includes('provider_read');
      arms[arm] = { agent_id: agentId, ok: failures.length === 0, ...(failures.length ? { error: failures.join(', ') } : {}) };
    } catch {
      retry = true;
      arms[arm] = { agent_id: agentId, ok: false, error: 'sin respuesta de ElevenLabs' };
    }
  }
  const value = {
    version: retry ? null : US_TRIAL_VERSION,
    off: current?.off === true,
    started_at: retry ? null : new Date().toISOString(),
    shares: TRIAL_SHARES,
    arms,
  };
  await saveUsTrial(db, value);
  return value;
}

/** Switches one arm off (its calls go back to the live Anna) and says why in the panel alerts. */
export async function switchOffUsTrialArm(db, arm, reason) {
  const trial = await readUsTrial(db);
  if (!trial?.arms?.[arm] || trial.arms[arm].ok !== true) return;
  await saveUsTrial(db, { ...trial, arms: { ...trial.arms, [arm]: { ...trial.arms[arm], ok: false, error: reason } } });
  const { error } = await db.from('us_dialer_alerts').insert({
    reason: `Prueba de guion: la versión "${arm}" se apagó sola (${reason}). Sus llamadas vuelven a la Anna normal; el marcador sigue.`,
    evidence: { arm, reason },
  });
  if (error) console.error('us trial alert not saved', error.code);
}

/** A connected call that died with no conversation (the c9-fix2 signature of a broken agent). */
export function usCallHadNoConversation(call) {
  const overrideError = String(call.details?.ended_by ?? '').includes('Override for field');
  const transcriptEmpty = !Array.isArray(call.transcript) || call.transcript.length === 0;
  return overrideError || (transcriptEmpty && call.state === 'failed');
}

/** Three calls in a row of one trial arm with no conversation switch that arm off. */
export async function checkUsTrialHealth(db) {
  const trial = await readUsTrial(db);
  if (!trial || trial.version !== US_TRIAL_VERSION) return;
  for (const arm of TRIAL_ARMS) {
    if (trial.arms?.[arm]?.ok !== true) continue;
    const { data, error } = await db
      .from('us_calls')
      .select('id,state,transcript,details')
      .eq('details->>trial_arm', arm)
      .not('conversation_id', 'is', null)
      .not('finished_at', 'is', null)
      .gte('finished_at', new Date(Date.now() - 60 * 60_000).toISOString())
      .order('finished_at', { ascending: false })
      .limit(3);
    if (error || !Array.isArray(data) || data.length < 3) continue;
    if (data.every(usCallHadNoConversation))
      await switchOffUsTrialArm(db, arm, '3 llamadas seguidas sin conversación');
  }
}
