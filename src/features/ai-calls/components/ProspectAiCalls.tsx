import { useEffect, useState } from 'react';
import { ChevronDown, PhoneCall } from 'lucide-react';
import { formatCrDateTime } from '@/app/dates';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Panel } from '@/components/ui/Panel';
import { cx } from '@/components/ui/cx';
import { getSupabaseClient } from '@/integrations/supabase/client';
import { CallRecording } from '@/features/ai-calls/components/AiCallCard';
import type { CallAudioTarget } from '@/features/ai-calls/hooks/useAiCalls';

/** Every AI call of one prospect: Anna's outbound, the remarcador, and inbound receptionist calls. */
export interface ProspectAiCall {
  id: string;
  kind: 'saliente' | 'remarcador' | 'entrante';
  startedAt: string;
  outcome: string | null;
  summary: string | null;
  transcript: string | null;
  conversationId: string;
  callDurationSeconds: number | null;
}

interface RpcRow {
  id: string;
  kind: ProspectAiCall['kind'];
  started_at: string;
  outcome: string | null;
  summary: string | null;
  transcript: string | null;
  conversation_id: string;
  call_duration_seconds: number | null;
}

async function loadProspectAiCalls(prospectId: string): Promise<ProspectAiCall[]> {
  const { data, error } = await getSupabaseClient().rpc('prospect_ai_calls', {
    p_prospect_id: prospectId,
  });
  if (error) throw new Error('No se pudieron cargar las llamadas de IA.');
  return (data ?? []).map((row: RpcRow) => ({
    id: row.id,
    kind: row.kind,
    startedAt: row.started_at,
    outcome: row.outcome,
    summary: row.summary,
    transcript: row.transcript,
    conversationId: row.conversation_id,
    callDurationSeconds: row.call_duration_seconds,
  }));
}

const KIND_LABELS: Record<ProspectAiCall['kind'], string> = {
  saliente: 'Llamada de Anna (saliente)',
  remarcador: 'Remarcador',
  entrante: 'Llamada entrante a Anna',
};

/** us_calls stores ElevenLabs's raw entries; ai_call_requests stores the "Anna: / Cliente:" text. */
function transcriptText(raw: string): string {
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return raw;
    return entries
      .map((entry) => {
        if (typeof entry !== 'object' || entry === null) return '';
        const role = (entry as { role?: unknown }).role;
        const text = entry as { message?: unknown; content?: unknown; text?: unknown };
        const message = text.message ?? text.content ?? text.text;
        if (typeof message !== 'string' || message === '') return '';
        const who = role === 'agent' ? 'Anna' : 'Cliente';
        return `${who}: ${message}`;
      })
      .filter(Boolean)
      .join('\n');
  } catch {
    return raw;
  }
}

function AudioForCall({ call, prospectId }: { call: ProspectAiCall; prospectId: string }) {
  // Anna's outbound and remarcador calls are found through the prospect's own call list, so
  // the agent who owns the prospect can hear them (a us_calls id is readable by admins only,
  // and a remarcador id is not in us_calls at all). The endpoint checks access.
  const target: CallAudioTarget =
    call.kind === 'entrante'
      ? { requestId: call.id }
      : { prospectId, conversationId: call.conversationId };
  return <CallRecording target={target} />;
}

function Transcript({ call }: { call: ProspectAiCall }) {
  const [open, setOpen] = useState(false);
  if (!call.transcript) return null;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold uppercase tracking-wider text-plw-gold"
      >
        Conversación completa (Anna / Cliente)
        <ChevronDown
          size={16}
          aria-hidden="true"
          className={cx('shrink-0 transition-transform', open && 'rotate-180')}
        />
      </button>
      {open ? (
        <pre className="mt-2 max-h-80 overflow-y-auto whitespace-pre-wrap rounded-lg bg-white px-3 py-2 font-sans text-sm text-plw-ink">
          {transcriptText(call.transcript)}
        </pre>
      ) : null}
    </div>
  );
}

function ProspectAiCallCard({ call, prospectId }: { call: ProspectAiCall; prospectId: string }) {
  return (
    <Panel as="article" className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={call.kind === 'entrante' ? 'success' : 'navy'}>
          <PhoneCall size={12} aria-hidden="true" />
          {KIND_LABELS[call.kind]}
        </Badge>
        <span className="text-sm text-neutral-500">
          {formatCrDateTime(call.startedAt)} hora de Costa Rica
        </span>
        {call.outcome ? <Badge tone="gold">{call.outcome}</Badge> : null}
      </div>
      {call.summary ? <p className="mt-2 text-sm text-plw-ink">{call.summary}</p> : null}
      <div className="mt-3 flex flex-col gap-3">
        <AudioForCall call={call} prospectId={prospectId} />
        <Transcript call={call} />
      </div>
    </Panel>
  );
}

/** All of a prospect's AI calls, with recording and full conversation. Nothing when there are none. */
export function ProspectAiCalls({ prospectId }: { prospectId: string }) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ready'; calls: ProspectAiCall[] }
  >({ status: 'loading' });
  const [attempts, setAttempts] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ status: 'loading' });
    loadProspectAiCalls(prospectId)
      .then((calls) => alive && setState({ status: 'ready', calls }))
      .catch((cause: unknown) => {
        if (alive)
          setState({
            status: 'error',
            message:
              cause instanceof Error ? cause.message : 'No se pudieron cargar las llamadas de IA.',
          });
      });
    return () => {
      alive = false;
    };
  }, [prospectId, attempts]);

  if (state.status === 'loading') return null;
  if (state.status === 'error') {
    return (
      <section aria-label="Llamadas de IA" className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-plw-ink">Llamadas de IA</h3>
        <p role="alert" className="text-sm text-danger-700">
          {state.message}
        </p>
        <Button
          variant="secondary"
          size="sm"
          className="self-start"
          onClick={() => setAttempts(attempts + 1)}
        >
          Reintentar
        </Button>
      </section>
    );
  }
  if (state.calls.length === 0) return null;

  return (
    <section aria-label="Llamadas de IA" className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold text-plw-ink">Llamadas de IA ({state.calls.length})</h3>
      {state.calls.map((call) => (
        <ProspectAiCallCard key={`${call.kind}-${call.id}`} call={call} prospectId={prospectId} />
      ))}
    </section>
  );
}
