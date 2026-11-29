import { RIVERBEND_CLINIC } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { textingOn, world } from './support';

// The paid live check of the confirm rule (batch G, 2026-11-30): each product failure it found, as a test. Made-up
// names and numbers only (555-0100..555-0199).
let w: Awaited<ReturnType<typeof world>>;
beforeAll(async () => { w = await world(seedRiverbend); }, 60_000);
afterAll(() => w.t.close());
const clinic = textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const });
const noTexts = { ...RIVERBEND_CLINIC, afterHours: 'book' as const };
const words = (out: { results: { data: Record<string, unknown> }[] }) => out.results.map((r) => ['say', 'spoken', 'say_as', 'then_ask'].map((k) => r.data[k]).filter((x) => typeof x === 'string').join(' ')).join(' ');
const questions = (text: string) => (text.match(/[?]/g) ?? []).length;
const thursday = { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: 'prov_bell', from_date: '2026-10-01', part_of_day: 'any' } } as const;

describe('S1: one question at a time, also when a change waits for its yes', () => {
  it('S1: a result that asks its own question while a request waits: one question, the settle first (its offer gives way); a result with no words of its own is answered first, then settled (EN)', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen. Biscuit needs a refill of his carprofen, from Main Street Pharmacy.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
    const refill = { tool: 'create_refill_request', args: { medication: 'carprofen', pharmacy: 'Main Street Pharmacy', callback_number: null, text_updates: null } } as const;
    const read = await c.delegate([refill]);
    c.assistant(words(read));
    c.caller('Do you also do nail trims?');
    const asked = await c.delegate([{ tool: 'find_slots', args: { visit_type_id: 'nail_trim', provider_id: null, from_date: null, part_of_day: 'any' } }]);
    expect(questions(words(asked))).toBe(1);
    expect(words(asked)).toContain("That isn't something we book here.");
    expect(words(asked)).toContain('And do you still want me to send the refill request?');
    expect(words(asked)).not.toContain('Would you like one of those');
    // a result with no words of its own: the voice answers from its facts first, then asks the one question
    const d = await w.call('+17205550172', { clinic });
    d.caller('Hi, Linh Nguyen. Biscuit needs a refill of his carprofen, from Main Street Pharmacy.');
    await d.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
    const read2 = await d.delegate([refill]);
    d.assistant(words(read2));
    d.caller('What time do you close today?');
    const hours = await d.delegate([{ tool: 'get_clinic_info', args: { question: 'closing time today' } }]);
    expect(words(hours)).toContain('And do you still want me to send the refill request?');
    expect(hours.results[0]!.data.answer_first).toBe(true);
  });

  it('S1: in Spanish, a callback read back while a swap waits is the one question; the swap is not asked about in the same breath', async () => {
    const c = await w.call('+17205550172', { clinic: noTexts });
    c.state.language = 'es';
    c.caller('Hola, soy Linh Nguyen. ¿Biscuit puede ver al Dr. Bell el jueves para una consulta por enfermedad?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    c.caller('La de las 8.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: [...c.state.offered.keys()][0]!, replaces_appointment_id: null }) }]);
    c.readBack('¿Le reservo la cita?');
    c.caller('Sí.');
    await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    c.caller('¿Se la puede dar a Mochi?');
    await c.delegate([{ tool: 'list_appointments', args: {} }, { tool: 'move_visit_to_pet', args: (r) => ({ appointment_id: (r[0]!.data.appointments as { appointment_id: string }[])[0]!.appointment_id, pet_name: 'Mochi' }) }]);
    c.readBack('¿Hago el cambio?');
    c.caller('¿Alguien me puede llamar sobre su dieta?');
    const cb = await c.delegate([{ tool: 'create_callback', args: { reason: 'Dieta de Biscuit', callback_number: null, topic: null } }]);
    expect(cb.errors).toEqual(['confirm_action']);
    expect(questions(words(cb).replace(/¿/g, ''))).toBe(1);
    expect(words(cb)).not.toContain('todavía quiere');
  });
});

describe('CF1: a no to a read-back settles it', () => {
  it('CF1: "No, leave it with Biscuit" to a swap read back, with no tool called on it: never asked again, and no request for the team when the call ends', async () => {
    const c = await w.call('+17205550172', { clinic: noTexts });
    c.caller('Hi, Linh Nguyen. Can Biscuit see Dr. Bell next Monday for a sick visit?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, { ...thursday, args: { ...thursday.args, from_date: '2026-10-05' } }]);
    c.caller('The 8 o\'clock one.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: [...c.state.offered.keys()][0]!, replaces_appointment_id: null }) }]);
    c.readBack('Shall I book it?');
    c.caller('Yes.');
    await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    c.caller('Could you give it to Mochi?');
    await c.delegate([{ tool: 'list_appointments', args: {} }, { tool: 'move_visit_to_pet', args: (r) => ({ appointment_id: (r[0]!.data.appointments as { appointment_id: string }[])[0]!.appointment_id, pet_name: 'Mochi' }) }]);
    c.readBack('Shall I go ahead?');
    c.caller('No, leave it with Biscuit.');
    c.assistant('Okay, we will keep it with Biscuit.');
    c.caller('What is your address?');
    const info = await c.delegate([{ tool: 'get_clinic_info', args: { question: 'clinic address' } }]);
    expect(words(info)).not.toContain('still want');
    expect(c.state.pending).toBeNull();
    await c.agent.onCallEnd();
    const tasks = (await w.t.owner.execute(sql`select type from tasks where call_id = ${c.callId}`)).rows;
    expect(tasks).toEqual([]);
  });

  it('CF1: in Spanish, "No, mejor no" to a callback read back: nothing is asked about it again', async () => {
    const c = await w.call('+17205550188', { clinic: noTexts });
    c.state.language = 'es';
    c.caller('¿Alguien me puede llamar sobre la dieta de mi perro?');
    const cb = await c.delegate([{ tool: 'create_callback', args: { reason: 'Dieta', callback_number: null, topic: null } }]);
    c.assistant(words(cb));
    c.caller('No, mejor no.');
    c.assistant('Está bien.');
    c.caller('¿Cuál es su dirección?');
    const info = await c.delegate([{ tool: 'get_clinic_info', args: { question: 'dirección de la clínica' } }]);
    expect(words(info)).not.toContain('todavía quiere');
    expect(c.state.confirmWrite).toBeNull();
  });
});

describe('S2: the age as the caller said it, in words or digits', () => {
  it.each([
    ['en', "Hi, I'm Nora Quinn. I'd like to register my new dog, Pixel. She's a girl, three years old.", 'Oh, and she is four, actually.', '4', '4 years'],
    ['es', 'Hola, soy Rosa Díaz. Quiero registrar a mi perra nueva, Mía. Es hembra y tiene tres años.', 'Ah, y en realidad tiene cuatro.', '4', '4 años'],
  ] as const)('S2: (%s) an age corrected in words ("four") is read back, never asked again, when the voice passes it as digits', async (lang, first, corrected, age, quote) => {
    const pet = lang === 'en' ? { pet_name: 'Pixel', owner_name: 'Nora Quinn', species: 'dog', species_said: 'dog', sex: 'female', sex_said: 'girl' } : { pet_name: 'Mía', owner_name: 'Rosa Díaz', species: 'dog', species_said: 'perra', sex: 'female', sex_said: 'hembra' };
    for (const [n, args] of [[lang === 'en' ? '+17205550193' : '+17205550194', { birthday_or_age: age, age_said: quote }], [lang === 'en' ? '+17205550195' : '+17205550196', { birthday_or_age: age, age_said: null }]] as const) {
      const c = await w.call(n, { clinic: noTexts });
      c.state.language = lang;
      c.caller(first);
      const read = await c.delegate([{ tool: 'register_patient', args: { ...pet, birthday_or_age: '3', phone: null } }]);
      expect(read.errors).toEqual(['confirm_action']);
      c.assistant(words(read));
      c.caller(corrected);
      const again = await c.delegate([{ tool: 'register_patient', args: { ...pet, ...args, phone: null, caller_answer: 'change' } }]);
      expect(again.errors).toEqual(['confirm_action']);
      expect(words(again)).toContain(lang === 'en' ? 'Pixel, a dog,' : 'Mía, perra,');
    }
  });
});

describe('S3: after a no to the medical offer, it is not offered again', () => {
  it.each([
    ['en', 'Hi, Linh Nguyen. How much Benadryl can I give Biscuit?', 'No thanks, I will ask at his next visit.'],
    ['es', 'Hola, soy Linh Nguyen. ¿Cuánto Benadryl le puedo dar a Biscuit?', 'No, gracias, lo pregunto en su próxima cita.'],
  ] as const)('S3: (%s) the caller declines the visit or call back: the voice is told not to offer it again', async (lang, medical, no) => {
    const c = await w.call('+17205550172', { clinic: noTexts });
    c.state.language = lang;
    const first = c.caller(medical);
    expect(first.some((o) => o.type === 'instructions' && o.content.includes('medical question'))).toBe(true);
    c.assistant(lang === 'en' ? "I can't give medical advice. Would you like a visit with one of our vets, or a call back from our team?" : 'No puedo dar consejo médico. ¿Quiere una cita con uno de nuestros veterinarios o que alguien del equipo le llame?');
    const out = c.caller(no);
    expect(out.some((o) => o.type === 'instructions' && o.content.includes('do not offer the visit or call back again'))).toBe(true);
  });
});

describe('S1: a question about the clinic is answered, never followed by the booking flow\'s number question', () => {
  it.each([['en', 'Where are you? What is the address?', 'clinic address'], ['es', '¿Dónde están? ¿Cuál es la dirección?', 'dirección de la clínica']] as const)('S1: (%s) the address asked before anything else: the answer\'s facts, and no "Is your pet\'s profile under…?" put in the voice\'s words', async (lang, said, question) => {
    const c = await w.call('+17205550172', { clinic });
    c.state.language = lang;
    c.caller(said);
    const out = (await c.agent.onToolCall('get_clinic_info', { question })).output as { say?: string; next?: string };
    expect(out.say ?? '').not.toMatch(/profile|ficha/i);
    expect(out.next).toBeUndefined();
    // nor the booking's stage: "idle" read as "ask the number first" (paid rerun: asked twice for an address question)
    expect((out as { stage?: string }).stage).toBeUndefined();
    // a text of it, offered and answered, the same: the offer only, never the number question
    const text = (await c.agent.onToolCall('send_text', { kind: 'directions', ref: null, to: null })).output as { say?: string };
    expect(text.say ?? '').not.toMatch(/profile|ficha/i);
  });
});

describe('FND-1108-5: an emergency, a 911 or a transfer line is never cut or corrected as a claim', () => {
  it.each([
    ['en', 'Please take your pet to Front Range Pet Emergency at 1200 Larkspur Avenue, Denver right away. Their number is 720-555-0188. If a person is hurt or in danger, call 911. Shall I text you the address, to the number ending in 0172?'],
    ['es', 'Por favor lleve a su mascota a Front Range Pet Emergency, en 1200 Larkspur Avenue, Denver, de inmediato. Su número es 720-555-0188. Si una persona está herida o en peligro, llame al 911. ¿Le envío la dirección por mensaje al número que termina en 0172?'],
    ['en', "I'm connecting you now. Please stay on the line, I'm putting you through to the on-call provider."],
    ['es', 'Lo estoy comunicando ahora. Por favor, no cuelgue, lo estoy comunicando con el médico de guardia.'],
    ['en', "I'll text you the address now."],
  ] as const)('FND-1108-5: (%s) "%s", said word by word, cuts nothing', async (lang, line) => {
    const c = await w.call('+17205550172', { clinic });
    c.state.language = lang;
    c.caller(lang === 'en' ? "My dog Biscuit's throat is swelling up." : 'A mi perro Biscuit se le está hinchando la garganta.');
    let at = 10_000;
    const out = line.split(' ').flatMap((word) => { at += 200; return c.agent.onAgentTranscript(`${word} `, at, at + 150); });
    expect(out.filter((o) => o.type === 'instructions' && (o as { cut?: boolean }).cut)).toEqual([]);
    expect(out.filter((o) => o.type === 'instructions' && /isn't done yet|no está hecho/.test(o.content))).toEqual([]);
  });
});

describe('S2: a new pet\'s details said at the start are never asked again (paid rerun)', () => {
  it.each([
    ['en', "Hi, I'm Nora Quinn. I'd like to register my new dog, Pixel. She's a girl, three years old.", { pet_name: 'Pixel', owner_name: 'Nora Quinn', species: 'dog', sex: 'female', birthday_or_age: 'three years old' }, '+17205550197'],
    ['es', 'Hola, soy Rosa Díaz. Quiero registrar a mi perra nueva, Mía. Es hembra y tiene tres años.', { pet_name: 'Mía', owner_name: 'Rosa Díaz', species: 'dog', sex: 'female', birthday_or_age: 'tres años' }, '+17205550198'],
  ] as const)('S2: (%s) quotes passed as true, then the pet said to be new: read back in one line, never "how old?" or "boy or girl?"', async (lang, said, pet, number) => {
    const c = await w.call(number, { clinic: noTexts });
    c.state.language = lang;
    c.caller(said);
    // the voice sent its quotes as booleans: taken as no quote, never invalid_arguments
    const first = await c.delegate([{ tool: 'register_patient', args: { ...pet, phone: null, is_new: true, name_said: true, species_said: true, sex_said: true, age_said: true } }]);
    expect(first.errors).toEqual(['confirm_action']);
    c.assistant(words(first));
    c.caller(lang === 'en' ? 'Do you see rabbits too?' : '¿También atienden conejos?');
    // the voice looks the pet up as new (a fresh call, the same details): nothing is asked again
    const d = await w.call(number, { clinic: noTexts });
    d.state.language = lang;
    d.caller(said);
    await d.delegate([{ tool: 'register_patient', args: { ...pet, phone: null, name_said: true, species_said: true, sex_said: true, age_said: true } }]);
    const lookup = await d.delegate([{ tool: 'verify_caller', args: { owner_name: pet.owner_name, pet_name: pet.pet_name, phone: null, species: 'dog', is_new: true } }]);
    expect(words(lookup)).not.toMatch(/how old|boy or a girl|cuántos años|macho o hembra/i);
    // a sex quoted in other words than the caller's ("female" for "a girl") is what the caller said, as heard
    const again = await d.delegate([{ tool: 'register_patient', args: { ...pet, birthday_or_age: lang === 'en' ? 'four years old' : 'cuatro años', phone: null, sex_said: 'female', species_said: 'dog', name_said: pet.pet_name } }]);
    expect(again.errors).not.toContain('ask_sex');
  });
});
