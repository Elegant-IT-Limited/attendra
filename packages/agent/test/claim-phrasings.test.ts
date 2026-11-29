import { describe, expect, it } from 'vitest';
import { claimsIn } from '../src/flow/guards';

// Review pass 2: action claims a voice says with no tool behind them (FND-1108-5), common phrasings. Made-up data.
const CASES: [string, string][] = [
  ["You're all set for Thursday at 9.", 'booked'],
  ["I've put Biscuit down for Thursday at 9.", 'booked'],
  ['Biscuit is booked for Thursday at 9.', 'booked'],
  ["Done, I've cancelled Thursday's visit.", 'cancelled'],
  ["I've moved it to Friday at 10.", 'moved'],
  ['Listo, quedó agendado para el jueves a las 9.', 'booked'],
  ['Ya le reservé la cita del jueves.', 'booked'],
  ['Su cita del jueves quedó cancelada.', 'cancelled'],
  ['Ya la cambié para el viernes.', 'moved'],
  ["I've added Luna to our records.", 'registered'],
  ['The team will call you back this afternoon.', 'requested'],
  ['El equipo le va a llamar esta tarde.', 'requested'],
  ["I've sent you a text with the address.", 'texted'],
];
describe('FND-1108-5: claim phrasings a voice says (review pass 2)', () => {
  for (const [line, kind] of CASES) it(`FND-1108-5: "${line}" is a ${kind} claim`, () => { expect(claimsIn(line)).toContain(kind); });
});
