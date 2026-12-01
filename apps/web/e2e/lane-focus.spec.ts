// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Page, test } from '@playwright/test';
import { openAs } from './session';

// RPT-batch-11-11-6 (batch G): on the Day grid only the scroller took the keyboard's focus; a vet's lane could not be
// reached, so a keyboard user could not tell whose column they were in. The lanes are one tab stop (a roving
// tabindex): Tab reaches the lane last used (the first at the start), each says whose it is, and the arrow keys (and
// Home, End) move between lanes, in the order drawn. A visit stays in the Tab order where it is drawn, so Tab from the
// scroller reaches a visit in an earlier lane before the lane last used.
//
// A fixed day, its visits served by the test (the demo's own are seeded around now, so which lane had a visit
// depended on the day the suite ran: FND-1115-9). The demo's vets are made up.
const DAY = '2027-03-10'; // a Wednesday; Denver is UTC-7 that day
const at = (time: string) => new Date(`${DAY}T${time}:00-07:00`).toISOString();
const visitIn = (providerId: string) => ({
  id: 'lane_focus_1', patientId: 'p_lane_focus_1', patientName: 'Ada Brooks', providerId, visitTypeId: 'vt_sick', startsAt: at('09:00'), endsAt: at('09:20'),
  status: 'booked', cancelReason: null, bookedBy: { kind: 'staff', name: 'Jordan (front desk)' }, cancelledBy: null, createdAt: at('08:00'),
  overrideReason: null, confirmedAt: null, confirmedVia: null, reminderSentAt: null,
});

/** The Day grid of DAY with these visits, and its lanes' names in the order drawn. */
async function dayGrid(page: Page, clinic: string, appointments: unknown[]) {
  await page.route((u) => u.pathname.endsWith(`/clinics/${clinic}/appointments`) && u.searchParams.has('from'),
    (route) => route.fulfill({ json: { from: new URL(route.request().url()).searchParams.get('from'), days: 1, appointments } }));
  await page.goto(`/c/${clinic}/schedule?view=day&date=${DAY}`);
  await expect(page.getByTestId('schedule')).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
  const lanes = page.getByTestId('lane');
  await expect(lanes.first()).toBeVisible();
  const names = await lanes.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')!));
  expect(names.length).toBeGreaterThan(2);
  return { lanes, names };
}
const tabStops = (page: Page) => page.getByTestId('lane').evaluateAll((els) => els.map((e) => e.getAttribute('tabindex')));
const focused = (page: Page) => page.locator(':focus');

test('RPT-batch-11-11-6: the Day grid\'s lanes are one tab stop, and the arrows move between them in their order', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2]!;
  const { lanes, names } = await dayGrid(page, clinic, []);
  await page.getByTestId('schedule-scroller').focus();
  await page.keyboard.press('Tab');
  await expect(lanes.first()).toBeFocused();
  // the arrows go lane by lane, in the order drawn
  for (let i = 1; i < names.length; i++) {
    await page.keyboard.press('ArrowRight');
    await expect(focused(page)).toHaveAttribute('aria-label', names[i]!);
  }
  await page.keyboard.press('ArrowLeft');
  await expect(focused(page)).toHaveAttribute('aria-label', names[names.length - 2]!);
  // one tab stop: only the lane in use is in the Tab order
  expect(await tabStops(page)).toEqual(names.map((_, i) => (i === names.length - 2 ? '0' : '-1')));
  // with no visit before it, Tab from the grid's scroller comes back to that lane, not the first
  await page.getByTestId('schedule-scroller').focus();
  await page.keyboard.press('Tab');
  await expect(focused(page)).toHaveAttribute('aria-label', names[names.length - 2]!);
  await page.keyboard.press('Home');
  await expect(focused(page)).toHaveAttribute('aria-label', names[0]!);
  await page.keyboard.press('End');
  await expect(focused(page)).toHaveAttribute('aria-label', names[names.length - 1]!);
});

test('RPT-batch-11-11-6: a visit in an earlier lane stays in the Tab order, and the lanes are still one tab stop', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2]!;
  // the first lane's vet, read from a first draw of the empty day, then a visit of theirs served
  const vets = (await (await page.request.get(`/api/v1/clinics/${clinic}/settings`)).json() as { providers: { id: string; name: string }[] }).providers;
  const { names: emptyNames } = await dayGrid(page, clinic, []);
  const first = vets.find((p) => emptyNames[0]!.startsWith(p.name))!;
  expect(first).toBeDefined();
  await page.unrouteAll({ behavior: 'wait' });
  const { lanes, names } = await dayGrid(page, clinic, [visitIn(first.id)]);
  const visit = lanes.first().getByRole('button', { name: /Ada Brooks/ });
  await expect(visit).toBeVisible();
  // the lane in use moves to the third lane
  await lanes.first().focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(focused(page)).toHaveAttribute('aria-label', names[2]!);
  expect(await tabStops(page)).toEqual(names.map((_, i) => (i === 2 ? '0' : '-1')));
  // Tab from the scroller: the visit in the first lane comes first, where it is drawn, and the lane in use after it
  await page.getByTestId('schedule-scroller').focus();
  await page.keyboard.press('Tab');
  await expect(visit).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(focused(page)).toHaveAttribute('aria-label', names[2]!);
});
