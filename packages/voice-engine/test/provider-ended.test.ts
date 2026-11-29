import { CallAgent, CallState, ScriptedPlanner } from '@attendra/agent';
import { DEMO_CLINIC, zonedInstant } from '@attendra/core';
import { createLogger } from '@attendra/observability';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { CallRunner, type Sideband, type SidebandEvent, type VoiceEngine } from '../src';

// H3 (N50): a call OpenAI ended itself was recorded as the caller's hang-up (the phone side only says the line is down)
// and paged nobody. A provider error that ends the session, then the line going, is the provider's end: recorded as
// provider_ended, and a P0 page. Made-up data only.
const log = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });
const NOW = zonedInstant('2026-09-28', '20:00', DEMO_CLINIC.timezone);
const delta = (type: 'in' | 'out', id: string, text: string, at: number): SidebandEvent => ({
  type: type === 'in' ? 'session.input_transcript.delta' : 'session.output_transcript.delta', event_id: id, delta: text, start_ms: at, end_ms: at + 400,
});

function call() {
  const engine = { name: 'fake', accept: vi.fn(), startBrowserCall: vi.fn(), reject: vi.fn(), attach: vi.fn(), transfer: vi.fn(async () => {}), hangup: vi.fn(async () => {}) } satisfies VoiceEngine;
  let drop: (code: number) => void = () => {};
  const sideband: Sideband = { send: vi.fn(), onEvent: () => {}, onError: () => {}, onClose: (h) => { drop = h; }, close: vi.fn() };
  const backend = { tasks: { create: vi.fn() }, audit: { record: vi.fn(async () => {}) } };
  const agent = new CallAgent(new CallState(), { clinic: DEMO_CLINIC, callId: 'call_1', callerNumber: null, now: () => NOW }, backend as never, new ScriptedPlanner([]), log);
  const closes: { reason: string }[] = [];
  const alerts: { kind: string; text: string }[] = [];
  const runner = new CallRunner('live_h3', engine, sideband, agent, { appendSegment: async () => {}, close: async (c) => { closes.push(c); } }, log, undefined,
    { alert: (kind, text) => { alerts.push({ kind, text }); }, where: { clinicId: DEMO_CLINIC.id, callId: 'call_1' } });
  return { runner, closes, alerts, drop: (code: number) => drop(code) };
}

describe('H3: a call the provider ends is not a caller hang-up', () => {
  it('H3: OpenAI ends the session (a server error, then the line goes): provider_ended and a P0 page, though the phone side says the line is down', async () => {
    const h = call();
    h.runner.phoneLineEnded = async () => true;
    const done = h.runner.start();
    await h.runner.handle(delta('in', 'i1', 'I want to book a visit for my', 1000));
    await h.runner.handle({ type: 'error', event_id: 'e1', error: { type: 'server_error', code: 'server_error', message: 'The server had an error.' } } as SidebandEvent);
    h.drop(1006);
    await done;
    expect(h.closes).toEqual([expect.objectContaining({ reason: 'provider_ended' })]);
    expect(h.alerts).toEqual([expect.objectContaining({ kind: 'provider_ended_call', text: expect.stringContaining('server_error') })]);
  });

  it('H3: a clean close right after the provider\'s session error is the provider\'s end too', async () => {
    const h = call();
    const done = h.runner.start();
    await h.runner.handle(delta('in', 'i1', 'Hello?', 1000));
    await h.runner.handle({ type: 'error', event_id: 'e1', error: { type: 'invalid_request_error', code: 'session_expired' } } as SidebandEvent);
    await h.runner.handle({ type: 'session.closed', event_id: 'c1', reason: 'call_ended', usage: { seconds: 3600 } } as SidebandEvent);
    h.drop(1000);
    await done;
    expect(h.closes).toEqual([expect.objectContaining({ reason: 'provider_ended' })]);
    expect(h.alerts.map((a) => a.kind)).toEqual(['provider_ended_call']);
  });

  it('H3: a caller who hangs up, and a request error the call goes on after, page nobody', async () => {
    const h = call();
    h.runner.phoneLineEnded = async () => true;
    const done = h.runner.start();
    // an item refused mid-call is no end: the call went on for minutes after it
    await h.runner.handle({ type: 'error', event_id: 'e0', error: { type: 'invalid_request_error', code: 'string_above_max_length' } } as SidebandEvent);
    await h.runner.handle(delta('in', 'i1', 'I want to book a visit for my', 1000));
    h.drop(1006);
    await done;
    expect(h.closes).toEqual([expect.objectContaining({ reason: 'caller_hangup' })]);
    expect(h.alerts).toEqual([]);
  });
});
