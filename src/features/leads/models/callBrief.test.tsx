import { describe, expect, it } from 'vitest';
import {
  demoTextMessage,
  formatClock,
  nextSteps,
  toCallBrief,
  zonedInstant,
  type CallBriefRow,
} from '@/features/leads/models/callBrief';

const row = (details: Record<string, unknown>, outcome = 'INTERESTED_FOLLOW_UP'): CallBriefRow => ({
  prospect_id: 'p1',
  call_id: 'c1',
  called_at: '2026-12-04T17:00:00Z',
  outcome,
  summary: 'Le interesa que le contesten las llamadas.',
  details,
  timezone: 'America/New_York',
});
const interested = { email: '', stage: 'interested' as const };
// Friday 2026-12-04, 12:00 in New York.
const NOW = new Date('2026-12-04T17:00:00Z');

describe("next steps for Anna's leads", () => {
  it('texts the demo number first when Anna promised it, then calls and builds the demo', () => {
    const steps = nextSteps(toCallBrief(row({ text_requested: 'true' })), interested, NOW);
    expect(steps.map((step) => step.action)).toEqual(['sms', 'dial', 'demo']);
    expect(steps[0].urgent).toBe(true);
    expect(steps[1].title).toBe('Llamar unos minutos después del texto');
  });

  it('with no time agreed, the call is today and urgent', () => {
    const steps = nextSteps(toCallBrief(row({})), interested, NOW);
    expect(steps[0]).toMatchObject({
      action: 'dial',
      urgent: true,
      title: 'Llamar hoy, mientras sigue interesado',
    });
    expect(steps.map((step) => step.action)).toEqual(['dial', 'demo']);
  });

  it('a confirmed time later on is the call, in business time and in Costa Rica time', () => {
    const brief = toCallBrief(
      row(
        { callback_confirmed: 'true', callback_date: '2026-12-07', callback_clock: '10:30' },
        'CALLBACK_REQUESTED'
      )
    );
    const [call, demo] = nextSteps(brief, interested, NOW);
    expect(call.urgent).toBe(false);
    expect(call.title).toBe('Llamar el lunes, 7 de diciembre a las 10:30 a. m. hora del Este');
    expect(call.detail).toMatch(/hora de Costa Rica/);
    expect(demo.detail).toMatch(/antes de la llamada/);
  });

  it('a confirmed time already past means calling now', () => {
    const brief = toCallBrief(
      row({ callback_confirmed: 'true', callback_date: '2026-12-04', callback_clock: '09:00' })
    );
    expect(nextSteps(brief, interested, NOW)[0]).toMatchObject({ action: 'dial', urgent: true });
  });

  it('an email adds the presentation step; an email asked for but missing, a reminder', () => {
    const withEmail = nextSteps(
      toCallBrief(row({ contact_email: 'dueno@negocio.com' })),
      interested,
      NOW
    );
    expect(withEmail[withEmail.length - 1]).toMatchObject({
      action: 'email',
      title: 'Mandarle la presentación a dueno@negocio.com',
    });
    const asked = nextSteps(toCallBrief(row({ email_requested: 'true' })), interested, NOW);
    expect(asked[asked.length - 1].title).toBe('Confirmar su correo');
  });

  it('nothing to do for a cold call or once the agent moved the stage', () => {
    expect(nextSteps(toCallBrief(row({}, 'NOT_INTERESTED')), interested, NOW)).toEqual([]);
    expect(nextSteps(toCallBrief(row({})), { email: '', stage: 'contacted' }, NOW)).toEqual([]);
    expect(nextSteps(toCallBrief(row({})), { email: '', stage: 'lost' }, NOW)).toEqual([]);
  });

  it('an unconfirmed or malformed time is not treated as agreed', () => {
    expect(
      toCallBrief(row({ callback_date: '2026-12-07', callback_clock: '10:30' })).callback
    ).toBeNull();
    expect(
      toCallBrief(
        row({ callback_confirmed: 'true', callback_date: 'lunes', callback_clock: '10:30' })
      ).callback
    ).toBeNull();
  });
});

describe('helpers', () => {
  it('turns a business-local time into the right moment, across daylight saving', () => {
    expect(zonedInstant('2026-12-07', '10:30', 'America/New_York').toISOString()).toBe(
      '2026-12-07T15:30:00.000Z'
    );
    expect(zonedInstant('2026-07-07', '10:30', 'America/New_York').toISOString()).toBe(
      '2026-07-07T14:30:00.000Z'
    );
    expect(zonedInstant('2026-12-07', '10:30', 'Not/AZone').toISOString()).toBe(
      '2026-12-07T18:30:00.000Z'
    );
  });

  it('formats the clock the way the team reads it', () => {
    expect(formatClock('00:05')).toBe('12:05 a. m.');
    expect(formatClock('14:30')).toBe('2:30 p. m.');
  });

  it('greets by first name only when Anna got a real name', () => {
    const named = toCallBrief(row({ contact_name: 'José Pérez' }));
    expect(demoTextMessage(named, { contactName: '' }, 'Alejandro')).toMatch(
      /^Hola José, le escribe Alejandro de PLW/
    );
    const role = toCallBrief(row({ contact_name: 'Owner' }));
    expect(demoTextMessage(role, { contactName: '' }, '')).toMatch(
      /^Hola, le escribe el equipo de PLW/
    );
    expect(demoTextMessage(role, { contactName: '' }, '')).toContain('(786) 733-0959');
  });
});
