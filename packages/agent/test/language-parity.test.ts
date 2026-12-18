import { digitByDigit, PACKS } from '@attendra/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { promisesCallback } from '../src';
import { world } from './support';

/**
 * The agent's half of packages/core/test/language-parity.test.ts: what the assistant says,
 * read in English and in Spanish, gives the same answer.
 */
const ROWS: [behaviour: string, english: string, spanish: string, expected: boolean][] = [
  ['pass it along', "I'll pass that along to the team.", 'Le paso el mensaje al equipo.', true],
  ['let the team know', "I'll let the team know.", 'Se lo hago saber al equipo.', true],
  ['someone will call back', 'Someone from the clinic will call you back.', 'Alguien de la clínica le llamará.', true],
  ['they will call', 'The team will call you tomorrow morning.', 'Le llamarán mañana por la mañana.', true],
  ['have someone call', "I'll have someone call you.", 'Le devolverán la llamada hoy.', true],
  ['be in touch', 'The team will be in touch.', 'El equipo se pondrá en contacto con usted.', true],
  ['tell the team', "I'll let the team know you called.", 'Le aviso al equipo que llamó.', true],
  ['an offer is not a promise', 'Would you like me to book that?', '¿Quiere que se la reserve?', false],
  ['the hours are not a promise', 'We open at eight tomorrow.', 'Abrimos mañana a las ocho.', false],
];

describe('language parity: the callback-promise check', () => {
  it.each(ROWS)('%s', (_behaviour, english, spanish, expected) => {
    expect(promisesCallback(english), english).toBe(expected);
    expect(promisesCallback(spanish), spanish).toBe(expected);
  });
});

/** The lines about an owner's pets and a pet's visits (2026-11), word for word in both languages: the same facts, and a question stays a question. */
const SEPT_14 = new Date('2026-09-14T15:00:00Z');
const PET_LINES: [behaviour: string, line: (l: 'en' | 'es') => string, english: string, spanish: string][] = [
  ['which pet: two names', (l) => PACKS[l].whichPet({ names: ['Biscuit', 'Max'], more: false }), 'I see Biscuit and Max under this number. Which one is it for, or is it a new pet?', 'Veo a Biscuit y Max con este número. ¿Para cuál es, o es para una mascota nueva?'],
  ['which pet: one name', (l) => PACKS[l].whichPet({ names: ['Biscuit'], more: false }), 'I see Biscuit under this number. Is this for Biscuit, or a new pet?', 'Veo a Biscuit con este número. ¿Es para Biscuit, o para una mascota nueva?'],
  ['which pet: three, and others', (l) => PACKS[l].whichPet({ names: ['Ash', 'Bean', 'Oreo'], more: true }), 'I see Ash, Bean and Oreo under this number. Which one is it for, or is it another one?', 'Veo a Ash, Bean y Oreo con este número. ¿Para cuál es, o es para otra mascota?'],
  ['the number first, caller ID', (l) => PACKS[l].profileNumberQuestion({ last4: '0123' }), "Sure. Is your pet's profile under the number you're calling from, ending 0123?", 'Claro. ¿La ficha de su mascota está con el número desde el que llama, que termina en 0123?'],
  ['the number first, no caller ID', (l) => PACKS[l].profileNumberQuestion({ last4: null }), "Sure. What phone number is your pet's profile under?", 'Claro. ¿Con qué número de teléfono está registrada la ficha de su mascota?'],
  ['the whole number asked once more (Q1)', (l) => PACKS[l].numberAgain({ pet: 'Luna' }), "I couldn't open a profile with that. Could you give me the full phone number on Luna's profile once more, and the owner's name on it?", 'No pude abrir una ficha con eso. ¿Me puede dar otra vez el número de teléfono completo de la ficha de Luna, y el nombre del dueño?'],
  ['the refill request updated (Q7)', (l) => PACKS[l].spoken.refillUpdated, "Thanks, I've updated the refill request with that; the team will review it and get back to you. Is there anything else I can help you with?", 'Gracias, ya actualicé la solicitud de la receta con eso; el equipo la revisará y se pondrá en contacto con usted. ¿Hay algo más en lo que le pueda ayudar?'],
  ['a greeting answered in kind (Q10)', (l) => PACKS[l].spoken.smallTalk, "I'm doing well, thanks for asking. How can I help you today?", 'Muy bien, gracias por preguntar. ¿En qué le puedo ayudar?'],
  ['the number read back', (l) => PACKS[l].phoneReadback({ grouped: digitByDigit('303-555-0130') }), "That's 3 0 3, 5 5 5, 0 1 3 0?", '¿Es el 3 0 3, 5 5 5, 0 1 3 0?'],
  ['found the pet', (l) => PACKS[l].foundPet({ pet: 'Mochi', species: 'Dog' }), 'I found Mochi, your dog.', 'Encontré a Mochi, su perro.'],
  ['not on the number', (l) => PACKS[l].notSeenPet({ pet: 'Mochi' }), "I don't see Mochi under that number.", 'No veo a Mochi con ese número.'],
  ['no pets on the number', (l) => PACKS[l].noPetsOnNumber, "I don't see a profile under that number.", 'No veo ninguna ficha con ese número.'],
  ['the last visit I can see', (l) => PACKS[l].lastVisitSeen({ pet: 'Biscuit', when: PACKS[l].speakWhen(SEPT_14, 'America/Denver'), provider: 'Dr. Elena Ruiz', visit: 'Wellness exam' }),
    'The last visit I can see for Biscuit was on Monday, September 14, at 9:00 AM with Dr. Elena Ruiz, for a wellness exam.',
    'La última visita que veo de Biscuit fue el lunes 14 de septiembre a las 9:00 de la mañana con el Dr. Elena Ruiz, para wellness exam.'],
  ['the last visit I can see: no vet or kind known', (l) => PACKS[l].lastVisitSeen({ pet: 'Biscuit', when: 'Monday', provider: null, visit: null }), 'The last visit I can see for Biscuit was on Monday.', 'La última visita que veo de Biscuit fue el Monday.'],
  ['records in writing, never medical details', (l) => PACKS[l].recordsOffer,
    "I can't go into medical details on the phone, but I can ask the team to send you the records in writing. Would you like that?",
    'No puedo dar detalles médicos por teléfono, pero puedo pedirle al equipo que le envíe el historial por escrito. ¿Le parece bien?'],
];

describe('language parity: what the assistant says about pets and visits', () => {
  it.each(PET_LINES)('%s', (_behaviour, line, english, spanish) => {
    expect(line('en')).toBe(english);
    expect(line('es')).toBe(spanish);
    expect(english.endsWith('?')).toBe(spanish.endsWith('?'));
  });
});

let w: Awaited<ReturnType<typeof world>>;
beforeAll(async () => { w = await world(); });
afterAll(() => w.t.close());

describe('language parity: the lines the agent says word for word', () => {
  it('every pack has its own take-over and apology lines', () => {
    expect(PACKS.es.takeOver).not.toBe(PACKS.en.takeOver);
    expect(PACKS.es.tooSlow).not.toBe(PACKS.en.tooSlow);
    expect(PACKS.es.couldNotFinish).not.toBe(PACKS.en.couldNotFinish);
  });

  it('every pack asks whether a pet is new, and reads back a number as given, in its own words (2026-11-08)', () => {
    expect(PACKS.en.petNewQuestion({ pet: 'Hazel' })).toBe('Is Hazel new to us?');
    expect(PACKS.es.petNewQuestion({ pet: 'Hazel' })).toBe('¿Es la primera vez que Hazel viene con nosotros?');
    expect(PACKS.en.phoneAsGiven({ digits: '995 72 124' })).toContain('995 72 124');
    expect(PACKS.es.phoneAsGiven({ digits: '995 72 124' })).toContain('995 72 124');
    expect(PACKS.es.phoneAsGiven({ digits: '1' })).not.toBe(PACKS.en.phoneAsGiven({ digits: '1' }));
  });

  it('a take-over in a Spanish call is said in Spanish', async () => {
    const c = await w.call();
    c.caller('Hola, buenas noches. Quiero una cita para mi hija, por favor.');
    expect(c.state.language).toBe('es');
    const out = c.agent.takeOver('tel:+13035550101');
    expect(out[0]).toMatchObject({ type: 'instructions', content: expect.stringContaining(PACKS.es.takeOver) });
  });

  it('a request that fails in a Spanish call is apologised for in Spanish', async () => {
    const c = await w.call();
    c.caller('Hola, buenas noches. Necesito cambiar mi cita, por favor.');
    const out = await c.delegate([], { plan: async () => { throw new Error('planner down'); } });
    expect(out).toContainEqual(expect.objectContaining({ type: 'commentary', content: PACKS.es.couldNotFinish }));
  });
});
