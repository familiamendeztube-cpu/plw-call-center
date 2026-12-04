import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SendHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { StatusMessage } from '@/components/ui/StatusMessage';
import { ConversationPane, type ChatChannel } from '@/features/inbox/components/ConversationPane';
import { useSmsThread } from '@/features/sms/hooks/useSms';
import { MAX_SMS, PLW_US_SMS_NUMBER } from '@/features/sms/models/sms';
import type { AgentId } from '@/features/auth/models/agent';
import type { Prospect } from '@/features/leads/models/prospect';

const REPLY_LABEL = 'Respuesta por SMS';
const NOTICE =
  'rounded-lg border border-plw-gold/60 bg-plw-gold-soft/15 px-4 py-3 text-sm text-plw-ink';

interface SmsConversationProps {
  /** The customer's PLW conversation: header, sales stage and private notes. */
  conversationId: string;
  prospect: Prospect;
  /** The signed-in agent; the administrator has none and only reads. */
  agentId?: AgentId;
  agentNames: Record<string, string>;
  /** Called after the stage or details are saved in the header. */
  onProspectChange?: (prospect: Prospect) => void;
  /** A text waiting in the reply box (e.g. the demo number Anna promised); the agent still sends it. */
  initialText?: string;
}

/**
 * The customer's texts with PLW's US number, in one timeline with the private notes. The agent may
 * text a customer who agreed on a call or texted PLW, and never after STOP (owner's rule).
 */
export function SmsConversation({
  conversationId,
  prospect,
  agentId,
  agentNames,
  onProspectChange,
  initialText = '',
}: SmsConversationProps) {
  const { state, reload, send, agreeOnCall, markRead } = useSmsThread(prospect.id);
  const shown = state.status === 'ready';

  // Only the agent's own visit clears the unread mark, not the administrator's look.
  useEffect(() => {
    if (shown && agentId) markRead();
  }, [shown, agentId, markRead]);

  const waiting = { ready: false, messages: [], reply: null, replyLabel: REPLY_LABEL };
  let chat: ChatChannel;
  if (state.status === 'loading') {
    chat = { ...waiting, notice: <StatusMessage tone="loading" title="Cargando los SMS..." /> };
  } else if (state.status === 'error') {
    chat = {
      ...waiting,
      notice: (
        <StatusMessage
          tone="error"
          title="No se pudieron abrir los SMS."
          description={state.message}
          action={
            <Button variant="secondary" size="sm" onClick={reload}>
              Reintentar
            </Button>
          }
        />
      ),
    };
  } else {
    const thread = state.data;
    const notice = thread.stopped ? (
      <p role="status" className={NOTICE}>
        El cliente pidió no recibir más mensajes (STOP). Podrá escribirle de nuevo solo si el
        cliente vuelve a escribir.
      </p>
    ) : !thread.allowed ? (
      <AskConsent onAgreed={agentId ? agreeOnCall : undefined} />
    ) : undefined;
    chat = {
      ready: true,
      messages: thread.messages,
      replyLabel: REPLY_LABEL,
      notice,
      reply: notice ? null : (
        <SmsComposer prospectId={prospect.id} onSend={send} initialText={initialText} />
      ),
    };
  }

  return (
    <ConversationPane
      conversationId={conversationId}
      agentId={agentId}
      agentNames={agentNames}
      chat={chat}
      onProspectChange={onProspectChange}
    />
  );
}

/**
 * Before the first text: the agent asks on the call and records the yes (who and when are kept).
 * The administrator only reads, so they get the explanation without the button.
 */
function AskConsent({ onAgreed }: { onAgreed?: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agree = async () => {
    if (!onAgreed) return;
    setSaving(true);
    setError(null);
    try {
      await onAgreed();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo guardar el permiso.');
      setSaving(false);
    }
  };

  return (
    <div role="status" className={`${NOTICE} flex flex-col gap-3`}>
      <p>
        Para escribirle por SMS, el cliente tiene que aceptarlo en una llamada. Pregúntele: «¿Le
        puedo mandar la información por mensaje de texto a este número?». Si el cliente le escribe
        al {PLW_US_SMS_NUMBER}, también podrá responderle.
      </p>
      {onAgreed ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" disabled={saving} onClick={() => void agree()}>
            {saving ? 'Guardando...' : 'El cliente aceptó recibir SMS'}
          </Button>
          <span className="text-xs text-neutral-500">Se guarda quién lo marcó y cuándo.</span>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-danger-700">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function SmsComposer({
  prospectId,
  onSend,
  initialText,
}: {
  prospectId: string;
  onSend: (body: string) => Promise<void>;
  initialText: string;
}) {
  const [text, setText] = useState(initialText);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const fieldId = `sms-reply-${prospectId}`;
  const length = text.trim().length;
  const tooLong = length > MAX_SMS;
  const ready = length > 0 && !tooLong;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSend(text.trim());
      setText('');
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'No se pudo enviar el SMS.';
      setError(`${message} Revise los mensajes antes de enviarlo otra vez.`);
    } finally {
      setSending(false);
    }
  };

  // Grows with the text up to about six lines, like the WhatsApp box.
  useEffect(() => {
    const box = field.current;
    if (!box) return;
    box.style.height = 'auto';
    const border = box.offsetHeight - box.clientHeight + 1;
    box.style.height = `${Math.min(box.scrollHeight + border, 160)}px`;
  }, [text]);

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <div className="flex items-end gap-2">
        <label htmlFor={fieldId} className="sr-only">
          Mensaje SMS
        </label>
        <textarea
          id={fieldId}
          ref={field}
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={1}
          aria-describedby={`${fieldId}-count`}
          placeholder="Escriba un SMS"
          className="max-h-40 min-h-10 flex-1 resize-none overflow-y-auto rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm leading-relaxed text-plw-ink placeholder:text-neutral-400 focus:border-plw-gold focus:outline-none focus:ring-2 focus:ring-plw-gold/30"
        />
        <Button
          type="submit"
          className="shrink-0"
          disabled={!ready || sending}
          aria-label="Enviar por SMS"
        >
          <SendHorizontal size={16} aria-hidden="true" />
          {sending ? 'Enviando...' : 'Enviar'}
        </Button>
      </div>
      <p id={`${fieldId}-count`} className="text-right text-xs text-neutral-500">
        <span className={tooLong ? 'font-semibold text-danger-700' : 'tabular-nums'}>
          {tooLong
            ? `${length} de ${MAX_SMS} caracteres: acórtelo o envíelo en dos mensajes.`
            : `${length}/${MAX_SMS}`}
        </span>{' '}
        · Sale del número de PLW {PLW_US_SMS_NUMBER}. El primer SMS termina con cómo darse de baja.
      </p>
      {error ? (
        <p role="alert" className="text-xs text-danger-700">
          {error}
        </p>
      ) : null}
    </form>
  );
}
