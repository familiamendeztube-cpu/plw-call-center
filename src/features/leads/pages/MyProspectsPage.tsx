import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { CalendarClock, Phone, UserRound } from 'lucide-react';
import { formatCrDateTime } from '@/app/dates';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/PageHeader';
import { StatusMessage } from '@/components/ui/StatusMessage';
import { useAgentProspects } from '@/features/leads/context/agentProspectsContext';
import { SALES_STAGE_LABELS, type Prospect } from '@/features/leads/models/prospect';
import { useFollowups } from '@/features/followups/hooks/useFollowups';
import { useCallBriefs } from '@/features/leads/hooks/useCallBriefs';
import { nextSteps, type CallBrief } from '@/features/leads/models/callBrief';
import { CUSTOMER_PARAM } from '@/features/customers/models/customerLinks';
import { useTelephony } from '@/features/telephony/context/telephonyContext';
import { toUsNumber } from '@/features/telephony/models/call';

/** Interesados first, then prospects with a pending callback, then the rest; each group newest first. */
function orderProspects(list: Prospect[], callbackIds: Set<string>): Prospect[] {
  const rank = (prospect: Prospect) =>
    prospect.stage === 'interested' ? 0 : callbackIds.has(prospect.id) ? 1 : 2;
  return [...list].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
}

/** The agent's first screen: their prospects with the interested ones and callbacks on top. */
export function MyProspectsPage() {
  const navigate = useNavigate();
  const { changeDialNumber } = useTelephony();
  const prospects = useAgentProspects();
  const followups = useFollowups(null);
  // What Anna learned on each lead's call; the list still works if this one fails.
  const briefs = useCallBriefs();
  const briefByProspect = useMemo(
    () =>
      new Map<string, CallBrief>(
        briefs.state.status === 'ready'
          ? briefs.state.data.map((brief) => [brief.prospectId, brief])
          : []
      ),
    [briefs.state]
  );

  const pendingCallbacks = useMemo(() => {
    if (followups.state.status !== 'ready') return new Set<string>();
    return new Set(
      followups.state.data
        .filter((item) => !item.completed && item.kind === 'callback')
        .map((item) => item.prospectId)
    );
  }, [followups.state]);

  const nextFollowUpByProspect = useMemo(() => {
    if (followups.state.status !== 'ready') return new Map<string, string>();
    const due = new Map<string, string>();
    for (const item of followups.state.data) {
      if (item.completed) continue;
      const current = due.get(item.prospectId);
      if (!current || item.dueAt < current) due.set(item.prospectId, item.dueAt);
    }
    return due;
  }, [followups.state]);

  const ordered =
    prospects.state.status === 'ready' ? orderProspects(prospects.own, pendingCallbacks) : [];

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <PageHeader
        title="Mis prospectos"
        description="Tus negocios asignados: los interesados y las devoluciones de llamada pendientes primero."
      />

      {prospects.state.status === 'error' ? (
        <StatusMessage
          tone="error"
          title="No se pudieron cargar tus prospectos."
          description={prospects.state.message}
          action={
            <Button variant="secondary" size="sm" onClick={prospects.reload}>
              Reintentar
            </Button>
          }
        />
      ) : followups.state.status === 'error' ? (
        <StatusMessage
          tone="error"
          title="No se pudieron cargar tus seguimientos."
          description={followups.state.message}
          action={
            <Button variant="secondary" size="sm" onClick={followups.reload}>
              Reintentar
            </Button>
          }
        />
      ) : prospects.state.status !== 'ready' ? (
        <StatusMessage tone="loading" title="Cargando tus prospectos..." />
      ) : ordered.length === 0 ? (
        <StatusMessage
          tone="empty"
          title="Todavía no tienes prospectos asignados."
          description="Cuando te asignen un negocio, aparecerá aquí."
        />
      ) : (
        <ul className="flex flex-col gap-2.5" aria-label="Mis prospectos">
          {ordered.map((prospect) => {
            const dialable = toUsNumber(prospect.phone);
            const nextDue = nextFollowUpByProspect.get(prospect.id) ?? prospect.nextFollowUpAt;
            const brief = briefByProspect.get(prospect.id);
            const firstStep = brief ? nextSteps(brief, prospect)[0] : undefined;
            const heard = brief ? brief.interest || brief.summary : '';
            return (
              <li
                key={prospect.id}
                className="flex flex-wrap items-start gap-3 rounded-xl border border-neutral-200/80 bg-white px-4 py-3.5 shadow-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={prospect.stage === 'interested' ? 'success' : 'navy'}>
                      {SALES_STAGE_LABELS[prospect.stage]}
                    </Badge>
                    {pendingCallbacks.has(prospect.id) ? (
                      <Badge tone="warning">
                        <CalendarClock size={12} aria-hidden="true" />
                        Devolver llamada
                      </Badge>
                    ) : null}
                  </div>
                  <p className="mt-1.5 truncate text-sm font-semibold text-plw-ink">
                    {prospect.businessName}
                  </p>
                  {prospect.businessCategory ? (
                    <p className="mt-0.5 truncate text-xs text-neutral-600">
                      {prospect.businessCategory}
                    </p>
                  ) : null}
                  {/* tel: opens the cell phone's own dialer when the app is open on a phone. */}
                  {dialable ? (
                    <a
                      href={`tel:${dialable}`}
                      className="mt-0.5 inline-block py-1 text-sm font-medium text-plw-navy underline underline-offset-2"
                    >
                      {prospect.phone}
                    </a>
                  ) : prospect.phone ? (
                    <p className="mt-0.5 text-xs text-neutral-600">{prospect.phone}</p>
                  ) : null}
                  {heard ? (
                    <p className="mt-1 line-clamp-2 text-sm text-plw-ink" title={heard}>
                      <span className="font-medium">Con Anna: </span>
                      {heard}
                    </p>
                  ) : null}
                  {firstStep ? (
                    <p
                      className={
                        firstStep.urgent
                          ? 'mt-1 text-sm font-medium text-warning-700'
                          : 'mt-1 text-sm font-medium text-plw-navy'
                      }
                    >
                      Siguiente paso: {firstStep.title}
                    </p>
                  ) : null}
                  {nextDue ? (
                    <p className="mt-0.5 text-xs text-neutral-600">
                      Próximo seguimiento: {formatCrDateTime(nextDue)} hora de Costa Rica
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {dialable ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => changeDialNumber(dialable)}
                    >
                      <Phone size={14} aria-hidden="true" />
                      Marcar
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => navigate(`/clientes?${CUSTOMER_PARAM}=${prospect.id}`)}
                  >
                    <UserRound size={14} aria-hidden="true" />
                    Abrir ficha
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
