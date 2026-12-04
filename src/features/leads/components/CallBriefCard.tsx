import { Globe, Mail, MessageSquareText, Phone, PhoneCall } from 'lucide-react';
import { formatCrDateTime } from '@/app/dates';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { CopyButton } from '@/components/ui/CopyButton';
import { Panel } from '@/components/ui/Panel';
import { useCallBriefs } from '@/features/leads/hooks/useCallBriefs';
import {
  CALL_OUTCOME_LABELS,
  demoTextMessage,
  isWarmCall,
  nextSteps,
  type NextStep,
} from '@/features/leads/models/callBrief';
import type { Prospect } from '@/features/leads/models/prospect';

/** What the buttons of each step do in the customer's screen; a missing one hides its button. */
export interface CallBriefActions {
  dial?: () => void;
  /** Opens the SMS tab with this text in the box; the agent still presses Enviar. */
  sms?: (text: string) => void;
  /** Opens "Qué ofrecer", where the sample website (the demo) is created. */
  demo?: () => void;
  email?: () => void;
}

interface CallBriefCardProps {
  prospect: Prospect;
  /** Signs the demo-number text. */
  agentName: string;
  actions: CallBriefActions;
}

function StepButton({
  step,
  smsText,
  actions,
}: {
  step: NextStep;
  smsText: string;
  actions: CallBriefActions;
}) {
  if (step.action === 'sms') {
    return (
      <div className="mt-2 flex flex-col gap-2">
        <p className="rounded-lg bg-white px-3 py-2 text-sm text-plw-ink">{smsText}</p>
        <div className="flex flex-wrap items-center gap-2">
          {actions.sms ? (
            <Button size="sm" onClick={() => actions.sms?.(smsText)}>
              <MessageSquareText size={14} aria-hidden="true" />
              Abrir SMS con el texto listo
            </Button>
          ) : null}
          <CopyButton value={smsText} label="Copiar el texto con el número de demo" />
        </div>
        <p className="text-xs text-neutral-500">
          Si el SMS le pide el permiso, márquelo: el cliente aceptó el texto en la llamada con Anna.
        </p>
      </div>
    );
  }
  const button =
    step.action === 'dial' && actions.dial
      ? { onClick: actions.dial, icon: Phone, label: 'Marcar' }
      : step.action === 'demo' && actions.demo
        ? { onClick: actions.demo, icon: Globe, label: 'Crear la demo' }
        : step.action === 'email' && actions.email
          ? { onClick: actions.email, icon: Mail, label: 'Abrir Correo' }
          : null;
  if (!button) return null;
  const Icon = button.icon;
  return (
    <Button size="sm" variant="secondary" className="mt-2" onClick={button.onClick}>
      <Icon size={14} aria-hidden="true" />
      {button.label}
    </Button>
  );
}

/**
 * A lead Anna left, at a glance: what happened on the call, what the client wants, and the next
 * steps to turn the interest into a client (text the demo number, call, build the demo, email).
 * Renders nothing for a customer Anna never spoke with.
 */
export function CallBriefCard({ prospect, agentName, actions }: CallBriefCardProps) {
  const { state, reload } = useCallBriefs(prospect.id);
  if (state.status === 'loading') return null;
  if (state.status === 'error') {
    return (
      <Panel className="flex flex-col gap-2 p-4">
        <p role="alert" className="text-sm text-danger-700">
          {state.message}
        </p>
        <Button variant="secondary" size="sm" className="self-start" onClick={reload}>
          Reintentar
        </Button>
      </Panel>
    );
  }
  const brief = state.data[0];
  if (!brief) return null;

  const steps = nextSteps(brief, prospect);
  const smsText = demoTextMessage(brief, prospect, agentName);
  const facts = [
    {
      label: 'Habló con',
      value: [brief.contactName, brief.contactRole].filter(Boolean).join(' · '),
    },
    { label: 'Le interesa', value: brief.interest },
    { label: 'Objeciones', value: brief.objections },
    { label: 'Correo', value: brief.email },
    { label: 'Notas de Anna', value: brief.notes },
  ].filter((fact) => fact.value);

  return (
    <section aria-label="Lo que pasó en la llamada con Anna">
      <Panel className="flex flex-col gap-4 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="navy">
            <PhoneCall size={12} aria-hidden="true" />
            Llamada de Anna
          </Badge>
          <span className="text-sm text-neutral-500">
            {formatCrDateTime(brief.calledAt)} hora de Costa Rica
          </span>
          {brief.outcome ? (
            <Badge tone={isWarmCall(brief) ? 'success' : 'neutral'}>
              {CALL_OUTCOME_LABELS[brief.outcome] ?? brief.outcome}
            </Badge>
          ) : null}
        </div>

        <div>
          <h3 className="text-sm font-semibold text-plw-ink">Lo que pasó en la llamada</h3>
          <p className="mt-1 text-sm leading-relaxed text-plw-ink">
            {brief.summary ||
              'Anna no dejó un resumen de esta llamada. Escuche la grabación abajo.'}
          </p>
        </div>

        {facts.length > 0 ? (
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            {facts.map((fact) => (
              <div key={fact.label}>
                <dt className="text-xs text-neutral-500">{fact.label}</dt>
                <dd className="break-words text-plw-ink">{fact.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        {steps.length > 0 ? (
          <div className="rounded-lg border border-plw-gold/40 bg-plw-gold/10 p-3">
            <h3 className="text-sm font-semibold text-plw-navy">Siguiente paso</h3>
            <ol className="mt-2 flex flex-col gap-3">
              {steps.map((step, index) => (
                <li key={`${step.action}-${index}`} className="flex gap-3">
                  <span
                    aria-hidden="true"
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-plw-navy text-xs font-semibold text-white"
                  >
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-plw-ink">
                      {step.title}
                      {step.urgent ? <Badge tone="warning">Ahora</Badge> : null}
                    </p>
                    <p className="mt-0.5 text-sm text-neutral-600">{step.detail}</p>
                    <StepButton step={step} smsText={smsText} actions={actions} />
                  </div>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
      </Panel>
    </section>
  );
}
