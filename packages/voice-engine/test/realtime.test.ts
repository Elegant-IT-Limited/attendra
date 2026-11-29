import { DEMO_CLINIC, zonedInstant } from '@attendra/core';
import { describe, expect, it, vi } from 'vitest';
import { ASK_BACKEND, inAnotherScript, NOT_UNDERSTOOD, RealtimeEngine, type RealtimeSocket, type SidebandEvent } from '../src';
import { HOLD_AGAIN_LINE, HOLD_LINE } from '../src/realtime';

const NOW = zonedInstant('2026-09-28', '10:00', DEMO_CLINIC.timezone);

/** A Realtime call socket that records what it is sent and plays back events. */
function socket(readyState = 1) {
  const sent: Record<string, unknown>[] = [];
  const handlers: Record<string, ((x: never) => void)[]> = {};
  let onClose: ((code: number) => void) | null = null;
  let onOpen: (() => void) | null = null;
  const inner = { readyState, on: (e: 'close' | 'open', h: (code: number) => void) => { if (e === 'close') onClose = h; else onOpen = h as () => void; } };
  const ws: RealtimeSocket = {
    send: (e) => { if (inner.readyState !== 1) throw new Error('WebSocket is not open'); sent.push(e); },
    on: ((event: string, h: (x: never) => void) => { (handlers[event] ??= []).push(h); }) as RealtimeSocket['on'],
    close: vi.fn(),
    socket: inner as RealtimeSocket['socket'],
  };
  return {
    ws, sent, play: (e: Record<string, unknown>) => handlers.event?.forEach((h) => h(e as never)), closeWith: (code: number) => onClose?.(code),
    open: () => { inner.readyState = 1; onOpen?.(); },
  };
}

function engine(readyState = 1) {
  const calls = { accept: vi.fn(async () => {}), hangup: vi.fn(async () => {}), refer: vi.fn(async () => {}), reject: vi.fn(async () => {}),
    create: vi.fn(async () => new Response('v=0 answer', { headers: { location: '/v1/realtime/calls/rtc_web_1' } })) };
  const s = socket(readyState);
  const e = new RealtimeEngine({ realtime: { calls } } as never, 'gpt-realtime-2.1', () => s.ws);
  return { e, calls, s };
}

describe('the Realtime engine', () => {
  it('answers with the clinic\'s prompt, its voice, transcripts on, and one tool: the backend', async () => {
    const { e, calls } = engine();
    await e.accept('rtc_1', { ...DEMO_CLINIC, voice: 'cedar' }, NOW);
    const session = (calls.accept.mock.calls[0] as unknown[])[1] as Record<string, unknown> & { audio: { output: { voice: string } }; tools: unknown[]; instructions: string };
    expect(session).toMatchObject({ type: 'realtime', model: 'gpt-realtime-2.1', tool_choice: 'auto' });
    expect(session.audio.output.voice).toBe('cedar');
    expect(session.tools).toEqual([ASK_BACKEND]);
    expect(session.instructions).toContain(DEMO_CLINIC.greeting);
    expect(session.instructions).toContain('call ask_backend');
    expect(session.instructions).toContain('never mention a backend or a system, never say you are asking or checking with anyone');
    // a voice only GPT-Live has falls back to one both have
    await e.accept('rtc_2', { ...DEMO_CLINIC, voice: 'not-a-realtime-voice' }, NOW);
    expect(((calls.accept.mock.calls[1] as unknown[])[1] as { audio: { output: { voice: string } } }).audio.output.voice).toBe('marin');
  });

  it('writes the caller\'s words down in the clinic\'s languages only (note 45, A2: an English caller transcribed as five other languages)', async () => {
    const { e, calls } = engine();
    const transcriptionOf = (i: number) => ((calls.accept.mock.calls[i] as unknown[])[1] as { audio: { input: { transcription: Record<string, unknown> } } }).audio.input.transcription;
    await e.accept('rtc_en', { ...DEMO_CLINIC, languages: ['en'], primaryLanguage: 'en' }, NOW, undefined, { flow: 'tools' });
    expect(transcriptionOf(0)).toEqual({ model: 'gpt-4o-transcribe', language: 'en' });
    await e.accept('rtc_es', { ...DEMO_CLINIC, languages: ['es'], primaryLanguage: 'es' }, NOW);
    expect(transcriptionOf(1)).toEqual({ model: 'gpt-4o-transcribe', language: 'es' });
    // two languages: the transcriber takes one code, so both are named in its prompt and no other is
    await e.accept('rtc_both', { ...DEMO_CLINIC, languages: ['en', 'es'], primaryLanguage: 'en' }, NOW);
    const both = transcriptionOf(2);
    expect(both.language).toBeUndefined();
    expect(both.prompt).toBe('A phone call to a clinic. The caller speaks English or Spanish, nothing else.');
  });

  it('passes on a caller\'s line in another script as not understood, on phone and browser calls alike, and says when the caller stopped', async () => {
    const { e, s } = engine();
    // a browser test call at an English-only clinic (2026-11-10: Korean and Japanese lines with the language set to English)
    await e.startBrowserCall({ ...DEMO_CLINIC, languages: ['en'], primaryLanguage: 'en' }, 'v=0 offer', NOW, { flow: 'tools' });
    const sideband = e.attach('rtc_web_1');
    const seen: SidebandEvent[] = [];
    sideband.onEvent((ev) => seen.push(ev));
    s.play({ type: 'input_audio_buffer.speech_stopped', event_id: 'a', item_id: 'item_1' });
    s.play({ type: 'conversation.item.input_audio_transcription.completed', event_id: 'b', item_id: 'item_1', transcript: '네, 감사합니다. ありがとう' });
    s.play({ type: 'conversation.item.input_audio_transcription.completed', event_id: 'c', item_id: 'item_2', transcript: 'Yes, Biscuit. Gracias.' });
    expect(seen.map((x) => x.type)).toEqual(['session.input_speech.stopped', 'session.input_transcript.delta', 'session.input_transcript.delta']);
    expect(seen.filter((x) => x.type === 'session.input_transcript.delta').map((x) => (x as { delta: string }).delta)).toEqual([NOT_UNDERSTOOD, 'Yes, Biscuit. Gracias.']);
    expect(inAnotherScript('Jürgen, sí, ñandú')).toBe(false);
    expect(inAnotherScript('Γεια σας, καλημέρα')).toBe(true);
    expect(inAnotherScript('Здравствуйте')).toBe(true);
    expect(inAnotherScript('123 456')).toBe(false);
  });

  it('turns transcripts and the hand-off into the events the call runner reads, and a clean close into the end of the call', () => {
    const { e, s } = engine();
    const sideband = e.attach('rtc_1');
    const seen: SidebandEvent[] = [];
    sideband.onEvent((ev) => seen.push(ev));
    const closed = vi.fn();
    sideband.onClose(closed);
    s.play({ type: 'conversation.item.input_audio_transcription.completed', event_id: 'a', item_id: 'item_1', transcript: 'I need a visit' });
    s.play({ type: 'response.output_audio_transcript.delta', event_id: 'b', delta: 'Sure, one moment.' });
    s.play({ type: 'response.function_call_arguments.done', event_id: 'c', name: 'ask_backend', call_id: 'fc_1', arguments: '{"request":"book"}' });
    s.play({ type: 'response.function_call_arguments.done', event_id: 'd', name: 'something_else', call_id: 'fc_2' });
    s.closeWith(1000);
    expect(seen.map((x) => x.type)).toEqual(['session.input_transcript.delta', 'session.output_transcript.delta', 'session.delegation.created', 'session.closed']);
    expect(seen[2]).toMatchObject({ delegation: { id: 'fc_1', target: 'client' } });
    expect(closed).toHaveBeenCalledWith(1000);
  });

  it('holds the reply and its hand-off until the caller\'s words before it are transcribed, or 3 seconds at most', () => {
    vi.useFakeTimers();
    const { e, s } = engine();
    const sideband = e.attach('rtc_1');
    const seen: SidebandEvent[] = [];
    sideband.onEvent((ev) => seen.push(ev));
    s.play({ type: 'input_audio_buffer.committed', event_id: 'a', item_id: 'item_1' });
    s.play({ type: 'response.output_audio_transcript.delta', event_id: 'b', delta: 'Got it, ' });
    s.play({ type: 'response.function_call_arguments.done', event_id: 'c', name: 'ask_backend', call_id: 'fc_1' });
    expect(seen).toEqual([]);
    s.play({ type: 'conversation.item.input_audio_transcription.completed', event_id: 'd', item_id: 'item_1', transcript: 'Her birthday is the fifth of January.' });
    expect(seen.map((x) => x.type)).toEqual(['session.input_transcript.delta', 'session.output_transcript.delta', 'session.delegation.created']);
    expect(seen[0]).toMatchObject({ delta: 'Her birthday is the fifth of January.' });

    // a transcription that never comes holds nothing for long
    s.play({ type: 'input_audio_buffer.committed', event_id: 'e', item_id: 'item_2' });
    s.play({ type: 'response.output_audio_transcript.delta', event_id: 'f', delta: 'Sorry?' });
    s.play({ type: 'response.output_audio_transcript.done', event_id: 'f2' });
    expect(seen).toHaveLength(3);
    vi.advanceTimersByTime(3000);
    expect(seen.at(-1)).toMatchObject({ type: 'session.output_transcript.delta', delta: 'Sorry?' });
    vi.useRealTimers();
  });

  it('a dropped socket is not the end of the call: the runner sees the drop itself', () => {
    const { e, s } = engine();
    const sideband = e.attach('rtc_1');
    const seen: SidebandEvent[] = [];
    sideband.onEvent((ev) => seen.push(ev));
    sideband.onClose(() => {});
    s.closeWith(1006);
    expect(seen).toEqual([]);
  });

  it('greets first, answers a hand-off with the tool\'s result, and acts on new instructions at once, one response at a time', () => {
    const { e, s } = engine();
    void e.accept('rtc_1', DEMO_CLINIC, NOW);
    const sideband = e.attach('rtc_1');
    // the assistant speaks first: the greeting
    expect(s.sent).toEqual([{ type: 'response.create' }]);
    s.play({ type: 'response.done', event_id: 'g' });
    sideband.send({ type: 'session.thinking.append', event_id: 'x1', delegation_id: 'fc_1', content: 'Working on it.' });
    expect(s.sent).toHaveLength(1); // a progress note is not said
    sideband.send({ type: 'session.thinking.append', event_id: 'x2', delegation_id: 'fc_1', content: 'Still working on it. Tell the caller in a few words that you are still checking.' });
    expect(s.sent[1]).toMatchObject({ type: 'response.create', response: { tool_choice: 'none', instructions: HOLD_LINE } });
    s.play({ type: 'response.done', event_id: 'rh' });
    // the wait goes on: a thank-you, never "One moment." again (note 52 B4)
    sideband.send({ type: 'session.thinking.append', event_id: 'x2b', delegation_id: 'fc_1', content: 'Still working on it. Thank the caller for waiting, in a few words, and say it will be just a moment. Do not say again that you are still checking or still working on it.' });
    expect(s.sent[2]).toMatchObject({ type: 'response.create', response: { tool_choice: 'none', instructions: HOLD_AGAIN_LINE } });
    s.sent.splice(2, 1);
    s.play({ type: 'response.done', event_id: 'r1' });
    sideband.send({ type: 'session.commentary.append', event_id: 'x3', delegation_id: 'fc_1', content: 'Tuesday at 9 is free.' });
    expect(s.sent.slice(2)).toEqual([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'fc_1', output: 'Tuesday at 9 is free.' } },
      { type: 'response.create' },
    ]);
    // the answer is still being spoken: the script cuts it off, and is said once it has stopped
    sideband.send({ type: 'session.instructions.append', event_id: 'x4', delegation_id: null, content: 'Say exactly: "Please hang up and call 911."' });
    expect(s.sent.slice(4).map((x) => x.type)).toEqual(['conversation.item.create', 'response.cancel']);
    expect(JSON.stringify(s.sent[4])).toContain('Please hang up and call 911.');
    expect(s.sent.some((x) => x.type === 'session.update')).toBe(false); // a one-off note never becomes a standing rule
    s.play({ type: 'response.done', event_id: 'r2' });
    expect(s.sent.at(-1)).toEqual({ type: 'response.create' });
  });

  it('FND-1108-5: a reply cut for a claim stops its words and its audio at once, then the correction is said', async () => {
    const { e, s } = engine();
    await e.accept('rtc_cut', DEMO_CLINIC, NOW);
    const sideband = e.attach('rtc_cut');
    s.play({ type: 'response.created', event_id: 'g' });
    s.play({ type: 'output_audio_buffer.started', event_id: 'a1' });
    s.sent.length = 0;
    sideband.send({ type: 'reply.cut', event_id: 'cut_1' } as never);
    expect(s.sent.map((x) => x.type)).toEqual(['response.cancel', 'output_audio_buffer.clear']);
    // nothing playing: only the response, if any, is cancelled; the line's audio is not cleared twice
    s.play({ type: 'output_audio_buffer.cleared', event_id: 'a2' });
    s.sent.length = 0;
    sideband.send({ type: 'reply.cut', event_id: 'cut_2' } as never);
    expect(s.sent.map((x) => x.type)).not.toContain('output_audio_buffer.clear');
  });

  it('greets with a first reply of its own short instructions (the greeting, no tools), and marks the first audio', async () => {
    const { e, s } = engine();
    await e.accept('rtc_g', DEMO_CLINIC, NOW);
    const events: SidebandEvent[] = [];
    const sideband = e.attach('rtc_g');
    sideband.onEvent((x) => events.push(x));
    // not the whole session prompt: only what to say first, so the model starts speaking at once (path A, batch 1b)
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ type: 'response.create', response: { tool_choice: 'none' } });
    const instructions = (s.sent[0] as { response: { instructions: string } }).response.instructions;
    expect(instructions).toContain(DEMO_CLINIC.greeting.slice(0, 30));
    expect(instructions.length).toBeLessThan(1200);
    // a VIP's opening instead of the greeting, when the call has one
    const vip = engine();
    await vip.e.accept('rtc_v', DEMO_CLINIC, NOW, 'Say exactly: "Hello, putting you through to the team."');
    vip.e.attach('rtc_v');
    expect(JSON.stringify(vip.s.sent[0])).toContain('putting you through');
    // the line starts playing the assistant's audio: the runner's first audio
    s.play({ type: 'output_audio_buffer.started', event_id: 'ob1' });
    expect(events.map((x) => x.type)).toContain('session.output_audio.delta');
  });

  it('reports each reply\'s audio and text tokens, and the transcription\'s, for the call\'s cost', () => {
    const { e, s } = engine();
    const events: SidebandEvent[] = [];
    e.attach('rtc_u').onEvent((x) => events.push(x));
    s.play({ type: 'response.done', event_id: 'r1', response: { usage: { input_token_details: { audio_tokens: 900, text_tokens: 4000, cached_tokens_details: { audio_tokens: 100, text_tokens: 3500 } }, output_token_details: { audio_tokens: 300, text_tokens: 60 } } } });
    s.play({ type: 'conversation.item.input_audio_transcription.completed', event_id: 't1', item_id: 'i1', transcript: 'hi', usage: { type: 'tokens', input_tokens: 40, output_tokens: 5 } });
    // the caller's words are never dropped as a repeat of the usage event's id (a live run lost every caller line to it)
    expect(events.find((x) => x.type === 'session.input_transcript.delta')).toMatchObject({ event_id: 't1', delta: 'hi' });
    expect(new Set(events.map((x) => x.event_id)).size).toBe(events.length);
    expect(events.filter((x) => x.type === 'session.model_usage')).toEqual([
      { type: 'session.model_usage', event_id: 'r1_usage_gpt-realtime-2.1:audio', model: 'gpt-realtime-2.1:audio', input: 900, cached: 100, output: 300 },
      { type: 'session.model_usage', event_id: 'r1_usage_gpt-realtime-2.1:text', model: 'gpt-realtime-2.1:text', input: 4000, cached: 3500, output: 60 },
      { type: 'session.model_usage', event_id: 't1_usage', model: 'gpt-4o-transcribe', input: 40, cached: 0, output: 5 },
    ]);
  });

  it('keeps what is sent before the socket opens, then greets with it as context', () => {
    const { e, s } = engine(0);
    const sideband = e.attach('rtc_1');
    sideband.send({ type: 'session.instructions.append', event_id: 'v', delegation_id: null, content: 'This caller is on the VIP list.' });
    expect(s.sent).toEqual([]);
    s.open();
    expect(s.sent.map((x) => x.type)).toEqual(['conversation.item.create', 'response.create']);
    expect(JSON.stringify(s.sent[0])).toContain('VIP list');
  });

  it('passes the assistant\'s words on a word at a time, never split inside a word', () => {
    const { e, s } = engine();
    const sideband = e.attach('rtc_1');
    const seen: string[] = [];
    sideband.onEvent((ev) => { if (ev.type === 'session.output_transcript.delta') seen.push((ev as { delta: string }).delta); });
    for (const d of ['Thanks for calling River', 'bend. I', "'m Jun", 'iper, how can I help Bisc', 'uit today?']) s.play({ type: 'response.output_audio_transcript.delta', event_id: d, delta: d });
    s.play({ type: 'response.output_audio_transcript.done', event_id: 'done' });
    expect(seen.join('')).toBe("Thanks for calling Riverbend. I'm Juniper, how can I help Biscuit today?");
    expect(seen.every((x, i) => i === seen.length - 1 || x.endsWith(' '))).toBe(true);
  });

  it('starts a test call from the browser\'s offer and ends calls through the API', async () => {
    const { e, calls } = engine();
    const started = await e.startBrowserCall(DEMO_CLINIC, 'v=0 offer', NOW);
    expect(started).toEqual({ sessionId: 'rtc_web_1', sdpAnswer: 'v=0 answer' });
    await expect(e.transfer('rtc_web_1', 'tel:+13035550199')).rejects.toThrow('cannot be transferred');
    await e.hangup('rtc_web_1');
    expect(calls.hangup).toHaveBeenCalledWith('rtc_web_1');
    await e.transfer('rtc_phone', 'tel:+13035550199');
    expect(calls.refer).toHaveBeenCalledWith('rtc_phone', { target_uri: 'tel:+13035550199' });
  });
});

describe('the Realtime engine\'s timeline (batch 1a)', () => {
  it('times a caller\'s line by when they spoke, not by when its transcript arrived', () => {
    vi.useFakeTimers();
    const { e, s } = engine();
    const sideband = e.attach('rtc_1');
    const seen: SidebandEvent[] = [];
    sideband.onEvent((ev) => seen.push(ev));
    s.play({ type: 'input_audio_buffer.speech_started', event_id: 'a', item_id: 'item_1' });
    vi.advanceTimersByTime(1500);
    s.play({ type: 'input_audio_buffer.speech_stopped', event_id: 'b', item_id: 'item_1' });
    vi.advanceTimersByTime(2000);
    s.play({ type: 'conversation.item.input_audio_transcription.completed', event_id: 'c', item_id: 'item_1', transcript: 'Is Friday free?' });
    const line = seen.find((x) => x.type === 'session.input_transcript.delta') as { start_ms: number; end_ms: number };
    expect(line.end_ms - line.start_ms).toBe(1500);
    vi.useRealTimers();
  });
});
