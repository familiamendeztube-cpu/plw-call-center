import { formatCrDateTime } from '@/app/dates';
import type { Prospect } from '@/features/leads/models/prospect';
import { PLW_US_SMS_NUMBER } from '@/features/sms/models/sms';

/** One row of prospect_call_briefs: the call with Anna that says the most about the prospect. */
export interface CallBriefRow {
  prospect_id: string;
  call_id: string;
  called_at: string;
  outcome: string | null;
  summary: string | null;
  /** us_calls.details: what Anna collected, all strings ('true' for a yes). */
  details: Record<string, unknown> | null;
  timezone: string | null;
}

export interface CallBrief {
  prospectId: string;
  callId: string;
  calledAt: string;
  outcome: string | null;
  summary: string;
  contactName: string;
  contactRole: string;
  interest: string;
  objections: string;
  notes: string;
  email: string;
  emailRequested: boolean;
  /** The client accepted Anna's text with the demo number: the team promised to send it now. */
  textRequested: boolean;
  /** A day and time the client confirmed with Anna, in the business's own time zone. */
  callback: { date: string; clock: string } | null;
  timezone: string;
}

const FALLBACK_ZONE = 'America/Los_Angeles';

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export function toCallBrief(row: CallBriefRow): CallBrief {
  const details = row.details ?? {};
  const date = text(details.callback_date);
  const clock = text(details.callback_clock);
  const confirmed =
    text(details.callback_confirmed) === 'true' &&
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    /^([01]\d|2[0-3]):[0-5]\d$/.test(clock);
  return {
    prospectId: row.prospect_id,
    callId: row.call_id,
    calledAt: row.called_at,
    outcome: row.outcome,
    summary: text(row.summary),
    contactName: text(details.contact_name),
    contactRole: text(details.contact_role),
    interest: text(details.interest),
    objections: text(details.objections),
    notes: text(details.notes),
    email: text(details.contact_email),
    emailRequested: text(details.email_requested) === 'true',
    textRequested: text(details.text_requested) === 'true',
    callback: confirmed ? { date, clock } : null,
    timezone: text(row.timezone) || FALLBACK_ZONE,
  };
}

export const CALL_OUTCOME_LABELS: Record<string, string> = {
  APPOINTMENT_CONFIRMED: 'Cita confirmada',
  DEMO_SCHEDULED: 'Demo agendada',
  CALLBACK_REQUESTED: 'Pidió que lo llamen',
  INTERESTED_FOLLOW_UP: 'Interesado',
  EMAIL_INFO_REQUESTED: 'Pidió información por correo',
  NOT_INTERESTED: 'No le interesó',
  DO_NOT_CALL: 'Pidió que no lo llamen',
  HUNG_UP: 'Colgó',
  RECEPTIONIST_CONTACT: 'Contestó la recepción',
  DECISION_MAKER_UNAVAILABLE: 'El dueño no estaba',
};

const WARM_OUTCOMES = new Set([
  'APPOINTMENT_CONFIRMED',
  'DEMO_SCHEDULED',
  'CALLBACK_REQUESTED',
  'INTERESTED_FOLLOW_UP',
  'EMAIL_INFO_REQUESTED',
]);

/** The call left something to act on: interest, an agreed time or the promised text. */
export function isWarmCall(brief: CallBrief): boolean {
  return (
    (brief.outcome !== null && WARM_OUTCOMES.has(brief.outcome)) ||
    brief.callback !== null ||
    brief.textRequested
  );
}

const ZONE_LABELS: Record<string, string> = {
  'America/New_York': 'hora del Este',
  'America/Detroit': 'hora del Este',
  'America/Chicago': 'hora del Centro',
  'America/Denver': 'hora de la Montaña',
  'America/Phoenix': 'hora de Arizona',
  'America/Los_Angeles': 'hora del Pacífico',
};

export function zoneLabel(timeZone: string): string {
  return ZONE_LABELS[timeZone] ?? `hora del negocio (${timeZone})`;
}

function safeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return FALLBACK_ZONE;
  }
}

/** How far the wall clock in `timeZone` is ahead of UTC at `instant`, in milliseconds. */
function zoneOffset(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((item) => item.type === type)?.value ?? 0);
  return (
    Date.UTC(
      part('year'),
      part('month') - 1,
      part('day'),
      part('hour'),
      part('minute'),
      part('second')
    ) - instant
  );
}

/** The moment a business-local day and time ('2026-12-07', '10:30') happens. */
export function zonedInstant(date: string, clock: string, timeZone: string): Date {
  const zone = safeZone(timeZone);
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = clock.split(':').map(Number);
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  // Twice, so a time just after a daylight-saving change still lands on the right offset.
  const first = wall - zoneOffset(wall, zone);
  return new Date(wall - zoneOffset(first, zone));
}

const DAY_FORMAT = new Intl.DateTimeFormat('es', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

/** '2026-12-07' → 'lunes 7 de diciembre'. */
export function formatCallbackDay(date: string): string {
  return DAY_FORMAT.format(new Date(`${date}T12:00:00Z`));
}

/** '14:30' → '2:30 p. m.'. */
export function formatClock(clock: string): string {
  const [hour, minute] = clock.split(':').map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'a. m.' : 'p. m.'}`;
}

const NOT_A_NAME =
  /^(owner|due[ñn]o|duena|due[ñn]a|manager|gerente|receptionist|recepcionista|encargado|encargada)$/i;

/** The first name to greet with, or '' when Anna only got a role or the business name. */
function firstName(...candidates: string[]): string {
  for (const candidate of candidates) {
    const first = candidate.trim().split(/\s+/)[0] ?? '';
    if (/^[\p{L}'-]{2,}$/u.test(first) && !NOT_A_NAME.test(first)) return first;
  }
  return '';
}

/** The text Anna promised: the demo number, which the receptionist answers. */
export function demoTextMessage(
  brief: CallBrief,
  prospect: Pick<Prospect, 'contactName'>,
  agentName: string
): string {
  const name = firstName(brief.contactName, prospect.contactName);
  return (
    `Hola${name ? ` ${name}` : ''}, le escribe ${agentName.trim() || 'el equipo'} de PLW, como le dijo Anna. ` +
    `Llame a este mismo número, ${PLW_US_SMS_NUMBER}, y pruebe a nuestra recepcionista como si fuera su cliente. ` +
    'Cualquier duda, me escribe aquí.'
  );
}

export type NextStepAction = 'sms' | 'dial' | 'demo' | 'email';

export interface NextStep {
  action: NextStepAction;
  title: string;
  detail: string;
  /** Do it now: the client is waiting or the agreed time already came. */
  urgent: boolean;
}

/**
 * What the agent does next with a lead Anna left, in order. Only while the prospect is still
 * "Nuevo" or "Interesado": once the agent moves the stage, the call's plan is behind them.
 */
export function nextSteps(
  brief: CallBrief,
  prospect: Pick<Prospect, 'email' | 'stage'>,
  now: Date = new Date()
): NextStep[] {
  if (prospect.stage !== 'new' && prospect.stage !== 'interested') return [];
  if (!isWarmCall(brief)) return [];

  const steps: NextStep[] = [];
  const email = brief.email || prospect.email;
  const agreed = brief.callback
    ? zonedInstant(brief.callback.date, brief.callback.clock, brief.timezone)
    : null;
  const callLater = agreed !== null && agreed.getTime() > now.getTime();

  if (brief.textRequested) {
    steps.push({
      action: 'sms',
      urgent: true,
      title: 'Mandar ya el texto con el número de demo',
      detail:
        `Anna le dijo que en unos minutos le llega un texto del equipo. Que llame al ${PLW_US_SMS_NUMBER} ` +
        'y pruebe a la recepcionista como si fuera su cliente.',
    });
  }

  if (brief.callback && agreed) {
    const when = `${formatCallbackDay(brief.callback.date)} a las ${formatClock(brief.callback.clock)} ${zoneLabel(brief.timezone)}`;
    steps.push(
      callLater
        ? {
            action: 'dial',
            urgent: false,
            title: `Llamar el ${when}`,
            detail: `Para usted: ${formatCrDateTime(agreed.toISOString())} hora de Costa Rica. Lo acordó con Anna; ya está en Seguimientos.`,
          }
        : {
            action: 'dial',
            urgent: true,
            title: 'Llamar ahora: ya pasó la hora que acordó con Anna',
            detail: `Quedó para el ${when}.`,
          }
    );
  } else {
    steps.push({
      action: 'dial',
      urgent: !brief.textRequested,
      title: brief.textRequested
        ? 'Llamar unos minutos después del texto'
        : 'Llamar hoy, mientras sigue interesado',
      detail: brief.textRequested
        ? 'Pregúntele si ya probó el número y ofrézcale la página web gratis.'
        : 'No quedó hora con Anna. Lo mejor es llamar en la primera hora: repase arriba qué le interesó y qué objeciones puso.',
    });
  }

  steps.push({
    action: 'demo',
    urgent: false,
    title: 'Crear su demo: la muestra de página web',
    detail: callLater
      ? 'Téngala lista antes de la llamada para mandarle el enlace mientras hablan.'
      : `Anna le ofreció la página web gratis. Créela y mándele el enlace por texto${email ? ' o correo' : ''}.`,
  });

  if (email) {
    steps.push({
      action: 'email',
      urgent: false,
      title: `Mandarle la presentación a ${email}`,
      detail: brief.emailRequested
        ? 'Pidió información por correo en la llamada.'
        : 'Dio su correo en la llamada.',
    });
  } else if (brief.emailRequested) {
    steps.push({
      action: 'dial',
      urgent: false,
      title: 'Confirmar su correo',
      detail:
        'Pidió información por correo, pero no quedó un correo confirmado. Pídaselo en la llamada.',
    });
  }

  return steps;
}
