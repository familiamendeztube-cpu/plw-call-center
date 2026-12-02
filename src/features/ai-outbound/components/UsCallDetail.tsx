import { useEffect, useState } from 'react';
import { ChevronDown, Play } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { cx } from '@/components/ui/cx';
import { getSupabaseClient } from '@/integrations/supabase/client';
import { loadAiCallAudio } from '@/features/ai-calls/hooks/useAiCalls';
import type { UsCall } from '@/features/ai-outbound/components/UsDialerCard';

type Recording =
  | { status: 'idle' | 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'error'; message: string };

interface TranscriptTurn {
  role: string;
  message: string;
}

function readTranscript(raw: unknown): TranscriptTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((turn) => {
      const record = typeof turn === 'object' && turn !== null ? (turn as Record<string, unknown>) : null;
      const role = record && typeof record.role === 'string' ? record.role : '';
      const message =
        record && typeof record.message === 'string'
          ? record.message
          : record && typeof record.content === 'string'
            ? record.content
            : '';
      return { role, message: message.trim() };
    })
    .filter((turn) => turn.message);
}

function detailLoadError(cause: unknown, fallback: string): string {
  // A permission failure (like the SMS one) or a network drop must show its real cause.
  if (cause && typeof cause === 'object' && 'message' in cause) {
    const message = (cause as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}

/** Detail of one Anna US call: transcript, summary and the recording, loaded only when opened. */
export function UsCallDetail({ call }: { call: UsCall }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<
    { status: 'idle' | 'loading' | 'ready' | 'error'; message?: string; turns?: TranscriptTurn[] }
  >({
    status: 'idle',
  });
  const [recording, setRecording] = useState<Recording>({ status: 'idle' });
  const hasConversation = Boolean(call.conversation_id);
  const turns = detail.turns ?? [];

  useEffect(() => {
    if (!open || !hasConversation || detail.status !== 'idle') return;
    setDetail({ status: 'loading' });
    getSupabaseClient()
      .from('us_calls')
      .select('transcript,summary')
      .eq('id', call.id)
      .maybeSingle()
      .then(
        ({ data, error }: { data: { transcript: unknown } | null; error: { message: string } | null }) => {
          if (error) setDetail({ status: 'error', message: detailLoadError(error, 'No se pudo leer la transcripción.') });
          else {
            setDetail({ status: 'ready', turns: readTranscript(data?.transcript) });
          }
        },
        (cause: unknown) => setDetail({ status: 'error', message: detailLoadError(cause, 'No se pudo leer la transcripción.') })
      );
  }, [open, hasConversation, call.id, detail.status]);

  useEffect(
    () => () => {
      if (recording.status === 'ready') URL.revokeObjectURL(recording.url);
    },
    [recording]
  );

  async function loadAudio() {
    setRecording({ status: 'loading' });
    try {
      setRecording({ status: 'ready', url: URL.createObjectURL(await loadAiCallAudio({ usCallId: call.id })) });
    } catch (cause) {
      setRecording({ status: 'error', message: detailLoadError(cause, 'No se pudo cargar la grabación.') });
    }
  }

  return (
    <div className="mt-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 text-xs font-medium text-neutral-600 hover:text-plw-ink"
      >
        <ChevronDown size={14} aria-hidden="true" className={cx('shrink-0 transition-transform', open && 'rotate-180')} />
        {open ? 'Ocultar detalle' : 'Ver detalle'}
      </button>
      {open && (
        <div className="mt-2 grid gap-3 rounded-lg bg-plw-ivory px-3 py-3">
          {hasConversation && (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" disabled={recording.status === 'loading'} onClick={() => void loadAudio()}>
                <Play size={14} aria-hidden="true" />
                {recording.status === 'loading' ? 'Cargando grabación…' : 'Escuchar la llamada'}
              </Button>
              {recording.status === 'error' ? (
                <p role="alert" className="text-sm text-danger-700">
                  {recording.message}
                </p>
              ) : null}
            </div>
          )}
          {recording.status === 'ready' && <audio controls src={recording.url} className="w-full" aria-label="Grabación de la llamada" />}

          {detail.status === 'loading' && <p className="text-sm text-neutral-500">Cargando transcripción…</p>}
          {detail.status === 'error' && (
            <p role="alert" className="text-sm text-danger-700">
              {detail.message}
            </p>
          )}
          {detail.status === 'ready' && turns.length === 0 && (
            <p className="text-sm text-neutral-500">Esta llamada no tiene transcripción (por ejemplo, nadie contestó).</p>
          )}
          {detail.status === 'ready' && turns.length > 0 && (
            <ul className="grid gap-1.5 text-sm">
              {turns.map((turn, index) => (
                <li key={index} className={cx(turn.role === 'agent' ? 'text-plw-ink' : 'text-neutral-600')}>
                  <span className="font-medium">{turn.role === 'agent' ? 'Anna' : 'Persona'}:</span> {turn.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
