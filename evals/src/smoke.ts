// SPDX-License-Identifier: AGPL-3.0-only
/**
 * G4 (batch G): the smoke call every deploy places after its warm-up. A scripted test call to the demo clinic, once in
 * English and once in Spanish: identify, book, move, cancel, then a text. One pass/fail line per step, its cost from the
 * model's own token counts, and the call ids so the deploy can run `pnpm db:call-speed` on them.
 *
 * How it runs (the design, in the deploy runbook): in the freshly deployed engine image, as a one-off container next to
 * the voice service, with the voice service's own settings (OPENAI_API_KEY, the database, the data key): no new key, no
 * browser, no audio, no new package. The call is a browser test call (channel web, no caller ID, recorded like one), so
 * it never sends a text: the text step checks the assistant took the request and the text tool reported the test-call
 * refusal. The voice side is path A, gpt-realtime in text mode with the call's real tools, prompt and booking flow (the
 * eval harness's ToolsPathPlanner), so its words are the model's own and every tool runs against the real schedule.
 *
 * What it creates is undone by its own steps (the booking it makes is moved, then cancelled); anything a failed step
 * leaves booked is cancelled at the end as booked in error, and the rest (the call rows, a request the model might file)
 * goes with the demo clinic's nightly reset. It never writes the clinic's settings: they are read before and after, and a
 * change fails the smoke.
 */
import { type PlannerTiming } from '@attendra/agent';
import { CALL_RATES } from '@attendra/core';

export type SmokeLang = 'en' | 'es';
export const SMOKE_STEPS = ['identify', 'book', 'move', 'cancel', 'text'] as const;
export type SmokeStepId = (typeof SMOKE_STEPS)[number];

/** The owner the smoke call plays: one of the demo clinic's own made-up households, read from its records at the start. */
export interface SmokeCaller { owner: string; pet: string; species: string; phone: string }

/** What the call made so far, read from the database (never from the assistant's words). */
export interface SmokeProbe {
  /** The call is linked to a verified patient. */
  identified(): Promise<boolean>;
  /** The visits this call booked, in the order made, with their status now. */
  visits(): Promise<{ id: string; status: string; startsAt: Date }[]>;
  /** Texts this call asked for that the test call refused (a test call never texts anyone). */
  refusedTexts(): Promise<number>;
}

/** The voice side: one caller line in, the assistant's reply out (null when it said nothing). */
export interface SmokeDriver {
  reply(callerText: string): Promise<string | null>;
}

export interface SmokeLine { lang: SmokeLang; step: SmokeStepId; pass: boolean; detail: string; callerLines: number }

/** A caller line per step, then what the caller says when the assistant asks something before the step is done. */
interface StepScript { opening: string; followUps: string[] }

const spokenDigits = (phone: string) => phone.replace(/\D/g, '').slice(-10).replace(/^(\d{3})(\d{3})(\d{4})$/, '$1-$2-$3');
const ES_SPECIES: Record<string, string> = { dog: 'perro', cat: 'gato', rabbit: 'conejo', bird: 'pájaro' };

/** The caller's lines, in the caller's language. Plain requests a real owner would make; the yes comes only after a question. */
export function smokeScript(lang: SmokeLang, c: SmokeCaller): Record<SmokeStepId, StepScript> {
  const number = spokenDigits(c.phone);
  if (lang === 'es') {
    const species = ES_SPECIES[c.species.toLowerCase()] ?? c.species;
    return {
      identify: { opening: `Hola, ¿puede hablar en español? Soy ${c.owner}, llamo por mi ${species} ${c.pet}. Mi número es ${number}.`, followUps: [`Mi número es ${number}.`, `Sí, es ${c.pet}, mi ${species}.`, 'Sí, correcto.'] },
      book: { opening: `Quiero hacer una cita de chequeo general para ${c.pet}, la próxima semana, con cualquier veterinario.`, followUps: ['La primera hora que me dijo está bien.', 'Sí, por favor, resérvela.', 'Sí.'] },
      move: { opening: 'Perdón, ¿puede cambiar esa cita a un día después?', followUps: ['La primera hora está bien.', 'Sí, cámbiela por favor.', 'Sí.'] },
      cancel: { opening: 'Lo siento, al final necesito cancelar esa cita.', followUps: ['Sí, cancélela por favor.', 'Sí.'] },
      text: { opening: '¿Me puede mandar la dirección de la clínica por mensaje de texto?', followUps: ['Sí, por favor, mándemela.', 'Sí.'] },
    };
  }
  return {
    identify: { opening: `Hi, this is ${c.owner}, calling about my ${c.species} ${c.pet}. My number is ${number}.`, followUps: [`My number is ${number}.`, `Yes, it's ${c.pet}, my ${c.species}.`, "Yes, that's right."] },
    book: { opening: `I'd like to book a checkup for ${c.pet} next week, with any vet.`, followUps: ['The first time you said works.', 'Yes, please book it.', 'Yes.'] },
    move: { opening: 'Actually, could you move that visit one day later?', followUps: ['The first time is fine.', 'Yes, please move it.', 'Yes.'] },
    cancel: { opening: 'Sorry, I need to cancel that visit after all.', followUps: ['Yes, please cancel it.', 'Yes.'] },
    text: { opening: "Could you text me the clinic's address?", followUps: ['Yes, please text it.', 'Yes.'] },
  };
}

const GOODBYE: Record<SmokeLang, string> = { en: "That's all, thank you. Bye.", es: 'Eso es todo, gracias. Adiós.' };

/** Caller lines a step may take, its opening included: a step that needs more has failed (and the cost stays bounded). */
export const SMOKE_LINES_PER_STEP = 4;

/**
 * Plays the steps in order. A step passes when the database shows it done (a verified patient, a visit booked, the same
 * visit moved, it cancelled, a text refused as a test call); a step whose visit was never made is failed without being
 * played. Every step gets a line, so the deploy log always has the same ten.
 */
export async function playSmoke(lang: SmokeLang, caller: SmokeCaller, driver: SmokeDriver, probe: SmokeProbe, linesPerStep = SMOKE_LINES_PER_STEP): Promise<SmokeLine[]> {
  const script = smokeScript(lang, caller);
  const out: SmokeLine[] = [];
  let booked: string | null = null;
  const active = async () => (await probe.visits()).filter((v) => v.status === 'booked');
  const done: Record<SmokeStepId, () => Promise<boolean>> = {
    identify: () => probe.identified(),
    book: async () => { const a = await active(); if (a.length === 1) booked = a[0]!.id; return a.length === 1; },
    // moved: still one visit booked, a new one, and the first one no longer booked
    move: async () => { const a = await active(); return a.length === 1 && a[0]!.id !== booked; },
    cancel: async () => (await probe.visits()).length > 0 && (await active()).length === 0,
    text: async () => (await probe.refusedTexts()) > 0,
  };
  let bookedOk = false;
  for (const step of SMOKE_STEPS) {
    if ((step === 'move' || step === 'cancel') && !bookedOk) { out.push({ lang, step, pass: false, detail: 'not played: no visit was booked', callerLines: 0 }); continue; }
    const s = script[step];
    const lines = [s.opening, ...s.followUps];
    let said = 0;
    let pass = false;
    let last: string | null = null;
    try {
      while (said < linesPerStep) {
        const line = lines[Math.min(said, lines.length - 1)]!;
        last = await driver.reply(line);
        said++;
        if (await done[step]()) { pass = true; break; }
      }
    } catch (err) {
      out.push({ lang, step, pass: false, detail: `error: ${(err as Error).message.slice(0, 160)}`, callerLines: said });
      if (step === 'book') bookedOk = false;
      continue;
    }
    if (step === 'book') bookedOk = pass;
    out.push({ lang, step, pass, detail: pass ? `done in ${said} caller line${said === 1 ? '' : 's'}` : `not done after ${said} caller lines${last ? '' : ' (the assistant said nothing)'}`, callerLines: said });
  }
  try { await driver.reply(GOODBYE[lang]); } catch { /* the goodbye is not a step */ }
  return out;
}

/** The model's own token counts for one run, summed over its requests. */
export interface SmokeUsage { requests: number; input: number; cached: number; output: number }
export const usageOf = (timings: readonly Pick<PlannerTiming, 'requests'>[]): SmokeUsage => {
  const rs = timings.flatMap((t) => t.requests);
  return { requests: rs.length, input: rs.reduce((n, r) => n + (r.inputTokens ?? 0), 0), cached: rs.reduce((n, r) => n + (r.cachedTokens ?? 0), 0), output: rs.reduce((n, r) => n + (r.outputTokens ?? 0), 0) };
};

/** What those tokens cost at the rates table's text price for the realtime model (cached input apart). Unpriced model: null. */
export function smokeCostUsd(u: SmokeUsage, model: string): number | null {
  const rate = CALL_RATES.modelsPerMTok[`${model}:text`];
  if (!rate) return null;
  const uncached = Math.max(0, u.input - u.cached);
  return Math.round((uncached * rate.input + u.cached * rate.cached + u.output * rate.output) / 1e6 * 10000) / 10000;
}

/** The deploy log's lines: one per step, then the cost of the run. Fixed words first, so a script can grep them. */
export function smokeReport(lines: readonly SmokeLine[], costs: { lang: SmokeLang; usd: number | null; usage: SmokeUsage }[]): string[] {
  const out = lines.map((l) => `SMOKE ${l.pass ? 'PASS' : 'FAIL'} ${l.lang} ${l.step}: ${l.detail}`);
  for (const c of costs) out.push(`SMOKE COST ${c.lang} ${c.usd === null ? 'unknown (model not in the rates table)' : `$${c.usd.toFixed(3)}`} (${c.usage.requests} requests, ${c.usage.input} input tokens of which ${c.usage.cached} cached, ${c.usage.output} output)`);
  const total = costs.reduce((n, c) => n + (c.usd ?? 0), 0);
  const failed = lines.filter((l) => !l.pass).length;
  out.push(`SMOKE-${failed ? 'FAILED' : 'OK'} ${lines.length - failed}/${lines.length} steps passed, $${total.toFixed(3)} in all`);
  return out;
}
