// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { VoiceEngineName } from './call-costs';
import { DEFAULT_VOICE } from './voices';

/**
 * Vapi as a location's backup voice engine (batch 6). Attendra's own engine is every clinic's default; a location is on
 * Vapi only when the operator switches it (provisioning `PUT clinics/:id/voice-engine {engine: 'vapi'}`). Vapi then hears
 * the caller, runs its model and speaks, and every decision is still ours: its function tools are our tools API
 * (apps/voice/src/vapi.ts), and its prompt is the same tools voice prompt, built from the clinic's settings.
 */

/** The OpenAI engines Attendra runs itself. */
export const OPENAI_ENGINES = ['gpt-live', 'gpt-realtime'] as const;
export type OpenAiEngine = (typeof OPENAI_ENGINES)[number];

/** Vapi's own voices that speak Spanish as well as English (voice version 2, automatic language): docs.vapi.ai/providers/voice/vapi-voices. */
export const VAPI_OWN_VOICES = ['Clara', 'Elliot', 'Emma', 'Godfrey', 'Kai', 'Layla', 'Naina', 'Neil', 'Nico', 'Sagar', 'Savannah', 'Sid'] as const;
/** ElevenLabs models Vapi offers; flash v2.5 is the fastest that speaks Spanish. */
export const ELEVENLABS_MODELS = ['eleven_flash_v2_5', 'eleven_turbo_v2_5', 'eleven_multilingual_v2'] as const;
/** Cartesia models Vapi offers (sonic-3 and later speak Spanish). */
export const CARTESIA_MODELS = ['sonic-3.5', 'sonic-3.6', 'sonic-3'] as const;

const voiceId = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_\-.]+$/, 'a voice id is letters, digits, dots, dashes and underscores');

/**
 * A location's voice on Vapi, when it is not the default (VAPI_DEFAULTS.voice in packages/voice-engine/src/vapi.ts). All
 * three are billed through Vapi: no key of ours at ElevenLabs or Cartesia. A Cartesia voice has no preset names, so its
 * id is copied from Vapi's Voice Library.
 */
export const VapiVoiceChoice = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('vapi'), voiceId: z.enum(VAPI_OWN_VOICES) }),
  z.object({ provider: z.literal('11labs'), voiceId, model: z.enum(ELEVENLABS_MODELS).optional() }),
  z.object({ provider: z.literal('cartesia'), voiceId, model: z.enum(CARTESIA_MODELS).optional() }),
]);
export type VapiVoiceChoice = z.infer<typeof VapiVoiceChoice>;

/**
 * What the engine keeps about a location's Vapi resources, in its settings: ids only, set by provisioning (never by
 * Settings, which keeps it as it is). The per-location secret Vapi sends with each request is not here: it is in
 * vapi_secrets (migration 0056), encrypted, with its hash for checking.
 */
export const VapiLink = z.object({
  assistantId: z.string().max(100).optional(),
  phoneNumberId: z.string().max(100).optional(),
  /** Where Twilio's Vapi trunk sends this location's calls (origination), for the hosting layer. */
  sipUri: z.string().max(300).optional(),
  /** When the assistant was last created or updated from the settings. */
  updatedAt: z.iso.datetime().optional(),
  /** A hash of what was last sent to Vapi: the settings changed since when it no longer matches. */
  syncedHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /**
   * The engine of ours that answers a call reaching our own SIP path while the location is on Vapi (Vapi full, or down:
   * Twilio's fallback), and the one to switch back to: the location's engine when it was switched to Vapi.
   */
  overflowEngine: z.enum(OPENAI_ENGINES).optional(),
  /** The location's own voice on Vapi; absent, the default. */
  voice: VapiVoiceChoice.optional(),
});
export type VapiLink = z.infer<typeof VapiLink>;

/**
 * The engine of ours a clinic's call uses when it reaches our own SIP path or a browser test call: its own choice, or,
 * while it is on Vapi, the engine it had before (absent: the deployment's default).
 */
export function openAiEngineOf(clinic: { voiceEngine?: VoiceEngineName; vapi?: { overflowEngine?: OpenAiEngine } }): OpenAiEngine | undefined {
  return clinic.voiceEngine === 'vapi' ? clinic.vapi?.overflowEngine : clinic.voiceEngine;
}

/**
 * Calls live at the same moment across every Vapi location (Vapi's limit is per subscription, not per clinic): the free
 * tier's 4 unless VAPI_MAX_CONCURRENCY says otherwise (Core package 10, +1 per line bought).
 */
export const VAPI_FREE_CONCURRENCY = 4;
/** The share of the limit at which the people who run Attendra are told (Slack), once a day. */
export const VAPI_ALERT_SHARE = 0.7;
/** How many live Vapi calls make the alert: 70% of the limit, rounded up (3 of 4, 7 of 10). */
export const vapiAlertAt = (limit: number) => Math.max(1, Math.ceil(limit * VAPI_ALERT_SHARE));
/** A Vapi call with no end heard after this long is no longer counted as live (its end-of-call report never came). */
export const VAPI_CALL_STALE_MS = 2 * 3_600_000;

/**
 * The test clinics (the bake-off's, the local demo's: made-up data) a Vapi assistant may reach with the deployment-wide
 * secret (VAPI_SERVER_SECRET). Every real location has its own secret.
 */
export const isVapiTestClinic = (clinicId: string) => clinicId.startsWith('clinic_bakeoff') || clinicId.startsWith('clinic_demo');

/**
 * H4: which clinics may use the Vapi path. Vapi's zero data retention is a paid add-on (its HIPAA add-on, $2,000 a month),
 * not part of our plan, so a caller's words would be kept at Vapi: only internal clinics may use it. Internal means a
 * test clinic (above) or one the operator marked as an internal demo clinic through provisioning (the demo-clinic
 * setting, on). The setting there but off is an ordinary clinic (review, 2026-11-29). Every other clinic stays on our
 * own engine (path A).
 */
export const vapiAllowed = (c: { id: string; demoClinic?: { enabled?: unknown } | unknown }): boolean =>
  isVapiTestClinic(c.id) || (c.demoClinic as { enabled?: unknown } | undefined)?.enabled === true;

/** Why a clinic is kept off Vapi, in the words a refusal, a log line and an alert carry (H4). */
export const VAPI_INTERNAL_ONLY = 'Only internal clinics use the Vapi path: Vapi\'s zero data retention is a paid add-on, so every other clinic stays on Attendra\'s own engine.';

/**
 * The voices a location on Vapi speaks with (note 46, items 1-3): ElevenLabs voices billed through Vapi, on
 * eleven_flash_v2_5, the fastest ElevenLabs model that speaks Spanish too. Three warm female front-desk voices and one
 * male voice, each a choice in Settings > Voice; a location that never chose one hears the male voice (the owner's
 * choice, 2026-11-18, V5: VAPI_DEFAULT_VOICE_ID). Never Vapi's own "Elliot".
 * `preview`: ElevenLabs' own sample of the voice (a public clip), played through our API by Settings > Voice; null when
 * it has none we know of, and the voice is heard on a Vapi call.
 */
export const VAPI_VOICE_MODEL = 'eleven_flash_v2_5' as const;
export const VAPI_VOICES = [
  { voiceId: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah', kind: 'female', sound: 'soft and warm', preview: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/EXAVITQu4vr4xnSDxMaL/01a3e33c-6e99-4ee7-8543-ff2216a32186.mp3' },
  { voiceId: 'XrExE9yKIg1WjnnlVkGX', name: 'Matilda', kind: 'female', sound: 'warm and friendly', preview: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/XrExE9yKIg1WjnnlVkGX/b930e18d-6b4d-466e-bab2-0ae97c6d8535.mp3' },
  { voiceId: 'cgSgspJ2msm6clMCkdW9', name: 'Jessica', kind: 'female', sound: 'bright and conversational', preview: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/cgSgspJ2msm6clMCkdW9/56a97bf8-b69b-448f-846c-c3a11683d45a.mp3' },
  { voiceId: 'iP95p4xoKVk53GoZ742B', name: 'Chris', kind: 'male', sound: 'casual and friendly', preview: null },
] as const satisfies readonly { voiceId: string; name: string; kind: 'female' | 'male'; sound: string; preview: string | null }[];
export type VapiVoice = (typeof VAPI_VOICES)[number];

/**
 * The voice a location on Vapi speaks with when it has chosen none: the male voice, Chris (the owner's choice,
 * 2026-11-18, V5). Before, it followed the kind of the clinic's own OpenAI voice even when that was only the starting
 * one (marin), so every location heard Sarah.
 */
export const VAPI_DEFAULT_VOICE_ID: string = VAPI_VOICES.find((v) => v.name === 'Chris')!.voiceId;
export const vapiDefaultVoice = (): VapiVoiceChoice => ({ provider: '11labs', voiceId: VAPI_DEFAULT_VOICE_ID, model: VAPI_VOICE_MODEL });

/** The OpenAI voices whose kind is known (female or male). */
const OPENAI_VOICE_KIND: Record<string, 'female' | 'male'> = {
  marin: 'female', coral: 'female', sage: 'female', shimmer: 'female', alloy: 'female',
  cedar: 'male', ash: 'male', ballad: 'male', echo: 'male', verse: 'male',
};

/**
 * The voice a location speaks with on Vapi (the owner's rule, 2026-11-19): its own Vapi voice when it chose one (Settings
 * > Voice); else, when the clinic picked its own voice (any but the starting marin, which every clinic has until it
 * changes it), the ElevenLabs voice of the same kind, so a choice it made is never changed (note 46, item 3); else the
 * default, Chris (V5). A clinic that picked marin itself can't be told from one that never chose: it hears the default.
 */
export function vapiVoiceOf(clinic: { voice?: string; vapi?: { voice?: VapiVoiceChoice } }): VapiVoiceChoice {
  if (clinic.vapi?.voice) return clinic.vapi.voice;
  const kind = clinic.voice && clinic.voice !== DEFAULT_VOICE ? OPENAI_VOICE_KIND[clinic.voice] : undefined;
  const same = kind ? VAPI_VOICES.find((v) => v.kind === kind) : undefined;
  return same ? { provider: '11labs', voiceId: same.voiceId, model: VAPI_VOICE_MODEL } : vapiDefaultVoice();
}

/** One of the listed voices, by id; null for one set by provisioning that Settings does not list. */
export const listedVapiVoice = (voiceId: string) => VAPI_VOICES.find((v) => v.voiceId === voiceId) ?? null;

/**
 * The test-call page, while the location is on Vapi (note 46, item 5): a browser test call always uses Attendra's own
 * engine, so whoever tests hears what Vapi would say only by calling the location's number.
 */
export const vapiTestCallLine = (number: string | null) =>
  `This test call uses Attendra's engine. ${number ? `To hear Vapi, call ${number}.` : 'To hear Vapi, call the location\'s number.'}`;

/** A time's part of the day, after it: "AM", "p.m.", "de la mañana". */
const PART_OF_DAY = String.raw`(?:[AaPp]\.?\s?[Mm]\.?(?![A-Za-z])|de la mañana|de la tarde|de la noche|del mediodía)`;
/** The rest of a run of times up to its part of the day: ", 8:30 or 9:00 AM", " o 9:20 de la mañana", " PM". */
const REST_OF_RUN = String.raw`(?=(?:(?:,?\s+(?:or|and|o|y)\s+|,\s*)(?:1[0-2]|[1-9])(?:[: ][0-5]\d)?)*\s*${PART_OF_DAY})`;
const ON_THE_HOUR = new RegExp(String.raw`(?<![\d:.])(1[0-2]|[1-9]):00(?![\d:])${REST_OF_RUN}`, 'g');
const SPACED_TIME = new RegExp(String.raw`(?<![\d:.])(1[0-2]|[1-9]) ([0-5]\d)(?![\d:])${REST_OF_RUN}`, 'g');

/**
 * Text Vapi's voice speaks, as a front desk says it (V3, 2026-11-18). Vapi's voice formatting and its sentence chunks
 * rewrote what we sent: "with Dr. Maya Chen" was said "with Doctor. Maya Chen", a pause after the title (the period ends
 * a chunk), and "8:00, 8:30 or 9:00 AM" was said "8 8 30, or 9 AM". So what reaches Vapi's model and voice (its prompt and
 * greeting, each tool result, each line said through the control URL, the call's facts) has the title in full, with no
 * period ("Doctor Maya Chen", "Doctora Ana Ruiz"), and a time on the hour as the hour alone in a run of times that ends in
 * its part of the day ("8, 8:30 or 9 AM", "a las 8, 8:40 o 9 de la mañana"). A 24-hour time ("08:00 to 12:00") and an id
 * are left as they are. Our engines' text is unchanged: OpenAI's voices say it right.
 */
export function forVapiVoice(text: string): string {
  return text
    .replace(/\bDra\.(?=\s+\p{Lu})/gu, 'Doctora')
    .replace(/\bDr\.(?=\s+\p{Lu})/gu, 'Doctor')
    .replace(ON_THE_HOUR, '$1');
}

/**
 * The assistant's words as Vapi reports them, with a time its voice formatting wrote with a space ("8 30 AM") as the
 * clock time it is ("8:30 AM"): the read-back check (core saysSlot) and the transcript read times with a colon.
 */
export function fromVapiVoice(text: string): string {
  return text.replace(SPACED_TIME, '$1:$2');
}

const DIGIT_WORDS = {
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
  es: ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve'],
} as const;
/**
 * Digits as words, one by one, for Vapi's voice (call quality R11, 2026-11-19: "0 0 9 0" came out as "visual 0 9 0"):
 * "zero zero nine zero", "cero cero nueve cero".
 */
export function digitsAsWords(digits: string, lang: 'en' | 'es'): string {
  return digits.replace(/\D/g, '').split('').map((d) => DIGIT_WORDS[lang][Number(d)]).join(' ');
}

