import { RIVERBEND_CLINIC } from '@attendra/core';
import { describe, expect, it } from 'vitest';
import { realtimeTools } from '../src';
import { vapiAssistant } from '../src/vapi';

// G6: the structured answer and quoted facts reach both voices' tool lists: path A's function tools and the Vapi
// assistant's (its sync payload), from the one schema.
describe('G6: structured arguments on both call paths', () => {
  const clinic = { ...RIVERBEND_CLINIC, voiceFlow: 'tools' as const };
  const props = (tools: { name: string; parameters: unknown }[], name: string) => Object.keys((tools.find((t) => t.name === name)!.parameters as { properties: Record<string, unknown> }).properties);

  it('G6: path A\'s tools and the Vapi assistant\'s tools take caller_answer, the quotes, the visit pick and the date', () => {
    const a = vapiAssistant(clinic, { serverUrl: 'https://app.example.com/webhooks/vapi/v1/events?clinic=x', secret: 'x'.repeat(40) });
    const vapi = (a.model as { tools: { function: { name: string; parameters: unknown } }[] }).tools.map((t) => t.function);
    const pathA = realtimeTools(clinic) as { name: string; parameters: unknown }[];
    for (const tools of [vapi, pathA]) {
      expect(props(tools, 'commit_pending')).toContain('caller_answer');
      expect(props(tools, 'register_patient')).toEqual(expect.arrayContaining(['is_new', 'name_said', 'species_said', 'sex_said', 'age_said']));
      expect(props(tools, 'propose_cancellation')).toContain('picked_visit');
      expect(props(tools, 'get_clinic_info')).toContain('date');
    }
  });
});
