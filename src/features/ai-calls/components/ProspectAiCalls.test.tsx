import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ProspectAiCalls } from './ProspectAiCalls';

// 2026-12-04: the agent clicked "Escuchar la llamada" on Anna's call and got "Llamada no
// encontrada": the recording was asked for by us_calls id, which only admins may read.
const loadAiCallAudio = vi.fn(async (_target: unknown) => new Blob(['audio']));

vi.mock('@/features/ai-calls/hooks/useAiCalls', () => ({
  loadAiCallAudio: (target: unknown) => loadAiCallAudio(target),
}));

vi.mock('@/integrations/supabase/client', () => ({
  getSupabaseClient: () => ({
    rpc: async () => ({
      data: [
        {
          id: 'call-1',
          kind: 'saliente',
          started_at: '2026-12-04T17:00:00Z',
          outcome: 'INTERESTED_FOLLOW_UP',
          summary: 'Le interesa.',
          transcript: null,
          conversation_id: 'conv_anna',
          call_duration_seconds: null,
        },
      ],
      error: null,
    }),
  }),
}));

afterEach(() => {
  document.body.innerHTML = '';
  loadAiCallAudio.mockClear();
});

describe('ProspectAiCalls', () => {
  test("Anna's call is played through the prospect's own file", async () => {
    URL.createObjectURL = vi.fn(() => 'blob:audio');
    URL.revokeObjectURL = vi.fn();
    render(<ProspectAiCalls prospectId="prospect-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Escuchar la llamada/ }));
    await waitFor(() =>
      expect(loadAiCallAudio).toHaveBeenCalledWith({
        prospectId: 'prospect-1',
        conversationId: 'conv_anna',
      })
    );
  });
});
