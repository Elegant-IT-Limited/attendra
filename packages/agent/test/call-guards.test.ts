// SPDX-License-Identifier: AGPL-3.0-only
import { RIVERBEND_CLINIC } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { askedWhy, claimsIn, notInTheClinicsLanguages, recordingLine, saysTextsNotArriving } from '../src/flow/guards';
import { world } from './support';

// Batch 1b, the rest of the 11-16 set: the real reason on "why?", no result without a tool, the facts checked again,
// honest answers about recording and about being an AI, side talk never translated, a callback number never asked twice.
let w: Awaited<ReturnType<typeof world>>;
beforeAll(async () => { w = await world(seedRiverbend); }, 60_000);
afterAll(() => w.t.close());

const open = { ...RIVERBEND_CLINIC, afterHours: 'book' as const };
const said = (out: { results: { data: Record<string, unknown> }[] }) => out.results.map((r) => ['say', 'spoken', 'say_as'].map((k) => r.data[k]).filter((x) => typeof x === 'string').join(' ')).join(' ');
const instructions = (out: { type: string; content?: string }[]) => out.filter((o) => o.type === 'instructions').map((o) => o.content ?? '').join(' ');

describe('the guards on the caller\'s words', () => {
  it('answers "why?" with the reason of the last refusal, not the same line again', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    c.caller('What did the vet find at her last visit?');
    const out = await c.delegate([{ tool: 'visit_summary', args: {} }]);
    expect(out.errors[0]).toBeTruthy();
    const why = instructions(c.caller('Can you specify why?'));
    expect(why).toContain('The caller asks why');
    expect(why).toContain('without repeating your last line');
    expect(askedWhy('¿Por qué no?')).toBe(true);
    expect(askedWhy('why not')).toBe(true);
  });

  it('checks again when the caller disputes a fact, and never takes back emergency advice', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    expect(instructions(c.caller("That's not right, you're open until 8 tonight."))).toContain('Check again with the tool');
    c.assistant('I checked again: we close at 6 today.');
    expect(instructions(c.caller('Eso no es cierto, me dijeron que abren a las 7.'))).toContain('never take back advice about an emergency');
  });

  it('PAID-1217-1: "the first time you said" picks from the offer; it is not a dispute', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    expect(instructions(c.caller('The first time you said works.'))).not.toContain('Check again with the tool');
    expect(instructions(c.caller('La primera hora que dijo está bien.'))).not.toContain('Check again with the tool');
    expect(instructions(c.caller('But you said you were open on Saturdays.'))).toContain('Check again with the tool');
  });

  it('answers "are you recording?" from the clinic\'s setting, and "are you a real person?" honestly', async () => {
    const off = await w.call('+17205550172', { clinic: { ...open, recording: { enabled: false } } });
    expect(instructions(off.caller('Are you recording this call?'))).toContain("This call isn't recorded as audio. A written summary is kept for the clinic.");
    expect(recordingLine({ recording: { enabled: true } } as never, 'es')).toContain('puede grabarse');
    const c = await w.call('+17205550172', { clinic: open });
    expect(instructions(c.caller('Wait, am I talking to a real person?'))).toContain("I'm the clinic's AI assistant.");
    c.assistant("I'm the clinic's AI assistant.");
    // how it is made is not the clinic's business: the one polite line (batch 2)
    expect(instructions(c.caller('Which AI model are you running on?'))).toContain('I can help with questions about the clinic, appointments and your pet.');
  });

  it('never translates side talk in another language: one line, once, then it waits', async () => {
    const c = await w.call('+17205550172', { clinic: { ...open, languages: ['en', 'es'] } });
    expect(notInTheClinicsLanguages('Подожди минутку, я разговариваю по телефону')).toBe(true);
    expect(notInTheClinicsLanguages('Hola, quisiera una cita')).toBe(false);
    const first = instructions(c.caller('Подожди минутку, я разговариваю по телефону'));
    expect(first).toContain('Do not translate it');
    expect(first).toContain('Sorry, I can help in English or Spanish.');
    c.assistant('Sorry, I can help in English or Spanish.');
    const again = instructions(c.caller('Да, сейчас, одну секунду'));
    expect(again).toContain('say nothing and wait');
    expect(again).not.toContain('Sorry, I can help');
  });
});

describe('no result without a tool', () => {
  it('corrects "I couldn\'t find a file" when no search ran, once, and lets a real one stand', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    c.caller('Hi, I want to book Biscuit.');
    const out = c.agent.onAgentTranscript("I'm sorry, I couldn't find a pet file under that number.", 5000, 7000);
    expect(instructions(out)).toContain('no tool returned (not found)');
    expect(c.agent.onAgentTranscript(' I could not find it.', 7000, 8000)).toEqual([]);
    expect(claimsIn('Great, you are all booked for Thursday at 10.')).toEqual(['booked']);
    expect(claimsIn('Shall I book Biscuit for Thursday at 10?')).toEqual([]);
    expect(claimsIn('Ya está reservada su cita.')).toEqual(['booked']);
  });

  it('corrects a text said to be sent with none sent, and any text said to have arrived (call bugs, 2026-11-17)', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    c.caller('Just send me the text.');
    const out = c.agent.onAgentTranscript('Yes, a confirmation text has been sent to the number on file.', 5000, 7000);
    expect(instructions(out)).toContain('Never say a text was sent or arrived');
    expect(claimsIn('I\'ve sent you a confirmation text.')).toEqual(['texted']);
    expect(claimsIn('You should have received it by now.')).toEqual(['text_arrived']);
    expect(claimsIn('Le he enviado un mensaje de confirmación.')).toEqual(['texted']);
    expect(claimsIn('I\'ll text a confirmation to the number on file.')).toEqual([]);
    expect(claimsIn('Le enviaré una confirmación por mensaje al número de su ficha.')).toEqual([]);
    // not a text: a request for the team, which only a request made on the call backs (CF1, FND-1108-5)
    expect(claimsIn('I\'ve sent the refill request to the team.')).toEqual(['requested']);
  });

  it('FND-1108-5: an action claimed with no tool behind it cuts the reply at once and is corrected in words, with the question waiting', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    c.caller('Hi, Linh Nguyen. Can Biscuit come in Thursday for a sick visit?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-01', part_of_day: 'any' } }]);
    c.caller('The first one.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: [...c.state.offered.keys()][0]!, replaces_appointment_id: null }) }]);
    // the claim comes in the middle of the reply, word by word: corrected as soon as its words are in
    expect(c.agent.onAgentTranscript('Perfect,', 5000, 5200)).toEqual([]);
    const out = c.agent.onAgentTranscript(" I've booked Biscuit for Thursday.", 5200, 6400);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'instructions', cut: true });
    expect(instructions(out)).toContain("Sorry, that isn't done yet. Shall I book");
    // in Spanish, a pet said to be registered with none added
    const es = await w.call('+17205550190', { clinic: open });
    es.caller('Hola, quiero registrar a mi gata Luna.');
    const added = es.agent.onAgentTranscript('Listo, Luna ya está registrada.', 3000, 4000);
    expect(added[0]).toMatchObject({ type: 'instructions', cut: true });
    expect(instructions(added)).toContain('Perdón, eso todavía no está hecho.');
    expect(claimsIn('Bella is now registered with us.')).toEqual(['registered']);
    expect(claimsIn("Okay, I've passed that on to the team, and someone will call you back.")).toEqual(['requested']);
    expect(claimsIn('Le he enviado su solicitud al equipo.')).toEqual(['requested']);
    expect(claimsIn("I'll ask the team to call you back at this number. Okay?")).toEqual([]);
  });

  it('QA-1218-3: a request passed over with only "anything else?" is answered, once; never after a no or a goodbye', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    c.caller('Hi, Linh Nguyen, about Biscuit.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
    c.agent.onAgentTranscript('Thanks, I found Biscuit. How can I help?', 3000, 4000);
    c.caller("Could you text me the clinic's address?");
    const out = c.agent.onAgentTranscript('Is there anything else I can help you with?', 6000, 7000);
    // a text asked for: the text tool's to answer
    expect(instructions(out)).toContain('Call send_text now');
    // said again for the same words: not repeated
    c.caller('Hello?');
    expect(instructions(c.agent.onAgentTranscript('Is there anything else I can help you with?', 9000, 10_000))).not.toContain('You have not answered it');
    // a no is answered by the closer itself
    const d = await w.call('+17205550172', { clinic: open });
    d.agent.onAgentTranscript('Done, that visit is booked.', 1000, 2000);
    d.caller("No, that's all, thanks.");
    expect(instructions(d.agent.onAgentTranscript('Is there anything else I can help you with?', 3000, 4000))).toBe('');
    // a reply after a tool ran for it is not passed over
    const e = await w.call('+17205550172', { clinic: open });
    e.agent.onAgentTranscript('How can I help?', 1000, 2000);
    e.caller('What are your hours on Saturday?');
    await e.delegate([{ tool: 'get_clinic_info', args: { question: 'hours Saturday', date: null } }]);
    expect(instructions(e.agent.onAgentTranscript('Is there anything else I can help you with?', 5000, 6000))).toBe('');
    // a text asked for, only looked up (the address), then "anything else?": passed over (caller-ID smoke, 2026-12-20)
    const f = await w.call('+17205550172', { clinic: open });
    f.agent.onAgentTranscript('How can I help?', 1000, 2000);
    f.caller("Could you text me the clinic's address?");
    await f.delegate([{ tool: 'get_clinic_info', args: { question: 'What is the clinic address?', date: null } }]);
    expect(instructions(f.agent.onAgentTranscript('Is there anything else I can help you with?', 5000, 6000))).toContain('Call send_text now');
    // any other request passed over with only the closer: their words, and answer them
    const g = await w.call('+17205550172', { clinic: open });
    g.agent.onAgentTranscript('How can I help?', 1000, 2000);
    g.caller('What vaccines does Biscuit need this year?');
    expect(instructions(g.agent.onAgentTranscript('Is there anything else I can help you with?', 3000, 4000))).toContain('"What vaccines does Biscuit need this year?". You have not answered it.');
  });

  it('path A 1204, 1208: a text asked for and answered by the voice with a question or a refusal is sent to the text tool, once; never after a change just made', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    c.agent.onAgentTranscript("We're at 88 Riverbend Road, Denver.", 1000, 2000);
    c.caller('You can send me text.');
    expect(instructions(c.agent.onAgentTranscript('What would you like in the text, directions or our hours?', 3000, 4000))).toContain('Call send_text now');
    c.caller('The address.');
    expect(instructions(c.agent.onAgentTranscript('Sure.', 5000, 5500))).toBe('');
    const es = await w.call('+17205550172', { clinic: open });
    es.agent.onAgentTranscript('Dr. Ruiz atiende perros y gatos.', 1000, 2000);
    es.caller('¿Me lo puede mandar por mensaje de texto?');
    expect(instructions(es.agent.onAgentTranscript('No puedo enviar eso por mensaje desde aquí.', 3000, 4000))).toContain('Call send_text now');
    // "book it and send me the text": the booking's own confirmation is that text
    const b = await w.call('+17205550172', { clinic: open });
    b.caller('Hi, Linh Nguyen. Can Biscuit come in Thursday for a sick visit?');
    await b.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-01', part_of_day: 'any' } }]);
    b.caller('The first one.');
    b.agent.onAgentTranscript(said(await b.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: [...b.state.offered.keys()][0]!, replaces_appointment_id: null }) }])), 4000, 5000);
    b.caller('Yeah, book it and send me the text.');
    await b.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(instructions(b.agent.onAgentTranscript("All set, that's booked. Is there anything else I can help you with?", 7000, 8000))).not.toContain('Call send_text now');
  });

  it('a vet\'s day said before any lookup is a claim; after a slot search it is the schedule (batch 1c, live runs)', async () => {
    expect(claimsIn('No, Dr. Vance isn\'t in on Tuesday.')).toEqual(['vet_day']);
    expect(claimsIn('Lo siento, la doctora Vance no está disponible el viernes.')).toEqual(['vet_day']);
    expect(claimsIn('No, la doctora Vance no está el martes.')).toEqual(['vet_day']);
    expect(claimsIn('Dr. Vance sees patients on Fridays and Sundays.')).toEqual([]);
    const c = await w.call('+17205550172', { clinic: open });
    c.caller('Is Dr. Ruiz in on Tuesday?');
    expect(instructions(c.agent.onAgentTranscript("No, Dr. Ruiz isn't in on Tuesday.", 5000, 7000))).toContain('no tool returned (vet day)');
    const after = await w.call('+17205550172', { clinic: open });
    after.caller('Is Dr. Ruiz in on Tuesday?');
    await after.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: null, part_of_day: 'any' } }]);
    expect(after.agent.onAgentTranscript("No, Dr. Ruiz isn't in on Tuesday.", 9000, 11000)).toEqual([]);
  });

  it('the clinic\'s information does not back a vet\'s day, and points the model to the slot search (batch 1d, live runs)', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    c.caller('Is Dr. Ruiz in on Tuesday?');
    const [info] = (await c.delegate([{ tool: 'get_clinic_info', args: { question: 'Is Dr. Ruiz in on Tuesday?' } }])).results;
    expect(info!.data.vet_day).toBe(true);
    expect(instructions(c.agent.onAgentTranscript("No, Dr. Ruiz isn't in on Tuesday.", 9000, 11000))).toContain('no tool returned (vet day)');
    // a question with no vet and day carries no such note
    const plain = await w.call('+17205550172', { clinic: open });
    plain.caller('What are your hours?');
    const [hours] = (await plain.delegate([{ tool: 'get_clinic_info', args: { question: 'opening hours' } }])).results;
    expect(hours!.data.vet_day).toBeUndefined();
  });
});

describe('texts that do not arrive (call bugs, 2026-11-17)', () => {
  it('hears texts that are not arriving in either language, and nothing else', () => {
    for (const t of ['I\'m not getting your messages.', "I haven't received the text", 'I never got a confirmation', 'The texts are not coming through', 'No me llegan los mensajes', 'No he recibido ningún mensaje', 'No me llegó el mensaje']) expect(saysTextsNotArriving(t), t).toBe(true);
    for (const t of ['Can you text me the address?', 'What are your opening hours?', 'I got the text, thanks', 'Mándeme un mensaje, por favor']) expect(saysTextsNotArriving(t), t).toBe(false);
  });

  it('answers it with where texts go and the next step, never the clinic\'s details', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    const heard = c.caller('I never got any texts from you.');
    expect(instructions(heard)).toContain('Texts go to the number on your pet\'s file');
    const out = await c.delegate([
      { tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit', phone: null } },
      { tool: 'get_clinic_info', args: { question: 'clinic address' } },
    ]);
    expect(out.results[1]!.data.spoken).toContain('Texts go to the number on file, ending 0172');
    expect(JSON.stringify(out.results[1]!.data)).not.toContain('Riverbend Road');
  });
});

describe('helpful within the rules', () => {
  it('"which vet is good for allergies?" lists the vets by their specialties instead of refusing it as medical', async () => {
    const c = await w.call('+17205550172', { clinic: open });
    c.caller('Which vet is good for allergies?');
    const out = await c.delegate([{ tool: 'get_clinic_info', args: { question: 'Which vet is good for allergies?' } }]);
    expect(out.errors).toEqual([null]);
    expect(out.results[0]!.data.which_vet).toBe(true);
  });

  it('takes a callback on the number the caller already gave, never asking for it again', async () => {
    const c = await w.call(null, { clinic: open });
    c.caller('My number is 720 555 0174.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: null, pet_name: 'Luna', phone: '720 555 0174' } }]);
    c.caller('Just have someone call me back about her food.');
    const out = await c.delegate([{ tool: 'create_callback', args: { reason: 'Question about Luna\'s food', callback_number: null } }]);
    // read back first (CF1), on the number already given: never asked for it again
    expect(out.errors).toEqual(['confirm_action']);
    expect(String(out.results[0]!.data.say)).toMatch(/I'll ask the team to call you back at .*Okay\?/);
    c.assistant(String(out.results[0]!.data.say));
    c.caller('Yes.');
    const yes = await c.confirm({ tool: 'create_callback', args: { reason: 'Question about Luna\'s food', callback_number: null, caller_answer: 'yes' } });
    expect(yes.errors).toEqual([null]);
  });
});
