// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from '@playwright/test';
import { testDate } from './clock';
import { openAs } from './session';

// D5 (batch G, RPT-batch-11-11-5): an empty Schedule or Team said "Nothing booked." and nothing more. Each empty list now
// says what fills it and what to do next. The demo's records are made up.

/** A day two years on: nothing is booked there. */
const emptyDay = () => testDate(2 * 365 * 86_400_000).toISOString().slice(0, 10);

test('D5: an empty day on a phone says what fills it and points to New booking', async ({ browser }) => {
  const page = await openAs(browser, 'manager', (p) => p.setViewportSize({ width: 390, height: 844 }));
  const clinic = new URL(page.url()).pathname.split('/')[2];
  await page.goto(`/c/${clinic}/schedule?view=day&date=${emptyDay()}`);
  await expect(page.getByTestId('schedule-empty-day')).toHaveText('Nothing booked. Visits the assistant books on calls show here; use New booking to add one.');
});

test('D5: an empty Agenda says what fills it and where to look', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2];
  await page.goto(`/c/${clinic}/schedule?view=agenda&date=${emptyDay()}`);
  await expect(page.getByText('Nothing booked here yet', { exact: true })).toBeVisible();
  await expect(page.getByText('Visits the assistant books on calls, and the ones you add with New booking, show here. Press Today to go back to this week.')).toBeVisible();
});

test('D5: a team of one says how to add people, with the button to do it', async ({ browser }) => {
  const page = await openAs(browser, 'manager', async (p) => {
    // the team as a new clinic has it: only the person signed in
    await p.route('**/api/v1/clinics/*/members', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const res = await route.fetch();
      const body = await res.json() as { members: { you: boolean }[] };
      await route.fulfill({ response: res, json: { ...body, members: body.members.filter((m) => m.you) } });
    });
  });
  const clinic = new URL(page.url()).pathname.split('/')[2];
  await page.goto(`/c/${clinic}/team`);
  const empty = page.getByTestId('team-only-you');
  await expect(empty).toContainText('You are the only one here so far.');
  await expect(empty).toContainText('Add the people who answer your phones');
  await empty.getByRole('button', { name: 'Invite your team' }).click();
  await expect(page.getByRole('dialog', { name: /Add people/ })).toBeVisible();
});
