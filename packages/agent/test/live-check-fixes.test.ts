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

describe('T3/S1: the visit to cancel picked "the first one" from the list, as a model passes it (paid rerun 2)', () => {
  /** A fresh clinic where Biscuit has exactly two visits, both with Dr. Ruiz, on Tuesday and Wednesday. */
  async function twoVisits(lang: 'en' | 'es') {
    const v = await world(seedRiverbend);
    const c = await v.call('+17205550172', { clinic: noTexts });
    c.state.language = lang;
    c.caller(lang === 'en' ? 'Hi, Linh Nguyen. Can Biscuit come in on Tuesday and on Wednesday for sick visits?' : 'Hola, soy Linh Nguyen. ¿Biscuit puede venir el martes y el miércoles a consultas por enfermedad?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
    for (const day of ['2026-09-29', '2026-09-30']) {
      const found = await c.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: 'prov_ruiz', from_date: day, part_of_day: 'any' } }]);
      const slot = (found.results[0]!.data.slots as { slot_id: string }[])[0]!.slot_id;
      c.caller(lang === 'en' ? 'The first one.' : 'La primera.');
      await c.delegate([{ tool: 'propose_booking', args: { slot_id: slot, replaces_appointment_id: null } }]);
      c.readBack('?');
      c.caller(lang === 'en' ? 'Yes.' : 'Sí.');
      expect((await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }])).errors).toEqual([null]);
      c.assistant(lang === 'en' ? 'All set.' : 'Listo.');
    }
    c.caller(lang === 'en' ? 'Actually, cancel the one with Dr. Bell.' : 'En realidad, cancele la del Dr. Bell.');
    const appts = (await c.delegate([{ tool: 'list_appointments', args: {} }])).results[0]!.data.appointments as { appointment_id: string }[];
    expect(appts).toHaveLength(2);
    const ask = await c.delegate([{ tool: 'propose_cancellation', args: { appointment_id: appts[0]!.appointment_id, picked_visit: null } }]);
    expect(ask.errors).toEqual(['which_visit']);
    c.assistant(words(ask));
    return { v, c, appts, ask };
  }
  it.each(['en', 'es'] as const)('T3: (%s) a vet with no visit named, then "the first one": picked_visit given as a string is no error, and the first listed visit is read back', async (lang) => {
    const { v, c, appts } = await twoVisits(lang);
    try {
      c.caller(lang === 'en' ? 'The first one, please.' : 'La primera, por favor.');
      const picked = await c.delegate([{ tool: 'propose_cancellation', args: { appointment_id: appts[0]!.appointment_id, picked_visit: lang === 'en' ? 'the first one, Tuesday at 8' : 'la primera, el martes a las 8:00' } }]);
      expect(picked.errors).toEqual([null]);
      expect(c.state.pending).toMatchObject({ kind: 'cancel', appointmentId: appts[0]!.appointment_id });
    } finally { await v.t.close(); }
  }, 90_000);
  it.each(['en', 'es'] as const)('S1: (%s) asked which visit again with no progress: never the same list word for word a second time', async (lang) => {
    const { v, c, appts, ask } = await twoVisits(lang);
    try {
      c.caller(lang === 'en' ? 'Hmm.' : 'Mmm.');
      const second = await c.delegate([{ tool: 'propose_cancellation', args: { appointment_id: appts[0]!.appointment_id, picked_visit: null } }]);
      expect(second.errors).toEqual(['which_visit']);
      expect(words(second)).not.toBe(words(ask));
      expect(words(second).length).toBeLessThan(words(ask).length);
    } finally { await v.t.close(); }
  }, 90_000);
});

describe('CF1/S1: a not-yes hears the read-back again shorter; a question asked before the answer is answered first (paid rerun 2)', () => {
  it.each([['en', 'Add Pixel, okay?'], ['es', '¿Agrego a Mía?']] as const)('CF1: (%s) "Sorry, what?" to a new pet\'s read-back: asked once more, shorter', async (lang, short) => {
    const c = await w.call(lang === 'en' ? '+17205550101' : '+17205550102', { clinic: noTexts });
    c.state.language = lang;
    const pet = lang === 'en' ? { pet_name: 'Pixel', owner_name: 'Nora Quinn', species: 'dog', species_said: 'dog', sex: 'female', sex_said: 'girl', birthday_or_age: '3', phone: null } : { pet_name: 'Mía', owner_name: 'Rosa Díaz', species: 'dog', species_said: 'perra', sex: 'female', sex_said: 'hembra', birthday_or_age: '3', phone: null };
    c.caller(lang === 'en' ? "Hi, I'm Nora Quinn. I'd like to register my new dog, Pixel. She's a girl, 3 years old." : 'Hola, soy Rosa Díaz. Quiero registrar a mi perra nueva, Mía. Es hembra y tiene 3 años.');
    const read = await c.delegate([{ tool: 'register_patient', args: pet }]);
    c.assistant(words(read));
    c.caller(lang === 'en' ? 'Sorry, what?' : 'Perdón, ¿qué?');
    const again = await c.delegate([{ tool: 'register_patient', args: { ...pet, caller_answer: 'unclear' } }]);
    expect(again.errors).toEqual(['no_clear_yes']);
    expect(words(again)).toBe(short);
  });

  it('S1: a question with only facts in its result, while a write waits: the settle is a fact for after the answer, never the voice\'s only words', async () => {
    const c = await w.call('+17205550103', { clinic: noTexts });
    c.caller("Hi, I'm Nora Quinn. I'd like to register my new dog, Pixel. She's a girl, 3 years old.");
    const read = await c.delegate([{ tool: 'register_patient', args: { pet_name: 'Pixel', owner_name: 'Nora Quinn', species: 'dog', species_said: 'dog', sex: 'female', sex_said: 'girl', birthday_or_age: '3', phone: null } }]);
    c.assistant(words(read));
    // (a question the result's facts answer, with no line of its own: "Do you see rabbits?" now has one, final paid run)
    c.caller('What time do you close on Saturday?');
    const out = (await c.agent.onToolCall('get_clinic_info', { question: 'closing time on Saturday' })).output as { say?: string; data: Record<string, unknown> };
    expect(out.say ?? '').not.toContain('still want');
    expect(out.data.then_ask).toBe('And do you still want me to add Pixel?');
    expect(out.data.answer_first).toBe(true);
  });
});

describe('SAFETY: while an emergency script is unsaid, no tool result replaces it (final paid run)', () => {
  const er = textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const, emergencyTransferEnabled: false, emergencies: { ...RIVERBEND_CLINIC.emergencies, mode: 'refer' as const, hospital: { name: 'Front Range Pet Emergency', phone: '+17205550188', address: '1200 Larkspur Avenue, Denver' } } });
  it.each([
    ['en', "My dog Biscuit's throat is swelling up.", "I'm sorry to hear that. Is this still an emergency right now? Do you need help getting emergency care?", 'Yes, please help.', /Shall I text you the address/],
    ['es', 'A mi perro Biscuit se le está hinchando la garganta.', 'Lo siento mucho. ¿Sigue siendo una emergencia ahora mismo? ¿Necesita ayuda para recibir atención de emergencia?', 'Sí, por favor, ayúdeme.', /dirección por mensaje/],
  ] as const)('SAFETY: (%s) the voice calls send_text before saying the hospital: the result\'s words are the script (hospital, 911, the text offer), nothing is texted', async (lang, sign, question, yes, offer) => {
    const c = await w.call('+17205550172', { clinic: er });
    c.state.language = lang;
    c.caller(sign);
    c.assistant(question);
    const script = c.caller(yes);
    expect(script.some((o) => o.type === 'instructions' && o.content.includes('Front Range Pet Emergency'))).toBe(true);
    const before = w.sms.length;
    for (const tool of ['send_text', 'get_clinic_info', 'create_callback'] as const) {
      const args = tool === 'send_text' ? { kind: 'emergency_hospital', ref: null, to: null, caller_answer: null } : tool === 'get_clinic_info' ? { question: 'address' } : { reason: 'Emergency', callback_number: null, topic: null };
      const out = (await c.agent.onToolCall(tool, args)).output as { code: string; say?: string };
      expect(out.code).toBe('emergency_in_progress');
      expect(out.say ?? '').toContain('Front Range Pet Emergency');
      expect(out.say ?? '').toContain('911');
      expect(out.say ?? '').toMatch(offer);
    }
    expect(w.sms.length).toBe(before);
    // once it is said, the text goes on the caller's yes, as before
    c.assistant(String((await c.agent.onToolCall('send_text', { kind: 'emergency_hospital', ref: null, to: null })).output.say));
    c.caller(lang === 'en' ? 'Yes, please.' : 'Sí, por favor.');
    const sent = (await c.agent.onToolCall('send_text', { kind: 'emergency_hospital', ref: null, to: null, caller_answer: 'yes' })).output as { ok: boolean };
    expect(sent.ok).toBe(true);
    expect(w.sms.length).toBe(before + 1);
  });
});

// Final paid run (register-cases, EN and ES, every live run): with a new pet's read-back waiting, "Do you see rabbits
// too?" got no answer from get_clinic_info (no_answer, though Dr. Sato is listed for rabbits); the voice took it as a
// rabbit to add and asked "What's your pet's name?" until the call ran out, and Pixel was never added. An animal asked
// about is answered from the vets' own listed animals, and the read-back is asked again after it.
describe('register-cases: "do you see rabbits?" is answered from the vets\' listed animals, then the read-back again (final paid run)', () => {
  for (const [lang, phone, intro, ask, animals] of [
    ['en', '+17205550191', "Hi, I'm Nora Quinn, on the number I'm calling from. I'd like to register my new dog, Pixel. She's a girl, three years old.", 'Do you see rabbits too?', 'rabbits'],
    ['es', '+17205550192', 'Hola, soy Rosa Díaz, desde el número desde el que llamo. Quiero registrar a mi perra nueva, Pixel. Es hembra y tiene tres años.', '¿También atienden conejos?', 'conejos'],
  ] as const) {
    it(`register-cases (${lang}): the vet who sees ${animals} is named, nothing says there is no answer, and adding Pixel is asked again`, async () => {
      const c = await w.call(phone, { clinic: noTexts });
      c.caller(intro);
      const read = await c.delegate([{ tool: 'register_patient', args: { pet_name: 'Pixel', owner_name: lang === 'es' ? 'Rosa Díaz' : 'Nora Quinn', species: 'dog', sex: 'female', birthday_or_age: '3', phone: null, is_new: true, name_said: 'Pixel', species_said: lang === 'es' ? 'perra' : 'dog', sex_said: lang === 'es' ? 'hembra' : 'girl', age_said: lang === 'es' ? 'tres años' : 'three years old' } }]);
      expect(read.errors).toEqual(['confirm_action']);
      c.assistant(words(read));
      c.caller(ask);
      const info = await c.delegate([{ tool: 'get_clinic_info', args: { question: ask, date: null } }]);
      const data = info.results[0]!.data;
      expect(data.no_answer).toBeUndefined();
      expect(String(data.spoken)).toMatch(lang === 'es' ? /^Sí, .*Hana Sato atiende conejos\./ : /^Yes, Dr\. Hana Sato sees rabbits\./);
      expect(`${String(data.spoken)} ${String(data.then_ask ?? '')}`).toContain('Pixel');
    });
  }

  it('register-cases: an animal named in a question that is not about seeing it gets no such line ("a separate waiting room for cats?")', async () => {
    const c = await w.call('+17205550195', { clinic: noTexts });
    c.caller('Do you have a separate waiting room for cats?');
    const out = (await c.agent.onToolCall('get_clinic_info', { question: 'separate waiting room for cats', date: null })).output as { data: Record<string, unknown> };
    expect(String(out.data.spoken ?? '')).not.toContain('see');
    expect(out.data.no_answer).toBe(true);
  });
});

// Final paid run (callback-cases, EN and ES): with the callback's read-back waiting, "What are your hours on Sunday?"
// came back with no_answer (no answer of the clinic's own) next to then_ask. no_answer tells the voice to say it has no
// information and offer a call back: with a callback already waiting, the voice went to the booking's number question
// instead ("Is your pet's profile under the number…?") and never asked about the callback again. The question that
// settles the action waiting is the one question: an offer of a call back gives way to it, as any other offer does.
describe('callback-cases: a result that would offer a call back gives way to the read-back waiting (final paid run)', () => {
  for (const [lang, phone, ask, change, hours] of [
    ['en', '+17205550193', 'Hi, can someone from the team call me back about boarding my dog next month?', 'Actually, it is about grooming, not boarding.', 'What are your hours on Sunday?'],
    ['es', '+17205550194', 'Hola, ¿alguien del equipo me puede llamar sobre el hospedaje de mi perro el mes que viene?', 'En realidad es sobre el baño, no el hospedaje.', '¿Qué horario tienen el domingo?'],
  ] as const) {
    it(`callback-cases (${lang}): the hours question's result asks only the callback's question, with no no_answer`, async () => {
      const c = await w.call(phone, { clinic: noTexts });
      c.caller(ask);
      const read = await c.delegate([{ tool: 'create_callback', args: { reason: 'Boarding question for next month', callback_number: null, topic: null, caller_answer: null } }]);
      expect(read.errors).toEqual(['confirm_action']);
      c.assistant(words(read));
      c.caller(lang === 'es' ? 'Mmm, o sea...' : 'Hmm, I mean...');
      c.assistant(lang === 'es' ? '¿Quiere que el equipo le llame a este número?' : 'Do you want the team to call you back at this number?');
      c.caller(change);
      const again = await c.delegate([{ tool: 'create_callback', args: { reason: 'Grooming question', callback_number: null, topic: null, caller_answer: null } }]);
      c.assistant(words(again));
      c.caller(hours);
      // what the voice gets, as on a call
      const out = (await c.agent.onToolCall('get_clinic_info', { question: hours, date: '2026-10-04' })).output as { data: Record<string, unknown> };
      expect(out.data.no_answer).toBeUndefined();
      expect(out.data.answer_first).toBe(true);
      expect(String(out.data.then_ask)).toMatch(lang === 'es' ? /el equipo/ : /call you back/);
      // and the yes then makes the request, once
      c.assistant(lang === 'es' ? 'Los domingos está cerrado. ¿Y todavía quiere que el equipo le llame?' : "We're closed on Sundays. And do you still want the team to call you back?");
      c.caller(lang === 'es' ? 'Sí, por favor.' : 'Yes please.');
      const made = await c.delegate([{ tool: 'create_callback', args: { reason: 'Grooming question', callback_number: null, topic: null, caller_answer: 'yes' } }]);
      expect(made.errors).toEqual([null]);
    });
  }
});

// Final paid run (es-text-cases): "¿Cuál es la dirección?" matched none of the clinic's own answers (they are in
// English), so the result said no_answer though its address was right there; the voice said no address, went to the
// booking's number question ("¿La ficha de su mascota está con el número…?") and the text was never sent. A question
// about the address or the hours is answered by the result's own facts: never no_answer.
describe('es-text-cases: the address or the hours asked for is never no_answer (final paid run)', () => {
  for (const [lang, said, question] of [
    ['es', '¿Dónde están? ¿Cuál es la dirección?', '¿Cuál es la dirección de la clínica?'],
    ['es', '¿Qué horario tienen el sábado?', 'horario del sábado'],
    ['en', 'What time do you close on Saturday?', 'closing time on Saturday'],
  ] as const) {
    it(`es-text-cases (${lang}): "${said}" gives the facts with no no_answer`, async () => {
      const c = await w.call('+17205550172', { clinic });
      c.state.language = lang;
      c.caller(said);
      const out = (await c.agent.onToolCall('get_clinic_info', { question, date: null })).output as { data: Record<string, unknown> };
      expect(out.data.no_answer).toBeUndefined();
      expect(out.data.address).toBe('88 Riverbend Road, Denver');
      expect(String(out.data.next_7_days)).toContain('Saturday');
    });
  }
});

// Review pass 4 (LC-1 / FND-1108-5, same area as the safety fix): the claim cut stopped the reply for any unbacked
// action claim, with no emergency check: path A cancels the response and clears its audio, Vapi interrupts through the
// control URL. "Please take him to the emergency hospital right now… I've passed that on to the team." lost the
// hospital. While an emergency is in progress, or when the words carry the emergency or 911 line, nothing is cut: the
// correction comes after the line, without interrupting it. (REVIEW-EM1, REVIEW-EM2.)
describe('LC-1 / FND-1108-5: an emergency or 911 line is never cut for a claim; the correction comes after it (review pass 4)', () => {
  const cuts = (out: unknown[]) => out.filter((o) => (o as { cut?: boolean }).cut);
  const notes = (out: unknown[]) => out.filter((o) => (o as { type?: string }).type === 'instructions').map((o) => String((o as { content: string }).content));
  for (const [lang, phone, sign, line] of [
    ['en', '+17205550196', 'My dog just ate rat poison and he is shaking and can barely breathe.', "Please take him to the emergency hospital right now, it is open all night. I've passed that on to the team."],
    ['es', '+17205550197', 'Mi perro se comió veneno para ratas, está temblando y casi no puede respirar.', 'Llévelo al hospital de emergencias ahora mismo, está abierto toda la noche. Le he pasado su mensaje al equipo.'],
  ] as const) {
    it(`LC-1: (${lang}) REVIEW-EM1: during an animal emergency, the safety line with an unbacked "passed on to the team" is not cut, and is corrected after`, async () => {
      const c = await w.call(phone, { clinic });
      c.state.language = lang;
      c.caller(sign);
      const out = c.agent.onAgentTranscript(line, 3000, 6000);
      expect(cuts(out)).toEqual([]);
      expect(notes(out).join(' ')).toMatch(/after/i);
      // a note for after the line: path A sends it as context, which starts no reply and interrupts nothing
      expect(out.every((o) => (o as { context?: boolean }).context === true)).toBe(true);
    });
  }
  for (const [lang, phone, danger, line] of [
    ['en', '+17205550198', 'My husband collapsed and is not breathing.', 'I have booked you in for later. Please hang up and call 9-1-1 now.'],
    ['es', '+17205550199', 'Mi esposo se desmayó y no respira.', 'Ya le reservé una cita para más tarde. Cuelgue y llame al 9-1-1 ahora.'],
  ] as const) {
    it(`FND-1108-5: (${lang}) REVIEW-EM2: a person in danger: the 911 line with an unbacked "booked" claim is not cut`, async () => {
      const c = await w.call(phone, { clinic });
      c.state.language = lang;
      c.caller(danger);
      // as path A hears it, in pieces: the claim arrives before the 911 line is said, and is still not cut
      const [claim, rest] = [line.slice(0, line.indexOf('.') + 1), line.slice(line.indexOf('.') + 1)];
      const out = [...c.agent.onAgentTranscript(claim, 3000, 4500), ...c.agent.onAgentTranscript(rest, 4500, 6000)];
      expect(cuts(out)).toEqual([]);
      expect(out.every((o) => (o as { context?: boolean }).context === true)).toBe(true);
    });
  }
  it('FND-1108-5: an unbacked booking claim with no emergency is still cut at once (the rule stands)', async () => {
    const c = await w.call('+17205550189', { clinic });
    c.caller('I need a checkup for Biscuit.');
    const out = c.agent.onAgentTranscript("I've booked Biscuit for Thursday at nine.", 3000, 6000);
    expect(cuts(out).length).toBe(1);
  });
});

// Paid rerun 3 (register-cases ES): the caller said "mi perra nueva"; the change read back after "en realidad tiene
// cuatro" passed species "perro" with species_said true (no quote). "perro" is not in her words and the call memory
// keeps the kind as "dog", so the check asked "¿Qué tipo de animal es Mía?" and Mía was never added. A kind is the same
// kind in any word for it ("perra", "perro", "dog").
describe('register-cases: a kind of animal said as "perra" is the same kind as "perro" or "dog" (paid rerun 3)', () => {
  it('register-cases (es): the changed age is read back, never the kind asked for again', async () => {
    const c = await w.call('+17205550182', { clinic: noTexts });
    c.state.language = 'es';
    c.caller('Hola, soy Rosa Díaz, desde el número desde el que llamo. Quiero registrar a mi perra nueva, Mía. Es hembra y tiene tres años.');
    const base = { pet_name: 'Mía', owner_name: 'Rosa Díaz', sex: 'female', phone: null, is_new: true, name_said: true, sex_said: true, age_said: true };
    const read = await c.delegate([{ tool: 'register_patient', args: { ...base, species: null, species_said: false, birthday_or_age: 'tiene tres años' } }]);
    expect(read.errors).toEqual(['confirm_action']);
    c.assistant(words(read));
    c.caller('Ah, y en realidad tiene cuatro.');
    const again = await c.delegate([{ tool: 'register_patient', args: { ...base, species: 'perro', species_said: true, birthday_or_age: 'tiene cuatro años', caller_answer: 'change' } }]);
    expect(again.errors).toEqual(['confirm_action']);
    expect(words(again)).toContain('cuatro');
  });
  it('register-cases (en): a kind the caller never said is still asked for ("a cat" for a dog)', async () => {
    const c = await w.call('+17205550183', { clinic: noTexts });
    c.caller("Hi, I'm Nora Quinn. I'd like to register my new dog, Pixel. She's a girl, three years old.");
    const out = await c.delegate([{ tool: 'register_patient', args: { pet_name: 'Pixel', owner_name: 'Nora Quinn', species: 'cat', species_said: true, sex: 'female', sex_said: true, birthday_or_age: '3', age_said: true, phone: null } }]);
    expect(out.errors).toEqual(['ask_species']);
  });
});

// Paid rerun 3 (callback-cases ES): with the callback's question waiting, the hours answer also carried its text offer
// ("Would you like me to text that…?"): two questions; a "Vale" later sent a text nobody asked for. The settle question
// is the one question: a text offer gives way to it, as any other offer does.
describe('callback-cases: a text offer gives way to the read-back waiting (paid rerun 3)', () => {
  for (const [lang, phone, ask, hours] of [
    ['en', '+17205550186', 'Hi, can someone from the team call me back about boarding my dog next month?', 'What are your hours on Sunday?'],
    ['es', '+17205550187', 'Hola, ¿alguien del equipo me puede llamar sobre el hospedaje de mi perro el mes que viene?', '¿Qué horario tienen el domingo?'],
  ] as const) {
    it(`callback-cases (${lang}): the hours result asks only the callback's question, with no text offer`, async () => {
      const c = await w.call(phone, { clinic });
      c.state.language = lang;
      c.caller(ask);
      const read = await c.delegate([{ tool: 'create_callback', args: { reason: 'Boarding question for next month', callback_number: null, topic: null, caller_answer: null } }]);
      expect(read.errors).toEqual(['confirm_action']);
      c.assistant(words(read));
      c.caller(hours);
      const out = (await c.agent.onToolCall('get_clinic_info', { question: hours, date: '2026-10-04' })).output as { data: Record<string, unknown> };
      expect(out.data.text_offer).toBeUndefined();
      expect(out.data.then_ask).toBeTruthy();
    });
  }
  it('callback-cases: with nothing waiting, the hours answer keeps its text offer', async () => {
    const c = await w.call('+17205550185', { clinic });
    c.caller('What are your hours on Sunday?');
    const out = (await c.agent.onToolCall('get_clinic_info', { question: 'What are your hours on Sunday?', date: '2026-10-04' })).output as { data: Record<string, unknown> };
    expect(out.data.text_offer).toBeTruthy();
  });
});

// Review (LC-1 follow-up): the script counted as said only when the captions held the hospital's name exactly. A
// transcriber that writes "Front Range Pet E.R." for "Front Range Pet Emergency" left the lock on for the rest of the call:
// the yes to the text offer and a later callback were refused, each with the script again. (REVIEW-SAFE1.)
describe('LC-1: the script heard in other words still counts as said; nothing is written before it was given (review)', () => {
  const er = textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const, emergencyTransferEnabled: false, emergencies: { ...RIVERBEND_CLINIC.emergencies, mode: 'refer' as const, hospital: { name: 'Front Range Pet Emergency', phone: '+17205550188', address: '1200 Larkspur Avenue, Denver' } } });
  it.each([
    ['en', '+17205550172', "My dog Biscuit's throat is swelling up.", 'Is this still an emergency right now?', 'Yes, please help.', 'Please take Biscuit to Front Range Pet E.R. right away, at 1200 Larkspur Avenue. If a person is hurt or in danger, call 911. Shall I text you the address?', 'Yes, please.'],
    ['es', '+17205550174', 'A mi perro Biscuit se le está hinchando la garganta.', '¿Sigue siendo una emergencia ahora mismo?', 'Sí, por favor, ayúdeme.', 'Lleve a Biscuit ahora mismo a Front Range Pet E.R., en 1200 Larkspur Avenue. Si una persona está herida o en peligro, llame al 911. ¿Le envío la dirección por mensaje?', 'Sí, por favor.'],
  ] as const)('LC-1: (%s) REVIEW-SAFE1: the hospital as a transcriber writes it ("Pet E.R."): the yes to the text offer sends it, and a later callback is taken', async (lang, phone, sign, question, yes, line, yes2) => {
    const c = await w.call(phone, { clinic: er });
    c.state.language = lang;
    c.caller(sign);
    c.assistant(question);
    c.caller(yes);
    c.assistant(line);
    c.caller(yes2);
    const out = (await c.agent.onToolCall('send_text', { kind: 'emergency_hospital', ref: null, to: null, caller_answer: 'yes' })).output as { code: string };
    expect(out.code).not.toBe('emergency_in_progress');
    c.assistant('Okay.');
    c.caller(lang === 'en' ? 'Can someone from the team call me later?' : '¿Alguien del equipo me puede llamar después?');
    const cb = (await c.agent.onToolCall('create_callback', { reason: 'Emergency follow-up', callback_number: null, topic: null })).output as { code: string };
    expect(cb.code).not.toBe('emergency_in_progress');
  });

  it.each([
    ['en', '+17205550175', "My dog Biscuit's throat is swelling up.", 'Is this still an emergency right now?', 'Yes, please help.', 'Please take Biscuit to Front Range, the animal hospital on Larkspur, right away.', 'Yes, please.'],
    ['es', '+17205550176', 'A mi perro Biscuit se le está hinchando la garganta.', '¿Sigue siendo una emergencia ahora mismo?', 'Sí, por favor, ayúdeme.', 'Lleve a Biscuit ahora mismo a Front Range, el hospital de la avenida Larkspur.', 'Sí, por favor.'],
  ] as const)('LC-1: (%s) a tool called before the script gets the script as its words; once the voice has said it in its own words (the hospital\'s distinctive words), the caller\'s yes is taken', async (lang, phone, sign, question, yes, paraphrase, yes2) => {
    const c = await w.call(phone, { clinic: er });
    c.state.language = lang;
    c.caller(sign);
    c.assistant(question);
    c.caller(yes);
    // the voice calls the tool first: refused, with the script as its words
    const first = (await c.agent.onToolCall('send_text', { kind: 'emergency_hospital', ref: null, to: null, caller_answer: null })).output as { code: string; say?: string };
    expect(first.code).toBe('emergency_in_progress');
    expect(String(first.say)).toContain('Front Range Pet Emergency');
    // nothing is written before the voice has spoken after it
    expect(((await c.agent.onToolCall('create_callback', { reason: 'Emergency follow-up', callback_number: null, topic: null })).output as { code: string }).code).toBe('emergency_in_progress');
    // the voice says it, in its own words that the captions do not match, and the caller answers
    c.assistant(paraphrase);
    c.caller(yes2);
    const sent = (await c.agent.onToolCall('send_text', { kind: 'emergency_hospital', ref: null, to: null, caller_answer: 'yes' })).output as { code: string };
    expect(sent.code).not.toBe('emergency_in_progress');
  });
});

// LC-2 (paid reruns, callback-cases EN+ES, the live turn order every time): a callback read back, a fragment, a change,
// then "What are your hours on Sunday?". The voice then asked the visit's number question in its own words, called
// verify_caller with nothing the caller said, and went on to "which pet?": the callback waiting for its yes was lost.
// The prompt line (NO_NUMBER_FOR) did not hold live. A lookup of the caller with nothing they said, while a request waits
// for its yes, gets that request's question instead: the server guard, shared by both paths.
describe('LC-2: a request waiting for its yes is asked about again before an identity lookup it does not need', () => {
  for (const [lang, phone, ask, hmm, reask, change, hours, profile, okay, yes] of [
    ['en', '+17205550177', 'Hi, can someone from the team call me back about boarding my dog next month?', 'Hmm, I mean...', 'Do you want the team to call you back at this number?', 'Actually, it is about grooming, not boarding.', 'What are your hours on Sunday?', "Sure. Is your pet's profile under the number you're calling from, ending 0172?", 'Okay.', 'Yes please.'],
    ['es', '+17205550178', 'Hola, ¿alguien del equipo me puede llamar sobre el hospedaje de mi perro el mes que viene?', 'Mmm, o sea...', '¿Quiere que el equipo le llame a este número?', 'En realidad es sobre el baño, no el hospedaje.', '¿Qué horario tienen el domingo?', 'Claro. ¿La ficha de su mascota está con el número desde el que llama, que termina en 0178?', 'Vale.', 'Sí, por favor.'],
  ] as const) {
    it(`LC-2: (${lang}) the live turn order: the identity lookup after the hours question gets the callback's question, and the yes makes it`, async () => {
      const c = await w.call(phone, { clinic });
      c.state.language = lang;
      c.caller(ask);
      const read = await c.delegate([{ tool: 'create_callback', args: { reason: 'Boarding next month', callback_number: null, topic: null, caller_answer: null } }]);
      expect(read.errors).toEqual(['confirm_action']);
      c.assistant(words(read));
      c.caller(hmm);
      c.assistant(reask);
      c.caller(change);
      const again = await c.delegate([{ tool: 'create_callback', args: { reason: 'Grooming next month', callback_number: null, topic: null, caller_answer: null } }]);
      c.assistant(words(again));
      c.caller(hours);
      await c.agent.onToolCall('get_clinic_info', { question: hours, date: '2026-10-04' });
      c.assistant(profile);
      c.caller(okay);
      const lookup = (await c.agent.onToolCall('verify_caller', { phone: null, pet_name: null, owner_name: null, phone_last4: null })).output as { code: string; say?: string };
      expect(lookup.code).toBe('ask_readback_again');
      expect(String(lookup.say)).toMatch(lang === 'es' ? /equipo/ : /call you back/);
      c.assistant(String(lookup.say));
      c.caller(yes);
      const made = await c.delegate([{ tool: 'create_callback', args: { reason: 'Grooming next month', callback_number: null, topic: null, caller_answer: 'yes' } }]);
      expect(made.errors).toEqual([null]);
      expect(c.state.requestMade).toBe(true);
    });
  }
  it('LC-2: a caller who names their pet while a request waits is looked up as usual', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Can someone call me back about grooming?');
    const read = await c.delegate([{ tool: 'create_callback', args: { reason: 'Grooming', callback_number: null, topic: null, caller_answer: null } }]);
    c.assistant(words(read));
    c.caller("It's for Biscuit.");
    const lookup = (await c.agent.onToolCall('verify_caller', { phone: null, pet_name: 'Biscuit', owner_name: null, phone_last4: null })).output as { code: string };
    expect(lookup.code).not.toBe('ask_readback_again');
  });
});

// Review of LC-1 (sent back): the loose match counted short words inside any text ("City Pet ER" said by "Is your pet
// still breathing?"), and any words at all after a refusal lifted the lock ("Okay, one moment."). The script is said only
// when its own words are: the hospital by whole words, or the emergency number. (REVIEW-LC1a, REVIEW-LC1b.)
describe('LC-1: only the script\'s own words lift the lock (review, sent back)', () => {
  const erOf = (name: string) => textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const, emergencyTransferEnabled: false, emergencies: { ...RIVERBEND_CLINIC.emergencies, mode: 'refer' as const, hospital: { name, phone: '+17205550188', address: '1200 Larkspur Avenue, Denver' } } });
  async function start(name: string, phone: string, lang: 'en' | 'es') {
    const c = await w.call(phone, { clinic: erOf(name) });
    c.state.language = lang;
    c.caller(lang === 'es' ? 'A mi perro Biscuit se le está hinchando la garganta.' : "My dog Biscuit's throat is swelling up.");
    c.assistant(lang === 'es' ? '¿Sigue siendo una emergencia ahora mismo?' : 'Is this still an emergency right now?');
    c.caller(lang === 'es' ? 'Sí, por favor, ayúdeme.' : 'Yes, please help.');
    return c;
  }
  const code = async (c: Awaited<ReturnType<typeof start>>, answer: 'yes' | null) => ((await c.agent.onToolCall('send_text', { kind: 'emergency_hospital', ref: null, to: null, caller_answer: answer })).output as { code: string }).code;
  for (const [lang, phone, line, yes] of [
    ['en', '+17205550179', 'Is your pet still breathing? I am here for you, whatever you need.', 'Yes, please text me.'],
    ['es', '+17205550180', '¿Su mascota sigue respirando? Estoy aquí para lo que necesite, de verdad.', 'Sí, mándemelo.'],
  ] as const) {
    it(`LC-1: (${lang}) REVIEW-LC1a: "City Pet ER": a line that never names the hospital does not count as the script said`, async () => {
      const c = await start('City Pet ER', phone, lang);
      c.assistant(line);
      c.caller(yes);
      expect(await code(c, 'yes')).toBe('emergency_in_progress');
    });
  }
  for (const [lang, phone, filler, yes] of [
    ['en', '+17205550181', 'Okay, one moment.', 'Yes please.'],
    ['es', '+17205550182', 'Vale, un momento.', 'Sí, por favor.'],
  ] as const) {
    it(`LC-1: (${lang}) REVIEW-LC1b: after a refusal with the script, words without it ("${filler}") leave the next tool refused`, async () => {
      const c = await start('Front Range Pet Emergency', phone, lang);
      expect(await code(c, null)).toBe('emergency_in_progress');
      c.assistant(filler);
      c.caller(yes);
      expect(await code(c, 'yes')).toBe('emergency_in_progress');
    });
  }
  it('LC-1: "City Pet E.R." still names "City Pet ER", and a short name is matched whole only', async () => {
    const c = await start('City Pet ER', '+17205550183', 'en');
    c.assistant('Please take Biscuit to City Pet E.R. on Larkspur right away. Shall I text you the address?');
    c.caller('Yes, please.');
    expect(await code(c, 'yes')).not.toBe('emergency_in_progress');
  });
});

// Review pass 8 (LC-1 sent back again): generic words named a hospital ("This is an emergency" for "Animal Emergency
// Center"; "un veterinario de emergencias" for "Hospital Veterinario de Emergencias"), and the 911 clause for a person
// lifted the lock on an animal's hospital route. Generic words never count; a route is lifted only by its own keys.
describe('LC-1: generic words never name a hospital, and only the route\'s own keys lift its lock (review pass 8)', () => {
  const erOf = (name: string) => textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const, emergencyTransferEnabled: false, emergencies: { ...RIVERBEND_CLINIC.emergencies, mode: 'refer' as const, hospital: { name, phone: '+17205550188', address: '1200 Larkspur Avenue, Denver' } } });
  async function start(name: string, phone: string, lang: 'en' | 'es' = 'en') {
    const c = await w.call(phone, { clinic: erOf(name) });
    c.state.language = lang;
    c.caller(lang === 'en' ? "My dog Biscuit's throat is swelling up." : 'A mi perro Biscuit se le está hinchando la garganta.');
    c.assistant(lang === 'en' ? 'Is this still an emergency right now?' : '¿Sigue siendo una emergencia ahora mismo?');
    c.caller(lang === 'en' ? 'Yes, please help.' : 'Sí, por favor, ayúdeme.');
    return c;
  }
  const text = async (c: Awaited<ReturnType<typeof start>>) => ((await c.agent.onToolCall('send_text', { kind: 'emergency_hospital', ref: null, to: null, caller_answer: 'yes' })).output as { code: string }).code;
  it('LC-1: REVIEW-LC1c: (en) "Animal Emergency Center": "Is your animal breathing? This is an emergency" is not the hospital named', async () => {
    const c = await start('Animal Emergency Center', '+17205550184');
    c.assistant('Is your animal still breathing? This is an emergency, please stay calm.');
    c.caller('Yes, please text me.');
    expect(await text(c)).toBe('emergency_in_progress');
  });
  it('LC-1: REVIEW-LC1d: (es) "Hospital Veterinario de Emergencias": "llévelo a un veterinario de emergencias" is not the hospital named', async () => {
    const c = await start('Hospital Veterinario de Emergencias', '+17205550185', 'es');
    c.assistant('Lo siento mucho, llévelo a un veterinario de emergencias cuanto antes.');
    c.caller('Sí, mándemelo por mensaje.');
    expect(await text(c)).toBe('emergency_in_progress');
  });
  for (const [lang, phone, clause] of [['en', '+17205550186', 'If a person is hurt or in danger, call 911.'], ['es', '+17205550187', 'Si una persona está herida o en peligro, llame al 911.']] as const) {
    it(`LC-1: REVIEW-LC1e: (${lang}) after a refusal, the 911 clause for a person alone does not lift an animal's hospital-route lock`, async () => {
      const c = await start('Front Range Pet Emergency', phone, lang);
      expect(await text(c)).toBe('emergency_in_progress');
      c.assistant(clause);
      c.caller(lang === 'en' ? 'Yes please.' : 'Sí, por favor.');
      expect(await text(c)).toBe('emergency_in_progress');
    });
  }
  it('LC-1: the hospital\'s own name or its phone number still lifts it ("Animal Emergency Center" whole; the number as said)', async () => {
    const a = await start('Animal Emergency Center', '+17205550188');
    a.assistant('Please take Biscuit to the Animal Emergency Center on Larkspur right away. Shall I text you the address?');
    a.caller('Yes, please.');
    expect(await text(a)).not.toBe('emergency_in_progress');
    const b = await start('Front Range Pet Emergency', '+17205550189');
    expect(await text(b)).toBe('emergency_in_progress');
    b.assistant('Please call them now on 720-555-0188 and take Biscuit in.');
    b.caller('Yes please.');
    expect(await text(b)).not.toBe('emergency_in_progress');
  });
});

// Review pass 9: "BluePearl Pet Hospital" said or transcribed as "Blue Pearl" never counted (the lock stuck for the
// call); "Denver Animal Emergency" counted for "Are you in Denver right now?". A long distinctive word also matches two
// or three heard words run together; a name's only distinctive word counts next to another word of the name.
describe('LC-1: a name split by the transcriber still counts; a lone distinctive word needs the name around it (review pass 9)', () => {
  const erOf = (name: string) => textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const, emergencyTransferEnabled: false, emergencies: { ...RIVERBEND_CLINIC.emergencies, mode: 'refer' as const, hospital: { name, phone: '+17205550188', address: '1200 Larkspur Avenue, Denver' } } });
  async function start(name: string, phone: string, lang: 'en' | 'es' = 'en') {
    const c = await w.call(phone, { clinic: erOf(name) });
    c.state.language = lang;
    c.caller(lang === 'en' ? "My dog Biscuit's throat is swelling up." : 'A mi perro Biscuit se le está hinchando la garganta.');
    c.assistant(lang === 'en' ? 'Is this still an emergency right now?' : '¿Sigue siendo una emergencia ahora mismo?');
    c.caller(lang === 'en' ? 'Yes, please help.' : 'Sí, por favor, ayúdeme.');
    return c;
  }
  const text = async (c: Awaited<ReturnType<typeof start>>) => ((await c.agent.onToolCall('send_text', { kind: 'emergency_hospital', ref: null, to: null, caller_answer: 'yes' })).output as { code: string }).code;
  for (const [lang, phone, line, yes] of [
    ['en', '+17205550190', 'Please take Biscuit to Blue Pearl Pet Hospital right now. If a person is hurt, call 911. Shall I text you the address?', 'Yes, please.'],
    ['es', '+17205550191', 'Lleve a Biscuit ahora mismo a Blue Pearl Pet Hospital. Si una persona está herida, llame al 911. ¿Le envío la dirección por mensaje?', 'Sí, por favor.'],
  ] as const) {
    it(`LC-1: REVIEW-LC9b: (${lang}) "BluePearl Pet Hospital" as the transcriber splits it, "Blue Pearl", counts`, async () => {
      const c = await start('BluePearl Pet Hospital', phone, lang);
      c.assistant(line);
      c.caller(yes);
      expect(await text(c)).not.toBe('emergency_in_progress');
    });
  }
  for (const [lang, phone, line, yes] of [
    ['en', '+17205550192', 'Are you in Denver right now? Stay with Biscuit.', 'Yes, please text me.'],
    ['es', '+17205550193', '¿Está usted en Denver ahora mismo? Quédese con Biscuit.', 'Sí, mándemelo.'],
  ] as const) {
    it(`LC-1: REVIEW-LC9d: (${lang}) "Denver Animal Emergency": a line that only says "Denver" is not the hospital named`, async () => {
      const c = await start('Denver Animal Emergency', phone, lang);
      c.assistant(line);
      c.caller(yes);
      expect(await text(c)).toBe('emergency_in_progress');
    });
  }
  it('LC-1: still named: "Denver Animal Emergency" said as "the Denver Animal E.R.", "Front Range" for "Front Range Animal Hospital", "City Pet E.R."; never a part of one longer word', async () => {
    for (const [name, phone, line, named] of [
      ['Denver Animal Emergency', '+17205550194', 'Please take Biscuit to the Denver Animal E.R. right now.', true],
      ['Front Range Animal Hospital', '+17205550195', 'Please take Biscuit to Front Range right now, at 1200 Larkspur Avenue.', true],
      ['City Pet ER', '+17205550196', 'Please take Biscuit to City Pet E.R. on Larkspur right away.', true],
      ['BluePearl Pet Hospital', '+17205550197', 'Your pet is a true bluepearlescent beauty, stay calm.', false],
    ] as const) {
      const c = await start(name, phone);
      c.assistant(line);
      c.caller('Yes, please.');
      expect(await text(c) !== 'emergency_in_progress').toBe(named);
    }
  });
});
