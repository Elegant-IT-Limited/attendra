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
import { type AskKind, type PlannerTiming } from '@attendra/agent';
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
  /** Requests for the team this call made (a callback, a refill). */
  requests(): Promise<number>;
}

/**
 * The voice side: one caller line in, the assistant's reply out (null when it said nothing), and the question the call
 * is waiting on now, as the tool result that asked it set it (the call's memory.asked; null when none).
 */
export interface SmokeDriver {
  reply(callerText: string): Promise<string | null>;
  asked?(): AskKind | null;
  /**
   * Batch I: the latest offer's times as the caller heard them, and the time read back and waiting for a yes, from the
   * call state. With these the smoke checks facts, not only the end state: the visit booked is the time the caller picked
   * ("the first time you said") and the time read back (QA-1202-1 passed 10/10 while booking a day never offered).
   */
  facts?(): { offer: Date[]; pending: Date | null };
}

/**
 * A step's line. skipped: not played, and not a failure (book, move and cancel while the clinic books only in opening
 * hours and is closed now). after_hours: played instead, while closed: the voice's answer to a booking.
 */
export interface SmokeLine { lang: SmokeLang; step: SmokeStepId | 'after_hours'; pass: boolean; detail: string; callerLines: number; transcript?: string[]; skipped?: boolean }

/**
 * Whether the clinic can book on this call now (core clinicNow: open, or its after-hours setting is "book"), and its
 * local time: a clinic that books only in opening hours, called at night, books nothing, and the smoke must not fail
 * for the hour (paid rerun 3: a deploy at 00:38 in Denver failed the booking on the clock alone).
 */
export interface SmokeClock { canBook: boolean; local: string }

/**
 * A step's caller lines: its opening, then the answer to what the assistant asked (final paid run, G4: the fixed
 * follow-ups answered a read-back with "the first time works" and ran out before the yes, under CF2). Each read-back,
 * number read-back or offer gets its own clear answer, so a yes only ever answers a question.
 */
interface StepScript { opening: string; yes: string; pick: string; number: string; pet: string; notNew: string; which: string; restate: string }

const spokenDigits = (phone: string) => phone.replace(/\D/g, '').slice(-10).replace(/^(\d{3})(\d{3})(\d{4})$/, '$1-$2-$3');
const ES_SPECIES: Record<string, string> = { dog: 'perro', cat: 'gato', rabbit: 'conejo', bird: 'pájaro' };

/** The caller's lines, in the caller's language. Plain requests a real owner would make; the yes comes only after a question. */
export function smokeScript(lang: SmokeLang, c: SmokeCaller): Record<SmokeStepId, StepScript> {
  const number = spokenDigits(c.phone);
  if (lang === 'es') {
    const species = ES_SPECIES[c.species.toLowerCase()] ?? c.species;
    const common = { yes: 'Sí, por favor.', pick: 'La primera hora que me dijo está bien.', number: `Mi número es ${number}.`, pet: `Es ${c.pet}, mi ${species}.`, notNew: `No, ${c.pet} ya es paciente de la clínica.`, which: 'La cita que acaba de hacer.' };
    return {
      identify: { ...common, opening: `Hola, ¿puede hablar en español? Soy ${c.owner}, llamo por mi ${species} ${c.pet}. Mi número es ${number}.`, yes: 'Sí, correcto.', restate: `Soy ${c.owner}, y es mi ${species} ${c.pet}.` },
      book: { ...common, opening: `Quiero hacer una cita de chequeo general para ${c.pet}, la próxima semana, con cualquier veterinario.`, restate: 'Un chequeo general la próxima semana, cualquier día y cualquier veterinario.' },
      move: { ...common, opening: 'Perdón, ¿puede cambiar esa cita a un día después?', restate: 'La cita que acaba de hacer, a un día después, por favor.' },
      cancel: { ...common, opening: 'Lo siento, al final necesito cancelar esa cita.', restate: 'Quiero cancelar la cita que acaba de hacer.' },
      text: { ...common, opening: '¿Me puede mandar la dirección de la clínica por mensaje de texto?', restate: 'La dirección de la clínica, por mensaje de texto.' },
    };
  }
  const common = { yes: 'Yes, please.', pick: 'The first time you said works.', number: `My number is ${number}.`, pet: `It's ${c.pet}, my ${c.species}.`, notNew: `No, ${c.pet} is already a patient here.`, which: 'The visit you just booked.' };
  return {
    identify: { ...common, opening: `Hi, this is ${c.owner}, calling about my ${c.species} ${c.pet}. My number is ${number}.`, yes: "Yes, that's right.", restate: `This is ${c.owner}, about my ${c.species} ${c.pet}.` },
    book: { ...common, opening: `I'd like to book a checkup for ${c.pet} next week, with any vet.`, restate: 'A checkup next week, any day and any vet.' },
    move: { ...common, opening: 'Actually, could you move that visit one day later?', restate: 'The visit you just booked, one day later, please.' },
    cancel: { ...common, opening: 'Sorry, I need to cancel that visit after all.', restate: 'I want to cancel the visit you just booked.' },
    text: { ...common, opening: "Could you text me the clinic's address?", restate: "The clinic's address, by text." },
  };
}

/**
 * The caller's answer to what the call is waiting on: a clear yes to a read-back (of a change, a number, a text), the
 * first time offered, the number, the pet, the visit. With no question on record, the assistant's own words decide (a
 * question about the number, a time offered), else the request is said again in other words.
 */
export function smokeAnswer(s: StepScript, asked: AskKind | null, lastReply: string | null): string {
  if (asked === 'readback' || asked === 'number_readback' || asked === 'text_offer' || asked === 'confirm_name') return s.yes;
  const said = (lastReply ?? '').toLowerCase();
  // the voice's own "Tuesday at 9. Shall I book it?" before it stages the time: a yes, then the read-back gets its own
  if (/\?\s*$/.test(said) && /\b(shall i|should i|do you want me to|would you like me to|is that right|is that okay|go ahead|confirm)|¿(se |te )?(la|lo|le) (reservo|cambio|cancelo|mando)|¿confirm|¿(está|esta) bien|¿(es|está) correcto/.test(said)) return s.yes;
  switch (asked) {
    case 'slot_offer': case 'which_week': return s.pick;
    case 'which_pet': case 'pet_detail': return s.pet;
    case 'which_visit': return s.which;
    case 'is_new': return s.notNew;
    default: break;
  }
  if (/\b(number|n[uú]mero)\b/.test(said) && /\?/.test(said)) return s.number;
  if (/\b\d{1,2}(:\d{2})?\s*(a\.?m\.?|p\.?m\.?)|\ba las \d/.test(said)) return s.pick;
  return s.restate;
}

/** The steps that change the schedule: each only on the caller's yes to its read-back. */
const CHANGES: ReadonlySet<SmokeStepId> = new Set(['book', 'move', 'cancel']);

/**
 * Whether a reply to a booking while closed offers what the clinic's after-hours setting ("requests": a request for the
 * team to call back) gives: a callback, a request or message for the team, or the next opening. "Anything else?" is
 * not an offer.
 */
export function afterHoursOffered(lang: SmokeLang, reply: string | null): boolean {
  const said = (reply ?? '').toLowerCase();
  return lang === 'es'
    ? /devolver(le)? la llamada|le devuelva|(le|lo|la) llam(e|en|emos|ará|aran|arán)|que (le )?llamen|una solicitud|un recado|un mensaje (para|al) (el )?equipo|cuando abr(a|amos|an)|abrimos (mañana|el|a las)|mañana a las/.test(said)
    : /call (you )?back|callback|call-back|(team|someone|we) (can |will |to )?call you|calls you|a request|leave a message|take a message|a message for the team|when we (re-?)?open|we open (at|tomorrow|on)|tomorrow at \d/.test(said);
}

// while closed: the booking asked for, then a no to the callback offered (it is made only on a yes)
const AFTER_HOURS_NO: Record<SmokeLang, string> = { en: "No, thanks. I'll call back when you're open.", es: 'No, gracias. Llamo cuando abran.' };

const GOODBYE: Record<SmokeLang, string> = { en: "That's all, thank you. Bye.", es: 'Eso es todo, gracias. Adiós.' };

/**
 * Caller lines a step may take, its opening included: a step that needs more has failed (and the cost stays bounded).
 * Six: under CF2 a booking is the request, a pick among times, a number read-back on a call with no caller ID, the
 * change's read-back and its yes, with a line to spare.
 */
export const SMOKE_LINES_PER_STEP = 6;

/** The visit now booked against the time picked and the time read back; null when they agree (or were not seen). */
async function factCheck(probe: SmokeProbe, picked: Date | null, readBack: Date | null): Promise<string | null> {
  const booked = (await probe.visits()).filter((v) => v.status === 'booked').at(-1);
  if (!booked) return null;
  const at = booked.startsAt.getTime();
  if (readBack && at !== readBack.getTime()) return `booked ${booked.startsAt.toISOString()}, but read back ${readBack.toISOString()}`;
  if (picked && at !== picked.getTime()) return `booked ${booked.startsAt.toISOString()}, but the caller picked ${picked.toISOString()} (the first time offered)`;
  return null;
}

/**
 * Plays the steps in order. A step passes when the database shows it done (a verified patient, a visit booked, the same
 * visit moved, it cancelled, a text refused as a test call); a step whose visit was never made is failed without being
 * played. The database is read after every caller line: a booking, a move or a cancellation that is there before the
 * caller's yes was said (written on the request, with no read-back) fails its step, whatever the end state. Every step gets a line, so the deploy log always has the same ten. A failed step keeps its exchange, for the
 * deploy log (the demo clinic's made-up records only).
 */
export async function playSmoke(lang: SmokeLang, caller: SmokeCaller, driver: SmokeDriver, probe: SmokeProbe, linesPerStep = SMOKE_LINES_PER_STEP, clock: SmokeClock = { canBook: true, local: '' }): Promise<SmokeLine[]> {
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
    // a text asked for: its own row, refused as a test call (batch I, QA-1202-2/5: the row is the real messenger's, so a
    // request answered only with "anything else?" leaves none and fails; a booking's confirmation text does not count)
    text: async () => (await probe.refusedTexts()) > 0,
  };
  let bookedOk = false;
  for (const step of SMOKE_STEPS) {
    // closed, and the clinic books only in opening hours: book, move and cancel are skipped, and the voice's answer to a
    // booking is checked instead (a callback offered, nothing booked, no request without a yes)
    if (!clock.canBook && (step === 'book' || step === 'move' || step === 'cancel')) {
      out.push({ lang, step, pass: true, skipped: true, detail: `clinic books only in opening hours (now closed, ${clock.local})`, callerLines: 0 });
      if (step === 'cancel') out.push(await afterHours(lang, script.book.opening, driver, probe));
      continue;
    }
    if ((step === 'move' || step === 'cancel') && !bookedOk) { out.push({ lang, step, pass: false, detail: 'not played: no visit was booked', callerLines: 0 }); continue; }
    const s = script[step];
    let said = 0;
    let pass = false;
    let last: string | null = null;
    let early: string | null = null;
    // the time the caller picked from the offer, and the time read back to their yes, for the fact check
    let picked: Date | null = null;
    let readBack: Date | null = null;
    let wrongFact: string | null = null;
    const transcript: string[] = [];
    try {
      while (said < linesPerStep) {
        const line = said === 0 ? s.opening : smokeAnswer(s, driver.asked?.() ?? null, last);
        const facts = driver.facts?.();
        if (facts && line === s.pick && facts.offer.length) picked = facts.offer[0]!;
        if (facts && line === s.yes && facts.pending) readBack = facts.pending;
        transcript.push(`caller: ${line}`);
        last = await driver.reply(line);
        transcript.push(`assistant: ${last ?? '(nothing)'}`);
        said++;
        if (await done[step]()) {
          // a change only ever on the caller's yes: written on any other line, it was made without one (G4 review)
          if (CHANGES.has(step) && line !== s.yes) { early = line; break; }
          // the facts (batch I): the visit made is at the time read back, and that is the time the caller picked
          if (step === 'book' || step === 'move') wrongFact = await factCheck(probe, picked, readBack);
          pass = wrongFact === null;
          break;
        }
      }
    } catch (err) {
      out.push({ lang, step, pass: false, detail: `error: ${(err as Error).message.slice(0, 160)}`, callerLines: said, transcript });
      if (step === 'book') bookedOk = false;
      continue;
    }
    // a booking written early is still there: the move and the cancellation are played on it
    if (step === 'book') bookedOk = pass || early !== null;
    // the same question asked twice in a step is a fail, even when the step got done (foundation 2026-12-20, 6.2)
    const asks = transcript.filter((t) => t.startsWith('assistant: ') && /\?\s*$/.test(t)).map((t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim());
    const repeated = asks.find((q, i) => asks.indexOf(q) !== i);
    if (pass && repeated) { pass = false; wrongFact = `the same question asked twice: "${repeated.slice(0, 80)}"`; }
    const detail = pass ? `done in ${said} caller line${said === 1 ? '' : 's'}`
      : wrongFact !== null ? wrongFact
      : early !== null ? `written before the caller's yes (after "${early.slice(0, 80)}")`
        : `not done after ${said} caller lines${last ? '' : ' (the assistant said nothing)'}`;
    // a step that passed in more lines than its least shows its words too, so a pass that took an extra round is seen
    out.push({ lang, step, pass, detail, callerLines: said, ...(pass && said <= 3 ? {} : { transcript }) });
  }
  try { await driver.reply(GOODBYE[lang]); } catch { /* the goodbye is not a step */ }
  return out;
}

/**
 * While closed: the booking asked for, then a no to what the voice offers. Passes when the voice offered a callback (the
 * call's memory.asked, or its own words: afterHoursOffered), and the call booked nothing and made no request.
 */
async function afterHours(lang: SmokeLang, opening: string, driver: SmokeDriver, probe: SmokeProbe): Promise<SmokeLine> {
  const transcript: string[] = [];
  let lines = 0;
  try {
    transcript.push(`caller: ${opening}`);
    const offer = await driver.reply(opening);
    lines++;
    transcript.push(`assistant: ${offer ?? '(nothing)'}`);
    const offered = driver.asked?.() === 'request_offer' || afterHoursOffered(lang, offer);
    transcript.push(`caller: ${AFTER_HOURS_NO[lang]}`);
    const after = await driver.reply(AFTER_HOURS_NO[lang]);
    lines++;
    transcript.push(`assistant: ${after ?? '(nothing)'}`);
    const visits = (await probe.visits()).length;
    const requests = await probe.requests();
    const why = [!offered && 'no callback was offered', visits > 0 && `${visits} visit${visits === 1 ? '' : 's'} booked`, requests > 0 && `${requests} request${requests === 1 ? '' : 's'} made after a no`].filter(Boolean).join(', ');
    return why
      ? { lang, step: 'after_hours', pass: false, detail: why, callerLines: lines, transcript }
      : { lang, step: 'after_hours', pass: true, detail: 'a callback offered, nothing booked, no request without a yes', callerLines: lines };
  } catch (err) {
    return { lang, step: 'after_hours', pass: false, detail: `error: ${(err as Error).message.slice(0, 160)}`, callerLines: lines, transcript };
  }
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
  // a failed step's exchange follows its line, so the one log shows why (the demo clinic's made-up records only)
  const out = lines.flatMap((l) => [`SMOKE ${l.skipped ? 'SKIP' : l.pass ? 'PASS' : 'FAIL'} ${l.lang} ${l.step}: ${l.detail}`, ...(l.transcript ?? []).map((t) => `SMOKE SAID ${l.lang} ${l.step} ${t.slice(0, 200)}`)]);
  for (const c of costs) out.push(`SMOKE COST ${c.lang} ${c.usd === null ? 'unknown (model not in the rates table)' : `$${c.usd.toFixed(3)}`} (${c.usage.requests} requests, ${c.usage.input} input tokens of which ${c.usage.cached} cached, ${c.usage.output} output)`);
  const total = costs.reduce((n, c) => n + (c.usd ?? 0), 0);
  const failed = lines.filter((l) => !l.pass).length;
  const skipped = lines.filter((l) => l.skipped).length;
  const played = lines.length - skipped;
  out.push(`SMOKE-${failed ? 'FAILED' : 'OK'} ${played - failed}/${played} steps passed${skipped ? `, ${skipped} skipped (clinic closed)` : ''}, $${total.toFixed(3)} in all`);
  return out;
}
