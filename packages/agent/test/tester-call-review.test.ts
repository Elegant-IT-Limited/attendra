import { CallState } from '../src';
import { unsaidPetFact } from '../src/flow/pet-facts';
import { visitMeant } from '../src/flow/visit-pick';
import { describe, expect, it } from 'vitest';

// The reviewer's findings on PR1 (2026-11-26): made-up names only.
const call = (...turns: [('caller' | 'agent'), string][]) => {
  const s = new CallState();
  let t = 0;
  for (const [who, text] of turns) { s.addTranscript(who, text, t, t + 900); t += 1000; }
  return s;
};

describe('T1 review: the caller\'s own words, quoted (G6: a quote checked in their words, not word lists)', () => {
  const said = (s: CallState, args: Record<string, unknown>) => unsaidPetFact(s, args);
  it('T1-review: a birthday with an ordinal or a month name, and "a year and a half", are taken with the caller\'s own words as the quote', () => {
    expect(said(call(['caller', 'She was born March 3rd 2023.']), { birthday_or_age: '2023-03-03', age_said: 'March 3rd 2023' })).toBeNull();
    expect(said(call(['caller', "He's about a year and a half."]), { birthday_or_age: '1.5 years', age_said: 'a year and a half' })).toBeNull();
    expect(said(call(['caller', 'Tiene año y medio.']), { birthday_or_age: '1.5 años', age_said: 'año y medio' })).toBeNull();
    expect(said(call(['caller', 'Nació el 3 de marzo de 2023.']), { birthday_or_age: '2023-03-03', age_said: '3 de marzo de 2023' })).toBeNull();
    // and still never a date or age they did not say: a year that is not the quote's, a quote they never said, no quote
    expect(said(call(['caller', 'She was born March 3rd 2023.']), { birthday_or_age: '2022-03-03', age_said: 'March 3rd 2023' })).toBe('age');
    expect(said(call(['caller', "He's about a year."]), { birthday_or_age: '1.5 years', age_said: 'a year and a half' })).toBe('age');
    expect(said(call(['caller', 'She was born March 3rd 2023.']), { birthday_or_age: '2023-03-03' })).toBe('age');
  });

  it('T1-review2: a quote must be the caller\'s words, across their turns, accents and punctuation aside', () => {
    expect(said(call(['caller', 'Sí, eso.']), { birthday_or_age: 'dos años', age_said: 'dos años' })).toBe('age');
    expect(said(call(['caller', 'She was born on March 3rd.'], ['caller', 'In 2023.']), { birthday_or_age: '2023-03-03', age_said: 'March 3rd' })).toBeNull();
    expect(said(call(['caller', 'Born 3/3/2023.']), { birthday_or_age: '2023-03-03', age_said: '3/3/2023' })).toBeNull();
    expect(said(call(['caller', 'She was born in March 2023.']), { birthday_or_age: 'March 2023' })).toBeNull();
  });

  it('T1-review: the assistant\'s own sentence is never the caller\'s words ("Got it, Tango is a cat." "Okay.", "Is Tango a cat?" "Yes.")', () => {
    expect(said(call(['agent', 'Got it, Tango is a cat.'], ['caller', 'Okay.']), { species: 'cat' })).toBe('species');
    expect(said(call(['agent', 'Is Tango a cat?'], ['caller', 'Yes.']), { species: 'cat' })).toBe('species');
    expect(said(call(['agent', 'Is Tango a cat?'], ['caller', 'Yes, a cat.']), { species: 'cat', species_said: 'a cat' })).toBeNull();
  });

  it('T1-review: the sex as the caller said it, quoted ("she", "a girl"); a word for it they never said is asked for', () => {
    expect(said(call(['caller', 'I have a new dog, Rex, two years old.']), { species: 'dog', sex: 'female', sex_said: 'she' })).toBe('sex');
    expect(said(call(['caller', "I have a new dog, Rex. She's two years old."]), { species: 'dog', sex: 'female', sex_said: "She's" })).toBeNull();
    expect(said(call(['caller', "She's a girl."]), { sex: 'female', sex_said: 'a girl' })).toBeNull();
  });
});

describe('T3 review: "the other doctor", and a pet named like a vet', () => {
  const providers = [
    { id: 'prov_a', name: 'Dr. Bella Stone', kind: 'person' as const },
    { id: 'prov_b', name: 'Dr. Omar Reyes', kind: 'person' as const },
  ];
  const upcoming = [{ id: 'v_a', start: new Date('2026-10-01T15:00:00Z'), providerId: 'prov_a' }, { id: 'v_b', start: new Date('2026-10-02T16:00:00Z'), providerId: 'prov_b' }];
  const tz = 'America/Denver';
  const now = new Date('2026-09-28T16:00:00Z');
  const justBooked = (s: CallState) => { s.memory.visit = { appointmentId: 'v_b', start: upcoming[1]!.start, visitTypeId: 'vt_sick', providerId: 'prov_b' }; s.memory.visitAtTurn = 0; return s; };

  it('T3-review: "cancel the one with the other doctor" is the visit not with the vet just booked (EN and ES)', () => {
    expect(visitMeant(justBooked(call(['caller', 'Cancel the one with the other doctor.'])), upcoming, tz, now, providers)).toEqual({ id: 'v_a', why: 'named' });
    expect(visitMeant(justBooked(call(['caller', 'Cancele la cita con el otro doctor.'])), upcoming, tz, now, providers)).toEqual({ id: 'v_a', why: 'named' });
  });

  it('T3-review: a pet called Bella is the pet, not Dr. Bella Stone, unless the caller says "Dr. Bella"', () => {
    const s = justBooked(call(['caller', 'Cancel the visit for Bella.']));
    s.memory.pets = ['Bella', 'Pico'];
    expect(visitMeant(s, upcoming, tz, now, providers)?.id).not.toBe('v_a');
    const t = justBooked(call(['caller', 'Cancel the one with Dr. Bella.']));
    t.memory.pets = ['Bella', 'Pico'];
    expect(visitMeant(t, upcoming, tz, now, providers)).toEqual({ id: 'v_a', why: 'named' });
  });
});
