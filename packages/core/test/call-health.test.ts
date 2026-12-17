import { describe, expect, it } from 'vitest';
import { type DigestCall, dailyDigest, EMPTY_CALL_MIN_MS, recordedOutcome } from '../src';

const call = (o: Partial<DigestCall> = {}): DigestCall => ({
  clinicId: 'clinic_a', channel: 'phone', outcome: 'booked', closeReason: 'remote_hangup', firstAudioMs: 800, stalls: 0, answerTimeouts: 0, ended: true, ...o,
});

describe('the outcome a call is recorded with', () => {
  it('is no_audio when the caller never heard the assistant and nothing else happened', () => {
    expect(recordedOutcome('abandoned', { firstAudioMs: null })).toBe('no_audio');
    expect(recordedOutcome('abandoned', { firstAudioMs: 900 })).toBe('abandoned');
    // anything that did happen stays what it was
    expect(recordedOutcome('transferred', { firstAudioMs: null })).toBe('transferred');
    expect(recordedOutcome('booked', { firstAudioMs: null })).toBe('booked');
  });

  it('alerts on an empty line only after a greeting could have reached the caller', () => {
    expect(EMPTY_CALL_MIN_MS).toBe(4000);
  });
});

describe('the daily digest', () => {
  it('says a day with no calls in one line', () => {
    expect(dailyDigest([])).toBe('Daily digest, last 24 h: 0 calls (0 phone, 0 browser test), 0 still open. Nothing to report.');
  });

  it('says a clean day is clean, with the first-audio median and p90', () => {
    const text = dailyDigest([call({ firstAudioMs: 600 }), call({ firstAudioMs: 900, channel: 'web' }), call({ firstAudioMs: 1500, ended: false })]);
    expect(text).toContain('3 calls (2 phone, 1 browser test), 1 still open.');
    expect(text).toContain('First audio: median 0.6 s, p90 0.9 s (2 calls measured).');
    expect(text).toContain('No empty lines, stalls, timeouts or drops.');
  });

  it('FND-1216-9: counts the calls saved without their readable number, by clinic, and says nothing when every call has one', () => {
    const text = dailyDigest([call({ numbered: true }), call({ numbered: false }), call({ numbered: false, clinicId: 'clinic_b' })], 24, new Map([['clinic_a', 'Maple Street Vet']]));
    expect(text).toContain('Calls saved without a number (C-…): 2 (Maple Street Vet: 1, clinic_b: 1).');
    expect(dailyDigest([call({ numbered: true }), call()])).not.toContain('without a number');
  });

  it('counts each kind of trouble with the clinics it happened at, most first, and names no caller', () => {
    // clinic_a has a name, clinic_b has none: its id stands in
    const text = dailyDigest([
      call({ outcome: 'no_audio', firstAudioMs: null }),
      call({ clinicId: 'clinic_b', outcome: 'no_audio', firstAudioMs: null }),
      call({ clinicId: 'clinic_b', outcome: 'no_audio', firstAudioMs: null }),
      call({ stalls: 2 }), call({ clinicId: 'clinic_b', stalls: 1 }),
      call({ answerTimeouts: 1 }),
      call({ closeReason: 'socket closed 1006 before session.closed' }), call({ closeReason: 'connection_lost' }),
    ], 24, new Map([['clinic_a', 'Maple Grove Vet']]));
    expect(text).toContain('No audio (the caller heard nothing): 3 (clinic_b: 2, Maple Grove Vet: 1).');
    expect(text).toContain('Stalls (5 s of silence after the caller spoke): 3 in 2 calls (Maple Grove Vet: 1, clinic_b: 1).');
    expect(text).toContain('Answers past the 60 s limit: 1 in 1 call (Maple Grove Vet: 1).');
    expect(text).toContain('Dropped before the end: 2 (Maple Grove Vet: 2).');
    expect(text).not.toContain('No empty lines');
    expect(text).not.toMatch(/\+?\d{7,}/);
  });

  it('leaves calls still on the line out of the trouble counts', () => {
    const text = dailyDigest([call({ ended: false, outcome: null, firstAudioMs: null, stalls: 1 })]);
    expect(text).toContain('No audio (the caller heard nothing): 0.');
    expect(text).toContain('Stalls (5 s of silence after the caller spoke): 0 in 0 calls.');
  });
});

describe('G3: the daily digest reads the event log (call_events)', () => {
  // a caller turn answered in `reply` ms, at `at` ms into the call, as the realtime path logs it
  const turn = (at: number, reply: number) => [
    { type: 'input_audio_buffer.speech_started', atMs: at - 1500 },
    { type: 'input_audio_buffer.speech_stopped', atMs: at },
    { type: 'output_audio_buffer.started', atMs: at + reply },
  ];
  const realtime = (o: Partial<DigestCall> = {}) => call({ path: 'gpt-realtime/tools', refusals: [], agentLines: ['Your visit is booked.'], maxGapMs: 1200, ...o });

  it('G3: shows reply p50 and p90 for each call path, from the log', () => {
    const text = dailyDigest([
      realtime({ events: [...turn(5000, 800), ...turn(12_000, 1000), ...turn(20_000, 3000)] }),
      call({ path: 'vapi/tools', refusals: [], agentLines: [], maxGapMs: 900, events: [{ type: 'vapi.caller.stopped', atMs: 4000 }, { type: 'vapi.assistant.started', atMs: 5400 }] }),
    ]);
    expect(text).toContain('Per call path, from the event log:');
    expect(text).toContain('gpt-realtime/tools: 1 call, 1 with an event log.');
    expect(text).toContain('Reply: p50 1.0 s, p90 3.0 s (3 turns in 1 call).');
    expect(text).toContain('vapi/tools: 1 call, 1 with an event log.');
    expect(text).toContain('Reply: p50 1.4 s, p90 1.4 s (1 turn in 1 call).');
  });

  it('G3: counts provider errors by code, replies held while the caller talked and answers too large', () => {
    const text = dailyDigest([realtime({
      events: [
        ...turn(5000, 900),
        { type: 'error', atMs: 6000, errorCode: 'string_above_max_length', errorType: 'invalid_request_error' },
        { type: 'error', atMs: 7000, errorCode: 'string_above_max_length', errorType: 'invalid_request_error' },
        { type: 'error', atMs: 8000, errorCode: null, errorType: 'server_error' },
        { type: 'gate.held_caller_talking', atMs: 8100 }, { type: 'gate.held_caller_talking', atMs: 8200 }, { type: 'gate.released_no_words', atMs: 8300 },
        { type: 'item_too_large', atMs: 9000 },
      ],
    })]);
    expect(text).toContain('Provider errors: 3 (string_above_max_length: 2, server_error: 1).');
    expect(text).toContain('Replies held while the caller talked (held_caller_talking): 2.');
    expect(text).toContain('Answers too large for the model (item_too_large): 1.');
  });

  it('G3: counts stalls, long waits with turns held open past the words, refusal loops and internal talk', () => {
    const text = dailyDigest([
      // a turn nobody answered for 7 s: a stall in the log; the call row's longest wait counts a turn held open past its words
      realtime({ events: [...turn(5000, 7000), ...turn(20_000, 900)], maxGapMs: 11_000, agentLines: ['It is still running in the background.', 'Booked.'],
        refusals: [{ tool: 'book_appointment', code: 'slot_taken' }, { tool: 'book_appointment', code: 'slot_taken' }, { tool: 'book_appointment', code: 'slot_taken' }] }),
      realtime({ events: turn(5000, 600), maxGapMs: 2000 }),
    ]);
    expect(text).toContain('Stalls (no reply within 5 s): 1 (2 calls).');
    expect(text).toContain('Waits over 5 s, counting turns held open past the words: 1 call, longest 11.0 s.');
    expect(text).toContain('Refusal loops (one tool refusing 3 times or more): 1 call (book_appointment/slot_taken in 1).');
    expect(text).toContain('Internal talk: 1 line (2 calls).');
  });

  it('G3: a metric with no data says "not measured", never 0', () => {
    // a call with no event log, no transcript left and no wait recorded, on a path without the turn gate
    const text = dailyDigest([call({ path: 'vapi/tools', events: [], refusals: [], agentLines: null, maxGapMs: null, stalls: null })]);
    const path = text.slice(text.indexOf('vapi/tools:'));
    expect(path).toContain('vapi/tools: 1 call, 0 with an event log.');
    for (const metric of ['Reply', 'Stalls (no reply within 5 s)', 'Waits over 5 s, counting turns held open past the words', 'Internal talk', 'Provider errors', 'Replies held while the caller talked (held_caller_talking)', 'Answers too large for the model (item_too_large)']) {
      // every regex special character escaped, the backslash too (CodeQL js/incomplete-sanitization)
      expect(path).toMatch(new RegExp(`${metric.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: not measured`));
    }
    expect(path).not.toMatch(/: 0\b/);
    // with a log but no item_too_large row yet (the event is new in this batch), it still is not a 0
    const logged = dailyDigest([realtime({ events: [...turn(5000, 800), { type: 'gate.queued', atMs: 5100 }] })]);
    expect(logged).toMatch(/Answers too large for the model \(item_too_large\): not measured/);
    expect(logged).toContain('Provider errors: none (1 call with a log).');
    expect(logged).toContain('Replies held while the caller talked (held_caller_talking): none (1 call with a log).');
  });

  it('G3: a quiet day still has no event section, and no caller detail ever reaches it', () => {
    expect(dailyDigest([])).not.toContain('event log');
    const text = dailyDigest([realtime({ events: turn(5000, 800), agentLines: ['Bella is booked with Dr. Rivera at (555) 555-0123.'] })]);
    expect(text).not.toContain('Bella');
    expect(text).not.toMatch(/555-0123/);
  });
});
