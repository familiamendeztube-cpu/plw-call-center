import { useEffect, useState } from 'react';
import { PhoneCall, Square, FastForward } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { StatusMessage } from '@/components/ui/StatusMessage';
import { TextField } from '@/components/ui/TextField';
import { formatDateTime } from '@/app/dates';
import { postStaffFunction, readStaffFunctionError } from '@/integrations/supabase/callStaffFunction';
import {
  controlRemarker,
  getRemarkerSnapshot,
  tuneRemarker,
  type RemarkerSnapshot,
} from '@/features/admin/services/prospectRemarker';

const OUTCOME_LABELS: Record<string, string> = {
  APPOINTMENT_CONFIRMED: 'Cita confirmada',
  INTERESTED_FOLLOW_UP: 'Interesado',
  EMAIL_INFO_REQUESTED: 'Pidió correo',
  CALLBACK_REQUESTED: 'Volver a llamar',
  DEMO_SCHEDULED: 'Demo agendada',
  RECEPTIONIST_CONTACT: 'Recepción',
  DECISION_MAKER_UNAVAILABLE: 'Encargado no disponible',
  NOT_INTERESTED: 'No interesado',
  DO_NOT_CALL: 'No llamar',
  WRONG_NUMBER: 'Número equivocado',
  NO_ANSWER: 'No contestó',
  VOICEMAIL: 'Buzón de voz',
  IVR_NO_HUMAN: 'Solo menú automático',
  TECHNICAL_FAILURE: 'Falla técnica',
  HUNG_UP: 'Colgó sin resultado',
};

const STATE_LABELS: Record<string, string> = {
  reserved: 'Reservada',
  started: 'En curso',
  uncertain: 'Sin confirmar',
  completed: 'Terminada',
  failed: 'Fallida',
  cancelled: 'Cancelada',
};

type Busy = 'start' | 'pause' | 'continue' | 'stop' | 'tune' | null;

/** The owner's "Remarcador de prospectos" panel: controls, live stats and the last calls. */
export function ProspectRemarkerPanel() {
  const [snapshot, setSnapshot] = useState<RemarkerSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [lines, setLines] = useState('');
  const [cap, setCap] = useState('');

  const load = async () => {
    try {
      const data = await getRemarkerSnapshot();
      setSnapshot(data);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo leer el remarcador.');
    }
  };

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, []);

  const act = async (action: 'start' | 'pause' | 'continue' | 'stop') => {
    setBusy(action);
    setMessage(null);
    try {
      await controlRemarker(action);
      setMessage({ kind: 'ok', text: action === 'start' ? 'Ronda nueva iniciada.' : action === 'continue' ? 'Continuando la ronda.' : action === 'pause' ? 'Pausado.' : 'Detenido.' });
      await load();
    } catch (e) {
      setMessage({ kind: 'error', text: e instanceof Error ? e.message : 'Error' });
    } finally {
      setBusy(null);
    }
  };

  const saveTune = async () => {
    setBusy('tune');
    setMessage(null);
    try {
      const parsedLines = Number(lines);
      const parsedCap = Number(cap);
      if (lines && (!Number.isInteger(parsedLines) || parsedLines < 1 || parsedLines > 10))
        throw new Error('Las líneas van de 1 a 10.');
      if (cap && (!Number.isInteger(parsedCap) || parsedCap < 1 || parsedCap > 2000))
        throw new Error('El límite diario va de 1 a 2000.');
      await tuneRemarker(lines ? parsedLines : (snapshot?.runtime.max_lines ?? 10), cap ? parsedCap : (snapshot?.runtime.daily_cap ?? 300));
      setLines('');
      setCap('');
      setMessage({ kind: 'ok', text: 'Límites guardados.' });
      await load();
    } catch (e) {
      setMessage({ kind: 'error', text: e instanceof Error ? e.message : 'Error' });
    } finally {
      setBusy(null);
    }
  };

  const runtime = snapshot?.runtime;
  const stats = snapshot?.stats;
  // Owner 2026-12-03: one clear status line, driven by the same predicates the DB claim uses.
  const statusInfo = (() => {
    if (runtime?.stop_requested) {
      return { label: 'Detenido', tone: 'neutral' as const };
    }
    if (runtime?.paused) {
      return { label: 'Pausado', tone: 'warning' as const };
    }
    if (runtime?.main_dialer_active) {
      return { label: 'En espera: el marcador principal está activo', tone: 'warning' as const };
    }
    if (!runtime?.window_open) {
      return { label: 'Fuera de horario: próxima llamada 9:00 AM hora local (8:00 AM CR)', tone: 'warning' as const };
    }
    return { label: `Marcando ahora (${stats?.in_flight ?? 0} de ${runtime?.max_lines ?? 10})`, tone: 'success' as const };
  })();

  return (
    <section className="flex flex-col gap-4 rounded-2xl border border-neutral-200 bg-white p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-plw-ink">Remarcador de prospectos</h2>
          <p className="mt-1 text-sm text-neutral-600">
            Anna vuelve a llamar a los prospectos de abajo hacia arriba (los más antiguos primero) con la misma línea de EE. UU.
            y el guion de seguimiento, de 9 a 17 hora local. Cada prospecto recibe una sola llamada por ronda. El remarcador
            solo marca cuando el marcador principal está en pausa o detenido, y entre los dos nunca pasan de 10 líneas.
          </p>
        </div>
        <Badge tone={statusInfo.tone}>{statusInfo.label}</Badge>
      </header>

      {error && <StatusMessage tone="error" title="No se pudo cargar el remarcador." description={error} />}
      {runtime?.last_error && <p className="text-sm text-warning-700">{runtime.last_error}</p>}
      {message && (
        <p className={`text-sm ${message.kind === 'ok' ? 'text-success-700' : 'text-danger-700'}`}>{message.text}</p>
      )}

      <div className="flex flex-wrap items-end gap-3">
        {!runtime?.paused ? null : (
          <Button variant="success" disabled={busy !== null} onClick={() => void act('start')}>
            {busy === 'start' ? 'Iniciando…' : 'Iniciar (ronda nueva)'}
          </Button>
        )}
        {runtime?.paused ? null : (
          <Button variant="secondary" disabled={busy !== null} onClick={() => void act('pause')}>
            {busy === 'pause' ? 'Pausando…' : 'Pausar'}
          </Button>
        )}
        {!runtime?.paused || runtime?.stop_requested ? null : (
          <Button variant="secondary" disabled={busy !== null} onClick={() => void act('continue')}>
            <FastForward size={16} aria-hidden="true" />
            {busy === 'continue' ? 'Continuando…' : 'Continuar'}
          </Button>
        )}
        {!runtime?.stop_requested ? (
          <Button variant="danger" disabled={busy !== null} onClick={() => void act('stop')}>
            <Square size={16} aria-hidden="true" />
            {busy === 'stop' ? 'Deteniendo…' : 'Detener'}
          </Button>
        ) : null}
        <span className="text-sm text-neutral-600">
          Ronda {runtime?.round_no ?? 1} · Hoy: {runtime?.dialed_today ?? 0}/{runtime?.daily_cap ?? '—'} · Último tic:{' '}
          {runtime?.last_tick_at ? formatDateTime(runtime.last_tick_at) : '—'}
        </span>
      </div>

      <form
        className="flex flex-wrap items-end gap-3 border-t border-neutral-200 pt-4"
        onSubmit={(event) => {
          event.preventDefault();
          void saveTune();
        }}
      >
        <TextField
          label="Líneas simultáneas (1-10)"
          type="number"
          min={1}
          max={10}
          value={lines}
          onChange={(event) => setLines(event.target.value)}
          placeholder={String(runtime?.max_lines ?? 10)}
          className="w-44"
        />
        <TextField
          label="Límite diario"
          type="number"
          min={1}
          max={2000}
          value={cap}
          onChange={(event) => setCap(event.target.value)}
          placeholder={String(runtime?.daily_cap ?? 300)}
          className="w-44"
        />
        <Button type="submit" variant="secondary" disabled={busy !== null}>
          {busy === 'tune' ? 'Guardando…' : 'Guardar límites'}
        </Button>
      </form>

      <div className="grid grid-cols-2 gap-2 border-t border-neutral-200 pt-4 text-sm sm:grid-cols-3 lg:grid-cols-4">
        {[
          ['En cola', stats?.queue ?? 0],
          ['Llamadas hoy', stats?.called_today ?? 0],
          ['En curso', `${stats?.in_flight ?? 0} de ${runtime?.max_lines ?? 10}`],
          ['Humanos', stats?.humans ?? 0],
          ['Buzón', stats?.voicemail ?? 0],
          ['No contestó', stats?.no_answer ?? 0],
          ['Fallidas', stats?.failed ?? 0],
          ['Interesados recuperados', stats?.recovered ?? 0],
          ['Ritmo (por minuto)', stats?.per_minute ?? 0],
          ['Excluidos: no llamar', stats?.excluded_dnc ?? 0],
          ['Excluidos: cita futura', stats?.excluded_booked ?? 0],
          ['Ya llamados en la ronda', stats?.excluded_round ?? 0],
          ['Ocultos de Costa Rica', stats?.excluded_cr ?? 0],
        ].map(([label, value]) => (
          <div key={String(label)} className="rounded-lg border border-neutral-200/80 bg-plw-ivory/60 px-3 py-2">
            <p className="text-xs text-neutral-500">{label}</p>
            <p className="text-base font-semibold text-plw-ink">{value}</p>
          </div>
        ))}
      </div>

      <div className="border-t border-neutral-200 pt-4">
        <h3 className="flex items-center gap-2 text-sm font-medium text-neutral-700">
          <PhoneCall size={14} aria-hidden="true" /> Últimas llamadas del remarcador
        </h3>
        {(snapshot?.calls.length ?? 0) === 0 ? (
          <p className="mt-1 text-sm text-neutral-500">Todavía no hay llamadas del remarcador.</p>
        ) : (
          <ul className="mt-2 divide-y divide-neutral-200 text-sm">
            {snapshot?.calls.map((call) => (
              <li key={call.id} className="flex flex-wrap items-baseline gap-x-2 py-2">
                <span className="font-medium text-plw-ink">{call.business_name || 'Sin nombre'}</span>
                <span className="text-neutral-500">
                  {call.phone} · {formatDateTime(call.created_at)}
                </span>
                <span className="ml-auto text-neutral-700">
                  {call.outcome
                    ? (OUTCOME_LABELS[call.outcome] ?? call.outcome)
                    : (STATE_LABELS[call.state] ?? call.state)}
                </span>
                {call.error ? <p className="w-full text-xs text-danger-700">{call.error}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
