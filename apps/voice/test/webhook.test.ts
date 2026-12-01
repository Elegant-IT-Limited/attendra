import { type Planner, ScriptedPlanner } from '@attendra/agent';
import { DEMO_CLINIC, RIVERBEND_CLINIC } from '@attendra/core';
import { createLogger } from '@attendra/observability';
import { Writable } from 'node:stream';
import twilio from 'twilio';
import { describe, expect, it, vi } from 'vitest';
import { EngineRouter, type Sideband, type SidebandEvent } from '@attendra/voice-engine';
import { buildServer, type IncomingCall, type VoiceDeps, WEB_CLOSE_GRACE_MS } from '../src/server';

const log = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });

function deps(over: Partial<VoiceDeps> = {}) {
  const seen = new Set<string>();
  const engine = {
    name: 'fake', accept: vi.fn(async () => {}), startBrowserCall: vi.fn(async () => ({ sessionId: 'live_web', sdpAnswer: 'v=0 answer' })), reject: vi.fn(async () => {}), transfer: vi.fn(async () => {}), hangup: vi.fn(async () => {}), release: vi.fn(),
    attach: vi.fn((): Sideband => ({ send: vi.fn(), onEvent: vi.fn(), onError: vi.fn(), onClose: (h) => void setTimeout(() => h(1000), 0), close: vi.fn() })),
  } satisfies VoiceDeps['engine'];
  const d: VoiceDeps = {
    verifyWebhook: async (raw) => { const e = JSON.parse(raw) as IncomingCall & { sig?: string }; if (e.sig !== 'ok') throw new Error('bad'); return e; },
    claimDelivery: async (id) => (seen.has(id) ? false : (seen.add(id), true)),
    // these fakes have no scheduler or directory: the planner path, set explicitly since a clinic with no flow is on tools (H5)
    clinicForNumber: async (n) => (n === '+13035550100' ? { ...DEMO_CLINIC, voiceFlow: 'planner' as const } : null),
    clinicById: async (id) => (id === DEMO_CLINIC.id ? { ...DEMO_CLINIC, voiceFlow: 'planner' as const } : null),
    openCall: vi.fn(async () => 'call_1'),
    recorderFor: () => ({ appendSegment: async () => {}, close: async () => {} }),
    actionsFor: () => ({ record: async () => {} }),
    engine, backend: {} as never, planner: new ScriptedPlanner([]), log,
    ...over,
  };
  return { d, engine };
}

const incoming = (id: string, to: string, sig = 'ok') => JSON.stringify({
  sig, id, type: 'live.transport.incoming',
  data: { type: 'sip', session_id: 'live_abc', sip_headers: [{ name: 'To', value: `<sip:${to}@sip.api.openai.com>` }, { name: 'From', value: '<sip:+13035550147@x>' }] },
});
const post = (app: ReturnType<typeof buildServer>, body: string) =>
  app.inject({ method: 'POST', url: '/webhooks/openai', headers: { 'content-type': 'application/json' }, payload: body });

describe('the OpenAI webhook', () => {
  it('refuses a delivery whose signature does not verify', async () => {
    const { d, engine } = deps();
    const res = await post(buildServer(d), incoming('wh_1', '+13035550100', 'forged'));
    expect(res.statusCode).toBe(400);
    expect(engine.accept).not.toHaveBeenCalled();
  });

  it('accepts a call to a known clinic number and attaches the sideband', async () => {
    const { d, engine } = deps();
    const app = buildServer(d);
    expect((await post(app, incoming('wh_2', '+13035550100'))).statusCode).toBe(200);
    await app.close();
    expect(engine.accept).toHaveBeenCalledWith('live_abc', expect.objectContaining({ id: DEMO_CLINIC.id }), expect.any(Date), undefined, { callerNumber: expect.toBeOneOf([null, expect.any(String)]), flow: 'planner' });
    expect(engine.attach).toHaveBeenCalledWith('live_abc');
  });

  it('keeps the call\'s event log: the sideband\'s events go to it, and it is written out when the call ends (foundation A)', async () => {
    const added: unknown[] = [];
    const logs: { clinicId: string; callId: string; path: string }[] = [];
    let closed = 0;
    const { d, engine } = deps({ callEventsFor: (clinicId, callId, path) => { logs.push({ clinicId, callId, path }); return { add: (e) => { added.push(e); }, close: async () => { closed++; return { written: added.length, dropped: 0 }; } }; } });
    engine.attach.mockReturnValue({ send: vi.fn(), onEvent: vi.fn(), onError: vi.fn(), onClose: (h) => void setTimeout(() => h(1000), 0), close: vi.fn(),
      onTrace: (h) => { h({ type: 'input_audio_buffer.speech_stopped', itemId: 'item_1' }); h({ type: 'gate.sent.reply' }); } });
    const app = buildServer(d);
    await post(app, incoming('wh_events', '+13035550100'));
    await vi.waitFor(() => expect(closed).toBe(1));
    await app.close();
    expect(logs).toEqual([{ clinicId: DEMO_CLINIC.id, callId: 'call_1', path: 'fake/planner' }]);
    expect(added).toEqual([{ type: 'input_audio_buffer.speech_stopped', itemId: 'item_1' }, { type: 'gate.sent.reply' }]);
  });

  it('handles a retried delivery once', async () => {
    const { d, engine } = deps();
    const app = buildServer(d);
    await post(app, incoming('wh_3', '+13035550100'));
    const again = await post(app, incoming('wh_3', '+13035550100'));
    await app.close();
    expect(again.json()).toEqual({ duplicate: true });
    expect(engine.accept).toHaveBeenCalledTimes(1);
  });

  it('treats the deprecated event for the same session as a duplicate, not a second accept', async () => {
    const { d, engine } = deps();
    const app = buildServer(d);
    await post(app, incoming('wh_5', '+13035550100'));
    await post(app, incoming('wh_6', '+13035550100').replace('live.transport.incoming', 'live.call.incoming'));
    await app.close();
    expect(engine.accept).toHaveBeenCalledTimes(1);
  });

  it('rejects with 503 instead of leaving dead air when setup fails before accepting', async () => {
    const { d, engine } = deps({ clinicForNumber: async () => ({ id: 'broken' }) }); // fails ClinicConfig validation
    const app = buildServer(d);
    await post(app, incoming('wh_7', '+13035550100'));
    await app.close();
    expect(engine.reject).toHaveBeenCalledWith('live_abc', 503);
  });

  it('hangs up when setup fails after the call was accepted', async () => {
    const { d, engine } = deps({ openCall: async () => { throw new Error('db down'); } });
    const app = buildServer(d);
    await post(app, incoming('wh_8', '+13035550100'));
    await app.close();
    expect(engine.hangup).toHaveBeenCalledWith('live_abc');
  });

  it('sends a VIP caller to the front desk while it is open, and lets the assistant answer anyone else', async () => {
    const vipClinic = { ...DEMO_CLINIC, vipCallers: [{ name: 'Partner clinic', phone: '+13035550147' }] };
    const run = async (at: string, clinic: typeof DEMO_CLINIC) => {
      const sideband = { send: vi.fn(), onEvent: vi.fn(), onError: vi.fn(), onClose: (h: (code: number) => void) => void setTimeout(() => h(1000), 0), close: vi.fn() };
      const { d, engine } = deps({ clinicForNumber: async () => clinic, now: () => new Date(at) });
      engine.attach.mockReturnValue(sideband);
      const app = buildServer(d);
      await post(app, incoming(`wh_vip_${at}`, '+13035550100'));
      await app.close();
      // the VIP's hello is the opening itself: who is speaking, and that they are being put through
      return JSON.stringify(sideband.send.mock.calls) + JSON.stringify(engine.accept.mock.calls.map((c) => (c as unknown[])[3] ?? null));
    };
    // Tuesday 29 September 2026, 10 am in Denver: open
    expect(await run('2026-09-29T16:00:00Z', vipClinic)).toContain('VIP list');
    expect(await run('2026-09-29T16:00:00Z', vipClinic)).toContain("I'm connecting you with our team now.");
    expect(await run('2026-09-29T16:00:00Z', vipClinic)).not.toContain('How can I help');
    expect(await run('2026-09-29T16:00:00Z', DEMO_CLINIC)).not.toContain('VIP list');
    // 10 pm: the front desk takes no transfers, so the assistant answers as usual
    expect(await run('2026-09-30T04:00:00Z', vipClinic)).not.toContain('VIP list');
  });

  it('while the assistant is paused, puts every caller through to the front desk, or says when to call back and ends the call', async () => {
    const paused = { ...DEMO_CLINIC, answeringPaused: true, vipCallers: [{ name: 'Partner clinic', phone: '+13035550147' }] };
    const run = async (at: string) => {
      const sideband = { send: vi.fn(), onEvent: vi.fn(), onError: vi.fn(), onClose: (h: (code: number) => void) => void setTimeout(() => h(1000), 0), close: vi.fn() };
      const { d, engine } = deps({ clinicForNumber: async () => paused, now: () => new Date(at) });
      engine.attach.mockReturnValue(sideband);
      const app = buildServer(d);
      await post(app, incoming(`wh_paused_${at}`, '+13035550100'));
      await app.close();
      return JSON.stringify(sideband.send.mock.calls) + JSON.stringify(engine.accept.mock.calls.map((c) => (c as unknown[])[3] ?? null));
    };
    // Tuesday 10 am in Denver: the front desk takes transfers
    const open = await run('2026-09-29T16:00:00Z');
    expect(open).toContain('not answering calls right now');
    expect(open).toContain("I'm connecting you with our team now.");
    expect(open).not.toContain('VIP list');
    expect(open).not.toContain('How can I help');
    // 10 pm: no transfer, so when to call back, and where to go in an emergency
    const closed = await run('2026-09-30T04:00:00Z');
    expect(closed).toContain('Please call back during our opening hours.');
    expect(closed).toContain('emergency number');
    expect(closed).not.toContain('connecting you');
  });

  // note 48: a phone call's socket on gpt-realtime closes with 1006 however it ends; the phone side says how
  it('records a phone call the caller hung up as a hang-up, not a drop, from the phone side\'s status, and a drop only while the phone call is still up', async () => {
    const SID = 'CA0123456789abcdef0123456789abcdef';
    for (const [over, reason] of [[true, 'caller_hangup'], [false, 'socket closed 1006 before session.closed']] as const) {
      const closes: { reason: string }[] = [];
      const asked: unknown[] = [];
      const { d, engine } = deps({ recorderFor: () => ({ appendSegment: async () => {}, close: async (c: { reason: string }) => { closes.push(c); } }),
        pairWaitMs: 1, phoneLine: { ended: async (ref) => { asked.push(ref); return over; } } });
      const call = openSideband();
      engine.attach.mockReturnValue(call.sideband);
      const app = buildServer(d);
      const body = JSON.stringify({ sig: 'ok', id: `wh_hang_${over}`, type: 'realtime.call.incoming', data: { type: 'sip', call_id: 'rtc_hang', sip_headers: [
        { name: 'To', value: '<sip:+13035550100@sip.api.openai.com>' }, { name: 'From', value: '<sip:+13035550147@x>' }, { name: 'X-Twilio-CallSid', value: SID }] } });
      expect((await post(app, body)).statusCode).toBe(200);
      await vi.waitFor(() => expect(engine.attach).toHaveBeenCalled());
      call.drop(1006);
      await vi.waitFor(() => expect(closes).toEqual([expect.objectContaining({ reason })]), { timeout: 5000 });
      expect(asked[0]).toEqual({ callSid: SID, to: '+13035550100', from: '+13035550147', startedAt: expect.any(Date) });
      await app.close();
    }
  }, 15_000);

  it('rejects a call to a number no clinic owns with SIP 404', async () => {
    const alert = vi.fn();
    const { d, engine } = deps({ alerts: { alert, resolved: vi.fn(), note: vi.fn(), flush: async () => {} } });
    const app = buildServer(d);
    await post(app, incoming('wh_4', '+19995550121'));
    await app.close();
    expect(engine.reject).toHaveBeenCalledWith('live_abc', 404);
    expect(engine.accept).not.toHaveBeenCalled();
    // the people who run Attendra hear about it from the system, not from a clinic
    expect(alert).toHaveBeenCalledWith('call_rejected', expect.stringContaining('turned away (SIP 404)'));
  });

  it('reads the caller\'s earlier calls before the call runs, and a failed read never holds the call up', async () => {
    const historyFor = vi.fn(async () => { throw new Error('db down'); });
    const { d, engine } = deps({ historyFor });
    const app = buildServer(d);
    await post(app, incoming('wh_hist', '+13035550100'));
    await app.close();
    expect(historyFor).toHaveBeenCalledWith(DEMO_CLINIC.id, '+13035550147', 'call_1');
    expect(engine.attach).toHaveBeenCalledWith('live_abc');
  });

  it('greets the moment the session starts, before the caller\'s history has been read, and the history still reaches the agent', async () => {
    let finishHistory!: (h: string | null) => void;
    const historyFor = vi.fn(() => new Promise<string | null>((resolve) => { finishHistory = resolve; }));
    const { sideband, emit, drop } = openSideband();
    const { d, engine } = deps({ historyFor });
    engine.attach.mockImplementation(() => sideband);
    (engine as { opening?: (id: string) => string | null }).opening = vi.fn(() => 'Greet the caller now.');
    const app = buildServer(d);
    await post(app, incoming('wh_fast', '+13035550100'));
    await new Promise((r) => setTimeout(r, 10));
    // the sideband is attached and the opening goes out on session.started while the records are still being read
    expect(engine.attach).toHaveBeenCalledWith('live_abc');
    emit({ type: 'session.started', event_id: 's1' });
    await new Promise((r) => setTimeout(r, 10));
    expect(sideband.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'session.commentary.append', delegation_id: null, content: expect.stringContaining('Greet the caller now.') }));
    expect(historyFor).toHaveBeenCalledWith(DEMO_CLINIC.id, '+13035550147', 'call_1');
    // then the history arrives, and what caller ID would show goes to the voice as context: a note that starts no reply
    // and cuts nothing off (call quality Q11, 2026-11-18)
    finishHistory('Name on file for this number: Sam.\nCalls from this number in the last 30 days: 2.');
    await new Promise((r) => setTimeout(r, 10));
    expect(sideband.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'context.caller', content: expect.stringContaining('Am I speaking with Sam?') }));
    drop(1000);
    await app.close();
  });

  it('finds the dialled number outside the To header when To holds the project address, and never uses the caller\'s number', async () => {
    const { d, engine } = deps();
    const app = buildServer(d);
    const body = JSON.stringify({ sig: 'ok', id: 'wh_trunk', type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_trunk', sip_headers: [
      { name: 'From', value: '<sip:+13035550100@x>' },
      { name: 'To', value: '<sip:proj_example@sip.api.openai.com;transport=tls>' },
      { name: 'X-Twilio-Called', value: '+13035550100' },
    ] } });
    await post(app, body);
    await app.close();
    expect(engine.accept).toHaveBeenCalledWith('live_trunk', expect.objectContaining({ id: DEMO_CLINIC.id }), expect.any(Date), undefined, { callerNumber: expect.toBeOneOf([null, expect.any(String)]), flow: 'planner' });
  });

  it('a call to an unknown number is not matched through the caller\'s own number', async () => {
    const { d, engine } = deps();
    const app = buildServer(d);
    const body = JSON.stringify({ sig: 'ok', id: 'wh_from', type: 'live.transport.incoming', data: { type: 'sip', session_id: 'live_from', sip_headers: [
      { name: 'From', value: '<sip:+13035550100@x>' }, { name: 'P-Asserted-Identity', value: '<sip:+13035550100@x>' },
      { name: 'To', value: '<sip:proj_x@sip.api.openai.com>' },
    ] } });
    await post(app, body);
    await app.close();
    expect(engine.reject).toHaveBeenCalledWith('live_from', 404);
    expect(engine.accept).not.toHaveBeenCalled();
  });

  it('answers a call that arrives for both engines once, on GPT-Live, and rejects an unknown one once', async () => {
    const twin = (id: string, type: string, session: string, to: string) => JSON.stringify({ sig: 'ok', id, type, data: { type: 'sip', session_id: session, call_id: session, sip_headers: [{ name: 'To', value: `<sip:${to}@x>` }] } });
    const { d, engine } = deps({ pairWaitMs: 1000 }); // the GPT-Live twin must win even on a busy machine (20 ms lost the race under load, 2026-10-25)
    const app = buildServer(d);
    await post(app, twin('wh_r1', 'realtime.call.incoming', 'rtc_u1_same', '+13035550100'));
    await post(app, twin('wh_l1', 'live.transport.incoming', 'live_u1_same', '+13035550100'));
    await post(app, twin('wh_r2', 'realtime.call.incoming', 'rtc_u1_none', '+19995550121'));
    await post(app, twin('wh_l2', 'live.transport.incoming', 'live_u1_none', '+19995550121'));
    await app.close();
    expect(engine.accept).toHaveBeenCalledTimes(1);
    expect(engine.accept).toHaveBeenCalledWith('live_u1_same', expect.anything(), expect.any(Date), undefined, { callerNumber: expect.toBeOneOf([null, expect.any(String)]), flow: 'planner' });
    expect(engine.reject).toHaveBeenCalledTimes(1);
    expect(engine.reject).toHaveBeenCalledWith('live_u1_none', 404);
  });

  it('a call that arrives for one engine only is still answered after the short wait', async () => {
    const { d, engine } = deps({ pairWaitMs: 20 });
    const app = buildServer(d);
    await post(app, JSON.stringify({ sig: 'ok', id: 'wh_solo', type: 'realtime.call.incoming', data: { type: 'sip', call_id: 'rtc_u1_solo', sip_headers: [{ name: 'To', value: '<sip:+13035550100@x>' }] } }));
    await app.close();
    expect(engine.accept).toHaveBeenCalledWith('rtc_u1_solo', expect.anything(), expect.any(Date), undefined, { callerNumber: expect.toBeOneOf([null, expect.any(String)]), flow: 'planner' });
  });

  it('answers 429 once one address sends more forged deliveries than the limit, and still takes a signed call from it', async () => {
    const { d, engine } = deps({ webhookRateLimit: 2 });
    const app = buildServer(d);
    const codes = [];
    for (const id of ['wh_9', 'wh_10', 'wh_11']) codes.push((await post(app, incoming(id, '+13035550100', 'forged'))).statusCode);
    // the same address (a proxy, say) with a real call: never turned away
    const real = await post(app, incoming('wh_12', '+13035550100'));
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    await app.close();
    expect(codes).toEqual([400, 400, 429]);
    expect(real.statusCode).toBe(200);
    expect(engine.accept).toHaveBeenCalled();
    expect(health.statusCode).toBe(200);
  });

  it('cuts a flood from one address before the signature is checked, with a limit far above real call volume', async () => {
    const { d } = deps({ webhookRouteLimit: 3, webhookRateLimit: 1000 });
    const verify = vi.spyOn(d, 'verifyWebhook');
    const app = buildServer(d);
    const codes = [];
    for (const id of ['wh_f1', 'wh_f2', 'wh_f3', 'wh_f4', 'wh_f5']) codes.push((await post(app, incoming(id, '+13035550100', 'forged'))).statusCode);
    await app.close();
    expect(codes).toEqual([400, 400, 400, 429, 429]);
    expect(verify).toHaveBeenCalledTimes(3); // the flood never reached the signature check, let alone the database
  });
});

const TOKEN = 'internal-token-for-tests-0123456789abcdef';
const OFFER = { clinicId: DEMO_CLINIC.id, userId: 'user_ana', sdp: 'v=0 offer' };
const internal = (app: ReturnType<typeof buildServer>, url: string, body: unknown, token = TOKEN) =>
  app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, payload: JSON.stringify(body) });
const webCall = (app: ReturnType<typeof buildServer>, body: unknown, token = TOKEN) => internal(app, '/internal/web-calls', body, token);
/** A sideband that stays open until the test closes it. */
function openSideband(): { sideband: Sideband; drop: (code?: number) => void; emit: (e: { type: string; event_id: string }) => void } {
  let close: (code: number) => void = () => {};
  let emit: (e: { type: string; event_id: string }) => void = () => {};
  const sideband: Sideband = { send: vi.fn(), onEvent: vi.fn((h: (e: SidebandEvent) => void) => { const prev = emit; emit = (e) => { prev(e); h(e); }; }), onError: vi.fn(), onClose: vi.fn((h: (c: number) => void) => { close = h; }), close: vi.fn() };
  return { sideband, drop: (code = 1006) => close(code), emit: (e: { type: string; event_id: string }) => emit(e) };
}

describe('browser test calls', () => {
  it('does not exist without an internal token', async () => {
    const { d } = deps();
    expect((await webCall(buildServer(d), OFFER)).statusCode).toBe(404);
  });

  it('refuses a caller without the token', async () => {
    const { d, engine } = deps({ internalToken: TOKEN });
    expect((await webCall(buildServer(d), OFFER, 'wrong')).statusCode).toBe(401);
    expect(engine.startBrowserCall).not.toHaveBeenCalled();
  });

  it('starts the session, records an audited web call and runs it like a phone call', async () => {
    const { d, engine } = deps({ internalToken: TOKEN });
    const app = buildServer(d);
    const res = await webCall(app, OFFER);
    await app.close();
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ callId: 'call_1', sdp: 'v=0 answer', maxSeconds: 900, calledAsLast4: null });
    expect(engine.startBrowserCall).toHaveBeenCalledWith(expect.objectContaining({ id: DEMO_CLINIC.id }), 'v=0 offer', expect.any(Date), { callerNumber: null, flow: 'planner' });
    expect(d.openCall).toHaveBeenCalledWith(DEMO_CLINIC.id, 'live_web', null, 'web', 'user_ana', undefined, expect.objectContaining({ voiceFlow: 'planner' }));
    expect(engine.attach).toHaveBeenCalledWith('live_web');
    expect(engine.release).toHaveBeenCalledWith('live_web');
  });

  it('ends a call sooner when the API asks for less than the usual limit, never later', async () => {
    const { d } = deps({ internalToken: TOKEN });
    const app = buildServer(d);
    expect((await webCall(app, { ...OFFER, maxSeconds: 90 })).json()).toMatchObject({ maxSeconds: 90 });
    expect((await webCall(app, { ...OFFER, maxSeconds: 9000 })).json()).toMatchObject({ maxSeconds: 900 });
    expect((await webCall(app, { ...OFFER, maxSeconds: 0 })).statusCode).toBe(400);
    await app.close();
  });

  it('answers 404 for an unknown clinic, 400 for a bad body and 500 for broken settings', async () => {
    const { d } = deps({ internalToken: TOKEN });
    const app = buildServer(d);
    expect((await webCall(app, { ...OFFER, clinicId: 'nope' })).statusCode).toBe(404);
    expect((await webCall(app, { clinicId: DEMO_CLINIC.id, sdp: 'v=0' })).statusCode).toBe(400);
    await app.close();
    const broken = buildServer(deps({ internalToken: TOKEN, clinicById: async () => ({ id: 'broken' }) }).d);
    expect((await webCall(broken, OFFER)).json()).toEqual({ error: 'invalid_clinic_config' });
  });

  it('ends the session when the call cannot be recorded', async () => {
    const { d, engine } = deps({ internalToken: TOKEN, openCall: async () => { throw new Error('db down'); } });
    const app = buildServer(d);
    const res = await webCall(app, OFFER);
    await app.close();
    expect(res.statusCode).toBe(500);
    expect(engine.hangup).toHaveBeenCalledWith('live_web');
  });

  it('allows two open test calls per clinic, and frees the slot when one ends', async () => {
    const { d, engine } = deps({ internalToken: TOKEN });
    const calls = [openSideband(), openSideband()];
    engine.attach.mockReturnValueOnce(calls[0]!.sideband).mockReturnValueOnce(calls[1]!.sideband);
    const app = buildServer(d);
    expect((await webCall(app, OFFER)).statusCode).toBe(201);
    expect((await webCall(app, OFFER)).statusCode).toBe(201);
    const third = await webCall(app, OFFER);
    expect([third.statusCode, third.json()]).toEqual([429, { error: 'test_call_limit' }]);
    calls[0]!.emit({ type: 'session.closed', event_id: 'e1' });
    calls[0]!.drop(1000);
    await vi.waitFor(async () => expect((await webCall(app, OFFER)).statusCode).toBe(201));
  });

  it('ends a test call that runs past its time limit', async () => {
    const { d, engine } = deps({ internalToken: TOKEN, browserCallMaxSeconds: 0.05 });
    const call = openSideband();
    engine.attach.mockReturnValue(call.sideband);
    const app = buildServer(d);
    expect((await webCall(app, OFFER)).statusCode).toBe(201);
    await vi.waitFor(() => expect(engine.hangup).toHaveBeenCalledWith('live_web'));
    // the assistant is told why it stops before the line closes
    const sent = vi.mocked(call.sideband.send).mock.calls.map(([m]) => m as { type: string; content?: string });
    expect(sent.some((m) => m.type === 'session.instructions.append' && String(m.content).includes('time limit'))).toBe(true);
  });

  it('ends the browser session when our sideband drops before it closed', async () => {
    const { d, engine } = deps({ internalToken: TOKEN });
    const call = openSideband();
    engine.attach.mockReturnValue(call.sideband);
    const app = buildServer(d);
    await webCall(app, OFFER);
    expect(engine.hangup).not.toHaveBeenCalled();
    call.drop();
    await app.close();
    expect(engine.hangup).toHaveBeenCalledWith('live_web');
  });

  it('ends a call on request, for that clinic only', async () => {
    const { d, engine } = deps({ internalToken: TOKEN });
    engine.attach.mockReturnValue(openSideband().sideband);
    const app = buildServer(d);
    await webCall(app, OFFER);
    expect((await internal(app, '/internal/web-calls/call_1/end', { clinicId: 'clinic_other' })).statusCode).toBe(404);
    expect(engine.hangup).not.toHaveBeenCalled();
    expect((await internal(app, '/internal/web-calls/call_1/end', { clinicId: DEMO_CLINIC.id })).statusCode).toBe(202);
    expect(engine.hangup).toHaveBeenCalledWith('live_web');
    expect((await internal(app, '/internal/web-calls/call_1/end', { clinicId: DEMO_CLINIC.id }, 'wrong')).statusCode).toBe(401);
  });

  it('records a test call the page ended as the caller hanging up, whether the line or the end request comes first, and a session already gone is no failure', async () => {
    const closes: { reason: string }[] = [];
    const recorderFor = () => ({ appendSegment: async () => {}, close: async (c: { reason: string }) => { closes.push(c); } });
    // the end request first, then the line closes with 1006 (a Realtime call's socket closes so however it ends)
    {
      const { d, engine } = deps({ internalToken: TOKEN, recorderFor });
      const call = openSideband();
      engine.attach.mockReturnValue(call.sideband);
      const app = buildServer(d);
      await webCall(app, OFFER);
      expect((await internal(app, '/internal/web-calls/call_1/end', { clinicId: DEMO_CLINIC.id })).statusCode).toBe(202);
      call.drop(1006);
      await vi.waitFor(() => expect(closes).toEqual([expect.objectContaining({ reason: 'caller_hangup' })]));
      await app.close();
    }
    // the page closed the line first: OpenAI no longer has the session (404), which is what was asked
    {
      closes.length = 0;
      const warn = vi.fn();
      const { d, engine } = deps({ internalToken: TOKEN, recorderFor });
      d.log = { ...d.log, warn, info: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => d.log } as never;
      engine.hangup.mockRejectedValueOnce(Object.assign(new Error('404 No session found for the provided call_id'), { status: 404 }));
      const call = openSideband();
      engine.attach.mockReturnValue(call.sideband);
      const app = buildServer(d);
      await webCall(app, OFFER);
      call.drop(1006);
      expect((await internal(app, '/internal/web-calls/call_1/end', { clinicId: DEMO_CLINIC.id })).statusCode).toBe(202);
      await vi.waitFor(() => expect(closes).toEqual([expect.objectContaining({ reason: 'caller_hangup' })]), { timeout: WEB_CLOSE_GRACE_MS + 1000 });
      expect(warn.mock.calls.filter(([, msg]) => msg === 'ending a test call failed')).toEqual([]);
      await app.close();
    }
  });

  it('says its usual time limit for one call to the API only, from its own config', async () => {
    const app = buildServer(deps({ internalToken: TOKEN, browserCallMaxSeconds: 600 }).d);
    const limits = (token: string) => app.inject({ method: 'GET', url: '/internal/web-calls/limits', headers: { authorization: `Bearer ${token}` } });
    expect((await limits(TOKEN)).json()).toEqual({ maxSeconds: 600 });
    expect((await limits('wrong')).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/internal/web-calls/limits' })).statusCode).toBe(401);
    await app.close();
    const fallback = buildServer(deps({ internalToken: TOKEN }).d);
    expect((await fallback.inject({ method: 'GET', url: '/internal/web-calls/limits', headers: { authorization: `Bearer ${TOKEN}` } })).json()).toEqual({ maxSeconds: 900 });
    await fallback.close();
  });

  it('refuses a time limit that would switch the limit off', () => {
    expect(() => buildServer(deps({ browserCallMaxSeconds: Number.NaN }).d)).toThrow('browserCallMaxSeconds');
    expect(() => buildServer(deps({ browserCallMaxSeconds: 0 }).d)).toThrow('browserCallMaxSeconds');
  });
});

describe('"Call as": a browser test call with a caller ID, never a phone call', () => {
  const CALL_AS = '+17205550142';
  // a front desk line at every hour, so a transfer would go through on a phone call
  // on the planner path, as these fakes are (a clinic with no flow is on tools since H5)
  const CLINIC = { ...RIVERBEND_CLINIC, voiceFlow: 'planner' as const, routing: [{ target: 'front_desk' as const, uri: 'tel:+17205550151', when: 'always' as const }] };
  /** A planner that notes the number the agent was given, then tries a transfer and a text, as a real call could. */
  function probe() {
    const seen: { callerNumber?: string | null; transfer?: unknown; text?: unknown } = {};
    const planner: Planner = {
      plan: async (input, execute) => {
        seen.callerNumber = input.facts.caller?.number ?? null;
        seen.transfer = await execute('transfer_call', { target: 'front_desk' });
        // the caller has said yes to a text of the hours
        input.state.textOffer = { kind: 'hours', ref: null, to: 'this', offeredAtMs: 0, askedAtMs: 0 };
        seen.text = await execute('send_text', { kind: 'hours', ref: null, to: null });
        return { say: null };
      },
    };
    return { seen, planner };
  }
  const backend = (sendTemplate: ReturnType<typeof vi.fn>) => ({ messenger: { sendTemplate }, audit: { record: vi.fn(async () => {}) } }) as unknown as VoiceDeps['backend'];

  it('a web call started as a number: that number is the caller ID for this call only, its history is read, no "no caller ID" line, the row keeps its last four digits, and the channel stays web (no transfer, no text)', async () => {
    const historyFor = vi.fn(async () => 'Calls from this number in the last 30 days: 1.');
    const sendTemplate = vi.fn(async () => ({ status: 'not_sent', reason: 'test_call' }));
    const { seen, planner } = probe();
    const { sideband, emit, drop } = openSideband();
    const { d, engine } = deps({ internalToken: TOKEN, historyFor, planner, backend: backend(sendTemplate), clinicById: async (id) => (id === CLINIC.id ? CLINIC : null) });
    engine.attach.mockImplementation(() => sideband);
    const app = buildServer(d);
    const res = await webCall(app, { ...OFFER, clinicId: RIVERBEND_CLINIC.id, callAs: CALL_AS });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ callId: 'call_1', calledAsLast4: '0142' });
    expect(engine.startBrowserCall).toHaveBeenCalledWith(expect.objectContaining({ id: RIVERBEND_CLINIC.id }), 'v=0 offer', expect.any(Date), { callerNumber: CALL_AS, flow: 'planner' });
    // the row holds no number, only the last four digits
    expect(d.openCall).toHaveBeenCalledWith(RIVERBEND_CLINIC.id, 'live_web', null, 'web', 'user_ana', '0142', expect.objectContaining({ voiceFlow: 'planner' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(historyFor).toHaveBeenCalledWith(RIVERBEND_CLINIC.id, CALL_AS, 'call_1');
    emit({ type: 'session.input_transcript.delta', event_id: 'c1', delta: 'Yes, please text me the hours.', start_ms: 10, end_ms: 900 } as never);
    emit({ type: 'session.delegation.created', event_id: 'd1', delegation: { id: 'del_1', target: 'client' } } as never);
    await vi.waitFor(() => expect(seen.text).toBeDefined());
    expect(seen.callerNumber).toBe(CALL_AS);
    // still a browser test call: never transferred, and the text is marked as a test call, so it is never sent
    expect(seen.transfer).toMatchObject({ ok: true, data: { test_call: true } });
    expect(sendTemplate).toHaveBeenCalledWith(RIVERBEND_CLINIC.id, expect.objectContaining({ to: CALL_AS, testCall: true }));
    expect(sendTemplate.mock.calls.every((c) => (c as unknown as [string, { testCall?: boolean }])[1].testCall === true)).toBe(true);
    drop(1000);
    await app.close();
  });

  it('refuses a "Call as" that is not a whole E.164 number, and the route is the API\'s only', async () => {
    const { d, engine } = deps({ internalToken: TOKEN });
    const app = buildServer(d);
    expect((await webCall(app, { ...OFFER, callAs: '303-555-0142' })).statusCode).toBe(400);
    expect((await webCall(app, { ...OFFER, callAs: '+1303555O142' })).statusCode).toBe(400);
    expect((await webCall(app, { ...OFFER, callAs: CALL_AS }, 'wrong')).statusCode).toBe(401);
    expect(engine.startBrowserCall).not.toHaveBeenCalled();
    await app.close();
  });

  it('a phone call carrying callAs or call_as in its body, query or headers keeps the carrier\'s caller ID', async () => {
    const historyFor = vi.fn(async () => null);
    const { d } = deps({ historyFor });
    const app = buildServer(d);
    const event = (id: string, extra: { top?: Record<string, unknown>; data?: Record<string, unknown>; sip?: { name: string; value: string }[] } = {}) => JSON.stringify({
      sig: 'ok', id, type: 'live.transport.incoming', ...extra.top,
      data: { type: 'sip', session_id: `live_${id}`, ...extra.data, sip_headers: [{ name: 'To', value: '<sip:+13035550100@sip.api.openai.com>' }, { name: 'From', value: '<sip:+13035550147@x>' }, ...(extra.sip ?? [])] },
    });
    const send = (body: string, url = '/webhooks/openai', headers: Record<string, string> = {}) =>
      app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', ...headers }, payload: body });
    await send(event('wh_as1', { top: { callAs: CALL_AS, call_as: CALL_AS } }));
    await send(event('wh_as2', { data: { callAs: CALL_AS, call_as: CALL_AS, caller_number: CALL_AS } }));
    await send(event('wh_as3'), `/webhooks/openai?callAs=${encodeURIComponent(CALL_AS)}&call_as=${encodeURIComponent(CALL_AS)}`);
    await send(event('wh_as4'), '/webhooks/openai', { 'x-call-as': CALL_AS, 'call-as': CALL_AS, callas: CALL_AS });
    await send(event('wh_as5', { sip: [{ name: 'X-Call-As', value: CALL_AS }, { name: 'callAs', value: CALL_AS }, { name: 'call_as', value: CALL_AS }] }));
    await app.close();
    expect(d.openCall).toHaveBeenCalledTimes(5);
    for (const call of (d.openCall as ReturnType<typeof vi.fn>).mock.calls) expect(call).toEqual([DEMO_CLINIC.id, expect.stringMatching(/^live_wh_as\d$/), '+13035550147', 'phone', undefined, undefined, expect.objectContaining({ voiceFlow: 'planner' })]);
    expect(historyFor).toHaveBeenCalledTimes(5);
    for (const call of historyFor.mock.calls) expect((call as unknown as unknown[])[1]).toBe('+13035550147');
  });
});

describe('Twilio text webhooks', () => {
  const TOKEN_T = 'twilio-auth-token';
  const BASE = 'https://voice.example.com';
  const form = (f: Record<string, string>) => new URLSearchParams(f).toString();
  const signed = (path: string, f: Record<string, string>) => twilio.getExpectedTwilioSignature(TOKEN_T, `${BASE}${path}`, f);
  const sms = () => ({
    authToken: TOKEN_T, publicUrl: BASE,
    inbound: vi.fn(async ({ body }: { body: string }) => (/^stop$/i.test(body) ? undefined : 'This number does not read replies.')),
    status: vi.fn(async () => {}),
  });
  const send = (app: ReturnType<typeof buildServer>, path: string, f: Record<string, string>, signature = signed(path, f)) =>
    app.inject({ method: 'POST', url: path, headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature }, payload: form(f) });

  it('takes STOP with an empty reply, and answers anything else with the clinic line', async () => {
    const s = sms();
    const app = buildServer(deps({ sms: s }).d);
    const stop = await send(app, '/webhooks/twilio/sms-inbound', { From: '+13035550147', To: '+13035550100', Body: 'STOP' });
    expect(stop.statusCode).toBe(200);
    expect(stop.headers['content-type']).toContain('text/xml');
    expect(stop.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    expect(s.inbound).toHaveBeenCalledWith({ to: '+13035550100', from: '+13035550147', body: 'STOP' });
    const other = await send(app, '/webhooks/twilio/sms-inbound', { From: '+13035550147', To: '+13035550100', Body: 'is my dog ok?' });
    expect(other.body).toContain('<Message>This number does not read replies.</Message>');
  });

  it('refuses a request whose signature does not match, and is off without Twilio', async () => {
    const s = sms();
    const app = buildServer(deps({ sms: s }).d);
    const f = { From: '+13035550147', To: '+13035550100', Body: 'STOP' };
    expect((await send(app, '/webhooks/twilio/sms-inbound', f, 'forged')).statusCode).toBe(403);
    expect((await send(app, '/webhooks/twilio/sms-inbound', { ...f, Body: 'START' }, signed('/webhooks/twilio/sms-inbound', f))).statusCode).toBe(403);
    expect(s.inbound).not.toHaveBeenCalled();
    expect((await send(buildServer(deps().d), '/webhooks/twilio/sms-inbound', f)).statusCode).toBe(503);
  });

  it('queues a delivery report for the clinic in the query', async () => {
    const s = sms();
    const app = buildServer(deps({ sms: s }).d);
    const path = `/webhooks/twilio/sms-status?clinic=${DEMO_CLINIC.id}`;
    const sid = `SM${'c'.repeat(32)}`;
    expect((await send(app, path, { MessageSid: sid, MessageStatus: 'undelivered', ErrorCode: '30007' })).statusCode).toBe(204);
    expect(s.status).toHaveBeenCalledWith({ clinicId: DEMO_CLINIC.id, messageSid: sid, status: 'undelivered', errorCode: '30007' });
    expect((await send(app, path, { MessageSid: 'nope', MessageStatus: 'sent' })).statusCode).toBe(400);
  });

  it('says a Twilio spend alert in Slack, signed only', async () => {
    const alert = vi.fn();
    const app = buildServer({ ...deps({ sms: sms() }).d, alerts: { alert, resolved: vi.fn(), note: vi.fn(), flush: async () => {} } });
    const f = { UsageTriggerSid: `UT${'a'.repeat(32)}`, UsageCategory: 'sms', CurrentValue: '10.42', TriggerValue: '10' };
    expect((await send(app, '/webhooks/twilio/spend-alert', f, 'forged')).statusCode).toBe(403);
    expect(alert).not.toHaveBeenCalled();
    expect((await send(app, '/webhooks/twilio/spend-alert', f)).statusCode).toBe(204);
    expect(alert).toHaveBeenCalledWith('spend_sms', expect.stringContaining('Twilio spend today on texts is $10.42, past the $10.00 alert'));
    expect((await send(app, '/webhooks/twilio/spend-alert', { ...f, UsageTriggerSid: 'nope' })).statusCode).toBe(400);
  });
});

describe('two engines: GPT-Live and the Realtime API', () => {
  const fake = (name: string) => ({
    name, accept: vi.fn(async () => {}), startBrowserCall: vi.fn(async () => ({ sessionId: `${name}_web`, sdpAnswer: 'v=0' })), reject: vi.fn(async () => {}), transfer: vi.fn(async () => {}), hangup: vi.fn(async () => {}), release: vi.fn(),
    attach: vi.fn((): Sideband => ({ send: vi.fn(), onEvent: vi.fn(), onError: vi.fn(), onClose: (h) => void setTimeout(() => h(1000), 0), close: vi.fn() })),
  });
  const realtimeCall = (id: string) => JSON.stringify({
    sig: 'ok', id, type: 'realtime.call.incoming',
    data: { call_id: 'rtc_1', sip_headers: [{ name: 'To', value: '<sip:+13035550100@sip.api.openai.com>' }, { name: 'From', value: '<sip:+13035550147@x>' }] },
  });

  it('answers a Realtime call with the Realtime engine, and a GPT-Live call with GPT-Live', async () => {
    const live = fake('gpt-live');
    const realtime = fake('gpt-realtime');
    const { d } = deps({ engine: new EngineRouter({ 'gpt-live': live, 'gpt-realtime': realtime }, 'gpt-live'), pairWaitMs: 20 });
    const app = buildServer(d);
    await post(app, realtimeCall('wh_rt_1'));
    await post(app, incoming('wh_rt_2', '+13035550100'));
    await app.close();
    expect(realtime.accept).toHaveBeenCalledWith('rtc_1', expect.objectContaining({ id: DEMO_CLINIC.id }), expect.any(Date), undefined, { callerNumber: expect.toBeOneOf([null, expect.any(String)]), flow: 'planner' });
    expect(realtime.attach).toHaveBeenCalledWith('rtc_1');
    expect(live.accept).toHaveBeenCalledWith('live_abc', expect.anything(), expect.any(Date), undefined, { callerNumber: expect.toBeOneOf([null, expect.any(String)]), flow: 'planner' });
  });

  it('H5: a clinic with no flow set is answered on the tools path; the planner only when the clinic is set to it', async () => {
    for (const [clinic, flow] of [[DEMO_CLINIC, 'tools'], [{ ...DEMO_CLINIC, voiceFlow: 'planner' as const }, 'planner'], [{ ...DEMO_CLINIC, voiceFlow: 'tools' as const }, 'tools']] as const) {
      const { d, engine } = deps({ internalToken: TOKEN, clinicById: async (id) => (id === DEMO_CLINIC.id ? clinic : null) });
      const app = buildServer(d);
      expect((await webCall(app, OFFER)).statusCode).toBe(201);
      await app.close();
      expect(engine.startBrowserCall).toHaveBeenCalledWith(expect.objectContaining({ id: DEMO_CLINIC.id }), 'v=0 offer', expect.any(Date), { callerNumber: null, flow });
      expect(d.openCall).toHaveBeenCalledWith(DEMO_CLINIC.id, 'live_web', null, 'web', 'user_ana', undefined, expect.objectContaining({ voiceFlow: flow }));
    }
  });

  it('answers a call for a location on Vapi that reaches our own SIP path (overflow) with the engine it had before', async () => {
    const live = fake('gpt-live');
    const realtime = fake('gpt-realtime');
    const onVapi = { ...DEMO_CLINIC, voiceFlow: 'planner' as const, voiceEngine: 'vapi' as const, vapi: { assistantId: 'asst_1', phoneNumberId: 'pn_1', overflowEngine: 'gpt-realtime' as const } };
    const openCall = vi.fn(async () => 'call_overflow');
    // OpenAI sends the call to both engines: the Realtime twin answers at once, the GPT-Live one waits and finds it taken
    const { d } = deps({ engine: new EngineRouter({ 'gpt-live': live, 'gpt-realtime': realtime }, 'gpt-live'), pairWaitMs: 1000, clinicForNumber: async (n) => (n === '+13035550100' ? onVapi : null), openCall });
    const app = buildServer(d);
    const twin = (id: string, type: string, session: string) => JSON.stringify({ sig: 'ok', id, type, data: { type: 'sip', session_id: session, call_id: session, sip_headers: [{ name: 'To', value: '<sip:+13035550100@x>' }] } });
    await post(app, twin('wh_ov_1', 'realtime.call.incoming', 'rtc_ov_same'));
    await post(app, twin('wh_ov_2', 'live.transport.incoming', 'live_ov_same'));
    await app.close();
    expect(realtime.accept).toHaveBeenCalledWith('rtc_ov_same', expect.objectContaining({ id: DEMO_CLINIC.id }), expect.any(Date), undefined, { callerNumber: expect.toBeOneOf([null, expect.any(String)]), flow: 'planner' });
    expect(live.accept).not.toHaveBeenCalled();
    // recorded as a call on our engine, as any other
    expect(openCall).toHaveBeenCalledWith(DEMO_CLINIC.id, 'rtc_ov_same', null, 'phone', undefined, undefined, { engine: 'gpt-realtime', voiceFlow: 'planner' });
    // with no engine kept, the deployment's default answers it, as for any clinic that chose none
    const fallback = new EngineRouter({ 'gpt-live': live, 'gpt-realtime': realtime }, 'gpt-live');
    expect(fallback.engineFor({ voiceEngine: 'vapi' })).toBe(live);
    expect(fallback.engineFor(onVapi)).toBe(realtime);
  });

  it('starts a test call with the engine the clinic was given', async () => {
    const live = fake('gpt-live');
    const realtime = fake('gpt-realtime');
    const router = new EngineRouter({ 'gpt-live': live, 'gpt-realtime': realtime }, 'gpt-live');
    await router.startBrowserCall({ ...DEMO_CLINIC, voiceEngine: 'gpt-realtime' }, 'v=0 offer', new Date());
    await router.hangup('gpt-realtime_web');
    expect(realtime.startBrowserCall).toHaveBeenCalled();
    expect(realtime.hangup).toHaveBeenCalledWith('gpt-realtime_web');
    await router.startBrowserCall(DEMO_CLINIC, 'v=0 offer', new Date());
    expect(live.startBrowserCall).toHaveBeenCalled();
  });
});
