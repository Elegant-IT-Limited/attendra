// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Request, test } from '@playwright/test';
import { testDate } from './clock';
import { openAs } from './session';

// D4 (batch G, RPT-batch-11-11-2): the Schedule had no search box and the Audit log could not be searched. A search for
// a person is a POST, never a URL (URLs end up in logs). The demo's names are made up.

test('D4: the Schedule finds a visit by the patient\'s name, by a POST, and opens it', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2];
  const from = testDate().toISOString().slice(0, 10);
  const { appointments } = await (await page.request.get(`/api/v1/clinics/${clinic}/appointments?from=${from}&days=14`)).json() as { appointments: { id: string; patientName: string; status: string }[] };
  const visit = appointments.find((a) => a.patientName && a.status !== 'cancelled')!;
  const last = visit.patientName.split(' ').at(-1)!;
  const seen: Request[] = [];
  page.on('request', (r) => { if (r.url().includes('/appointments')) seen.push(r); });
  await page.goto(`/c/${clinic}/schedule`);
  const box = page.getByRole('searchbox', { name: 'Find a visit' });
  await box.fill(last);
  const results = page.getByRole('list', { name: 'Visits found' });
  await expect(results.getByRole('button').filter({ hasText: visit.patientName }).first()).toBeVisible();
  // the name went in a POST body, never in an address
  expect(seen.some((r) => r.method() === 'POST' && r.url().endsWith('/appointments/search'))).toBe(true);
  expect(seen.filter((r) => r.url().toLowerCase().includes(last.toLowerCase()))).toEqual([]);
  await results.getByRole('button').filter({ hasText: visit.patientName }).first().click();
  await expect(page.getByRole('dialog', { name: visit.patientName })).toBeVisible();
  expect(page.url().toLowerCase()).not.toContain(last.toLowerCase());

  // nothing found is said, with what to try
  await page.keyboard.press('Escape');
  await box.fill('Zzyzx Qwertyuiop');
  await expect(page.getByText(/No visits for “Zzyzx Qwertyuiop”/)).toBeVisible();
});

test('D4: the Audit log can be searched by what happened and by who, by a POST', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2];
  const seen: Request[] = [];
  page.on('request', (r) => { if (r.url().includes('/audit')) seen.push(r); });
  await page.goto(`/c/${clinic}/audit`);
  await expect(page.locator('table')).toBeVisible();
  const box = page.getByRole('searchbox', { name: 'Search the audit log' });
  await box.fill('Looked at the schedule');
  const rows = page.locator('table tbody tr');
  await expect(rows.first()).toContainText('Looked at the schedule');
  for (const row of await rows.all()) await expect(row).toContainText('Looked at the schedule');
  expect(seen.some((r) => r.method() === 'POST' && r.url().endsWith('/audit/search'))).toBe(true);
  // by who: "You" is the signed-in manager
  await box.fill('You');
  await expect(rows.first()).toContainText('You');
  // nothing matches: said, with a way back
  await box.fill('zzyzx-nothing-like-this');
  await expect(page.getByText('Nothing in the audit log matches “zzyzx-nothing-like-this”.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear the search' }).click();
  await expect(box).toHaveValue('');
});
