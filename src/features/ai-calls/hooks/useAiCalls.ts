import { useCallback, useEffect } from 'react';
import { useAsync } from '@/app/useAsync';
import {
  getSupabaseClient,
  supabaseAnonKeyValue,
  supabaseFunctionsUrl,
} from '@/integrations/supabase/client';
import {
  AI_CALL_COLUMNS,
  type AiCall,
  type AiCallStatus,
  type ContactMethod,
} from '@/features/ai-calls/models/aiCall';

const REFRESH_MS = 30_000;

// Row level security limits agents to their own customers' requests.
async function loadAiCalls(prospectId?: string, status?: AiCallStatus): Promise<AiCall[]> {
  let query = getSupabaseClient()
    .from('ai_call_requests')
    .select(AI_CALL_COLUMNS)
    .order('call_started_at', { ascending: false })
    .limit(500);
  if (prospectId) query = query.eq('prospect_id', prospectId);
  if (status) query = query.eq('status', status);
  const { data, error } = await query;
  if (error) throw new Error('No se pudieron cargar las llamadas de la IA.');
  return data as unknown as AiCall[];
}

/** Completado needs how the customer was reached and a note; the server refuses it otherwise. */
export async function setAiCallStatus(
  requestId: string,
  status: AiCallStatus,
  contact?: { method: ContactMethod; note: string }
): Promise<void> {
  const { error } = await getSupabaseClient().rpc('set_ai_call_status', {
    p_request_id: requestId,
    p_status: status,
    p_contact_method: contact?.method ?? null,
    p_contact_note: contact?.note ?? null,
  });
  // 22023 is the server explaining what is missing; show it as it is.
  if (error)
    throw new Error(error.code === '22023' ? error.message : 'No se pudo cambiar el estado.');
}

/**
 * A customer's AI request, one of Anna's dental calls, one of Anna's US dialer calls (admin), or
 * any call on a prospect's file, which its agent may hear too (checked against prospect_ai_calls).
 */
export type CallAudioTarget =
  | { requestId: string }
  | { dentalCallId: string }
  | { usCallId: string }
  | { prospectId: string; conversationId: string };

/** The call recording, fetched through the server so the ElevenLabs key never reaches the browser. */
export async function loadAiCallAudio(target: CallAudioTarget): Promise<Blob> {
  const { data } = await getSupabaseClient().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Tu sesión venció. Ingresa de nuevo para continuar.');
  const response = await fetch(`${supabaseFunctionsUrl}/ai-call-audio`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: supabaseAnonKeyValue,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(target),
  }).catch(() => null);
  if (!response?.ok) {
    const payload: unknown = await response?.json().catch(() => null);
    const message =
      typeof payload === 'object' && payload !== null && 'error' in payload ? payload.error : null;
    throw new Error(typeof message === 'string' ? message : 'No se pudo cargar la grabación.');
  }
  return response.blob();
}

/**
 * A short-lived signed HTTPS link to the full original recording, prepared on the server for
 * administrators. The link carries no credentials, so the browser's download menu can fetch
 * the real bytes (a blob: URL cannot).
 */
export async function requestCallAudioDownloadUrl(target: CallAudioTarget): Promise<string> {
  const { data } = await getSupabaseClient().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Tu sesión venció. Ingresa de nuevo para continuar.');
  const response = await fetch(`${supabaseFunctionsUrl}/ai-call-audio`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: supabaseAnonKeyValue,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ ...target, adminExport: true }),
  }).catch(() => null);
  if (!response?.ok) {
    const payload: unknown = await response?.json().catch(() => null);
    const message =
      typeof payload === 'object' && payload !== null && 'error' in payload ? payload.error : null;
    throw new Error(typeof message === 'string' ? message : 'No se pudo preparar la descarga.');
  }
  const payload: unknown = await response.json();
  if (typeof payload !== 'object' || payload === null || !('url' in payload))
    throw new Error('No se pudo preparar la descarga.');
  return (payload as { url: string }).url;
}

export async function countRecentWebhookFailures(): Promise<number> {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const { count, error } = await getSupabaseClient()
    .from('ai_webhook_failures')
    .select('id', { count: 'exact', head: true })
    .gte('received_at', since);
  if (error || count === null) throw new Error('No se pudieron revisar los errores del webhook.');
  return count;
}

export function useAiCalls({
  prospectId,
  status,
}: { prospectId?: string; status?: AiCallStatus } = {}) {
  const result = useAsync(() => loadAiCalls(prospectId, status), [prospectId, status]);
  const { updateData } = result;

  // Updates the list in place, so cards stay on screen while it reloads.
  const refresh = useCallback(() => {
    loadAiCalls(prospectId, status)
      .then((data) => updateData(() => data))
      .catch(() => undefined);
  }, [prospectId, status, updateData]);

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    const timer = window.setInterval(tick, REFRESH_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refresh]);

  return { ...result, refresh };
}
