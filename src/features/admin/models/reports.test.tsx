import { expect, test } from 'vitest';
import { missedCalls, type PhoneRecord } from '@/features/admin/models/missedCalls';

// One record per call, as the phone server sends them: an agent only on calls they answered.
const leg = (record: Partial<PhoneRecord>): PhoneRecord => ({
  linkedId: 'x',
  staffId: null,
  direction: 'inbound',
  number: '88881234',
  disposition: 'NO ANSWER',
  talkSeconds: 0,
  startedAt: '2026-11-16T15:00:00Z',
  missed: true,
  ...record,
});

test('a missed call is one the server judged missed, until someone calls back', () => {
  const missed = missedCalls([
    // Picked up and dropped at 0 s with no agent: missed, then Alejandro called back.
    leg({ linkedId: 'a', disposition: 'ANSWERED' }),
    leg({
      linkedId: 'b',
      direction: 'outbound',
      staffId: 'agent-2',
      number: '+506 8888-1234',
      startedAt: '2026-11-16T16:00:00Z',
      missed: false,
    }),
    // The AI receptionist took this one: not missed.
    leg({
      linkedId: 'c',
      number: '22223333',
      disposition: 'ANSWERED',
      talkSeconds: 40,
      startedAt: '2026-11-16T17:00:00Z',
      missed: false,
    }),
    // Rang out, then dropped again a minute later: two misses, and the second is no return.
    leg({ linkedId: 'd', number: '70001111', startedAt: '2026-11-16T18:00:00Z' }),
    leg({ linkedId: 'e', number: '70001111', disposition: 'ANSWERED', startedAt: '2026-11-16T18:01:00Z' }),
    // Under 5 minutes old, not judged yet: not listed.
    leg({ linkedId: 'f', number: '60001111', startedAt: '2026-11-16T19:00:00Z', missed: null }),
  ]);

  expect(missed).toEqual([
    { linkedId: 'e', number: '70001111', at: '2026-11-16T18:01:00Z', returned: null },
    { linkedId: 'd', number: '70001111', at: '2026-11-16T18:00:00Z', returned: null },
    {
      linkedId: 'a',
      number: '88881234',
      at: '2026-11-16T15:00:00Z',
      returned: { at: '2026-11-16T16:00:00Z', staffId: 'agent-2' },
    },
  ]);
});
