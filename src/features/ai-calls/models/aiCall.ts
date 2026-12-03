export type AiCallStatus = 'pending' | 'in_progress' | 'completed' | 'canceled';

export const AI_CALL_STATUS_LABELS: Record<AiCallStatus, string> = {
  pending: 'Pendiente',
  in_progress: 'En proceso',
  completed: 'Completado',
  canceled: 'Cancelado',
};

export const AI_CALL_STATUSES = Object.keys(AI_CALL_STATUS_LABELS) as AiCallStatus[];

export const CONTACT_LABELS = { phone: 'Llamada', whatsapp: 'WhatsApp', email: 'Correo' } as const;
export type ContactMethod = keyof typeof CONTACT_LABELS;

/** Same minimum as set_ai_call_status, which refuses Completado without it. */
export const MIN_CONTACT_NOTE = 10;

export interface AiCall {
  id: string;
  conversationId: string;
  prospectId: string | null;
  callerPhone: string | null;
  callbackPhone: string | null;
  customerName: string | null;
  businessName: string | null;
  businessType: string | null;
  reason: string | null;
  preferredContact: ContactMethod | null;
  preferredTime: string | null;
  consent: boolean | null;
  summary: string | null;
  callStartedAt: string;
  callDurationSeconds: number | null;
  status: AiCallStatus;
  statusBy: string | null;
  statusAt: string | null;
  /** How the agent reached the customer, recorded when marking Completado. */
  contactMethod: ContactMethod | null;
  contactNote: string | null;
  prospect: { ownerId: string | null } | null;
}

// PostgREST aliases return the rows already shaped as AiCall.
export const AI_CALL_COLUMNS = [
  'id',
  'conversationId:conversation_id',
  'prospectId:prospect_id',
  'callerPhone:caller_phone',
  'callbackPhone:callback_phone',
  'customerName:customer_name',
  'businessName:business_name',
  'businessType:business_type',
  'reason',
  'preferredContact:preferred_contact',
  'preferredTime:preferred_time',
  'consent',
  'summary',
  'callStartedAt:call_started_at',
  'callDurationSeconds:call_duration_seconds',
  'status',
  'statusBy:status_by',
  'statusAt:status_at',
  'contactMethod:contact_method',
  'contactNote:contact_note',
  'prospect:prospects(ownerId:owner_id)',
].join(',');

// ponytail: one fixed threshold; make it a setting if the team wants a different promise.
const WAITING_TOO_LONG_MS = 60 * 60 * 1000;

/** "Esperando hace 2 h" for a request nobody has taken yet; null once it is taken. */
export function waitingLabel(call: AiCall, now: number): { text: string; late: boolean } | null {
  if (call.status !== 'pending') return null;
  const minutes = Math.max(0, Math.floor((now - Date.parse(call.callStartedAt)) / 60_000));
  const text =
    minutes < 60
      ? `Esperando hace ${minutes} min`
      : minutes < 48 * 60
        ? `Esperando hace ${Math.floor(minutes / 60)} h`
        : `Esperando hace ${Math.floor(minutes / 1440)} días`;
  return { text, late: minutes * 60_000 >= WAITING_TOO_LONG_MS };
}

/** The number the customer asked to be called on, else the caller ID. */
export function contactNumber(call: AiCall): string | null {
  return call.callbackPhone ?? call.callerPhone;
}
