// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';

const blank = (v: unknown) => (v === '' ? undefined : v);
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blank, schema.optional());

/** Validated once at boot. Without an OpenAI key the worker summarises from the call's facts alone. */
const Env = z.object({
  DATABASE_URL: z.string().url(),
  // the services' own role (migration 0051, docs/self-hosting.md): its queries never get past row-level
  // security. Unset, they run on DATABASE_URL, the owner's, as before. pg-boss stays on DATABASE_URL.
  ATTENDRA_SERVICE_DATABASE_URL: optional(z.string().url()),
  ATTENDRA_DATA_KEY: z.string().min(40, 'ATTENDRA_DATA_KEY must be 32 random bytes, base64'),
  /** Optional data keys with ids, "kid:base64,...": the first encrypts new values (key rotation, FND-1216-8). */
  ATTENDRA_DATA_KEYRING: z.string().optional(),
  OPENAI_API_KEY: optional(z.string().min(1)),
  ATTENDRA_SUMMARY_MODEL: z.preprocess(blank, z.string().default('gpt-6-luna')),
  ATTENDRA_EMBEDDING_MODEL: z.preprocess(blank, z.string().default('text-embedding-3-small')),
  // where Twilio reports delivery of texts: the voice service's public address
  ATTENDRA_VOICE_PUBLIC_URL: optional(z.string().url()),
  ATTENDRA_SMS_DAILY_CAP: z.preprocess(blank, z.coerce.number().int().min(1).max(100_000).default(150)),
  ATTENDRA_SMS_MONTHLY_CAP: z.preprocess(blank, z.coerce.number().int().min(1).max(1_000_000).default(2000)),
  // a Slack alert when a day's Twilio spend passes these dollars: texts, and the whole bill
  ATTENDRA_SPEND_ALERT_SMS_USD: z.preprocess(blank, z.coerce.number().positive().max(100_000).default(10)),
  ATTENDRA_SPEND_ALERT_TOTAL_USD: z.preprocess(blank, z.coerce.number().positive().max(100_000).default(25)),
  // a P0 page when the Twilio balance is under these dollars (read every hour): at $0 calls and texts stop
  ATTENDRA_TWILIO_BALANCE_ALERT: z.preprocess(blank, z.coerce.number().min(0).max(100_000).default(10)),
  // texts the team's decisions (a refill ready to pick up); without both, nothing is texted
  TWILIO_ACCOUNT_SID: optional(z.string().startsWith('AC').min(10)),
  TWILIO_AUTH_TOKEN: optional(z.string().min(1)),
  // the trunk calls come in on: its disaster recovery URL is the backup route, which the worker keeps in place
  TWILIO_TRUNK_SID: optional(z.string().startsWith('TK').min(10)),
  // where alerts go: a Slack incoming webhook for the people who run Attendra; without it they are only logged
  ATTENDRA_SLACK_WEBHOOK_URL: optional(z.string().url().startsWith('https://hooks.slack.com/')),
  // the dashboard's address: an alert about a call links it (<PUBLIC_URL>/c/<clinic>/calls/<call>); unset, no link
  PUBLIC_URL: optional(z.string().url()),
  LOG_LEVEL: z.preprocess(blank, z.string().default('info')),
});
export type Env = z.infer<typeof Env>;

export function loadEnv(source = process.env): Env {
  const parsed = Env.safeParse(source);
  if (!parsed.success) throw new Error(`invalid environment: ${parsed.error.issues.map((i) => `${i.path.join('.')} (${i.message})`).join(', ')}`);
  return parsed.data;
}
