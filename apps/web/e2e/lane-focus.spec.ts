// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from '@playwright/test';
import { testDate } from './clock';
import { openAs } from './session';

// RPT-batch-11-11-6 (batch G): on the Day grid only the scroller took the keyboard's focus; a vet's lane could not be
// reached, so a keyboard user could not tell whose column they were in. Each lane now takes the focus in the order
// drawn, says whose it is, and the arrow keys move between lanes. The demo's vets are made up.
test('RPT-batch-11-11-6: the Day grid\'s lanes take the keyboard\'s focus in their order, and the arrows move between them', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2];
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver' }).format(testDate());
  await page.goto(`/c/${clinic}/schedule?view=day&date=${day}`);
  const lanes = page.getByTestId('lane');
  await expect(lanes.first()).toBeVisible();
  const names = await lanes.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(names.length).toBeGreaterThan(1);
  await page.getByTestId('schedule-scroller').focus();
  await page.keyboard.press('Tab');
  await expect(lanes.first()).toBeFocused();
  // the arrows go lane by lane, in the order drawn
  for (let i = 1; i < names.length; i++) {
    await page.keyboard.press('ArrowRight');
    await expect(page.locator(':focus')).toHaveAttribute('aria-label', names[i]!);
  }
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator(':focus')).toHaveAttribute('aria-label', names[names.length - 2]!);
});
