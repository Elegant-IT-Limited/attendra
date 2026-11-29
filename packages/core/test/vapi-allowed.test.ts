import { describe, expect, it } from 'vitest';
import { vapiAllowed } from '../src';

// H4 (review): only internal clinics use the Vapi path. Internal is a test clinic (clinic_demo*, clinic_bakeoff*) or a
// clinic whose demo-clinic setting is on; the setting there but off is an ordinary clinic. Made-up ids only.
describe('H4: which clinics may use the Vapi path', () => {
  it('H4: a test clinic, or a clinic with the demo-clinic setting on; never one with it off or without it', () => {
    expect(vapiAllowed({ id: 'clinic_demo_maple' })).toBe(true);
    expect(vapiAllowed({ id: 'clinic_bakeoff_a' })).toBe(true);
    expect(vapiAllowed({ id: 'clinic_aspen_vets', demoClinic: { enabled: true, baselineAt: null } })).toBe(true);
    expect(vapiAllowed({ id: 'clinic_aspen_vets', demoClinic: { enabled: false, baselineAt: null } })).toBe(false);
    expect(vapiAllowed({ id: 'clinic_aspen_vets', demoClinic: {} })).toBe(false);
    expect(vapiAllowed({ id: 'clinic_aspen_vets' })).toBe(false);
  });
});
