import type { CallForSummary } from '@attendra/db';
import { describe, expect, it, vi } from 'vitest';

// RPT-batch-11-07-5-3 follow-up: the worker spelled out its own copy of the dropped-call rule. It reads core isDropped,
// so the dashboard's health numbers and the worker's review flag can never disagree on which calls ended on an error.
vi.mock('@attendra/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@attendra/core')>();
  // a close reason core counts as dropped, and only core knows: the worker must follow it
  return { ...core, isDropped: (r: string | null) => r === 'made_up_drop' || core.isDropped(r) };
});

const { requiredReview } = await import('../src/summarise');

const CALL: CallForSummary = {
  callId: '00000000-0000-4000-8000-000000000009', clinicId: 'clinic_demo_maple', channel: 'phone', outcome: 'abandoned', emergency: false, closeReason: 'made_up_drop',
  transcript: [{ speaker: 'agent', text: 'Thanks for calling.' }, { speaker: 'caller', text: 'Hi, I wanted to ask about' }],
  actions: [], tasks: [], patientId: null,
};

describe('the worker reads the one dropped-call rule', () => {
  it('RPT-batch-11-07-5-3: a call core counts as dropped is flagged as ended on an error, from core isDropped', () => {
    expect(requiredReview(CALL)?.reason).toBe('The call ended on an error.');
    expect(requiredReview({ ...CALL, closeReason: 'caller_hangup' })?.reason).not.toBe('The call ended on an error.');
  });
});
