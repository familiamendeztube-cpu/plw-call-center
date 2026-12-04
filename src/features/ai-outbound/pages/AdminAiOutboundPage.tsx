import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PageHeader } from '@/components/ui/PageHeader';
import { getSupabaseClient } from '@/integrations/supabase/client';
import { postStaffFunction, readStaffFunctionError } from '@/integrations/supabase/callStaffFunction';
import {
  UsDialerCard,
  type UsCall,
  type UsCallback,
  type UsLead,
  type UsRuntime,
  type UsSmsMessage,
} from '@/features/ai-outbound/components/UsDialerCard';
import {
  UsDialerLivePanel,
  type DialerMetrics,
} from '@/features/ai-outbound/components/UsDialerLivePanel';

const PAGE_SIZE = 1000;

/** The queue counts come from the database itself; paging 8,000 rows per reload
could not fit in the server's time budget and made the panel show zeros. */
async function readLeadCounts(): Promise<{
  ready: number;
  never: number;
  total: number;
  excluded: number;
  alta: number;
  media: number;
  baja: number;
} | null> {
  const { data, error } = await getSupabaseClient().rpc('us_panel_lead_counts');
  if (error || !data?.length) return null;
  const row = data[0] as Record<string, number>;
  return {
    ready: Number(row.ready ?? 0),
    never: Number(row.never_called ?? 0),
    total: Number(row.total ?? 0),
    excluded: Number(row.excluded ?? 0),
    alta: Number(row.alta ?? 0),
    media: Number(row.media ?? 0),
    baja: Number(row.baja ?? 0),
  };
}

// The owner's day starts at midnight Costa Rica (owner, 2026-12-02): six hours behind UTC.
const CR_DAY_START = () => {
  const now = new Date();
  const cr = new Date(now.toLocaleString('en-US', { timeZone: 'America/Costa_Rica' }));
  cr.setHours(0, 0, 0, 0);
  const offsetMs = now.getTime() - cr.getTime() - now.getTimezoneOffset() * -60000;
  return new Date(now.getTime() - offsetMs);
};

async function readLeadRows(): Promise<UsLead[]> {
  const supabase = getSupabaseClient();
  // One page feeds the card's lead views; the panel's counts come from the DB count
  // function, so paging the whole table on every 7 s reload (an ~18 s read with the
  // per-row admin check) is no longer needed and was what made the browser give up.
  const { data, error } = await supabase
    .from('us_leads')
    .select('id,raw_phone,phone_e164,dest,contact_name,business_name,business_type,timezone,consent_ref,sms_mobile,sms_consent,excluded_reason,last_call_at,created_at,priority_score')
    .order('created_at', { ascending: false })
    .limit(PAGE_SIZE);
  if (error) return [];
  return (data ?? []) as unknown as UsLead[];
}

/** The AI dialer calls the US only (owner, 2026-11-26); Costa Rica is inbound-only. */
export function AdminAiOutboundPage() {
  const [runtime, setRuntime] = useState<UsRuntime | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [calls, setCalls] = useState<UsCall[]>([]);
  const [leads, setLeads] = useState<UsLead[]>([]);
  const [leadCounts, setLeadCounts] = useState<Awaited<ReturnType<typeof readLeadCounts>>>(null);
  const [callbacks, setCallbacks] = useState<UsCallback[]>([]);
  const [sms, setSms] = useState<UsSmsMessage[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [panelMessage, setPanelMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [dailyCap, setDailyCap] = useState('');
  const [maxLines, setMaxLines] = useState('');
  const [pauseReason, setPauseReason] = useState<string | null>(null);
  const [blockedRate, setBlockedRate] = useState<{ blocked?: number; rate?: number } | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const navigate = useNavigate();

  const reload = () => {
    const supabase = getSupabaseClient();
    void supabase.auth.getSession().then(({ data: sessionData }) => {
      // A stale browser token reads every table as an empty set (zero rows, no error).
      // Detect it here and send the admin to the login instead of a silent CARGANDO.
      if (!sessionData.session) {
        setSessionExpired(true);
        setLoading(false);
      }
    });
    void Promise.all([
      supabase.from('us_dialer_runtime').select('scheduler_ready,paused,last_tick_at,last_error,provider_agent_id,config_verified_at,transfer_uri,caller_e164,dialed_today,daily_cap,max_lines,allowed_from,allowed_to,stop_requested').eq('id', 1).maybeSingle(),
      supabase.from('us_calls').select('id,created_at,finished_at,phone,state,outcome,summary,error,is_test,conversation_id,details,lead:us_leads(business_name)').order('created_at', { ascending: false }).limit(500),
      readLeadRows(),
      readLeadCounts(),
      supabase.from('us_callbacks').select('id,phone,scheduled_for,timezone,status,fail_reason,lead:us_leads(business_name)').order('scheduled_for', { ascending: true }).limit(20),
      supabase.from('us_sms_messages').select('id,lead_id,to_e164,body,web_url,secretary_url,status,created_at').order('created_at', { ascending: false }).limit(20),
      supabase.from('us_dialer_alerts').select('reason,created_at').order('created_at', { ascending: false }).limit(1),
      supabase.rpc('us_blocked_rate_1h'),
    ])
      .then(([runtimeRow, callRows, leadRows, counts, callbackRows, smsRows, alertRows, blockedRow]) => {
        // Surface the real database error (e.g. a missing grant) instead of a generic text:
        // the owner sees the actual cause while the parts that did load still render.
        const firstError = [runtimeRow, callRows, callbackRows, smsRows, alertRows].find(
          (row) => row.error
        )?.error;
        setRuntimeError(firstError ? `No se pudo leer el estado del marcador: ${firstError.message}` : null);
        // A 401/403 from the reads means the token no longer passes is_admin(): the session
        // was revoked or expired server-side. Say so and go to the login, never a silent 0.
        if (firstError && /JWT|expir|sesi|permission denied|row-level|401|403/i.test(firstError.message))
          setSessionExpired(true);
        const runtimeData = (runtimeRow.data as UsRuntime | null) ?? null;
        setRuntime(runtimeData);
        setDailyCap((current) => (current === '' && runtimeData ? String(runtimeData.daily_cap ?? '') : current));
        setMaxLines((current) => (current === '' && runtimeData ? String(runtimeData.max_lines ?? '') : current));
        setCalls(callRows.error ? [] : ((callRows.data ?? []) as unknown as UsCall[]));
        setLeads(leadRows);
        setLeadCounts(counts);
        setCallbacks(callbackRows.error ? [] : ((callbackRows.data ?? []) as unknown as UsCallback[]));
        setSms(smsRows.error ? [] : ((smsRows.data ?? []) as unknown as UsSmsMessage[]));
        const alert = (alertRows.data ?? [])[0] as { reason?: string } | undefined;
        // Owner 2026-12-04 (c9-fix2): a runner-written last_error (e.g. the 3-calls-without-
        // conversation warning) shows in RED even while the dialer keeps running — only a pause
        // shows the alert row's reason.
        setPauseReason(
          runtimeData?.paused ? (alert?.reason ?? null) : runtimeData?.last_error ? runtimeData.last_error : null
        );
        // Possible spam flag: SIP 603 "Network Blocked" above 10% in the last hour (owner).
        const blocked = blockedRow.data as { blocked?: number; rate?: number } | null;
        setBlockedRate(typeof blocked?.rate === 'number' ? blocked : null);
        setLoading(false);
      })
      .catch(() => {
        // A failed read (session just expired, network drop) must never leave the panel loading.
        setRuntimeError('No se pudo leer el estado del marcador de EE. UU.');
        setLoading(false);
      });
  };

  useEffect(() => {
    reload();
    const timer = setInterval(reload, 7000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!sessionExpired) return;
    const go = setTimeout(() => navigate('/acceso-administrador', { replace: true }), 4000);
    return () => clearTimeout(go);
  }, [sessionExpired, navigate]);

  // All numbers on the panel come from the database, never from the card's own bookkeeping.
  const metrics = useMemo<DialerMetrics>(() => {
    const now = Date.now();
    const todayStart = CR_DAY_START().getTime();
    const startedCalls = calls.filter(
      (call) => !call.is_test && new Date(call.created_at).getTime() >= todayStart
    );
    // Active = still open on the wire, counted from history; there is no counter column.
    const activeCalls = calls.filter((call) => !call.is_test && ['reserved', 'started', 'uncertain'].includes(call.state)).length;
    // «Humano en vivo detectado»: any call where a person actually spoke (owner, 2026-12-02),
    // not just the interested ones: a hang-up, a “no”, an opt-out or a receptionist all spoke.
    const HUMAN_OUTCOMES = [
      'INTERESTED_FOLLOW_UP', 'APPOINTMENT_CONFIRMED', 'CALLBACK_REQUESTED', 'DEMO_SCHEDULED',
      'EMAIL_INFO_REQUESTED', 'DECISION_MAKER_UNAVAILABLE', 'RECEPTIONIST_CONTACT',
      'NOT_INTERESTED', 'DO_NOT_CALL', 'WRONG_NUMBER', 'HUNG_UP',
    ];
    const outcomes = {
      human: startedCalls.filter((call) => HUMAN_OUTCOMES.includes(call.outcome ?? '')).length,
      voicemail: startedCalls.filter((call) => call.outcome === 'VOICEMAIL').length,
      screened: startedCalls.filter((call) => call.outcome === 'SCREENED').length,
      ivr: startedCalls.filter((call) => call.outcome === 'IVR_NO_HUMAN').length,
      noAnswer: startedCalls.filter((call) => call.outcome === 'NO_ANSWER' || call.outcome === 'HUNG_UP' || call.outcome === 'WRONG_NUMBER').length,
      failed: startedCalls.filter((call) => call.outcome === 'TECHNICAL_FAILURE' || call.state === 'failed').length,
      blocked: startedCalls.filter((call) => (call.error ?? '').includes('603')).length,
      callbacks: callbacks.filter((callback) => callback.status === 'pending').length,
      interested: startedCalls.filter((call) => call.outcome === 'INTERESTED_FOLLOW_UP' || call.outcome === 'APPOINTMENT_CONFIRMED' || call.outcome === 'DEMO_SCHEDULED').length,
    };
    const last15 = calls.filter((call) => now - new Date(call.created_at).getTime() <= 15 * 60000).length;
    const pacePerMin = last15 / 15;
    const remaining = Math.max(0, (runtime?.daily_cap ?? 0) - (runtime?.dialed_today ?? 0));
    const etaMinutes = leadCounts !== null
      ? (leadCounts.ready > 0 && pacePerMin > 0.01 ? Math.ceil(leadCounts.ready / pacePerMin) : leadCounts.ready > 0 ? null : 0)
      : null;
    // Interested with a concrete slot: the callback row (business-local time) when one exists,
    // otherwise the day+time Anna extracted from the call itself.
    const interestedCalls = startedCalls.filter(
      (call) => call.outcome === 'INTERESTED_FOLLOW_UP' || call.outcome === 'APPOINTMENT_CONFIRMED' || call.outcome === 'DEMO_SCHEDULED'
    );
    const interestedLeads = interestedCalls.map((call) => {
      const detail = (call.details ?? {}) as Record<string, unknown>;
      const slot =
        [detail.callback_date, detail.callback_clock].filter(Boolean).join(' ') ||
        (callbacks.find((cb) => cb.phone === call.phone)?.scheduled_for
          ? new Date((callbacks.find((cb) => cb.phone === call.phone) as { scheduled_for: string }).scheduled_for).toLocaleString('es-CR', { timeZone: 'America/Costa_Rica', dateStyle: 'short', timeStyle: 'short' })
          : '');
      return {
        name: call.lead?.business_name || call.phone,
        phone: call.phone,
        email: String(detail.contact_email ?? ''),
        slot,
      };
    });
    const durations = startedCalls
      .map((call) => (call.finished_at ? (new Date(call.finished_at).getTime() - new Date(call.created_at).getTime()) / 1000 : NaN))
      .filter((secs) => Number.isFinite(secs) && secs >= 0);
    const avgDurationSecs = durations.length ? durations.reduce((sum, secs) => sum + secs, 0) / durations.length : null;
    return {
      activeCalls,
      todayOutcomes: outcomes,
      interestedLeads,
      avgDurationSecs,
      paceLast15: Math.round(pacePerMin * 10) / 10,
      etaMinutes,
      queue: {
        // Counts come from the DB's own count function (fast); the fallback keeps the last
        // computed values instead of a false 0 when that one read fails.
        ready: leadCounts?.ready ?? leads.filter((lead) => lead.dest === 'us').length,
        never: leadCounts?.never ?? leads.filter((lead) => lead.dest === 'us' && !lead.last_call_at).length,
        total: leadCounts?.total ?? leads.length,
        excluded: leadCounts?.excluded ?? leads.filter((lead) => lead.dest !== 'us').length,
      },
    };
  }, [calls, leads, callbacks, runtime, leadCounts]);

  const run = async (payload: Record<string, unknown>, busyKey: string, okText: string) => {
    setBusy(busyKey);
    setPanelMessage(null);
    try {
      const response = await postStaffFunction('us-dialer', payload);
      if (!response.ok) {
        const error = await readStaffFunctionError(response);
        setPanelMessage({ kind: 'error', text: error.message });
        return;
      }
      setPanelMessage({ kind: 'ok', text: okText });
      reload();
    } catch (error) {
      setPanelMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Error inesperado.' });
    } finally {
      setBusy(null);
    }
  };

  const confirmRun = (question: string, payload: Record<string, unknown>, busyKey: string, okText: string) => {
    if (!window.confirm(question)) return;
    void run({ action: 'control', ...payload }, busyKey, okText);
  };

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <PageHeader
        title="Marcador IA"
        description="Anna llama a negocios de EE. UU. con la línea de EE. UU. Costa Rica solo recibe llamadas."
      />
      {sessionExpired && (
        <div role="alert" className="rounded-lg border border-warning-300 bg-warning-50 p-4 text-sm text-warning-800">
          Su sesión expiró. Lo estamos llevando a la pantalla de ingreso; si no ocurre, use este botón.
          <button
            type="button"
            onClick={() => navigate('/acceso-administrador', { replace: true })}
            className="ml-3 rounded-md border border-warning-400 px-3 py-1 font-medium hover:bg-warning-100"
          >
            Ingresar de nuevo
          </button>
        </div>
      )}
      <UsDialerLivePanel
        runtime={runtime}
        runtimeError={runtimeError}
        loading={loading}
        pauseReason={pauseReason}
        calls={calls}
        leads={leads}
        metrics={metrics}
        blockedRate={blockedRate && (blockedRate.rate ?? 0) > 10 ? blockedRate : null}
        busy={busy}
        dailyCap={dailyCap}
        maxLines={maxLines}
        onDailyCapChange={setDailyCap}
        onMaxLinesChange={setMaxLines}
        onSaveLimits={() => {
          const cap = Number(dailyCap);
          const lines = Number(maxLines);
          if (!Number.isInteger(cap) || cap < 1 || cap > 10000 || !Number.isInteger(lines) || lines < 1 || lines > 10) {
            setPanelMessage({ kind: 'error', text: 'Límites no válidos: tope diario 1–10000, líneas 1–10.' });
            return;
          }
          void run({ action: 'tune', dailyCap: cap, maxLines: lines }, 'tune', 'Límites guardados.');
        }}
        onStart={() => confirmRun('¿Iniciar o reanudar el marcador de Anna?', { state: 'start' }, 'start', 'Marcador activo.')}
        onPause={() => confirmRun('¿Pausar el marcador? Podrá reanudarlo con Iniciar.', { state: 'pause' }, 'pause', 'Pausado.')}
        onStop={() => confirmRun('¿Detener el marcador? Queda en pausa sin reanudarse solo.', { state: 'stop' }, 'stop', 'Detenido: en pausa sin reanudación automática.')}
      />
      {panelMessage && (
        <p role="alert" className={`text-sm ${panelMessage.kind === 'ok' ? 'text-success-700' : 'text-danger-700'}`}>
          {panelMessage.text}
        </p>
      )}
      <UsDialerCard
        runtime={runtime}
        runtimeError={runtimeError}
        calls={calls}
        leads={leads}
        callbacks={callbacks}
        smsMessages={sms}
        onChanged={reload}
      />
    </div>
  );
}
