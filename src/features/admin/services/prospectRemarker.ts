import { getSupabaseClient } from '@/integrations/supabase/client';

export interface RemarkerRuntime {
  paused: boolean;
  stop_requested: boolean;
  max_lines: number;
  daily_cap: number;
  round_no: number;
  dialed_today: number;
  last_tick_at: string | null;
  last_error: string;
  main_dialer_active: boolean;
  window_open: boolean;
}

export interface RemarkerCall {
  id: string;
  created_at: string;
  phone: string;
  state: string;
  outcome: string | null;
  error: string;
  business_name: string | null;
}

export interface RemarkerStats {
  queue: number;
  excluded_dnc: number;
  excluded_booked: number;
  excluded_round: number;
  excluded_cr: number;
  called_today: number;
  in_flight: number;
  humans: number;
  voicemail: number;
  no_answer: number;
  failed: number;
  recovered: number;
  per_minute: number;
}

export interface RemarkerSnapshot {
  runtime: RemarkerRuntime;
  stats: RemarkerStats;
  calls: RemarkerCall[];
}

/** Live status of the prospect remarker: runtime, stats and the last calls (admin RPC). */
export async function getRemarkerSnapshot(): Promise<RemarkerSnapshot> {
  const { data, error } = await getSupabaseClient().rpc('remarker_snapshot');
  if (error) throw new Error(error.message || 'No se pudo leer el remarcador.');
  return data as RemarkerSnapshot;
}

export async function controlRemarker(action: 'start' | 'pause' | 'continue' | 'stop'): Promise<{ round_no: number | null }> {
  const { data, error } = await getSupabaseClient().rpc('remarker_control', { p_action: action });
  if (error) throw new Error(error.message || 'No se pudo cambiar el estado del remarcador.');
  return (data ?? {}) as { round_no: number | null };
}

export async function tuneRemarker(maxLines: number, dailyCap: number): Promise<void> {
  const { error } = await getSupabaseClient().rpc('tune_remarker', { p_max_lines: maxLines, p_daily_cap: dailyCap });
  if (error) throw new Error(error.message || 'No se pudieron guardar los límites.');
}
