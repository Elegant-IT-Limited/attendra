import { CallAgent, CallState, ScriptedPlanner } from '@attendra/agent';
import { type CallEventInput, DEMO_CLINIC, eventTimeline, zonedInstant } from '@attendra/core';
import { createLogger } from '@attendra/observability';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { CallRunner, type Sideband, type VoiceEngine } from '../src';

// G2: every provider error, refusal and gate decision on a call can be placed: its offset from the call's start and its
// turn. A test call's six string_above_max_length errors had neither, so the turns they hit were unknown.
const log = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });
const NOW = zonedInstant('2026-09-28', '10:00', DEMO_CLINIC.timezone);

describe('G2: errors and refusals on the event log', () => {
  it('G2: a tool refusal is on the call\'s event log with its tool and code', async () => {
    const engine = { name: 'fake', accept: vi.fn(), startBrowserCall: vi.fn(), reject: vi.fn(), attach: vi.fn(), transfer: vi.fn(async () => {}), hangup: vi.fn(async () => {}) } satisfies VoiceEngine;
    const sideband: Sideband = { send: () => {}, onEvent: () => {}, onError: () => {}, onClose: () => {}, close: vi.fn() };
    const backend = { patients: {}, scheduler: {}, tasks: {}, audit: { record: vi.fn(async () => {}) }, messenger: {} };
    const agent = new CallAgent(new CallState(), { clinic: DEMO_CLINIC, callId: 'call_g2', callerNumber: null, now: () => NOW }, backend as never, new ScriptedPlanner([]), log);
    const runner = new CallRunner('live_g2', engine, sideband, agent, { appendSegment: async () => {}, close: async () => {} }, log);
    const traced: CallEventInput[] = [];
    runner.trace = (e) => traced.push(e);
    const out = JSON.parse((await runner.callTool('call_bad', 'find_slots', '{not json'))!) as { ok: boolean; outcome: string };
    expect(out).toMatchObject({ ok: false, outcome: 'invalid_arguments' });
    expect(traced).toContainEqual({ type: 'tool.refused', itemId: 'find_slots:invalid_arguments' });
  });

  it('G2: the timeline gives each error, refusal and gate decision its offset and turn, on either path', () => {
    const row = (seq: number, atMs: number, type: string, extra: Partial<{ itemId: string; responseId: string; errorCode: string; errorType: string }> = {}) =>
      ({ seq, atMs, type, n: 1, lastMs: null, responseId: extra.responseId ?? null, itemId: extra.itemId ?? null, errorCode: extra.errorCode ?? null, errorType: extra.errorType ?? null });
    const realtime = [
      row(0, 200, 'gate.sent.greeting'), row(1, 900, 'gate.cleared_on_error'), row(2, 1500, 'input_audio_buffer.speech_stopped'),
      row(3, 1600, 'error', { errorCode: 'string_above_max_length', errorType: 'invalid_request_error' }), row(4, 1700, 'gate.sent.reply'),
      row(5, 3000, 'input_audio_buffer.speech_stopped'), row(6, 3100, 'gate.held_caller_talking'), row(7, 3200, 'item_too_large', { itemId: 'search_knowledge', responseId: 'bytes.9000:budget.6144' }),
      row(8, 9000, 'runner.nudge.1'),
    ];
    expect(eventTimeline(realtime)).toEqual([
      { offsetMs: 900, turn: 0, type: 'gate.cleared_on_error', code: null },
      { offsetMs: 1600, turn: 1, type: 'error', code: 'invalid_request_error/string_above_max_length' },
      { offsetMs: 3100, turn: 2, type: 'gate.held_caller_talking', code: null },
      { offsetMs: 3200, turn: 2, type: 'item_too_large', code: 'search_knowledge:9000/6144' },
      { offsetMs: 9000, turn: 2, type: 'runner.nudge.1', code: null },
    ]);
    // Vapi's turns are its own caller.stopped events, written at the end with Vapi's times: the order is by time, not seq
    const vapi = [row(0, 5200, 'tool.refused', { itemId: 'book_appointment:visit_changed' }), row(1, 2000, 'vapi.caller.stopped'), row(2, 6000, 'vapi.caller.stopped')];
    expect(eventTimeline(vapi)).toEqual([{ offsetMs: 5200, turn: 1, type: 'tool.refused', code: 'book_appointment:visit_changed' }]);
  });
});
