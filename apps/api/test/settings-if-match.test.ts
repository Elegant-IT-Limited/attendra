import { DEMO_CLINIC } from '@attendra/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi } from './helpers';

// FND-1216-7 (foundation 2026-12-16 §4): If-Match is optional on settings saves, so a script or an old client could
// overwrite a newer copy without anyone seeing it. The save still goes through (scripts keep working), and the API log
// says so, with the clinic and who saved it.
const C = `/api/v1/clinics/${DEMO_CLINIC.id}`;
const logs: string[] = [];
let api: Awaited<ReturnType<typeof startApi>>;
let admin: string;
beforeAll(async () => {
  api = await startApi({ demoMode: false, logs });
  admin = await api.signIn('olga@maple.example', true);
});
afterAll(() => api.close());

describe('FND-1216-7: a settings save without If-Match', () => {
  it('FND-1216-7: saves, and warns in the API log; a save with it does not warn', async () => {
    const read = await api.request('GET', `${C}/settings`, { cookie: admin });
    logs.length = 0;
    const tagged = await api.request('PUT', `${C}/settings`, { cookie: admin, body: read.json(), headers: { 'if-match': read.headers.etag as string } });
    expect(tagged.statusCode).toBe(200);
    expect(logs.join('')).not.toContain('settings saved without If-Match');
    const bare = await api.request('PUT', `${C}/settings`, { cookie: admin, body: DEMO_CLINIC });
    expect(bare.statusCode).toBe(200);
    const line = logs.find((l) => l.includes('settings saved without If-Match'));
    expect(line).toBeTruthy();
    expect(JSON.parse(line!)).toMatchObject({ level: 40, clinic_id: DEMO_CLINIC.id });
  });
});
