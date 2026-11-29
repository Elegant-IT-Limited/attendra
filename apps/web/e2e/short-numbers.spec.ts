// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Page, test } from '@playwright/test';
import { testDate } from './clock';
import { openAs } from './session';

// D3 (batch G, RPT-batch-11-11-1): calls, pets and visits are known by a readable number of their clinic (C-12, P-34,
// V-56), like requests' R-1042, and no screen shows a UUID in their place. The demo's records are made up.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const noUuid = async (page: Page) => expect(await page.locator('main').innerText()).not.toMatch(UUID);

test('D3: the calls list and a call\'s page say the call\'s number, never its id', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2];
  await page.goto(`/c/${clinic}/calls`);
  const first = page.getByTestId('call-number').first();
  await expect(first).toHaveText(/^C-\d+$/);
  const number = (await first.textContent())!;
  await noUuid(page);
  await page.getByRole('row').filter({ has: first }).getByRole('link').first().click();
  await expect(page).toHaveURL(/\/calls\/[^/]+$/);
  await expect(page.locator('main').getByTestId('call-number')).toHaveText(`Call ${number}`);
  await noUuid(page);
});

test('D3: a pet or patient shows its number on its page and in the list', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2];
  await page.goto(`/c/${clinic}/patients`);
  const first = page.getByTestId('patient-number').first();
  await expect(first).toHaveText(/^ · P-\d+$/);
  const number = (await first.textContent())!.replace(' · ', '');
  await first.click();
  await expect(page).toHaveURL(/\/patients\/[^/]+$/);
  await expect(page.locator('main').getByTestId('patient-number')).toHaveText(number);
  await noUuid(page);
});

test('D3: a visit\'s panel names the visit by its number', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2];
  const from = testDate().toISOString().slice(0, 10);
  const schedule = await (await page.request.get(`/api/v1/clinics/${clinic}/appointments?from=${from}&days=14`)).json() as { appointments: { id: string; number?: number | null; startsAt: string; patientName: string }[] };
  const visit = schedule.appointments.find((a) => a.number);
  expect(visit, 'a numbered visit in the next two weeks').toBeTruthy();
  await page.goto(`/c/${clinic}/schedule?view=day&date=${visit!.startsAt.slice(0, 10)}&appointment=${visit!.id}`);
  const panel = page.getByRole('dialog', { name: visit!.patientName });
  await expect(panel).toContainText(`Visit V-${visit!.number}`);
  expect(await panel.innerText()).not.toMatch(UUID);
});
