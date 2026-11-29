// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from '@playwright/test';
import { testDate } from './clock';
import { openAs } from './session';

// RPT-batch-11-11-6 (batch G): on the Day grid only the scroller took the keyboard's focus; a vet's lane could not be
// reached, so a keyboard user could not tell whose column they were in. The lanes are one tab stop (a roving
// tabindex): Tab reaches the lane last used (the first at the start), each says whose it is, and the arrow keys (and
// Home, End) move between lanes, in the order drawn. The demo's vets are made up.
test('RPT-batch-11-11-6: the Day grid\'s lanes are one tab stop, and the arrows move between them in their order', async ({ browser }) => {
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
  // one tab stop: only the lane in use is in the Tab order
  expect(await lanes.evaluateAll((els) => els.map((e) => e.getAttribute('tabindex')))).toEqual(names.map((_, i) => (i === names.length - 2 ? '0' : '-1')));
  // Tab from the grid's scroller comes back to that lane, not the first
  await page.getByTestId('schedule-scroller').focus();
  await page.keyboard.press('Tab');
  await expect(page.locator(':focus')).toHaveAttribute('aria-label', names[names.length - 2]!);
  await page.keyboard.press('Home');
  await expect(page.locator(':focus')).toHaveAttribute('aria-label', names[0]!);
  await page.keyboard.press('End');
  await expect(page.locator(':focus')).toHaveAttribute('aria-label', names[names.length - 1]!);
});
