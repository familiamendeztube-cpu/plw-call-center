import { IS_DEMO_MODE } from '@/app/appConfig';
import { useAsync } from '@/app/useAsync';
import { getSupabaseClient } from '@/integrations/supabase/client';
import { toCallBrief, type CallBrief, type CallBriefRow } from '@/features/leads/models/callBrief';

/**
 * What happened on Anna's call, for one prospect or (without an id) for every prospect of the
 * signed-in agent in one request. The demo has no calls with Anna.
 */
async function loadCallBriefs(prospectId?: string): Promise<CallBrief[]> {
  if (IS_DEMO_MODE) return [];
  const { data, error } = await getSupabaseClient().rpc(
    'prospect_call_briefs',
    prospectId ? { p_prospect_id: prospectId } : {}
  );
  if (error) throw new Error('No se pudo cargar lo que pasó en la llamada con Anna.');
  return ((data ?? []) as CallBriefRow[]).map(toCallBrief);
}

export function useCallBriefs(prospectId?: string) {
  return useAsync(() => loadCallBriefs(prospectId), [prospectId]);
}
