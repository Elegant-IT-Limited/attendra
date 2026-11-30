import { ClinicConfig, DEMO_CLINIC, type KnowledgePassage, RIVERBEND_CLINIC, zonedInstant } from '@attendra/core';
import { CallEventLog, CallRepository, createPhiCipher, PostgresAuditLog, PostgresPatientDirectory, PostgresTaskQueue, saveVapiSecret, seedDemo, seedRiverbend, vapiCallEnded, vapiCallLive, vapiConcurrency, vapiSecretHashOf, vapiSecretMatches } from '@attendra/db';
import { openTestDatabase, TEST_DATA_KEY } from '@attendra/db/testing';
import { createLogger } from '@attendra/observability';
import { BuiltinScheduler } from '@attendra/scheduling';
import Fastify from 'fastify';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { quotedLines, registerVapi, vapiControlUrl, vapiDestination, vapiRecordLines, vapiTurnEvents } from '../src/vapi';

// Vapi as a location's backup engine (batch 6; path C of the bake-off before it): a Vapi assistant whose tools are ours.
// Same agent, same rules, its own engine on the call row. Made-up demo data only; nothing here reaches Vapi.
const log = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });
const TEST_SECRET = 'a-vapi-shared-secret-for-the-tests-only-0123456789';
const LOCATION_SECRET = 'oak-hill-location-secret-for-the-tests-0123456789';
const clinic = ClinicConfig.parse({ ...RIVERBEND_CLINIC, afterHours: 'book' });
// a real location (not a test clinic): the demo medical clinic's settings under another id, switched to Vapi
const OAK = 'clinic_oak_vapi';
const CONTROL = 'https://phone-call-websocket.aws-us-west-2-backend-production1.vapi.ai/call-x/control';

describe('Vapi calling our tools', () => {
  let t: Awaited<ReturnType<typeof openTestDatabase>>;
  const app = Fastify();
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_r, body, done) => done(null, body));
  // an internal location (provisioning's demo-clinic setting, on): only those and the test clinics may use Vapi (H4)
  let oak: ClinicConfig = ClinicConfig.parse({ ...DEMO_CLINIC, id: OAK, voiceEngine: 'vapi', demoClinic: { enabled: true, baselineAt: null } });
  const controls: { url: string; body: Record<string, unknown> }[] = [];
  const redirectModes: (string | undefined)[] = [];
  const alerts: string[] = [];
  const allAlerts: string[] = [];
  let vapi: ReturnType<typeof registerVapi>;
  /** The call's clock: a test that needs a known moment sets it, then clears it. */
  let clock: Date | null = null;
  /** What the clinic's documents give back: none, unless a test sets some. */
  let passages: KnowledgePassage[] = [];

  beforeAll(async () => {
    t = await openTestDatabase();
    const cipher = createPhiCipher(TEST_DATA_KEY);
    await seedRiverbend(t.db, cipher);
    await seedDemo(t.db, cipher);
    // the location's own row, so its secret and calls have a clinic to belong to
    await t.owner.execute(`insert into clinics (id, org_id, name, timezone, config) select '${OAK}', org_id, name, timezone, config from clinics where id = '${DEMO_CLINIC.id}'`);
    await saveVapiSecret(t.db, cipher, OAK, LOCATION_SECRET);
    const calls = new CallRepository(t.db, cipher);
    vapi = registerVapi(app, {
      testSecret: TEST_SECRET,
      secretMatches: async (id, presented) => vapiSecretMatches(cipher, id, presented, await vapiSecretHashOf(t.db, id)),
      calls: { live: (id, at, alertAt) => vapiCallLive(t.db, id, at, alertAt), ended: (id, at) => vapiCallEnded(t.db, id, at) },
      maxConcurrency: 4,
      fetch: (async (url: string, init: { body: string; redirect?: string }) => {
        redirectModes.push(init.redirect);
        // a control address that redirects: fetch with redirect 'error' throws, as Node's does
        if (url.includes('/redirect-me/')) throw new TypeError('fetch failed: unexpected redirect');
        controls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
        return new Response('{"status":"ok"}');
      }) as unknown as typeof fetch,
      // a transfer or hang-up after its line: at once; a demo call's own call-length lines (minutes away) never in these tests
      later: (ms, fn) => { if (ms <= 60_000) fn(); },
      clinicById: async (id) => (id === clinic.id ? clinic : id === OAK ? oak : null),
      openCall: (clinicId, sessionId, from, channel, startedBy, last4, how) => calls.open(clinicId, sessionId, from, channel, startedBy, last4, how),
      recorderFor: (clinicId, callId) => ({ appendSegment: (s) => calls.appendSegment(clinicId, callId, s), close: (c) => calls.close(clinicId, callId, c) }),
      callEventsFor: (clinicId, callId, path) => new CallEventLog(t.db, clinicId, callId, path),
      actionsFor: (clinicId, callId) => ({ record: (a) => calls.recordAction(clinicId, callId, { tool: a.tool, argsRedacted: a.argsRedacted, result: a.result, taskRevision: a.revision, patientId: a.patientId }) }),
      backend: {
        patients: new PostgresPatientDirectory(t.db, cipher), scheduler: new BuiltinScheduler(t.db), tasks: new PostgresTaskQueue(t.db, cipher),
        audit: new PostgresAuditLog(t.db), messenger: { sendTemplate: async () => ({ status: 'sent' as const, messageId: 'sms-1' }) },
        knowledge: { search: async () => passages },
      },
      planner: { plan: async () => { throw new Error('the Vapi path never asks the planner'); } }, log,
      // the clinic an alert is about goes beside its text, so a test can check both
      alerts: { alert: (_k, text, where) => { const line = where?.clinicId ? `${text} [${where.clinicId}]` : text; alerts.push(line); allAlerts.push(line); }, resolved: () => {}, note: () => {}, flush: async () => {} },
      now: () => clock ?? new Date(),
    });
    await app.ready();
  });
  afterAll(async () => { await app.close(); await t.close(); });

  const post = (message: unknown, secret: string | null = TEST_SECRET, clinicId = clinic.id) => app.inject({
    method: 'POST', url: `/webhooks/vapi/v1/events?clinic=${clinicId}`, headers: { 'content-type': 'application/json', ...(secret ? { 'x-vapi-secret': secret } : {}) }, payload: JSON.stringify({ message }),
  });
  const resultOf = (res: Awaited<ReturnType<typeof post>>) => JSON.parse((res.json() as { results: { result: string }[] }).results[0]!.result) as { ok: boolean; code: string; say?: string; note?: string };
  const call = { id: 'vapi-call-1', type: 'webCall' };

  it('pages when Vapi would not start a call for credit (it has no balance API), and not for other ends', async () => {
    const before = allAlerts.length;
    await post({ type: 'status-update', status: 'ended', call: { id: 'vapi-call-credit', type: 'inboundPhoneCall' }, endedReason: 'customer-ended-call' });
    expect(allAlerts.length).toBe(before);
    await post({ type: 'status-update', status: 'ended', call: { id: 'vapi-call-credit-2', type: 'inboundPhoneCall' }, endedReason: 'call.start.error-subscription-insufficient-credits' });
    expect(allAlerts.slice(before)).toEqual([`Vapi would not start a call (call.start.error-subscription-insufficient-credits): the Vapi credit is used up or billing is frozen. Calls to Vapi locations go to Twilio's fallback. [${clinic.id}]`]);
  });

  it('refuses a request without the secret', async () => {
    expect((await post({ type: 'tool-calls', call, toolCallList: [] }, null)).statusCode).toBe(401);
    expect((await post({ type: 'tool-calls', call, toolCallList: [] }, 'wrong-secret')).statusCode).toBe(401);
    // no clinic, or a malformed one: refused the same way, before the body is read
    expect((await app.inject({ method: 'POST', url: '/webhooks/vapi/v1/events', headers: { 'content-type': 'application/json', 'x-vapi-secret': TEST_SECRET }, payload: '{}' })).statusCode).toBe(401);
  });

  it('takes a location\'s own secret for that location only, and the deployment\'s secret for the test clinics only', async () => {
    const msg = { type: 'conversation-update', call: { id: 'vapi-auth' }, messages: [] };
    expect((await post(msg, LOCATION_SECRET, OAK)).statusCode).toBe(200);
    // the deployment-wide secret never opens a real location
    expect((await post(msg, TEST_SECRET, OAK)).statusCode).toBe(401);
    // nor does a location's secret open another clinic
    expect((await post(msg, LOCATION_SECRET, clinic.id)).statusCode).toBe(401);
    expect((await post(msg, LOCATION_SECRET, DEMO_CLINIC.id)).statusCode).toBe(401);
  });

  it('G1: caps a long tool result for Vapi to the budget, as on path A (valid JSON, say kept, the cut on the event log)', async () => {
    const c = { id: 'vapi-call-g1', type: 'webCall' };
    passages = Array.from({ length: 4 }, (_, i) => ({ documentId: `doc_${i}`, title: `Handbook ${i}`, text: `Boarding rules, part ${i}. ${'Lorem ipsum dolor sit amet. '.repeat(200)}` }));
    const res = await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'tc_g1', function: { name: 'search_knowledge', arguments: { question: 'boarding rules' } } }] });
    passages = [];
    const { result } = (res.json() as { results: { result: string }[] }).results[0]!;
    expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(6 * 1024);
    const parsed = JSON.parse(result) as { ok: boolean; code?: string; truncated?: boolean };
    expect(parsed).toMatchObject({ ok: true, code: 'ok', truncated: true });
    await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', artifact: { messages: [] } });
    await t.client.query(`select set_config('app.clinic_id', $1, false)`, [clinic.id]);
    const rows = await t.client.query(`select e.type, e.item_id, e.response_id from call_events e join calls k on k.id = e.call_id where k.openai_session_id = 'vapi_${c.id}' and e.type = 'item_too_large'`);
    expect(rows.rows).toEqual([{ type: 'item_too_large', item_id: 'search_knowledge', response_id: expect.stringMatching(/^bytes\.\d+:budget\.6144$/) }]);
  });

  it('answers Vapi\'s tool calls with our tools, keeps its conversation, and records the call as engine vapi', async () => {
    const res = await post({ type: 'tool-calls', call, toolCallList: [{ id: 'tc_1', function: { name: 'clinic_now', arguments: {} } }] });
    expect(res.statusCode).toBe(200);
    const [r] = (res.json() as { results: { toolCallId: string; result: string }[] }).results;
    expect(r!.toolCallId).toBe('tc_1');
    expect(JSON.parse(r!.result)).toMatchObject({ ok: true, code: 'ok', data: { zone: clinic.timezone } });

    // the number read back, and a yes split from a "hello?", from Vapi's own conversation, in Vapi's units
    // (secondsFromStart in seconds, duration in ms, a system line and tool entries in between, as a real call sends)
    const greeting = { role: 'bot', message: clinic.greeting, secondsFromStart: 1.12, duration: 3360 };
    const number = { role: 'user', message: 'I need a checkup for my dog. The number is 720 555 0172.', secondsFromStart: 5.2, duration: 3920.0009765625 };
    await post({ type: 'conversation-update', call, messages: [{ role: 'system', message: 'prompt', secondsFromStart: 0 }, greeting, number] });
    const asked = await post({ type: 'tool-calls', call, toolCallList: [{ id: 'tc_2', function: { name: 'verify_caller', arguments: JSON.stringify({ owner_name: null, pet_name: 'Biscuit', phone: '720 555 0172' }) } }] });
    expect(resultOf(asked)).toMatchObject({ code: 'confirm_number' });
    await post({ type: 'conversation-update', call, messages: [
      { role: 'system', message: 'prompt', secondsFromStart: 0 }, greeting, number,
      { role: 'tool_calls', secondsFromStart: 9.4 }, { role: 'tool_call_result', secondsFromStart: 9.8 },
      { role: 'bot', message: "That's 7 2 0, 5 5 5, 0 1 7 2?", secondsFromStart: 10.3, duration: 2560 },
      { role: 'user', message: 'Yes. Hello?', secondsFromStart: 14.1, duration: 959.9990234375 },
    ] });
    const named = await post({ type: 'tool-calls', call, toolCallList: [{ id: 'tc_3', function: { name: 'verify_caller', arguments: { owner_name: null, pet_name: 'Biscuit', phone: '720 555 0172' } } }] });
    expect(resultOf(named).code).toBe('owner_check');

    await post({ type: 'end-of-call-report', call, endedReason: 'customer-ended-call', durationSeconds: 42, cost: 0.0912 });
    await t.client.query(`select set_config('app.clinic_id', $1, false)`, [clinic.id]);
    const rows = (await t.client.query(`select c.engine, c.voice_flow, c.channel, c.voice_seconds, (select count(*)::int from call_segments s where s.call_id = c.id) as lines, (select engine from call_costs k where k.call_id = c.id) as cost_engine, (select voice_usd from call_costs k where k.call_id = c.id) as voice_usd from calls c where c.openai_session_id = 'vapi_vapi-call-1'`)).rows;
    expect(rows).toEqual([{ engine: 'vapi', voice_flow: 'tools', channel: 'web', voice_seconds: '42.00', lines: 4, cost_engine: 'vapi', voice_usd: '0.091200' }]);
  });

  it('records each line once from both of Vapi\'s list shapes, with the first audio and the wait for a tool answer', async () => {
    const c = { id: 'vapi-call-3', type: 'webCall' };
    const greeting = { role: 'bot', message: clinic.greeting, secondsFromStart: 1.12, duration: 3360 };
    const ask = { role: 'user', message: 'What time do you close today?', secondsFromStart: 5.2, duration: 1800 };
    const toolCall = { role: 'tool_calls', secondsFromStart: 7.4 };
    const toolResult = { role: 'tool_call_result', secondsFromStart: 7.5 };
    const answer = { role: 'bot', message: 'We close at six today.', secondsFromStart: 8.9, duration: 1500 };
    await post({ type: 'tool-calls', call: c, artifact: { messages: [{ role: 'system', message: 'prompt', secondsFromStart: 0 }, greeting, ask, toolCall] }, toolCallList: [{ id: 'tc_a', function: { name: 'clinic_now', arguments: {} } }] });
    await post({ type: 'conversation-update', call: c, messages: [greeting, ask] });
    await post({ type: 'conversation-update', call: c, messages: [{ ...greeting, message: 'Thanks for calling', secondsFromStart: 1.9, duration: 1200 }, { ...ask, duration: 2400 }, answer] });
    await post({ type: 'conversation-update', call: c, messages: [{ role: 'system', message: 'prompt', secondsFromStart: 0 }, greeting, ask, toolCall, toolResult, answer] });
    await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 12, cost: 0.02, artifact: { messages: [{ role: 'system', message: 'prompt', secondsFromStart: 0 }, greeting, ask, toolCall, toolResult, answer] } });
    await t.client.query(`select set_config('app.clinic_id', $1, false)`, [clinic.id]);
    const [row] = (await t.client.query(`select c.first_audio_ms, (select count(*)::int from call_segments s where s.call_id = c.id) as lines,
      (select result->>'wait_ms' from call_actions a where a.call_id = c.id and a.tool = 'answer_timing') as wait from calls c where c.openai_session_id = 'vapi_vapi-call-3'`)).rows;
    expect(row).toEqual({ first_audio_ms: 1120, lines: 3, wait: '1900' });
  });

  it('logs each message\'s kind and, at the end, the turns on Vapi\'s own clock: never a word (foundation A)', async () => {
    const c = { id: 'vapi-call-events', type: 'webCall' };
    const greeting = { role: 'bot', message: clinic.greeting, secondsFromStart: 1, duration: 2000 };
    const ask = { role: 'user', message: 'Hi, this is Maria Delgado, 303 555 0147. When do you close?', secondsFromStart: 4, duration: 2000 };
    const toolCall = { role: 'tool_calls', secondsFromStart: 6.5 };
    const answer = { role: 'bot', message: 'We close at six today.', secondsFromStart: 7.2, duration: 1500 };
    await post({ type: 'status-update', status: 'in-progress', call: c });
    await post({ type: 'tool-calls', call: c, artifact: { messages: [greeting, ask, toolCall] }, toolCallList: [{ id: 'tc_events', function: { name: 'clinic_now', arguments: {} } }] });
    await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 10, artifact: { messages: [greeting, ask, toolCall, answer] } });
    await t.client.query(`select set_config('app.clinic_id', $1, false)`, [clinic.id]);
    const rows = (await t.client.query(`select e.type, e.at_ms, e.item_id, e.path from call_events e join calls c on c.id = e.call_id where c.openai_session_id = 'vapi_vapi-call-events' order by e.seq`)).rows as { type: string; at_ms: number; item_id: string | null; path: string }[];
    expect(rows.map((r) => r.type)).toEqual(['vapi.status-update.in-progress', 'vapi.tool-calls', 'vapi.tool_call', 'vapi.end-of-call-report',
      'vapi.assistant.started', 'vapi.assistant.stopped', 'vapi.caller.started', 'vapi.caller.stopped', 'vapi.tool_calls', 'vapi.assistant.started', 'vapi.assistant.stopped']);
    expect(rows.find((r) => r.type === 'vapi.tool_call')?.item_id).toBe('tc_events');
    expect(rows.filter((r) => r.type.startsWith('vapi.caller') || r.type === 'vapi.assistant.started').map((r) => r.at_ms)).toEqual([1000, 4000, 6000, 7200]);
    expect(rows.every((r) => r.path === 'vapi/tools')).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/Maria|0147|close/);
    expect(vapiTurnEvents([])).toEqual([]);
  });

  it('refuses a clinic it does not know, as a result Vapi can say', async () => {
    const res = await post({ type: 'tool-calls', call: { id: 'vapi-call-2', type: 'webCall' }, toolCallList: [{ id: 'tc_9', function: { name: 'clinic_now', arguments: {} } }] }, TEST_SECRET, 'clinic_demo_unknown');
    expect(res.json()).toEqual({ results: [{ toolCallId: 'tc_9', error: 'This call cannot be helped here.' }] });
  });

  it('takes a new call only for a location on Vapi, and lets a call already going finish after it is switched back', async () => {
    const going = { id: 'vapi-oak-going', type: 'inboundPhoneCall', customer: { number: '+13035550147' }, monitor: { controlUrl: CONTROL } };
    expect(resultOf(await post({ type: 'tool-calls', call: going, toolCallList: [{ id: 'g1', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK)).ok).toBe(true);
    // switched back to our own engine: the call in progress carries on, a new one is refused (and said in Slack)
    oak = { ...oak, voiceEngine: 'gpt-realtime' };
    try {
      expect(resultOf(await post({ type: 'tool-calls', call: going, toolCallList: [{ id: 'g2', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK)).ok).toBe(true);
      const fresh = await post({ type: 'tool-calls', call: { id: 'vapi-oak-new', type: 'inboundPhoneCall' }, toolCallList: [{ id: 'n1', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK);
      expect(fresh.json()).toEqual({ results: [{ toolCallId: 'n1', error: 'This call cannot be helped here.' }] });
      expect(alerts.some((a) => a.includes('new call for a location that is not on Vapi') && a.endsWith(`[${OAK}]`))).toBe(true);
    } finally { oak = { ...oak, voiceEngine: 'vapi' }; }
    await post({ type: 'end-of-call-report', call: going, endedReason: 'customer-ended-call', durationSeconds: 20 }, LOCATION_SECRET, OAK);
  });

  it('H3: a call Vapi ends itself (a pipeline error) is recorded as provider_ended and pages; the caller\'s own hang-up does not', async () => {
    const before = allAlerts.length;
    const c = { id: 'vapi-call-h3', type: 'inboundPhoneCall', customer: { number: '+13035550147' } };
    await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'h3', function: { name: 'clinic_now', arguments: {} } }] });
    await post({ type: 'end-of-call-report', call: c, endedReason: 'pipeline-error-openai-llm-failed', durationSeconds: 40, artifact: { messages: [] } });
    const mine = { id: 'vapi-call-h3-caller', type: 'inboundPhoneCall', customer: { number: '+13035550147' } };
    await post({ type: 'tool-calls', call: mine, toolCallList: [{ id: 'h3b', function: { name: 'clinic_now', arguments: {} } }] });
    await post({ type: 'end-of-call-report', call: mine, endedReason: 'customer-ended-call', durationSeconds: 40, artifact: { messages: [] } });
    await t.client.query(`select set_config('app.clinic_id', $1, false)`, [clinic.id]);
    const rows = (await t.client.query(`select openai_session_id as s, close_reason as r from calls where openai_session_id in ('vapi_vapi-call-h3', 'vapi_vapi-call-h3-caller') order by openai_session_id`)).rows;
    expect(rows).toEqual([{ s: 'vapi_vapi-call-h3', r: 'provider_ended' }, { s: 'vapi_vapi-call-h3-caller', r: 'customer-ended-call' }]);
    expect(allAlerts.slice(before)).toEqual([expect.stringMatching(/^Vapi ended a live call itself \(pipeline-error-openai-llm-failed\).*\[/)]);
  });

  it('H4: a location not marked internal takes no Vapi call (zero data retention is a paid add-on): refused, said why, so it goes to our own engine', async () => {
    // the internal mark is the provisioning's demo-clinic setting, on; an ordinary location has none, or has it off
    for (const [n, demoClinic] of [[1, undefined], [2, { enabled: false, baselineAt: null }]] as const) {
      const before = alerts.length;
      oak = { ...oak, demoClinic };
      try {
        const fresh = await post({ type: 'tool-calls', call: { id: `vapi-oak-not-internal-${n}`, type: 'inboundPhoneCall' }, toolCallList: [{ id: 'h4', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK);
        expect(fresh.json()).toEqual({ results: [{ toolCallId: 'h4', error: 'This call cannot be helped here.' }] });
        expect(alerts.slice(before)).toEqual([expect.stringMatching(/not marked internal.*zero data retention.*our own engine.*\[clinic_oak_vapi\]$/)]);
      } finally { oak = { ...oak, demoClinic: { enabled: true, baselineAt: null } }; }
    }
  });

  it('says the emergency script on the call at once and puts the caller through, through the call\'s control URL', async () => {
    controls.length = 0;
    const c = { id: 'vapi-oak-emergency', type: 'inboundPhoneCall', customer: { number: '+13035550163' }, monitor: { controlUrl: CONTROL } };
    await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'e1', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK);
    await post({ type: 'conversation-update', call: c, messages: [
      { role: 'bot', message: oak.greeting, secondsFromStart: 0.5, duration: 3000 },
      { role: 'user', message: "I've got chest pain right now and my left arm is numb.", secondsFromStart: 5, duration: 2500 },
    ] }, LOCATION_SECRET, OAK);
    const said = controls.find((x) => x.body.type === 'say');
    expect(said?.url).toBe(CONTROL);
    expect(said?.body).toMatchObject({ interruptAssistantEnabled: true });
    expect(String(said?.body.content)).toContain('911');
    expect(controls.some((x) => x.body.type === 'add-message' && (x.body.message as { role: string }).role === 'system')).toBe(true);
    // the on-call line, as on our own engines (DEMO_CLINIC's emergency route)
    expect(controls.find((x) => x.body.type === 'transfer')?.body.destination).toEqual({ type: 'number', number: '+13035550199' });
    await post({ type: 'end-of-call-report', call: c, endedReason: 'assistant-forwarded-call', durationSeconds: 30, cost: 0.05 }, LOCATION_SECRET, OAK);
    await t.client.query(`select set_config('app.clinic_id', $1, false)`, [OAK]);
    const [row] = (await t.client.query(`select outcome, emergency_flag, engine from calls where openai_session_id = 'vapi_vapi-oak-emergency'`)).rows;
    expect(row).toEqual({ outcome: 'emergency', emergency_flag: true, engine: 'vapi' });
  });

  it('tells the assistant each call\'s own facts as it opens: the clinic\'s date and the caller ID, once (note 45, V1 and V2)', async () => {
    controls.length = 0;
    // a phone call with caller ID: the facts go through the control URL as a system message that starts no reply
    // the vet test clinic: the number question comes with the caller ID's last four digits
    const c = { id: 'vapi-oak-facts', type: 'inboundPhoneCall', customer: { number: '+13035550147' }, monitor: { controlUrl: CONTROL } };
    await post({ type: 'status-update', status: 'in-progress', call: c });
    await post({ type: 'conversation-update', call: c, messages: [{ role: 'bot', message: clinic.greeting, secondsFromStart: 0.5, duration: 3000 }] });
    const facts = controls.filter((x) => x.body.type === 'add-message');
    expect(facts).toHaveLength(1);
    expect(facts[0]!.body.triggerResponseEnabled).toBe(false);
    const content = String((facts[0]!.body.message as { content: string }).content);
    expect(content).toMatch(/^Call facts\. Today at the clinic is \w+, \w+ \d+ \(\d{4}-\d{2}-\d{2}\)/);
    expect(content).toContain('ending 0147');
    expect(content).not.toContain('no caller ID');
    // the tools have the caller ID too: a lookup with no number given is under the caller's own
    const r = resultOf(await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'f1', function: { name: 'clinic_now', arguments: {} } }] }));
    expect(r.say ?? '').not.toContain('Call facts');
    await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 10 });
    await t.client.query(`select set_config('app.clinic_id', $1, false)`, [clinic.id]);
    const [row] = (await t.client.query(`select from_hash is not null as has_from from calls where openai_session_id = 'vapi_vapi-oak-facts'`)).rows;
    expect(row).toEqual({ has_from: true });

    // no control URL in the messages: the facts go with the first tool result instead, and only once
    controls.length = 0;
    const d = { id: 'vapi-oak-facts-2', type: 'inboundPhoneCall', customer: { number: '+13035550148' } };
    const first = resultOf(await post({ type: 'tool-calls', call: d, toolCallList: [{ id: 'g1', function: { name: 'clinic_now', arguments: {} } }] }));
    // the guards' notes go with the result as a note, never mixed into its words (G7)
    expect(first.note ?? '').toContain('Call facts. Today at the clinic is');
    expect(first.note ?? '').toContain('ending 0148');
    const second = resultOf(await post({ type: 'tool-calls', call: d, toolCallList: [{ id: 'g2', function: { name: 'clinic_now', arguments: {} } }] }));
    expect(second.note ?? '').not.toContain('Call facts');
    expect(controls).toEqual([]);
    await post({ type: 'end-of-call-report', call: d, endedReason: 'customer-ended-call', durationSeconds: 5 });
  });

  it('the call facts carry the clinic\'s date, its time and whether it is open, from the one builder every path uses (foundation A, item 5)', async () => {
    // Monday, March 1, 2027 at the vet test clinic (Denver): 10 AM open, 8 PM closed. A day after this file's other calls,
    // so the calls live at once (counted back from the call's own clock) are only this test's
    const factsAt = async (id: string, local: string) => {
      clock = zonedInstant('2027-03-01', local, clinic.timezone);
      controls.length = 0;
      const c = { id, type: 'inboundPhoneCall', customer: { number: '+13035550149' }, monitor: { controlUrl: CONTROL } };
      await post({ type: 'status-update', status: 'in-progress', call: c });
      await post({ type: 'conversation-update', call: c, messages: [{ role: 'bot', message: clinic.greeting, secondsFromStart: 0.5, duration: 3000 }] });
      const [sent] = controls.filter((x) => x.body.type === 'add-message');
      await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 5 });
      clock = null;
      return String((sent!.body.message as { content: string }).content);
    };
    const open = await factsAt('vapi-oak-facts-open', '10:00');
    expect(open).toContain('Today at the clinic is Monday, March 1 (2027-03-01)');
    // a time on the hour as Vapi's voice says it right (forVapiVoice, V3): "10 AM", never "10:00 AM"
    expect(open).toContain('It\'s 10 AM on Monday, March 1, clinic time (MST).');
    expect(open).toContain('The clinic is open until 6 PM.');
    expect(open).toContain('ending 0149');
    const closed = await factsAt('vapi-oak-facts-closed', '20:00');
    expect(closed).toContain('It\'s 8 PM on Monday, March 1, clinic time (MST).');
    expect(closed).toContain('The clinic is closed; it opens at 8 AM on Tuesday, March 2.');
  });

  it('counts the Vapi calls live at once, keeps the day\'s peak and says it once at 70% of the limit', async () => {
    const ids = ['live-1', 'live-2', 'live-3', 'live-4'];
    for (const id of ids) await post({ type: 'status-update', status: 'in-progress', call: { id } }, LOCATION_SECRET, OAK);
    const now = await vapiConcurrency(t.db, new Date());
    expect(now.live).toBeGreaterThanOrEqual(4);
    expect(now.todayPeak).toBeGreaterThanOrEqual(4);
    // 3 of 4 is the alert: once a day (UTC), however many more come, whichever call of this file reached it first
    expect(now.alertedAt).not.toBeNull();
    expect(allAlerts.filter((a) => a.startsWith('Vapi calls at the same moment')).length).toBe(1);
    for (const id of ids) await post({ type: 'status-update', status: 'ended', call: { id } }, LOCATION_SECRET, OAK);
    const after = await vapiConcurrency(t.db, new Date());
    expect(after.live).toBe(now.live - 4);
    expect(after.todayPeak).toBe(now.todayPeak);
  });

  it('counts its live calls for a restart\'s drain: from the call\'s start to Vapi\'s end, a call that ended no longer', async () => {
    const before = vapi.liveCalls();
    for (const id of ['drain-1', 'drain-2']) await post({ type: 'status-update', status: 'in-progress', call: { id } }, LOCATION_SECRET, OAK);
    expect(vapi.liveCalls()).toBe(before + 2);
    await post({ type: 'status-update', status: 'ended', call: { id: 'drain-1' } }, LOCATION_SECRET, OAK);
    expect(vapi.liveCalls()).toBe(before + 1);
    await post({ type: 'end-of-call-report', call: { id: 'drain-2' }, endedReason: 'customer-ended-call', durationSeconds: 5 }, LOCATION_SECRET, OAK);
    expect(vapi.liveCalls()).toBe(before);
    await post({ type: 'end-of-call-report', call: { id: 'drain-1' }, endedReason: 'customer-ended-call', durationSeconds: 5 }, LOCATION_SECRET, OAK);
  });

  it('reads a transfer target and a script the way Vapi\'s control URL takes them', () => {
    expect(vapiDestination('tel:+13035550199')).toEqual({ type: 'number', number: '+13035550199' });
    expect(vapiDestination('sip:frontdesk@pbx.example.com')).toEqual({ type: 'sip', sipUri: 'sip:frontdesk@pbx.example.com' });
    expect(vapiDestination('mailto:x')).toBeNull();
    expect(quotedLines('Say: "Call 911 now." Then "Stay on the line."')).toBe('Call 911 now. Stay on the line.');
    expect(quotedLines('The caller used insulting language.')).toBe('');
  });

  it('follows no redirect from a control address: a redirect is a failure, said to the team, never thrown into the call', async () => {
    controls.length = 0; redirectModes.length = 0; alerts.length = 0;
    const c = { id: 'vapi-oak-redirect', type: 'inboundPhoneCall', monitor: { controlUrl: 'https://phone-call-websocket.vapi.ai/redirect-me/control' } };
    await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'r1', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK);
    await post({ type: 'conversation-update', call: c, messages: [{ role: 'user', message: "I've got chest pain right now and my left arm is numb.", secondsFromStart: 5, duration: 2500 }] }, LOCATION_SECRET, OAK);
    expect(redirectModes.length).toBeGreaterThan(0);
    expect(new Set(redirectModes)).toEqual(new Set(['error']));
    expect(controls).toEqual([]);
    expect(alerts.some((a) => a.includes('could not be'))).toBe(true);
    await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 5 }, LOCATION_SECRET, OAK);
  });

  it('never sends a control command to a host that is not Vapi\'s', async () => {
    controls.length = 0;
    const c = { id: 'vapi-oak-evil', type: 'inboundPhoneCall', monitor: { controlUrl: 'https://evil.example.com/control' } };
    await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'v1', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK);
    await post({ type: 'conversation-update', call: c, messages: [{ role: 'user', message: "I've got chest pain right now and my left arm is numb.", secondsFromStart: 5, duration: 2500 }] }, LOCATION_SECRET, OAK);
    expect(controls).toEqual([]);
    // without a control URL, the script goes with the next tool result, as before
    const next = resultOf(await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'v2', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK));
    expect(next.note ?? '').toContain('911');
    await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 5 }, LOCATION_SECRET, OAK);
  });

  it('FND-1108-5: the hospital, the 911 line, the text offer and a transfer line are never corrected over the voice (EN and ES)', async () => {
    const c = { id: 'vapi-oak-emergency-lines', type: 'inboundPhoneCall', customer: { number: '+13035550165' }, monitor: { controlUrl: CONTROL } };
    await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'h1', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK);
    controls.length = 0;
    for (const line of [
      'Please take your pet to Front Range Pet Emergency at 1200 Larkspur Avenue, Denver right away. If a person is hurt or in danger, call 911. Shall I text you the address?',
      'Por favor lleve a su mascota a Front Range Pet Emergency de inmediato. Si una persona está herida o en peligro, llame al 911. ¿Le envío la dirección por mensaje?',
      "I'm connecting you now.",
    ]) await post({ type: 'transcript', transcriptType: 'final', role: 'assistant', transcript: line, call: c }, LOCATION_SECRET, OAK);
    expect(controls.filter((x) => x.body.type === 'say')).toEqual([]);
    await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 5 }, LOCATION_SECRET, OAK);
  });

  it('FND-1108-5 / LC-1: a 911 line with an unbacked "booked" claim in it is never interrupted; the correction waits for the line (review pass 4, EN and ES)', async () => {
    for (const [id, phone, danger, line] of [
      ['vapi-oak-911-claim', '+13035550166', 'My husband collapsed and is not breathing.', 'I have booked you in for later. Please hang up and call 9-1-1 now.'],
      ['vapi-oak-911-claim-es', '+13035550167', 'Mi esposo se desmayó y no respira.', 'Ya le reservé una cita para más tarde. Cuelgue y llame al 9-1-1 ahora.'],
    ] as const) {
      const c = { id, type: 'inboundPhoneCall', customer: { number: phone }, monitor: { controlUrl: CONTROL } };
      await post({ type: 'tool-calls', call: c, toolCallList: [{ id: `${id}-1`, function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK);
      await post({ type: 'conversation-update', call: c, messages: [{ role: 'user', message: danger, secondsFromStart: 2, duration: 2000 }] }, LOCATION_SECRET, OAK);
      controls.length = 0;
      await post({ type: 'transcript', transcriptType: 'final', role: 'assistant', transcript: line, call: c }, LOCATION_SECRET, OAK);
      expect(controls.filter((x) => x.body.interruptAssistantEnabled === true)).toEqual([]);
      await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 5 }, LOCATION_SECRET, OAK);
    }
  });

  it('FND-1108-5: the assistant says "booked" with no booking: corrected over the voice as soon as Vapi has the words, never with the next tool result', async () => {
    controls.length = 0;
    const c = { id: 'vapi-oak-claim', type: 'inboundPhoneCall', customer: { number: '+13035550164' }, monitor: { controlUrl: CONTROL } };
    await post({ type: 'tool-calls', call: c, toolCallList: [{ id: 'k1', function: { name: 'clinic_now', arguments: {} } }] }, LOCATION_SECRET, OAK);
    controls.length = 0;
    await post({ type: 'transcript', transcriptType: 'final', role: 'assistant', transcript: "Great, I've booked you in for Thursday at 9.", call: c }, LOCATION_SECRET, OAK);
    const said = controls.find((x) => x.body.type === 'say');
    expect(said?.body).toMatchObject({ interruptAssistantEnabled: true });
    expect(String(said?.body.content)).toContain("Sorry, that isn't done yet.");
    // the same line in the conversation later is not corrected a second time
    controls.length = 0;
    await post({ type: 'conversation-update', call: c, messages: [{ role: 'bot', message: "Great, I've booked you in for Thursday at 9.", secondsFromStart: 3, duration: 2000 }] }, LOCATION_SECRET, OAK);
    expect(controls.filter((x) => x.body.type === 'say')).toEqual([]);
    await post({ type: 'end-of-call-report', call: c, endedReason: 'customer-ended-call', durationSeconds: 5 }, LOCATION_SECRET, OAK);
  });
});

/** A Vapi address carrying a user name (and password): built with URL, so the source holds no address-like text. */
function withCredentials(user: string, password: string): string {
  const u = new URL('https://phone.vapi.ai/call-x/control');
  u.username = user;
  u.password = password;
  return u.toString();
}

describe('the control address a Vapi message may carry (CodeQL #20: checked, then trusted)', () => {
  it('takes only https on vapi.ai or a subdomain, with no credentials and the default port', () => {
    expect(vapiControlUrl('https://phone-call-websocket.aws-us-west-2-backend-production1.vapi.ai/call-x/control')).toBe('https://phone-call-websocket.aws-us-west-2-backend-production1.vapi.ai/call-x/control');
    expect(vapiControlUrl('https://vapi.ai/call-x/control')).toBe('https://vapi.ai/call-x/control');
    expect(vapiControlUrl('https://PHONE.Vapi.AI:443/call-x/control')).toBe('https://phone.vapi.ai/call-x/control');
    for (const bad of [
      'https://evilvapi.ai/call-x/control',
      'https://vapi.ai.evil.com/call-x/control',
      'http://phone.vapi.ai/call-x/control',
      withCredentials('user', 'pass'),
      withCredentials('user', ''),
      'https://phone.vapi.ai:8443/call-x/control',
      'https://phone.vapi.ai.:444/x',
      'javascript:alert(1)',
      'not a url',
      '',
    ]) expect(vapiControlUrl(bad), bad).toBeNull();
    expect(vapiControlUrl(undefined)).toBeNull();
    expect(vapiControlUrl(42)).toBeNull();
  });
});

// V3 (2026-11-18): Vapi's voice formatting writes a time with a space ("8 30 AM"): the record reads it as the clock time
describe('the record of a Vapi call', () => {
  it('keeps the assistant\'s times as clock times and the caller\'s words as they were said', () => {
    const lines = vapiRecordLines([
      { role: 'bot', message: 'I have 8, 8 30 or 9 AM with Doctor Maya Chen.', secondsFromStart: 1, duration: 2000 },
      { role: 'user', message: 'The 8 30 one, my number is 555 0123.', secondsFromStart: 4, duration: 2000 },
    ]);
    expect(lines.map((l) => l.text)).toEqual(['I have 8, 8:30 or 9 AM with Doctor Maya Chen.', 'The 8 30 one, my number is 555 0123.']);
  });
});
