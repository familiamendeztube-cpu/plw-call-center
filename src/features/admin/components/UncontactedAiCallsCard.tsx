import { useAsync } from '@/app/useAsync';
import { formatCrDateTime } from '@/app/dates';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { CopyButton } from '@/components/ui/CopyButton';
import { AI_CALL_STATUS_LABELS, type AiCallStatus } from '@/features/ai-calls/models/aiCall';
import { formatPhone } from '@/features/telephony/models/call';
import { getSupabaseClient } from '@/integrations/supabase/client';

interface UncontactedCall {
  request_id: string;
  business_name: string;
  phone: string | null;
  owner_id: string | null;
  status: AiCallStatus;
  due_at: string;
}

async function loadUncontacted(): Promise<UncontactedCall[]> {
  const { data, error } = await getSupabaseClient().rpc('admin_uncontacted_ai_calls');
  if (error) throw new Error('No se pudo cargar la lista de solicitudes sin contacto.');
  return (data ?? []) as UncontactedCall[];
}

/** AI requests whose callback time passed with no contact recorded by the agent. */
export function UncontactedAiCallsCard({ agentNames }: { agentNames: Record<string, string> }) {
  const { state, reload } = useAsync(loadUncontacted, []);

  return (
    <section
      aria-labelledby="uncontacted-heading"
      className="glass-panel flex flex-col gap-3 rounded-xl p-5"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="uncontacted-heading" className="text-lg font-semibold text-plw-ink">
          Solicitudes IA sin contacto registrado
        </h2>
        <Button variant="ghost" size="sm" onClick={reload}>
          Actualizar
        </Button>
      </div>
      <p className="text-sm text-neutral-600">
        Ya pasó la hora acordada (o 4 h desde la llamada, si no hubo hora) y el agente no anotó cómo
        contactó al cliente. Últimos 7 días.
      </p>
      {state.status === 'loading' ? <p className="text-sm">Cargando…</p> : null}
      {state.status === 'error' ? (
        <p role="alert" className="text-sm text-danger-700">
          {state.message}
        </p>
      ) : null}
      {state.status === 'ready' && state.data.length === 0 ? (
        <p className="text-sm text-neutral-600">Todas tienen el contacto registrado.</p>
      ) : null}
      {state.status === 'ready' && state.data.length > 0 ? (
        <ul className="divide-y divide-neutral-200">
          {state.data.map((call) => (
            <li key={call.request_id} className="flex flex-wrap items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-plw-ink">{call.business_name}</p>
                <p className="text-xs text-neutral-500">
                  {call.phone ? `${formatPhone(call.phone)} · ` : ''}
                  {call.owner_id ? (agentNames[call.owner_id] ?? call.owner_id) : 'Sin agente'} ·
                  vencía {formatCrDateTime(call.due_at)} hora de Costa Rica
                </p>
              </div>
              <Badge tone="danger">{AI_CALL_STATUS_LABELS[call.status]}, sin nota</Badge>
              {call.phone ? (
                <CopyButton value={call.phone} label={`Copiar el número ${call.phone}`} />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
