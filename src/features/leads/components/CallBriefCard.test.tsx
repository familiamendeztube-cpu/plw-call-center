import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { toCallBrief } from '@/features/leads/models/callBrief';
import type { Prospect } from '@/features/leads/models/prospect';
import { CallBriefCard } from './CallBriefCard';

// The card is what Alejandro sees first on a lead Anna left: the call, then the steps.
vi.mock('@/features/leads/hooks/useCallBriefs', () => ({
  useCallBriefs: () => ({
    state: {
      status: 'ready',
      data: [
        toCallBrief({
          prospect_id: 'p1',
          call_id: 'c1',
          called_at: '2026-12-04T17:00:00Z',
          outcome: 'INTERESTED_FOLLOW_UP',
          summary: 'El dueño pierde llamadas cuando está en un trabajo.',
          details: {
            contact_name: 'José',
            contact_role: 'dueño',
            interest: 'Que le contesten las llamadas',
            objections: 'El precio',
            text_requested: 'true',
          },
          timezone: 'America/New_York',
        }),
      ],
    },
    reload: () => undefined,
  }),
}));

const prospect: Prospect = {
  id: 'p1',
  businessName: 'Handyman José',
  contactName: '',
  email: '',
  phone: '+13055550101',
  businessCategory: 'Handyman',
  serviceInterest: '',
  source: 'ai_call_us',
  assignedAgentId: 'agent-1',
  stage: 'interested',
  paymentStatus: 'not_recorded',
  nextAction: '',
  nextFollowUpAt: null,
  createdAt: '2026-12-04T17:00:00Z',
  updatedAt: '2026-12-04T17:00:00Z',
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('CallBriefCard', () => {
  test('shows what happened on the call and the steps, each with its button', () => {
    const sms = vi.fn();
    const dial = vi.fn();
    const demo = vi.fn();
    render(
      <CallBriefCard prospect={prospect} agentName="Alejandro" actions={{ sms, dial, demo }} />
    );

    expect(screen.getByText('El dueño pierde llamadas cuando está en un trabajo.')).toBeTruthy();
    expect(screen.getByText('José · dueño')).toBeTruthy();
    expect(screen.getByText('Que le contesten las llamadas')).toBeTruthy();
    expect(screen.getByText('Mandar ya el texto con el número de demo')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Abrir SMS con el texto listo/ }));
    expect(sms).toHaveBeenCalledWith(
      expect.stringMatching(/^Hola José, le escribe Alejandro de PLW/)
    );
    fireEvent.click(screen.getByRole('button', { name: /Marcar/ }));
    expect(dial).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Crear la demo/ }));
    expect(demo).toHaveBeenCalled();
  });

  test('no steps once the agent moved the stage on', () => {
    render(
      <CallBriefCard
        prospect={{ ...prospect, stage: 'demo_scheduled' }}
        agentName="Alejandro"
        actions={{}}
      />
    );
    expect(screen.getByText('Que le contesten las llamadas')).toBeTruthy();
    expect(screen.queryByText('Siguiente paso')).toBeNull();
  });
});
