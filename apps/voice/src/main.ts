// SPDX-License-Identifier: AGPL-3.0-only
import { clinicNameById, connect, createPhiCipher, KnowledgeRepository } from '@attendra/db';
import { HybridKnowledgeBase } from '@attendra/knowledge';
import { createAlerter, createLogger } from '@attendra/observability';
import { bossQueue, createBoss } from '@attendra/worker/queue';
import { embedderFromEnv } from '@attendra/worker/runtime';
import { loadEnv } from './config';
import { drainForRestart } from './drain';
import { createVoiceApp } from './runtime';
import { drainOf } from './server';

const env = loadEnv();
const log = createLogger({ name: 'voice', level: env.LOG_LEVEL });
const db = connect(env.DATABASE_URL, { onError: (code) => log.error({ code }, 'database connection error') });
// an alert about a clinic or a call names the clinic and links the call
const alerts = createAlerter({ webhookUrl: env.ATTENDRA_SLACK_WEBHOOK_URL, service: 'voice', log, appUrl: env.PUBLIC_URL, clinicName: async (id) => clinicNameById(db, id) });
process.on('unhandledRejection', (err) => { log.error({ err: { message: (err as Error)?.message } }, 'unhandled rejection'); alerts.alert('voice_error', `Unhandled error: ${(err as Error)?.message?.slice(0, 120) ?? 'unknown'}.`); });
// sends jobs only; the worker service runs them
const boss = createBoss({ connectionString: env.DATABASE_URL }, { producer: true });
boss.on('error', (err) => log.error({ err: { message: err.message } }, 'job queue error'));
await boss.start();
const app = createVoiceApp({
  db,
  cipher: createPhiCipher(env.ATTENDRA_DATA_KEY, env.ATTENDRA_DATA_KEYRING),
  openaiApiKey: env.OPENAI_API_KEY,
  webhookSecret: env.OPENAI_WEBHOOK_SECRET,
  log,
  alerts,
  capacityCalls: env.ATTENDRA_CAPACITY_CALLS,
  liveModel: env.GPT_LIVE_MODEL,
  realtimeModel: env.ATTENDRA_REALTIME_MODEL,
  defaultEngine: env.ATTENDRA_VOICE_ENGINE,
  backendModel: env.ATTENDRA_BACKEND_MODEL,
  backendSpeed: {
    effort: env.ATTENDRA_BACKEND_EFFORT,
    simple: env.ATTENDRA_BACKEND_SIMPLE_MODEL || env.ATTENDRA_BACKEND_SIMPLE_EFFORT ? { model: env.ATTENDRA_BACKEND_SIMPLE_MODEL, effort: env.ATTENDRA_BACKEND_SIMPLE_EFFORT } : undefined,
    tier: env.ATTENDRA_BACKEND_SERVICE_TIER,
    fallbackModel: env.ATTENDRA_BACKEND_FALLBACK_MODEL === 'none' ? undefined : env.ATTENDRA_BACKEND_FALLBACK_MODEL,
  },
  twilio: env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN ? { accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN } : undefined,
  publicUrl: env.ATTENDRA_VOICE_PUBLIC_URL,
  smsDailyCap: env.ATTENDRA_SMS_DAILY_CAP,
  smsMonthlyCap: env.ATTENDRA_SMS_MONTHLY_CAP,
  internalToken: env.VOICE_INTERNAL_TOKEN,
  vapiSecret: env.VAPI_SERVER_SECRET,
  vapiMaxConcurrency: env.VAPI_MAX_CONCURRENCY,
  lookupAhead: env.ATTENDRA_LOOKUP_AHEAD === 'on',
  browserCallMaxSeconds: env.BROWSER_CALL_MAX_SECONDS,
  jobs: bossQueue(boss),
  // the same embedding model as the worker indexed with (ATTENDRA_EMBEDDING_MODEL)
  knowledge: new HybridKnowledgeBase(new KnowledgeRepository(db), embedderFromEnv(env)),
});

await app.listen({ port: env.PORT, host: '0.0.0.0' });
log.info({ port: env.PORT, phone: !!env.OPENAI_WEBHOOK_SECRET, sms: !!env.TWILIO_ACCOUNT_SID, browser: !!env.VOICE_INTERNAL_TOKEN }, 'voice service listening');
// a restart is worth knowing: a deploy, or a crash the container came back from
alerts.note(`Voice service started: phone calls ${env.OPENAI_WEBHOOK_SECRET ? 'on' : 'OFF'}, texts ${env.TWILIO_ACCOUNT_SID ? 'on' : 'off'}.`);

// A restart lets the calls finish (drain.ts): new calls go to the backup route, the live ones end on their own, at most
// 10 minutes; a second signal or the deadline cuts what is left, with a goodbye. Docker must wait longer than that
// before it kills the container (stop_grace_period 11m in the production compose file).
const drain = drainOf(app);
let stopping = false;
async function stop(signal: string) {
  await drainForRestart(drain, { log, alerts, signal });
  // the calls are over; a close that hangs on a call cut a moment ago does not hold the exit
  await Promise.race([app.close(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
  await alerts.flush();
  await boss.stop({ graceful: true });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) {
      log.warn({ signal, live_calls: drain.liveCalls() }, 'restart: a second signal, the live calls are cut now');
      drain.force();
      return;
    }
    stopping = true;
    void stop(signal).catch((err: unknown) => log.error({ err: { message: (err as Error).message } }, 'restart: stopping failed')).finally(() => process.exit(0));
  });
}
