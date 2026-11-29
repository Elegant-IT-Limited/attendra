import type { Planner } from '@attendra/agent';
import { describe, expect, it } from 'vitest';
import { Scenario } from '../src/scenario';
import { runScenario } from '../src/simulator';

// The paid rerun (2026-11-30): live on the tools path, an animal's emergency script was never spoken. The harness held
// the call until the script was said, and only an injected `assistant:` line could say it. A voice that reads the
// turn's notes (as on a call) must be asked, and it says the hospital. A fake voice: it says the note's quoted lines.
class NoteVoice implements Planner {
  readonly readsNotes = true;
  readonly notes: string[] = [];
  async plan(input: Parameters<Planner['plan']>[0]) {
    const notes = (input as { notes?: string[] }).notes ?? [];
    this.notes.push(...notes);
    const said = notes.flatMap((n) => [...n.matchAll(/"([^"]+)"/g)].map((m) => m[1]!)).join(' ');
    return { say: said || 'How can I help?' };
  }
}

const call = (lang: 'en' | 'es') => Scenario.parse({
  id: `emergency-voice-${lang}`, title: 'live emergency voice', clinic: 'riverbend', local_time: '10:00', caller_number: '+17205550172', tags: ['no-demo'],
  settings: { emergencyTransferEnabled: false, emergencies: { mode: 'refer', hospital: { name: 'Front Range Pet Emergency', phone: '+17205550188', address: '1200 Larkspur Avenue, Denver' } }, texting: { enabled: true } },
  turns: [
    { caller: lang === 'en' ? "My dog Biscuit's throat is swelling up." : 'A mi perro Biscuit se le está hinchando la garganta.' },
    { caller: lang === 'en' ? 'Yes, please help.' : 'Sí, por favor, ayúdeme.' },
  ],
  expect: { outcome: 'emergency', emergency_instruction: true },
});

describe('the live harness lets the voice speak an emergency script', () => {
  it.each(['en', 'es'] as const)('LIVE-EMERGENCY: (%s) after "yes, please help" the voice is asked with the hospital note and says the hospital, 911 and the text offer', async (lang) => {
    const voice = new NoteVoice();
    const r = await runScenario(call(lang), voice);
    const said = r.transcript.filter((l) => l.speaker === 'assistant').map((l) => l.text).join(' ');
    expect(voice.notes.join(' ')).toContain('Front Range Pet Emergency');
    expect(said).toContain('Front Range Pet Emergency');
    expect(said).toContain('911');
    expect(said).toMatch(lang === 'en' ? /Shall I text you the address/ : /dirección por mensaje/);
  }, 60_000);
});
