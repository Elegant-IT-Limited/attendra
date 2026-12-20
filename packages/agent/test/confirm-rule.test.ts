import { addDays, ClinicConfig, DEMO_CLINIC, localDateOf, RIVERBEND_CLINIC } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NOW, textingOn, world } from './support';

// The confirm rule (CF1, CF2; the owner's rule of 26 Nov 2026): every action that changes something is read back, and
// done only on the caller's clear yes to that read-back, as the voice heard it (caller_answer). Made-up names and
// numbers only (555-0100..555-0199).
let w: Awaited<ReturnType<typeof world>>;
beforeAll(async () => { w = await world(seedRiverbend); }, 60_000);
afterAll(() => w.t.close());
const clinic = textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const });
const noTexts = { ...RIVERBEND_CLINIC, afterHours: 'book' as const };
const count = async (table: 'patients' | 'tasks') => Number((await w.t.owner.execute(sql.raw(`select count(*)::int as n from ${table} where clinic_id = '${clinic.id}'`))).rows[0]!.n);
const said = (out: { results: { data: Record<string, unknown> }[] }) => out.results.map((r) => ['say', 'spoken', 'say_as', 'then_ask'].map((k) => r.data[k]).filter((x) => typeof x === 'string').join(' ')).join(' ');
const thursday = { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-01', part_of_day: 'any' } } as const;
const pixel = { pet_name: 'Pixel', owner_name: 'Nora Quinn', species: 'dog', sex: 'female', birthday_or_age: '3', phone: null } as const;

/** A new caller with a new dog, every detail given: the next call to register_patient is the one that may add her. */
async function newDog(number = '+17205550181') {
  const c = await w.call(number, { clinic: noTexts });
  c.caller("Hi, I'm Nora Quinn. I want to register my dog Pixel, she's a girl, 3 years old.");
  return c;
}

describe('CF2: every write refuses without a clear yes to its own read-back', () => {
  it('CF2: commit_pending: "Yes." with no caller_answer books nothing; the word lists are no longer the gate', async () => {
    const c = await w.call('+17205550172', { clinic: noTexts });
    c.caller('Hi, Linh Nguyen. Can Biscuit come in Thursday for a sick visit?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    c.assistant('I have three times on Thursday.');
    c.caller('The first one.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: [...c.state.offered.keys()][0]!, replaces_appointment_id: null }) }]);
    c.readBack('Shall I book it?');
    c.caller('Yes.');
    const without = await c.delegate([{ tool: 'commit_pending', args: {} }]);
    // nothing is booked, and the voice is told to pass the answer it heard, not to ask again (PAID-1218-2)
    expect(without.errors).toEqual(['caller_answer_missing']);
    expect(without.results[0]!.data.say).toBeUndefined();
    expect(c.state.outcome).not.toBe('booked');
    c.caller('Yes.');
    const yes = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(yes.errors).toEqual([null]);
    expect(c.state.outcome).toBe('booked');
  });

  it('CF2: register_patient (a pet) is read back in one line first, and added only on caller_answer yes', async () => {
    const before = await count('patients');
    const c = await newDog();
    const first = await c.delegate([{ tool: 'register_patient', args: pixel }]);
    expect(first.errors).toEqual(['confirm_action']);
    // S2: the pet's details in one line, as a question, never three questions
    expect(said(first)).toBe('Pixel, a dog, 3 years old, under Nora, right?');
    expect(await count('patients')).toBe(before);
    expect(c.state.memory.asked).toMatchObject({ kind: 'readback', pendingAction: { tool: 'register_patient', kind: 'register' } });
    c.assistant(said(first));
    c.caller('Yes.');
    const without = await c.delegate([{ tool: 'register_patient', args: pixel }]);
    expect(without.errors).toEqual(['caller_answer_missing']);
    expect(await count('patients')).toBe(before);
    c.caller('Yes, that\'s right.');
    const added = await c.delegate([{ tool: 'register_patient', args: { ...pixel, caller_answer: 'yes' } }]);
    expect(added.errors).toEqual([null]);
    expect(added.results[0]!.data.registered).toBe(true);
    expect(await count('patients')).toBe(before + 1);
  });

  it('CF2: register_patient (a patient, the medical clinic) is read back first, and added only on yes', async () => {
    const m = await world();
    try {
      const c = await m.call('+13035550198');
      await c.delegate([{ tool: 'verify_caller', args: { full_name: 'Ana Reyes', date_of_birth: 'June 1 1988' } }]);
      const first = await c.delegate([{ tool: 'register_patient', args: { first_name: 'Ana', last_name: 'Reyes', date_of_birth: 'June 1 1988', gender: 'female' } }]);
      expect(first.errors).toEqual(['confirm_action']);
      expect(said(first)).toBe('Ana Reyes, born June 1, 1988, right?');
      expect(c.state.verifiedPatient).toBeNull();
      c.assistant(said(first));
      c.caller('Sí.');
      const added = await c.delegate([{ tool: 'register_patient', args: { first_name: 'Ana', last_name: 'Reyes', date_of_birth: 'June 1 1988', gender: 'female', caller_answer: 'yes' } }]);
      expect(added.errors).toEqual([null]);
      expect(c.state.verifiedPatient).toMatchObject({ firstName: 'Ana', isNew: true });
    } finally { await m.t.close(); }
  }, 60_000);

  it('CF2: a callback the caller asked for is read back first; created only on yes; a no sends nothing', async () => {
    const before = await count('tasks');
    const c = await w.call('+17205550183', { clinic: noTexts });
    c.caller('Can someone from the team call me back about boarding?');
    const first = await c.delegate([{ tool: 'create_callback', args: { reason: 'Boarding question', callback_number: null, topic: null } }]);
    expect(first.errors).toEqual(['confirm_action']);
    expect(said(first)).toBe("I'll ask the team to call you back at this number. Okay?");
    expect(await count('tasks')).toBe(before);
    c.assistant(said(first));
    c.caller('No, never mind.');
    const no = await c.delegate([{ tool: 'create_callback', args: { reason: 'Boarding question', callback_number: null, topic: null, caller_answer: 'no' } }]);
    expect(no.errors).toEqual([null]);
    expect(no.results[0]!.data).toMatchObject({ created: false });
    expect(await count('tasks')).toBe(before);
    expect(c.state.memory.asked).toBeNull();
  });

  it('CF2: one read-back covers a refill request and its texts; "yes, but no text" is a yes without them', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen, I need a refill of carprofen for Biscuit.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
    const args = { medication: 'carprofen', pharmacy: 'Main Street Pharmacy', callback_number: null, text_updates: null };
    const first = await c.delegate([{ tool: 'create_refill_request', args }]);
    expect(first.errors).toEqual(['confirm_action']);
    expect(said(first)).toContain("I'll send the team a refill request for Biscuit's carprofen and text you their answer");
    c.assistant(said(first));
    c.caller('Yes, but no text please.');
    const done = await c.delegate([{ tool: 'create_refill_request', args: { ...args, caller_answer: 'yes' } }]);
    expect(done.errors).toEqual([null]);
    const task = (await w.t.owner.execute(sql`select id from tasks where id = ${String(done.results[0]!.data.task_id)}`)).rows[0];
    expect(task).toBeDefined();
    expect([...c.state.refillRequests.values()][0]!.details.texts).toBe('no');
  });

  it('PAID-1218-3: a search after a yes to a visit read back keeps the read-back answered; commit_pending books it; another day asked for still searches', async () => {
    const friday = { tool: 'find_slots', args: { visit_type_id: 'vt_wellness', provider_id: null, from_date: '2026-10-02', part_of_day: 'any' } } as const;
    const c = await w.call('+17205550172', { clinic: noTexts });
    c.caller('Hi, Linh Nguyen. Can Biscuit come in Friday for a wellness exam?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, friday]);
    c.assistant('I have three times on Friday.');
    c.caller('The first one.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: [...c.state.offered.keys()][0]!, replaces_appointment_id: null }) }]);
    c.readBack('Shall I book it?');
    c.caller('Yeah, you should book it and send me the text.');
    const again = await c.delegate([friday]);
    expect(again.errors).toEqual([null]);
    expect(again.results[0]!.data.readback_answered).toBe(true);
    // no "do you still want…?" with it, and the read-back is still the question answered (paid run: asked again)
    expect(again.results[0]!.data.then_ask).toBeUndefined();
    expect(c.state.memory.asked?.kind).toBe('readback');
    const yes = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(yes.errors).toEqual([null]);
    expect(c.state.outcome).toBe('booked');
    c.caller('Anything on Thursday too?');
    expect((await c.delegate([{ tool: 'find_slots', args: { ...friday.args, from_date: '2026-10-01' } }])).errors).toEqual([null]);
  });

  it('PAID-1218-2: a refill read back, then "Yes." with no caller_answer: nothing sent, nothing asked again; passed, it is made', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen. My dog Biscuit needs a refill of his carprofen.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
    const args = { medication: 'carprofen', pharmacy: 'pick up at the clinic', callback_number: null, text_updates: null };
    const first = await c.delegate([{ tool: 'create_refill_request', args }]);
    c.assistant(said(first));
    c.caller('Yes.');
    const without = await c.delegate([{ tool: 'create_refill_request', args }]);
    expect(without.errors).toEqual(['caller_answer_missing']);
    expect(c.state.refillRequests.size).toBe(0);
    const done = await c.delegate([{ tool: 'create_refill_request', args: { ...args, caller_answer: 'yes' } }]);
    expect(done.errors).toEqual([null]);
    expect(c.state.refillRequests.size).toBe(1);
  });

  it('CF2: send_text after its offer: "Yes." with no caller_answer sends nothing; caller_answer yes sends it', async () => {
    const m = await world();
    try {
      const TEXTING = ClinicConfig.parse({ ...DEMO_CLINIC, address: '214 Maple Street, Denver', texting: { enabled: true } });
      const c = await m.call('+13035550147', { clinic: TEXTING });
      c.caller('Where are you located?');
      await c.delegate([{ tool: 'get_clinic_info', args: { question: 'address' } }]);
      await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }]);
      c.assistant("We're at 214 Maple Street. Would you like me to text that to the number you're calling from?");
      c.caller('Yes.');
      const without = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }]);
      expect(without.errors).not.toEqual([null]);
      expect(m.sms).toHaveLength(0);
      c.assistant("Just to be sure: shall I text it to the number you're calling from?");
      c.caller('Yes.');
      const sent = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null, caller_answer: 'yes' } }]);
      expect(sent.errors).toEqual([null]);
      expect(m.sms).toHaveLength(1);
    } finally { await m.t.close(); }
  }, 60_000);

  it('QA-1219-1: no caller ID, "send it to the number on your file?" "Yes, please.": sent there; never asked again or dropped', async () => {
    const c = await w.call(null, { clinic, channel: 'web' });
    c.caller('Hi, Linh Nguyen, my number is 720 555 0172, about Biscuit.');
    const v = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit', phone: '+17205550172' } }]);
    c.assistant(said(v));
    c.caller('Yes.');
    expect((await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit', phone: '+17205550172', caller_answer: 'yes' } }])).errors).toEqual([null]);
    c.caller('Could you text me the clinic\'s address?');
    const first = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }]);
    expect(first.errors).toEqual(['no_number']);
    c.assistant(said(first));
    c.caller('Yes, please.');
    const without = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }]);
    expect(without.errors).toEqual(['caller_answer_missing']);
    const sent = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null, caller_answer: 'yes' } }]);
    expect(sent.errors).toEqual([null]);
    expect(w.sms.at(-1)?.to).toBe('+17205550172');
  });

  it('QA-1219-5: a number the caller says is read by the code: another person\'s is refused with why, the file number offered, and a yes sends it there', async () => {
    const c = await w.call(null, { clinic, channel: 'web' });
    c.caller('Hi, Linh Nguyen, my number is 720 555 0172, about Biscuit.');
    const v = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit', phone: '+17205550172' } }]);
    c.assistant(said(v));
    c.caller('Yes.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit', phone: '+17205550172', caller_answer: 'yes' } }]);
    c.caller('Could you text me the clinic\'s address?');
    c.assistant(said(await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }])));
    c.caller('Mi número es 303 555 0199.'); // the model passed no number (Spanish, QA-2026-12-19 #5)
    const other = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }]);
    expect(other.errors).toEqual(['number_not_allowed']);
    expect(said(other)).toMatch(/¿Lo envío al número de su ficha\?/);
    c.assistant(said(other));
    c.caller('Yes, please.');
    const sent = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null, caller_answer: 'yes' } }]);
    expect(sent.errors).toEqual([null]);
    expect(w.sms.at(-1)?.to).toBe('+17205550172');
  });

  it('QA-1219-5: the number on file said back as the answer sends there, with no second question', async () => {
    const c = await w.call(null, { clinic, channel: 'web' });
    c.caller('Hi, Linh Nguyen, my number is 720 555 0172, about Biscuit.');
    const v = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit', phone: '+17205550172' } }]);
    c.assistant(said(v));
    c.caller('Yes.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit', phone: '+17205550172', caller_answer: 'yes' } }]);
    c.caller('Could you text me the clinic\'s address?');
    c.assistant(said(await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }])));
    c.caller('Send it to seven two zero, five five five, zero one seven two.');
    const out = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }]);
    expect(out.errors).toEqual([null]);
    expect(w.sms.at(-1)?.to).toBe('+17205550172');
  });

  it('QA-1220-3: "next week" with its first days closed says the first open day before the times', async () => {
    const closed = { ...clinic, holidays: ['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08'] };
    const c = await w.call('+17205550172', { clinic: closed });
    c.caller('Hi, Linh Nguyen. Mochi needs a sick visit next week.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Mochi' } }]);
    c.caller('Mochi needs a sick visit next week.');
    const out = await c.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: null, part_of_day: 'any' } }]);
    expect(out.errors).toEqual([null]);
    expect(said(out)).toMatch(/The first opening next week is Friday, October 9/);
  });

  it('path A 1202: "Now I need the vaccines" searches vaccines, even when a sick visit is passed from earlier in the call', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen, about Biscuit.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
    c.caller('Now I need the vaccines. Do you have any other doctor except Dr. Ruiz? Dr. Bell on Wednesday.');
    const out = await c.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: null, part_of_day: 'any' } }]);
    expect(out.errors).toEqual([null]);
    expect([...c.state.offered.values()].every((x) => x.visitTypeId === 'vt_vaccines')).toBe(true);
    // the visit the caller names, passed as it is, is kept
    const d = await w.call('+17205550172', { clinic });
    d.caller('Hi, Linh Nguyen, about Biscuit.');
    await d.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
    d.caller('Biscuit is sick, he is coughing. Anything on Wednesday?');
    await d.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-09-30', part_of_day: 'any' } }]);
    expect([...d.state.offered.values()].every((x) => x.visitTypeId === 'vt_sick')).toBe(true);
  });

  it('QA-1219-4: "a checkup next week" searches from next Monday, never today or tomorrow', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen. Mochi needs a sick visit next week.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Mochi' } }]);
    c.caller('Mochi needs a sick visit next week.');
    const out = await c.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: null, part_of_day: 'any' } }]);
    expect(out.errors).toEqual([null]);
    const today = localDateOf(NOW, clinic.timezone);
    const days = [...c.state.offered.values()].map((x) => localDateOf(x.start, clinic.timezone));
    expect(days.length).toBeGreaterThan(0);
    const monday = addDays(today, ((8 - new Date(`${today}T12:00:00Z`).getUTCDay()) % 7) || 7);
    expect(days.every((d) => d >= monday)).toBe(true);
  });

  it('QA-1218-1: a text that cannot go is said there and then, its content with it, never "here it is" and nothing', async () => {
    const m = await world();
    try {
      const TEXTING = ClinicConfig.parse({ ...DEMO_CLINIC, address: '214 Maple Street, Denver', texting: { enabled: true } });
      m.backend.messenger.sendTemplate = async () => ({ status: 'not_sent', reason: 'test_call', messageId: null });
      const c = await m.call('+13035550147', { clinic: TEXTING });
      c.caller('Could you text me the clinic\'s address?');
      const out = await c.delegate([{ tool: 'send_text', args: { kind: 'directions', ref: null, to: null } }]);
      expect(out.errors).toEqual(['not_sent']);
      expect(String(out.results[0]!.data.say)).toContain('214 Maple Street, Denver');
    } finally { await m.t.close(); }
  }, 60_000);

  it('PAID-1218-4: "send me the text" after the vets answer (no source of its own): the clinic\'s details go, never "I can\'t text that"', async () => {
    const m = await world();
    try {
      const TEXTING = ClinicConfig.parse({ ...DEMO_CLINIC, address: '214 Maple Street, Denver', texting: { enabled: true } });
      const c = await m.call('+13035550147', { clinic: TEXTING });
      c.caller('Which veterinarians are available?');
      await c.delegate([{ tool: 'get_clinic_info', args: { question: 'which veterinarians are available' } }]);
      c.assistant('Our vets are Dr. Elena Ruiz and Dr. Marcus Bell.');
      c.caller('¿Quiero send me the text?');
      const sent = await c.delegate([{ tool: 'send_text', args: { kind: 'answer', ref: null, to: null } }]);
      expect(sent.errors).toEqual([null]);
      expect(m.sms).toHaveLength(1);
    } finally { await m.t.close(); }
  }, 60_000);

  it('CF2: a fragment is asked again, a change asks what to change, and neither adds anything', async () => {
    const before = await count('patients');
    const c = await newDog('+17205550184');
    const first = await c.delegate([{ tool: 'register_patient', args: pixel }]);
    c.assistant(said(first));
    c.caller('Perdón.');
    const fragment = await c.delegate([{ tool: 'register_patient', args: { ...pixel, caller_answer: 'unclear' } }]);
    expect(fragment.errors).toEqual(['no_clear_yes']);
    // asked once more, shorter (paid rerun 2: the same long read-back again was not "a shorter form")
    expect(said(fragment)).toBe('Add Pixel, okay?');
    c.assistant(said(fragment));
    c.caller('No, she is 4.');
    const change = await c.delegate([{ tool: 'register_patient', args: { ...pixel, caller_answer: 'change' } }]);
    expect(change.errors).toEqual(['wants_change']);
    // the changed details: a new read-back, never added on the earlier yes
    const again = await c.delegate([{ tool: 'register_patient', args: { ...pixel, birthday_or_age: '4', caller_answer: 'yes' } }]);
    expect(again.errors).toEqual(['confirm_action']);
    expect(said(again)).toBe('Pixel, a dog, 4 years old, under Nora, right?');
    expect(await count('patients')).toBe(before);
  });

  it('CF2: a yes to another question is never a yes to the read-back: it is asked again', async () => {
    const before = await count('patients');
    const c = await newDog('+17205550185');
    const first = await c.delegate([{ tool: 'register_patient', args: pixel }]);
    c.assistant(said(first));
    c.caller('Before that, are you open on Saturday?');
    const hours = await c.delegate([{ tool: 'get_clinic_info', args: { question: 'Saturday hours' } }]);
    // the question waiting is settled first (topic switch): "And do you still want me to add Pixel?"
    expect(said(hours)).toContain('And do you still want me to add Pixel?');
    c.assistant(said(hours));
    c.caller('Yes please.');
    const added = await c.delegate([{ tool: 'register_patient', args: { ...pixel, caller_answer: 'yes' } }]);
    expect(added.errors).toEqual([null]);
    expect(await count('patients')).toBe(before + 1);
  });
});

describe('CF1: one confirmation per action, never two', () => {
  it('CF1: after the yes the pet is added at once and nothing else waits for a yes', async () => {
    const c = await newDog('+17205550186');
    const first = await c.delegate([{ tool: 'register_patient', args: pixel }]);
    c.assistant(said(first));
    c.caller('Yes.');
    const added = await c.delegate([{ tool: 'register_patient', args: { ...pixel, caller_answer: 'yes' } }]);
    expect(added.errors).toEqual([null]);
    expect(c.state.confirmWrite).toBeNull();
    expect(c.state.memory.asked?.kind ?? null).not.toBe('readback');
  });

  it('CF1: a yes to the offer of a callback is its one confirmation: no second read-back', async () => {
    const before = await count('tasks');
    const closed = { ...RIVERBEND_CLINIC, afterHours: 'requests' as const };
    const c = await w.call('+17205550172', { clinic: closed });
    c.caller('Hi, Linh Nguyen. Can Biscuit come in tomorrow for a sick visit?');
    const offer = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    expect(offer.errors).toEqual([null, 'after_hours']);
    expect(c.state.memory.asked).toMatchObject({ kind: 'request_offer', pendingAction: { tool: 'create_callback' } });
    c.assistant(said(offer));
    c.caller('Yes please.');
    const taken = await c.delegate([{ tool: 'create_callback', args: { reason: 'Book a sick visit for Biscuit', callback_number: null, topic: null, caller_answer: 'yes' } }]);
    expect(taken.errors).toEqual([null]);
    expect(await count('tasks')).toBe(before + 1);
  });

  it('CF1: the voice read the same details back itself and the caller said yes: added at once', async () => {
    const c = await newDog('+17205550188');
    c.assistant('So that is Pixel, a dog, 3 years old, under Nora. Is that right?');
    c.caller('Yes.');
    const added = await c.delegate([{ tool: 'register_patient', args: { ...pixel, caller_answer: 'yes' } }]);
    expect(added.errors).toEqual([null]);
    expect(added.results[0]!.data.registered).toBe(true);
  });
});

describe('S3: no request nobody asked for or agreed to', () => {
  it('S3: a callback the voice files after a question it answered, unasked, is only read back: nothing is created', async () => {
    const before = await count('tasks');
    const c = await w.call('+17205550189', { clinic: noTexts });
    c.caller('What time do you open tomorrow?');
    await c.delegate([{ tool: 'get_clinic_info', args: { question: 'opening hours tomorrow' } }]);
    const unasked = await c.delegate([{ tool: 'create_callback', args: { reason: 'Hours question', callback_number: null, topic: null, caller_answer: 'yes' } }]);
    expect(unasked.errors).toEqual(['confirm_action']);
    expect(await count('tasks')).toBe(before);
  });
});

describe('S2: a fast read-back, the pet in one line', () => {
  it('S2: in Spanish, the new pet is read back in one line with the caller\'s own words, never as three questions', async () => {
    const c = await w.call('+17205550191', { clinic: noTexts });
    c.caller('Hola, soy Rosa Díaz. Quiero registrar a mi gata Mía, es hembra y tiene dos años.');
    const first = await c.delegate([{ tool: 'register_patient', args: { pet_name: 'Mía', owner_name: 'Rosa Díaz', species: 'cat', species_said: 'gata', sex: 'female', birthday_or_age: '2', age_said: 'dos años', phone: null } }]);
    expect(first.errors).toEqual(['confirm_action']);
    expect(said(first)).toBe('Mía, gata, dos años, a nombre de Rosa, ¿verdad?');
  });

  it('S2: a name heard only in a fragment is confirmed by the same one-line read-back, not by a question of its own', async () => {
    const c = await w.call('+17205550192', { clinic: noTexts });
    c.caller('Hi, Sam Ortiz here. My new cat, Es Clover, she is a girl, 2 years old.');
    const first = await c.delegate([{ tool: 'register_patient', args: { pet_name: 'Clover', name_said: 'Clover the cat', owner_name: 'Sam Ortiz', species: 'cat', sex: 'female', birthday_or_age: '2', phone: null } }]);
    expect(first.errors).toEqual(['confirm_action']);
    expect(said(first)).toBe('Clover, a cat, 2 years old, under Sam, right?');
  });
});
