// SPDX-License-Identifier: AGPL-3.0-only
import { type PlannerSpeed, ResponsesPlanner } from '@attendra/agent';
import {
  CallEventLog, CallRepository, CallSummaryRepository, claimDelivery, clinicById, clinicForNumber, type Database, demoUsage, type PhiCipher,
  PostgresAuditLog, PostgresPatientDirectory, PostgresTaskQueue, throttledNotify, vapiCallEnded, vapiCallLive, vapiSecretHashOf, vapiSecretMatches,
  recordHandoff,
} from '@attendra/db';
import { callUsNumber, isDropped, type KnowledgeBase, PACKS, readablePhone, speakSlot, VAPI_FREE_CONCURRENCY } from '@attendra/core';
import type { Alerter, Logger } from '@attendra/observability';
import { eventSink, type JobQueue, noJobs, SMS_STATUSES } from '@attendra/worker/queue';
import { BuiltinScheduler } from '@attendra/scheduling';
import { confirmByReply, recordSmsStanding, smsKeyword, smsStatusUrl, twilioSender, TwilioMessenger, TwilioPhoneLine } from '@attendra/telephony';
import { EngineRouter, GptLiveEngine, RealtimeEngine, SimulatedEngine, type ToolsBackend } from '@attendra/voice-engine';
import OpenAI from 'openai';
import twilio from 'twilio';
import { LiveRegistry } from './live';
import { buildServer, type IncomingCall, type VoiceDeps } from './server';
import { simulatedCallFor } from './simulated-calls';

export interface VoiceRuntime {
  db: Database;
  cipher: PhiCipher;
  openaiApiKey: string;
  /** Phone calls arrive as signed webhooks; without the secret every delivery is refused. */
  webhookSecret?: string;
  log: Logger;
  /** Where alerts go (Slack); without it they are only logged. */
  alerts?: Alerter;
  /** The calls at once this box held in its load test: at 70% of it the team hears capacity_high. */
  capacityCalls?: number;
  liveModel: string;
  /** OpenAI's Realtime model, the second engine; and which engine answers a clinic that has not been given one. */
  realtimeModel?: string;
  defaultEngine?: 'gpt-live' | 'gpt-realtime';
  backendModel: string;
  /** The backend's reasoning effort, and a faster setting for simple turns; unset, the model's defaults. */
  backendSpeed?: PlannerSpeed;
  /** Without it, texts are recorded as not sent and the call carries on. */
  twilio?: { accountSid: string; authToken: string };
  /** This service's public address, which Twilio calls with replies and delivery reports. Without it they are not taken. */
  publicUrl?: string;
  /** Texts one clinic may send in 24 hours. */
  smsDailyCap?: number;
  smsMonthlyCap?: number;
  internalToken?: string;
  browserCallMaxSeconds?: number;
  /** Where a closed call is announced, so the worker summarises it. */
  jobs?: JobQueue;
  /** Scripted calls with no audio and no model, started from the dashboard. The local demo turns them on. */
  simulatedCalls?: boolean;
  /** The clinic's own documents, searched by the assistant. */
  knowledge?: KnowledgeBase;
  /**
   * VAPI_SERVER_SECRET: the deployment-wide secret of /webhooks/vapi/v1/events, for the test clinics only (the bake-off's).
   * Every location on Vapi has its own (vapi_secrets), so the route is there with or without it.
   */
  vapiSecret?: string;
  /** VAPI_MAX_CONCURRENCY: Vapi calls this subscription takes at once (the free tier's 4 by default), for the 70% alert. */
  vapiMaxConcurrency?: number;
  /** gpt-realtime on the tools path: run a likely lookup before the reply. On by default (ATTENDRA_LOOKUP_AHEAD=off turns it off). */
  lookupAhead?: boolean;
}

/**
 * GPT-Live's Responses backend on the tools path (path B): the deployment's backend model and tier, as the planner has
 * them, with little reasoning (a tool call and a sentence). No setting of its own, so switching a clinic needs no .env change.
 */
const toolsBackend = (rt: VoiceRuntime): ToolsBackend => ({
  model: rt.backendModel,
  effort: 'low',
  ...(rt.backendSpeed?.tier === 'fast' || rt.backendSpeed?.tier === 'priority' ? { tier: 'priority' as const } : rt.backendSpeed?.tier === 'flex' ? { tier: 'flex' as const } : {}),
});

/** The voice service wired to Postgres, OpenAI and Twilio. main.ts and the local demo both use it. */
export function createVoiceApp(rt: VoiceRuntime) {
  const openai = new OpenAI({ apiKey: rt.openaiApiKey, webhookSecret: rt.webhookSecret ?? null });
  return buildServer(wire(rt, {
    verifyWebhook: async (raw, headers) => (await openai.webhooks.unwrap(raw, headers as Record<string, string>)) as unknown as IncomingCall,
    engine: new EngineRouter({ 'gpt-live': new GptLiveEngine(openai, rt.liveModel, undefined, toolsBackend(rt)), 'gpt-realtime': new RealtimeEngine(openai, rt.realtimeModel) }, rt.defaultEngine ?? 'gpt-live'),
    planner: new ResponsesPlanner(openai, rt.backendModel, undefined, undefined, rt.backendSpeed, {}, { intent: true }),
  }));
}

/**
 * The voice service with no OpenAI at all: only simulated calls, for the local demo
 * without a key and for the e2e suite. It takes no phone or browser calls.
 */
export function createSimulatedVoiceApp(rt: Omit<VoiceRuntime, 'openaiApiKey' | 'webhookSecret' | 'liveModel' | 'realtimeModel' | 'defaultEngine' | 'backendModel' | 'backendSpeed' | 'simulatedCalls'>) {
  const engine = new SimulatedEngine();
  return buildServer(wire({ ...rt, simulatedCalls: false }, {
    verifyWebhook: async () => { throw new Error('this voice service takes no phone calls'); },
    engine,
    planner: { plan: async () => ({ say: null }) },
  }, engine));
}

function wire(rt: Omit<VoiceRuntime, 'openaiApiKey' | 'liveModel' | 'realtimeModel' | 'defaultEngine' | 'backendModel' | 'backendSpeed'>, parts: Pick<VoiceDeps, 'verifyWebhook' | 'engine' | 'planner'>, simulated?: SimulatedEngine): VoiceDeps {
  const { db, cipher } = rt;
  const calls = new CallRepository(db, cipher);
  const summaries = new CallSummaryRepository(db, cipher);
  const directory = new PostgresPatientDirectory(db, cipher);
  const clinicNumbers = new Map<string, string>();
  // texts go out from the clinic's main number, whichever line was dialled
  const remember = (config: unknown) => {
    if (config) clinicNumbers.set((config as { id: string }).id, (config as { phoneNumbers: string[] }).phoneNumbers[0]!);
    return config;
  };
  const sim = simulated ?? (rt.simulatedCalls ? new SimulatedEngine() : null);

  // "Live now" on the dashboard hears when a call starts, ends or moves on, instead of asking every few seconds
  const liveNotice = throttledNotify(db, 500, (err) => rt.log.warn({ err: { message: (err as Error).message } }, 'live notice not sent'));
  return {
    ...parts,
    live: new LiveRegistry(undefined, undefined, (clinicId) => liveNotice(clinicId, 'live')),
    claimDelivery: (id) => claimDelivery(db, id, 'openai'),
    clinicForNumber: async (e164) => remember(await clinicForNumber(db, e164)),
    clinicById: async (id) => remember(await clinicById(db, id)),
    openCall: (clinicId, sessionId, from, channel, startedBy, calledAsLast4, how) => calls.open(clinicId, sessionId, from, channel, startedBy, calledAsLast4, how),
    // the earlier calls from this number, and the one first name on file for it, as a front desk's caller ID shows
    historyFor: async (clinicId, from, callId) => {
      const [calls, name] = await Promise.all([summaries.historyFor(clinicId, from, callId), directory.nameOnFile(clinicId, from, callId)]);
      return [name ? `Name on file for this number: ${name}.` : null, calls].filter(Boolean).join('\n') || null;
    },
    actionsFor: (clinicId, callId) => ({
      record: (a) => calls.recordAction(clinicId, callId, { tool: a.tool, argsRedacted: a.argsRedacted, result: a.result, taskRevision: a.revision, patientId: a.patientId }),
      // the handoff review loop (note 47): codes, and the excerpt already masked by the agent, encrypted here
      handoff: async (h) => { await recordHandoff(db, cipher, clinicId, callId, h); },
    }),
    alerts: rt.alerts,
    capacityCalls: rt.capacityCalls,
    // a demo clinic's use of its line today, for its limits (core demo-clinic.ts)
    demoUsage: (clinicId, from, day, at) => demoUsage(db, cipher, clinicId, from, day, at),
    // how a phone call ended, from Twilio's call status (note 48): a caller's hang-up is not a drop
    ...(rt.twilio ? { phoneLine: new TwilioPhoneLine(rt.twilio.accountSid, rt.twilio.authToken) } : {}),
    // the call's event log (foundation A): written every few seconds and at the end; a failed write is logged by name
    // and code only, and never reaches the call
    callEventsFor: (clinicId, callId, path) => new CallEventLog(db, clinicId, callId, path, {
      onError: (err) => rt.log.warn({ call_id: callId, err: { name: (err as Error).name, code: (err as { code?: string }).code } }, 'call events not written'),
    }),
    recorderFor: (clinicId, callId) => ({
      appendSegment: (s) => calls.appendSegment(clinicId, callId, s),
      close: async (c) => {
        // a call that dropped instead of ending is something to look at
        // (core isDropped, the one rule the daily digest uses too)
        if (isDropped(c.reason)) rt.alerts?.alert('call_dropped', `A call dropped before it ended (${c.reason}).`, { clinicId, callId });
        await calls.close(clinicId, callId, c);
        // the call record stands whatever happens to the queue; the summary can be redone
        await (rt.jobs ?? noJobs).callCompleted({ clinicId, callId }).catch((err: unknown) =>
          rt.log.warn({ call_id: callId, err: { message: (err as Error).message } }, 'could not queue the closed call for the worker'));
      },
    }),
    backend: {
      patients: directory,
      scheduler: new BuiltinScheduler(db, 'voice-agent', cipher),
      tasks: new PostgresTaskQueue(db, cipher),
      audit: new PostgresAuditLog(db),
      knowledge: rt.knowledge,
      events: rt.jobs ? eventSink(rt.jobs, (err) => rt.log.warn({ err: { message: (err as Error).message } }, 'could not queue an event')) : undefined,
      messenger: new TwilioMessenger(db, cipher, rt.twilio ? twilioSender(twilio(rt.twilio.accountSid, rt.twilio.authToken, { timeout: 5000 })) : null, (clinicId) => {
        const from = clinicNumbers.get(clinicId);
        if (!from) throw new Error(`no sending number known for clinic ${clinicId}`);
        return from;
      }, { dailyCap: rt.smsDailyCap, monthlyCap: rt.smsMonthlyCap, alerts: rt.alerts, log: rt.log, statusCallback: rt.publicUrl ? (clinicId) => smsStatusUrl(rt.publicUrl!, clinicId) : undefined }),
    },
    sms: rt.twilio && rt.publicUrl ? {
      authToken: rt.twilio.authToken,
      publicUrl: rt.publicUrl,
      inbound: async ({ to, from, body }) => {
        const clinic = (await clinicForNumber(db, to)) as { id: string; name: string; timezone: string; phoneNumbers: string[]; primaryLanguage: keyof typeof PACKS } | null;
        if (!clinic) return undefined;
        const word = smsKeyword(body);
        // Twilio answers STOP and START itself on these numbers: one reply is enough
        if (word === 'stop' || word === 'start') { await recordSmsStanding(db, cipher, clinic.id, from, word === 'stop' ? 'opted_out' : 'opted_in', 'keyword'); return undefined; }
        if (word === 'confirm') {
          // C to a reminder: the next visit it was about is confirmed, and the clinic's webhooks hear of it
          const visit = await confirmByReply(db, cipher, clinic.id, from);
          if (!visit) return PACKS[clinic.primaryLanguage].smsNoReplies({ clinicPhone: readablePhone(callUsNumber(clinic)) });
          if (rt.jobs) {
            await eventSink(rt.jobs, (err) => rt.log.warn({ err: { message: (err as Error).message } }, 'could not queue an event'))
              .emit(clinic.id, { type: 'appointment.confirmed', key: visit.id, data: { appointmentId: visit.id, patientId: visit.patientId, via: 'text' } });
          }
          return PACKS[clinic.primaryLanguage].smsConfirmed({ clinic: clinic.name, when: speakSlot(visit.startsAt, clinic.timezone, clinic.primaryLanguage) });
        }
        return PACKS[clinic.primaryLanguage].smsNoReplies({ clinicPhone: readablePhone(callUsNumber(clinic)) });
      },
      status: async (job) => {
        if (!(SMS_STATUSES as readonly string[]).includes(job.status)) return;
        await (rt.jobs ?? noJobs).smsStatus({ ...job, status: job.status as (typeof SMS_STATUSES)[number] });
      },
    } : undefined,
    log: rt.log,
    internalToken: rt.internalToken,
    vapi: {
      testSecret: rt.vapiSecret,
      secretMatches: async (clinicId, presented) => vapiSecretMatches(cipher, clinicId, presented, await vapiSecretHashOf(db, clinicId)),
      calls: { live: (id, at, alertAt) => vapiCallLive(db, id, at, alertAt), ended: (id, at) => vapiCallEnded(db, id, at) },
      maxConcurrency: rt.vapiMaxConcurrency ?? VAPI_FREE_CONCURRENCY,
    },
    lookupAhead: rt.lookupAhead,
    browserCallMaxSeconds: rt.browserCallMaxSeconds,
    simulator: sim ? { engine: sim, callFor: simulatedCallFor } : undefined,
  };
}
