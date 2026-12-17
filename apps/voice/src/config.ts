// SPDX-License-Identifier: AGPL-3.0-only
import { VAPI_FREE_CONCURRENCY } from '@attendra/core';
import { z } from 'zod';

// an empty line in .env (TWILIO_AUTH_TOKEN=) means not set
const blank = (v: unknown) => (v === '' ? undefined : v);
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blank, schema.optional());
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'] as const;

/** Validated once at boot, so a missing secret stops the process instead of the first call. */
const Env = z.object({
  PORT: z.preprocess(blank, z.coerce.number().int().min(1).max(65535).default(8080)),
  DATABASE_URL: z.string().url(),
  ATTENDRA_DATA_KEY: z.string().min(40, 'ATTENDRA_DATA_KEY must be 32 random bytes, base64'),
  /** Optional data keys with ids, "kid:base64,...": the first encrypts new values (key rotation, FND-1216-8). */
  ATTENDRA_DATA_KEYRING: z.string().optional(),
  /** The calls at once this box held in its load test: at 70% of it the team hears capacity_high (batch J). Unset: not watched. */
  ATTENDRA_CAPACITY_CALLS: z.coerce.number().int().positive().optional(),
  OPENAI_API_KEY: z.string().min(1),
  // phone calls need the webhook secret, texts need Twilio; browser test calls need neither
  OPENAI_WEBHOOK_SECRET: optional(z.string().startsWith('whsec_').min(10)),
  GPT_LIVE_MODEL: z.preprocess(blank, z.string().default('gpt-live-1')),
  // the second engine, OpenAI's Realtime API, and which engine answers a clinic the operator has not given one
  ATTENDRA_REALTIME_MODEL: z.preprocess(blank, z.string().default('gpt-realtime-2.1')),
  ATTENDRA_VOICE_ENGINE: z.preprocess(blank, z.enum(['gpt-live', 'gpt-realtime']).default('gpt-live')),
  ATTENDRA_BACKEND_MODEL: z.preprocess(blank, z.string().default('gpt-6-luna')),
  // how hard the backend model thinks, for every request and for simple turns only; unset, the model's own defaults
  ATTENDRA_BACKEND_EFFORT: optional(z.enum(EFFORTS)),
  ATTENDRA_BACKEND_SIMPLE_MODEL: optional(z.string().min(1)),
  ATTENDRA_BACKEND_SIMPLE_EFFORT: optional(z.enum(EFFORTS)),
  // OpenAI's processing tier for the backend ('fast' is priority processing, at twice the price); unset, the default
  ATTENDRA_BACKEND_SERVICE_TIER: optional(z.enum(['default', 'fast', 'priority', 'flex'])),
  // the model a round that timed out or errored is retried on, once; 'none' for no retry
  ATTENDRA_BACKEND_FALLBACK_MODEL: z.preprocess(blank, z.string().default('gpt-6.1-terra')),
  ATTENDRA_EMBEDDING_MODEL: z.preprocess(blank, z.string().default('text-embedding-3-small')),
  TWILIO_ACCOUNT_SID: optional(z.string().startsWith('AC').min(10)),
  TWILIO_AUTH_TOKEN: optional(z.string().min(1)),
  // this service's public https address: Twilio sends text replies (STOP) and delivery reports to it
  ATTENDRA_VOICE_PUBLIC_URL: optional(z.string().url()),
  ATTENDRA_SMS_DAILY_CAP: z.preprocess(blank, z.coerce.number().int().min(1).max(100_000).default(150)),
  ATTENDRA_SMS_MONTHLY_CAP: z.preprocess(blank, z.coerce.number().int().min(1).max(1_000_000).default(2000)),
  VOICE_INTERNAL_TOKEN: optional(z.string().min(32, 'VOICE_INTERNAL_TOKEN must be at least 32 characters')),
  BROWSER_CALL_MAX_SECONDS: z.preprocess(blank, z.coerce.number().int().min(30).max(1800).default(900)),
  // where alerts go: a Slack incoming webhook for the people who run Attendra; without it they are only logged
  ATTENDRA_SLACK_WEBHOOK_URL: optional(z.string().url().startsWith('https://hooks.slack.com/')),
  // the dashboard's address: an alert about a call links it (<PUBLIC_URL>/c/<clinic>/calls/<call>); unset, no link
  PUBLIC_URL: optional(z.string().url()),
  // the test clinics only (the bake-off's): a deployment-wide secret a Vapi assistant may send to /webhooks/vapi/v1/events;
  // every location on Vapi has its own (batch 6), so the route is there without it
  VAPI_SERVER_SECRET: optional(z.string().min(32, 'VAPI_SERVER_SECRET must be at least 32 characters')),
  // calls Vapi takes at the same moment on this subscription (free 4, Core 10, +1 per line bought): the alert is at 70%
  VAPI_MAX_CONCURRENCY: z.preprocess(blank, z.coerce.number().int().min(1).max(1000).default(VAPI_FREE_CONCURRENCY)),
  // gpt-realtime on the tools path: a likely lookup runs before the reply (call speed, 2026-11-19). On unless 'off'
  ATTENDRA_LOOKUP_AHEAD: z.preprocess(blank, z.enum(['on', 'off']).default('on')),
  LOG_LEVEL: z.preprocess(blank, z.string().default('info')),
});
export type Env = z.infer<typeof Env>;

export function loadEnv(source = process.env): Env {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    throw new Error(`invalid environment: ${parsed.error.issues.map((i) => `${i.path.join('.')} (${i.message})`).join(', ')}`);
  }
  if (!parsed.data.TWILIO_ACCOUNT_SID !== !parsed.data.TWILIO_AUTH_TOKEN) throw new Error('invalid environment: set both TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN, or neither');
  return parsed.data;
}
