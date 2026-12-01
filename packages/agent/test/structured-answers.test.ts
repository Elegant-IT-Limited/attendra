import { answerVeto, judgeAnswer, quoteInWords, RIVERBEND_CLINIC } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toolDefinitions } from '../src';
import { textingOn, world } from './support';

// G6 (foundation 2026-11-29, 1.2): the voice says what the caller answered (caller_answer) and quotes the facts it heard
// (species_said, age_said, name_said); code vetoes only hedges, a no, and danger or medical words, and checks a quote is
// the caller's own words. Made-up names and numbers only.
let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => { w = await world(seedRiverbend); }, 60_000);
afterEach(() => w.t.close());
const clinic = textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const });
const thursday = { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-01', part_of_day: 'any' } } as const;

/** Biscuit found, Thursday's first time read back: the caller's answer comes next. */
async function readBackFirst(lang: 'en' | 'es' = 'en') {
  const c = await w.call('+17205550172', { clinic });
  c.caller(lang === 'es' ? 'Hola, soy Linh Nguyen. ¿Biscuit puede venir el jueves para una consulta por enfermedad?' : 'Hi, Linh Nguyen. Can Biscuit come in Thursday for a sick visit?');
  await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
  c.assistant(lang === 'es' ? 'Tengo tres horas el jueves.' : 'I have three times on Thursday.');
  c.caller(lang === 'es' ? 'La primera.' : 'The first one.');
  await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: [...c.state.offered.keys()][0]!, replaces_appointment_id: null }) }]);
  c.readBack(lang === 'es' ? '¿Lo reservo?' : 'Shall I book it?');
  return c;
}

describe('FND-1108-4: the yes the voice heard counts, not only the transcript\'s words', () => {
  it('FND-1108-4: a yes the transcriber wrote oddly ("Ya, go on.") is booked on caller_answer yes, and refused without it', async () => {
    const c = await readBackFirst();
    c.caller('Ya, go on.');
    const without = await c.delegate([{ tool: 'commit_pending', args: {} }]);
    expect(without.errors).toEqual(['no_clear_yes']);
    c.readBack('Shall I book it?');
    c.caller('Ya, go on.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors).toEqual([null]);
    expect(c.state.outcome).toBe('booked');
  });

  it('FND-1108-4: in Spanish, "Sii, órale." heard as a yes is booked', async () => {
    const c = await readBackFirst('es');
    c.caller('Sii, órale.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors).toEqual([null]);
    expect(c.state.outcome).toBe('booked');
  });
});

describe('G6: the code veto on a yes: hedges, a no, danger or medical words only', () => {
  it.each([
    ['en', 'Yes, wait, maybe Friday.', 'hedge'],
    ['en', 'No, not that one.', 'no'],
    ['es', 'Sí, pero espere un momento.', 'hedge'],
    ['es', 'Sí, pero mi perro no puede respirar.', 'danger'],
  ] as const)('G6: caller_answer yes over "%s %s" is vetoed (%s): nothing is booked', async (lang, words, veto) => {
    expect(answerVeto(words)).toBe(veto);
    const c = await readBackFirst(lang);
    c.caller(words);
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.results[0]!.data.booked).toBeUndefined();
    expect(c.state.outcome).not.toBe('booked');
  });

  it('G6: medical words veto a yes in the answer itself; a yes said before the medical question still answers the read-back (owner decision, 26 Nov)', () => {
    expect(answerVeto('Yes, she can have 25 mg of Benadryl with it, can I give him two pills')).toBe('medical');
    expect(answerVeto('Sí, adelante.')).toBeNull();
    expect(answerVeto('Yes, is it booked now?')).toBeNull();
  });

  it('G6: a no the voice heard drops the change, with nothing booked and nothing waiting; a change asked for keeps nothing booked either', async () => {
    const c = await readBackFirst();
    c.caller('No, leave it.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'no' } }]);
    expect(out.results[0]!.ok).toBe(true);
    expect(out.results[0]!.data).toMatchObject({ changed: false });
    expect(c.state.pending).toBeNull();
    expect(c.state.memory.asked).toBeNull();
    expect(c.state.outcome).not.toBe('booked');
    const d = await readBackFirst('es');
    d.caller('Mejor otra hora.');
    const change = await d.delegate([{ tool: 'commit_pending', args: { caller_answer: 'change' } }]);
    expect(change.errors).toEqual(['wants_change']);
    expect(d.state.outcome).not.toBe('booked');
  });

  it('G6: the judge only ever lowers a yes: no, change and unclear stay as the model heard them', () => {
    expect(judgeAnswer('no', 'yes', () => true).answer).toBe('no');
    expect(judgeAnswer('unclear', 'yes please', () => true).answer).toBe('unclear');
    expect(judgeAnswer('yes', 'yes please', () => false)).toMatchObject({ answer: 'yes', from: 'model' });
    expect(judgeAnswer(null, 'yes please', () => true)).toMatchObject({ answer: 'yes', from: 'words' });
  });
});

describe('G6: a new pet\'s facts are the caller\'s own words, quoted', () => {
  it('G6: a quote is a normalised substring of the caller\'s words, never a word list', () => {
    expect(quoteInWords('una perrita', 'Tengo una perrita nueva, se llama Pippa.')).toBe(true);
    expect(quoteInWords('Perrita', '¡Tengo UNA perrita!')).toBe(true);
    expect(quoteInWords('a cat', 'Can you hear me?')).toBe(false);
    expect(quoteInWords('', 'anything')).toBe(false);
  });

  it('G6: species and age with their quotes register the pet; a species the caller never said, quoted or not, is asked for', async () => {
    const c = await w.call('+13035550181', { clinic });
    c.caller('Hola, soy Corin Vale, quiero registrar a mi perrita nueva, se llama Pippa, es hembra y tiene dos años.');
    // (a kind the caller never said, with a quote they never said either; a wrong quote for the kind they did say is the
    // kind they said, as the call memory heard it: paid rerun, 2026-11-30)
    const missing = await c.confirm({ tool: 'register_patient', args: { pet_name: 'Pippa', owner_name: 'Corin Vale', species: 'cat', species_said: 'gato', sex: 'female', sex_said: 'hembra', birthday_or_age: '2 years', age_said: 'dos años', phone: null } });
    expect(missing.errors).toEqual(['ask_species']);
    const out = await c.confirm({ tool: 'register_patient', args: { pet_name: 'Pippa', owner_name: 'Corin Vale', species: 'dog', species_said: 'perrita', sex: 'female', sex_said: 'hembra', birthday_or_age: '2 years', age_said: 'dos años', phone: null } });
    expect(out.errors).toEqual([null]);
    expect(out.results[0]!.data.registered).toBe(true);
  });

  it('REV-5: "March the 3rd, 2023" given as an ISO date with its quote is taken at once, not asked again', async () => {
    const c = await w.call('+13035550182', { clinic });
    c.caller('I am Corin Vale, I have a new cat, Tango. She is a girl. She was born March the 3rd, 2023.');
    const out = await c.confirm({ tool: 'register_patient', args: { pet_name: 'Tango', owner_name: 'Corin Vale', species: 'cat', species_said: 'cat', sex: 'female', sex_said: 'a girl', birthday_or_age: '2023-03-03', age_said: 'March the 3rd, 2023', phone: null } });
    expect(out.errors).toEqual([null]);
    expect(out.results[0]!.data.registered).toBe(true);
    // the year in the quote must be the date's: an ISO date the caller did not give is asked for
    const d = await w.call('+13035550183', { clinic });
    d.caller('I am Corin Vale, I have a new cat, Kiwi. She is a girl. She was born March the 3rd, 2023.');
    const wrong = await d.confirm({ tool: 'register_patient', args: { pet_name: 'Kiwi', owner_name: 'Corin Vale', species: 'cat', species_said: 'cat', sex: 'female', sex_said: 'a girl', birthday_or_age: '2022-03-03', age_said: 'March the 3rd, 2023', phone: null } });
    expect(wrong.errors).toEqual(['ask_age']);
  });

  it('G6 (replay 1201, T11): "Es Clover." gives the name on both paths alike; the kind of animal never said is asked, never confirm_pet_name', async () => {
    const c = await w.call('+17205550161', { clinic });
    c.caller('Can you book another pet name in my phone number?');
    c.assistant('Sure. What\'s the new pet\'s name?');
    c.caller('Es Clover.');
    c.assistant('What kind of animal is Clover?');
    c.caller('Perdón');
    const out = await c.confirm({ tool: 'register_patient', args: { pet_name: 'Clover', owner_name: 'Corin Vale', species: 'dog', sex: null, birthday_or_age: null, phone: null } });
    expect(out.errors).toEqual(['ask_species']);
    // a name quoted that the caller never said is checked back with them in the one-line read-back (S2), not by a
    // question of its own: the details still missing are asked first
    const d = await w.call('+17205550162', { clinic });
    d.caller('I want to add my new dog. I am Corin Vale.');
    const named = await d.confirm({ tool: 'register_patient', args: { pet_name: 'Rex', name_said: 'Rex', owner_name: 'Corin Vale', species: 'dog', species_said: 'dog', sex: null, birthday_or_age: null, phone: null } });
    expect(named.errors).toEqual(['pet_sex']);
  });
});

describe('G6: the structured arguments are in both paths\' tool lists', () => {
  it('G6: commit_pending takes caller_answer; register_patient takes is_new and the quotes; a visit pick and a date are arguments', () => {
    const defs = Object.fromEntries(toolDefinitions(clinic).map((t) => [t.name, t.parameters as { properties: Record<string, unknown> }]));
    expect(Object.keys(defs.commit_pending!.properties)).toContain('caller_answer');
    expect(Object.keys(defs.register_patient!.properties)).toEqual(expect.arrayContaining(['is_new', 'name_said', 'species_said', 'sex_said', 'age_said']));
    expect(Object.keys(defs.verify_caller!.properties)).toEqual(expect.arrayContaining(['is_new', 'picked_pet']));
    expect(Object.keys(defs.propose_cancellation!.properties)).toContain('picked_visit');
    expect(Object.keys(defs.propose_booking!.properties)).toContain('picked_visit');
    expect(Object.keys(defs.move_visit_to_pet!.properties)).toContain('picked_visit');
    expect(Object.keys(defs.get_clinic_info!.properties)).toContain('date');
    for (const t of ['send_text', 'create_callback', 'create_refill_request']) expect(Object.keys(defs[t]!.properties), t).toContain('caller_answer');
  });
});

describe('REV-7: a date in a question comes from the model as YYYY-MM-DD, checked by code', () => {
  it('REV-7: "Who is the vet on 13/10?" with its date names only the vets in that day, never the whole list (EN and ES)', async () => {
    const day = { ...clinic, providers: clinic.providers.map((p) => (p.id === 'prov_bell' ? { ...p, timeOff: [{ from: '2026-10-13', to: '2026-10-13' }] } : p)) };
    for (const q of ['Who is the vet on 13/10?', '¿Quién es el veterinario el 13/10?']) {
      const c = await w.call('+13035550171', { clinic: day });
      c.caller(q);
      const out = await c.delegate([{ tool: 'get_clinic_info', args: { question: q, date: '2026-10-13' } }]);
      const spoken = String(out.results[0]!.data.spoken ?? '');
      expect(spoken, q).toContain('Elena Ruiz');
      expect(spoken, q).not.toContain('Marcus Bell'); // away that day
    }
    // a date no calendar has is no date: the question is answered without one
    const c = await w.call('+13035550171', { clinic: day });
    c.caller('Who is the vet on 31/02?');
    const out = await c.delegate([{ tool: 'get_clinic_info', args: { question: 'Who is the vet on 31/02?', date: '2027-02-31' } }]);
    expect(out.errors).toEqual([null]);
  });
});

describe('G6: picks come as arguments: a new pet, the pet picked, the visit picked', () => {
  it('G6: is_new on verify_caller is the caller saying the pet is new: never looked up, the registration\'s next question instead', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen. I got a puppy last week, Nugget.');
    const out = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Nugget', is_new: true } }]);
    expect(out.errors).toEqual(['pet_is_new']);
  });

  it('G6: picked_pet names the pet picked from the household\'s, when pet_name is left out', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen, I need a visit.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: null } }]);
    c.assistant('Is this for Biscuit or Mochi?');
    c.caller('Mochi, please.');
    const out = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: null, picked_pet: 'Mochi' } }]);
    expect(out.errors).toEqual([null]);
    expect(c.state.verifiedPatient?.firstName).toBe('Mochi');
  });

  it.each(['en', 'es'] as const)('G6: picked_visit by vet picks that visit when the caller\'s words say so; words that pick another visit are asked which (%s)', async (lang) => {
    {
      const c = await w.call('+17205550172', { clinic });
      c.caller(lang === 'es' ? 'Hola, soy Linh Nguyen, para Biscuit.' : 'Hi, Linh Nguyen, for Biscuit.');
      await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
      for (const [provider, date, visit] of [['prov_ruiz', '2026-09-29', 'vt_sick'], ['prov_bell', '2026-09-30', 'vt_wellness']] as const) {
        c.caller(lang === 'es' ? `¿Puede ver a ese veterinario el ${date}?` : `Can we see that vet on ${date}?`);
        const found = await c.delegate([{ tool: 'find_slots', args: { visit_type_id: visit, provider_id: provider, from_date: date, part_of_day: 'any' } }]);
        c.assistant('I have a few times.');
        c.caller(lang === 'es' ? 'La primera.' : 'The first one.');
        await c.delegate([{ tool: 'propose_booking', args: { slot_id: (found.results[0]!.data.slots as { slot_id: string }[])[0]!.slot_id, replaces_appointment_id: null } }]);
        c.readBack();
        c.caller(lang === 'es' ? 'Sí.' : 'Yes.');
        await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
      }
      const upcoming = await w.backend.scheduler.upcoming(clinic.id, c.state.verifiedPatient!.id, new Date('2026-09-28T00:00:00Z'));
      const ruiz = upcoming.find((a) => a.providerId === 'prov_ruiz')!;
      const bell = upcoming.find((a) => a.providerId === 'prov_bell')!;
      c.assistant(lang === 'es' ? '¿Algo más?' : 'Anything else?');
      c.caller(lang === 'es' ? 'Cancele la de la doctora Ruiz.' : 'Cancel the one with Dr. Ruiz.');
      const right = await c.delegate([{ tool: 'propose_cancellation', args: { appointment_id: ruiz.id, picked_visit: { by: 'vet', said: lang === 'es' ? 'doctora Ruiz' : 'Dr. Ruiz' } } }]);
      expect(right.errors, lang).toEqual([null]);
      // the visit with the other vet, under the same words: not the one they picked
      const wrong = await c.delegate([{ tool: 'propose_cancellation', args: { appointment_id: bell.id, picked_visit: { by: 'vet', said: lang === 'es' ? 'doctora Ruiz' : 'Dr. Ruiz' } } }]);
      expect(wrong.errors, lang).toEqual(['which_visit']);
    }
  });
});
