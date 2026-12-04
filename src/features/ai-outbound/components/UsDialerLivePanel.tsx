import { useMemo } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/TextField';
import { US_OUTCOME_LABELS, type UsLead } from '@/features/ai-outbound/services/usCampaign';
import type { UsCall, UsRuntime } from '@/features/ai-outbound/components/UsDialerCard';

export interface DialerMetrics {
  activeCalls: number;
  todayOutcomes: {
    human: number;
    voicemail: number;
    screened: number;
    ivr: number;
    noAnswer: number;
    failed: number;
    blocked: number;
    callbacks: number;
    interested: number;
  };
  interestedLeads: { name: string; phone: string; email: string; slot: string }[];
  avgDurationSecs: number | null;
  paceLast15: number;
  etaMinutes: number | null;
  queue: { ready: number; never: number; total: number; excluded: number };
}

interface Props {
  runtime: UsRuntime | null;
  runtimeError: string | null;
  loading: boolean;
  pauseReason: string | null;
  calls: UsCall[];
  leads: UsLead[];
  metrics: DialerMetrics;
  /** Non-null only when SIP 603 "Network Blocked" passed 10% of the last hour (spam flag). */
  blockedRate: { blocked?: number; rate?: number } | null;
  busy: string | null;
  dailyCap: string;
  maxLines: string;
  onDailyCapChange: (value: string) => void;
  onMaxLinesChange: (value: string) => void;
  onSaveLimits: () => void;
  onStart: () => void;
  onPause: () => void;
  onStop: () => void;
}

const RESULT_LABELS: Record<string, string> = {
  ...US_OUTCOME_LABELS,
  reserved: 'Reservada',
  started: 'En curso',
  uncertain: 'Sin confirmar',
  completed: 'Terminada',
  failed: 'Fallida',
  cancelled: 'Cancelada',
};

const usTime = (iso: string) =>
  new Date(iso).toLocaleString('es-CR', { timeZone: 'America/Costa_Rica', dateStyle: 'short', timeStyle: 'short' });

const durationOf = (call: UsCall) => {
  const start = new Date(call.created_at).getTime();
  const end = call.finished_at ? new Date(call.finished_at).getTime() : start;
  return `${Math.max(0, Math.round((end - start) / 1000))} s`;
};

/** Big picture of the US dialer: one status, one row of counters, zero jargon (owner, 2026-12-02). */
export function UsDialerLivePanel({
  runtime,
  runtimeError,
  loading,
  pauseReason,
  calls,
  leads,
  metrics,
  blockedRate,
  busy,
  dailyCap,
  maxLines,
  onDailyCapChange,
  onMaxLinesChange,
  onSaveLimits,
  onStart,
  onPause,
  onStop,
}: Props) {
  const verified = Boolean(runtime?.config_verified_at && runtime?.provider_agent_id);
  const dialed = runtime?.dialed_today ?? 0;
  const cap = runtime?.daily_cap ?? 0;
  const capPct = cap > 0 ? Math.min(100, Math.round((dialed / cap) * 100)) : 0;
  const active = metrics.activeCalls;
  const maxLinesValue = runtime?.max_lines ?? 0;
  const queueReady = metrics.queue.ready;
  const queueNever = metrics.queue.never;
  const queueTotal = metrics.queue.total;
  const queueExcluded = metrics.queue.excluded;

  const state = useMemo(() => {
    if (loading) return { tone: 'neutral' as const, label: 'CARGANDO…', reason: 'Leyendo el estado del marcador.' };
    if (runtimeError) return { tone: 'danger' as const, label: 'ERROR DE LECTURA', reason: 'No se pudo leer el estado del marcador.' };
    if (!runtime || !verified) return { tone: 'neutral' as const, label: 'SIN CONFIGURAR', reason: 'Falta el número o la voz verificada; presione Configurar más abajo.' };
    if (runtime.paused && runtime.stop_requested) return { tone: 'neutral' as const, label: 'DETENIDO', reason: 'Pausa que no se reanuda sola: presione Reanudar para volver a marcar.' };
    if (runtime.paused)
      return {
        tone: 'warning' as const,
        label: 'EN PAUSA',
        reason: pauseReason ?? 'Presione Reanudar para volver a marcar.',
      };
    if (dialed >= cap && cap > 0) return { tone: 'warning' as const, label: 'LÍMITE DIARIO ALCANZADO', reason: `Se marcaron ${dialed} de ${cap} llamadas de hoy.` };
    if (queueReady === 0) return { tone: 'neutral' as const, label: 'SIN LEADS', reason: 'No quedan negocios listos para llamar en este momento.' };
    const now = new Date();
    const cr = new Date(now.toLocaleString('en-US', { timeZone: 'America/Costa_Rica' }));
    const from = runtime.allowed_from ?? '08:00';
    const to = runtime.allowed_to ?? '16:00';
    const minutesCR = cr.getHours() * 60 + cr.getMinutes();
    const [fh, fm] = from.split(':').map(Number);
    const [th, tm] = to.split(':').map(Number);
    if (minutesCR < fh * 60 + fm || minutesCR >= th * 60 + tm)
      return { tone: 'neutral' as const, label: 'FUERA DE HORARIO', reason: `Anna llama de ${from} a ${to} en cada zona horaria local; vuelva dentro de esa franja.` };
    return { tone: 'success' as const, label: 'MARCANDO', reason: 'Anna está llamando negocios ahora mismo.' };
  }, [runtime, runtimeError, loading, verified, dialed, cap, queueReady, pauseReason]);

  return (
    <section className="flex flex-col gap-5 rounded-2xl border border-neutral-200 bg-white p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-plw-ink">Panel en vivo del marcador</h2>
        <Badge tone={state.tone === 'danger' ? 'danger' : state.tone === 'warning' ? 'warning' : state.tone === 'success' ? 'success' : 'neutral'}>
          {state.label}
        </Badge>
      </header>
      <p className="text-sm text-neutral-600">{state.reason}</p>
      {blockedRate && (
        <p role="alert" className="rounded-xl border border-warning-300 bg-warning-50 p-3 text-sm text-warning-900">
          Alerta de spam posible: {blockedRate.blocked ?? 0} llamadas bloqueadas por la red (603 Network Blocked),
          el {blockedRate.rate ?? 0}% de la última hora. Conviene bajar el ritmo o revisar la marca del número.
        </p>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Llamadas activas</p>
          <p className="text-2xl font-semibold text-plw-ink">
            {active} <span className="text-sm font-normal text-neutral-500">de {maxLinesValue} líneas</span>
          </p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Hoy</p>
          <p className="text-2xl font-semibold text-plw-ink">{dialed}</p>
          <p className="text-xs text-neutral-500">de {cap} llamadas</p>
        </div>
        <div className="col-span-2 rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Límite diario</p>
          <div className="mt-2 h-2.5 w-full rounded-full bg-neutral-100" role="progressbar" aria-valuemin={0} aria-valuemax={cap} aria-valuenow={dialed}>
            <div
              className={`h-2.5 rounded-full transition-all duration-500 ${capPct >= 100 ? 'bg-warning-500' : 'bg-plw-ink'}`}
              style={{ width: `${capPct}%` }}
            />
          </div>
          <p className="mt-1 text-xs text-neutral-500">
            Faltan {Math.max(0, cap - dialed)} llamadas para terminar el día
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Listos para llamar ahora</p>
          <p className="text-2xl font-semibold text-plw-ink">{queueReady}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Nunca llamados</p>
          <p className="text-2xl font-semibold text-plw-ink">{queueNever}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Leads totales</p>
          <p className="text-2xl font-semibold text-plw-ink">{queueTotal}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Excluidos</p>
          <p className="text-2xl font-semibold text-plw-ink">{queueExcluded}</p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Humano en vivo detectado</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.human}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Buzón de voz</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.voicemail}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Filtro de llamadas (sin persona)</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.screened}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">IVR / menú</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.ivr}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">No contestó</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.noAnswer}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Fallidas</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.failed}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Bloqueadas por operador (603)</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.blocked}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Devoluciones agendadas</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.callbacks}</p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Leads interesados capturados</p>
          <p className="text-2xl font-semibold text-plw-ink">{metrics.todayOutcomes.interested}</p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Ritmo (últimos 15 minutos)</p>
          <p className="text-2xl font-semibold text-plw-ink">
            {metrics.paceLast15} <span className="text-sm font-normal text-neutral-500">llamadas por minuto</span>
          </p>
        </div>
        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-xs text-neutral-500">Duración promedio de hoy</p>
          <p className="text-2xl font-semibold text-plw-ink">
            {metrics.avgDurationSecs === null ? '—' : `${Math.round(metrics.avgDurationSecs)} s`}
          </p>
        </div>
      </div>

      <div className="rounded-xl border border-neutral-200 p-3">
        <p className="text-xs text-neutral-500">Interesados de hoy (cita acordada con PLW)</p>
        {metrics.interestedLeads.length === 0 ? (
          <p className="mt-1 text-sm text-neutral-500">Todavía no hay interesados hoy.</p>
        ) : (
          <ul className="mt-2 divide-y divide-neutral-200 text-sm">
            {metrics.interestedLeads.map((lead) => (
              <li key={`${lead.name}-${lead.phone}-${lead.slot}`} className="flex flex-wrap items-baseline gap-x-2 py-1.5">
                <span className="font-medium text-plw-ink">{lead.name}</span>
                <span className="text-neutral-500">{lead.phone}</span>
                {lead.email ? <span className="text-neutral-700">{lead.email}</span> : <span className="text-neutral-400">sin correo</span>}
                <span className="ml-auto text-neutral-700">{lead.slot}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-3 border-t border-neutral-200 pt-4">
        <TextField
          label="Límite diario"
          type="number"
          min={1}
          max={10000}
          value={dailyCap}
          onChange={(event) => onDailyCapChange(event.target.value)}
          className="w-32"
        />
        <TextField
          label="Líneas simultáneas"
          type="number"
          min={1}
          max={10}
          value={maxLines}
          onChange={(event) => onMaxLinesChange(event.target.value)}
          className="w-32"
        />
        <Button variant="secondary" disabled={busy !== null} onClick={onSaveLimits}>
          {busy === 'tune' ? 'Guardando…' : 'Guardar'}
        </Button>
        <span className="flex-1" />
        <Button variant="success" disabled={busy !== null || (!verified && !runtime?.paused)} onClick={onStart}>
          {busy === 'start' ? 'Activando…' : runtime?.paused === false ? 'Marcando…' : 'Iniciar / Reanudar'}
        </Button>
        <Button variant="secondary" disabled={busy !== null || runtime?.paused} onClick={onPause}>
          {busy === 'pause' ? 'Pausando…' : 'Pausar'}
        </Button>
        <Button variant="danger" disabled={busy !== null || runtime?.paused} onClick={onStop}>
          {busy === 'stop' ? 'Deteniendo…' : 'Detener'}
        </Button>
      </div>
      <p className="text-xs text-neutral-500">
        «Detener» deja el marcador en pausa sin que se reanude solo: para volver a llamar, presione «Iniciar / Reanudar».
      </p>

      <div className="border-t border-neutral-200 pt-4">
        <h3 className="text-sm font-medium text-neutral-700">Últimas 10 llamadas</h3>
        {calls.length === 0 ? (
          <p className="mt-1 text-sm text-neutral-500">Todavía no hay llamadas.</p>
        ) : (
          <ul className="mt-2 divide-y divide-neutral-200 text-sm">
            {calls.slice(0, 10).map((call) => (
              <li key={call.id} className="flex flex-wrap items-baseline gap-x-2 py-2">
                <span className="text-neutral-500">{usTime(call.created_at)}</span>
                <span className="font-medium text-plw-ink">{call.lead?.business_name || call.phone}</span>
                <span>{RESULT_LABELS[call.outcome ?? ''] ?? RESULT_LABELS[call.state] ?? call.state}</span>
                <span className="ml-auto text-neutral-500">{durationOf(call)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
