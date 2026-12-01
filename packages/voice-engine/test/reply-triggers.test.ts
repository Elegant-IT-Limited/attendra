import { RIVERBEND_CLINIC, zonedInstant } from '@attendra/core';
import { describe, expect, it, vi } from 'vitest';
import { RealtimeEngine, type RealtimeSocket } from '../src';

// H5: who may start or hold a reply, and for how long. The 26 Nov batch left a manual check: a caller who talks for more
// than 15 s without a pause could be answered over, because the caller-talking hold ended 15 s after their speech
// started. Now the hold lasts while they talk, and once they stop a held reply goes within the cap. A start of speech
// with no stop at all (a noise, a lost event) holds a reply 15 s at most, as before (owner, 2026-11-29). Made-up data only.
const NOW = zonedInstant('2026-09-28', '10:00', RIVERBEND_CLINIC.timezone);
const vet = { ...RIVERBEND_CLINIC, voiceFlow: 'tools' as const };
/** The cap after the caller stops: a held reply goes within 6 to 8 s of the end of their speech. */
const CAP_AFTER_STOP_MAX = 8000;

function realtimeSocket() {
  const sent: Record<string, unknown>[] = [];
  const handlers: Record<string, ((x: never) => void)[]> = {};
  const ws: RealtimeSocket = {
    send: (e) => { sent.push(e); },
    on: ((event: string, h: (x: never) => void) => { (handlers[event] ??= []).push(h); }) as RealtimeSocket['on'],
    close: vi.fn(),
    socket: { readyState: 1, on: () => undefined } as RealtimeSocket['socket'],
  };
  return { ws, sent, play: (e: Record<string, unknown>) => handlers.event?.forEach((h) => h(e as never)) };
}
async function engineFor(id: string) {
  const s = realtimeSocket();
  const e = new RealtimeEngine({ realtime: { calls: { accept: vi.fn(async () => {}) } } } as never, 'gpt-realtime-2.1', () => s.ws);
  await e.accept(id, vet, NOW, undefined, { flow: 'tools' });
  const sideband = e.attach(id);
  s.play({ type: 'response.done', event_id: `${id}_g` });
  return { s, sideband };
}
const creates = (s: ReturnType<typeof realtimeSocket>, from = 0) => s.sent.slice(from).filter((x) => x.type === 'response.create');
function firstTurn(s: ReturnType<typeof realtimeSocket>) {
  s.play({ type: 'input_audio_buffer.speech_started', event_id: 'i1_a', item_id: 'i1' });
  vi.advanceTimersByTime(2600);
  s.play({ type: 'input_audio_buffer.speech_stopped', event_id: 'i1_b', item_id: 'i1' });
  s.play({ type: 'input_audio_buffer.committed', event_id: 'i1_c', item_id: 'i1' });
  s.play({ type: 'conversation.item.input_audio_transcription.completed', event_id: 'i1_t', item_id: 'i1', transcript: 'Is Tuesday free?' });
  s.play({ type: 'response.created', event_id: 'c1_rc' });
  s.play({ type: 'response.function_call_arguments.done', event_id: 'c1_f', call_id: 'call_1', name: 'find_slots', arguments: '{}' });
  s.play({ type: 'response.done', event_id: 'c1_rd' });
}

describe('H5: the caller-talking hold, capped after the caller stops', () => {
  it('H5: a caller talking 14 s without a pause is never answered over, and hears the reply within the cap after they stop', async () => {
    vi.useFakeTimers();
    const { s, sideband } = await engineFor('rtc_h5_talker');
    firstTurn(s);
    const start = s.sent.length;
    s.play({ type: 'input_audio_buffer.speech_started', event_id: 'i2_a', item_id: 'i2' });
    // the tool's answer arrives while they talk: held, never said over them
    sideband.send({ type: 'tool.result', event_id: 't1', call_id: 'call_1', output: JSON.stringify({ ok: true, outcome: 'ok', spoken: 'Tuesday at 9 is free.' }) });
    for (let sec = 1; sec <= 14; sec++) {
      vi.advanceTimersByTime(1000);
      expect(creates(s, start), `${sec} s into their speech`).toHaveLength(0);
    }
    s.play({ type: 'input_audio_buffer.speech_stopped', event_id: 'i2_b', item_id: 'i2' });
    s.play({ type: 'input_audio_buffer.committed', event_id: 'i2_c', item_id: 'i2' });
    s.play({ type: 'conversation.item.input_audio_transcription.completed', event_id: 'i2_t', item_id: 'i2', transcript: 'and also, my other dog has been limping since the weekend, and I wanted to ask whether Dr. Bell could see both of them on the same day if possible.' });
    vi.advanceTimersByTime(CAP_AFTER_STOP_MAX);
    expect(creates(s, start)).toHaveLength(1);
    vi.useRealTimers();
  });

  it('H5: speech that stops with no turn after it: the held reply goes within the cap after the stop, not 15 s after the start', async () => {
    vi.useFakeTimers();
    const { s, sideband } = await engineFor('rtc_h5_stop');
    firstTurn(s);
    const start = s.sent.length;
    s.play({ type: 'input_audio_buffer.speech_started', event_id: 'n1', item_id: 'i2' });
    sideband.send({ type: 'tool.result', event_id: 't1', call_id: 'call_1', output: JSON.stringify({ ok: true, outcome: 'ok', spoken: 'Tuesday at 9 is free.' }) });
    vi.advanceTimersByTime(1000);
    s.play({ type: 'input_audio_buffer.speech_stopped', event_id: 'n2', item_id: 'i2' });
    // no commit, no transcript: nothing else will start the reply
    vi.advanceTimersByTime(CAP_AFTER_STOP_MAX);
    expect(creates(s, start)).toHaveLength(1);
    vi.useRealTimers();
  });

  it('H5: a start of speech with no stop ever (a noise, a lost event): the held reply still goes within 15 s (REVIEW-H5a)', async () => {
    vi.useFakeTimers();
    const { s, sideband } = await engineFor('rtc_h5_lost');
    firstTurn(s);
    const start = s.sent.length;
    s.play({ type: 'input_audio_buffer.speech_started', event_id: 'l1', item_id: 'i2' });
    sideband.send({ type: 'tool.result', event_id: 't1', call_id: 'call_1', output: JSON.stringify({ ok: true, outcome: 'ok', spoken: 'Tuesday at 9 is free.' }) });
    let at = -1;
    for (let sec = 1; sec <= 40; sec++) { vi.advanceTimersByTime(1000); if (at < 0 && creates(s, start).length) at = sec; }
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThanOrEqual(15);
    vi.useRealTimers();
  });

  it('H5: the caller stops, then starts again 3 s later and talks on: never answered over while talking (REVIEW-H5b)', async () => {
    vi.useFakeTimers();
    const { s, sideband } = await engineFor('rtc_h5_again');
    firstTurn(s);
    const start = s.sent.length;
    s.play({ type: 'input_audio_buffer.speech_started', event_id: 'a1', item_id: 'i2' });
    sideband.send({ type: 'tool.result', event_id: 't1', call_id: 'call_1', output: JSON.stringify({ ok: true, outcome: 'ok', spoken: 'Tuesday at 9 is free.' }) });
    vi.advanceTimersByTime(2000);
    s.play({ type: 'input_audio_buffer.speech_stopped', event_id: 'a2', item_id: 'i2' });
    vi.advanceTimersByTime(3000);
    s.play({ type: 'input_audio_buffer.speech_started', event_id: 'a3', item_id: 'i3' });
    for (let sec = 1; sec <= 12; sec++) { vi.advanceTimersByTime(1000); expect(creates(s, start), `${sec} s into the second stretch`).toHaveLength(0); }
    vi.useRealTimers();
  });
});
