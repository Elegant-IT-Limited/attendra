// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Locator, type Page, test } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openAs } from './session';

// Batch G, D1 and D2 (docs/field-standard.md "Still open", BUGS N15.a): every field that was below the standard now
// says its problem under itself, read with it by a screen reader (aria-invalid, aria-describedby), through the one
// shared <Field>; a refused save never opens a dialog. Made-up values only; nothing here changes the demo for later specs.

/** The field says `text` under itself, and a screen reader reads it with the field. */
async function saysUnder(page: Page, field: Locator, text: string | RegExp) {
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  const ids = (await field.getAttribute('aria-describedby'))?.split(/\s+/).filter(Boolean) ?? [];
  const said = await Promise.all(ids.map((id) => page.locator(`[id="${id}"]`).textContent()));
  expect(said.join(' ')).toMatch(text);
}
const noDialog = (page: Page) => expect(page.getByRole('dialog')).toHaveCount(0);
const clinicOf = (page: Page) => new URL(page.url()).pathname.split('/')[2];

test('D1: a wrong current password is said under the password field, not in a box below the form', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  await page.goto('/change-password');
  await page.getByLabel('Current password').fill('not-the-right-password-1');
  await page.getByLabel('New password', { exact: true }).fill('a brand new long password');
  await page.getByLabel('New password again').fill('a brand new long password');
  await page.getByRole('button', { name: 'Save my password' }).click();
  await saysUnder(page, page.getByLabel('Current password'), 'Your current password is not right.');
  // two new passwords that differ: under the second one
  await page.getByLabel('New password again').fill('another long password here');
  await page.getByRole('button', { name: 'Save my password' }).click();
  await saysUnder(page, page.getByLabel('New password again'), 'The two new passwords are not the same.');
});

test('D1: setting up two-step with a wrong password says so under the password field', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  await page.goto('/setup-two-factor');
  await page.getByLabel('Confirm your password').fill('not-the-right-password-1');
  await page.getByRole('button', { name: 'Continue' }).click();
  await saysUnder(page, page.getByLabel('Confirm your password'), 'That password is not right.');
});

test('D1: visit type minutes emptied, a furthest date with no day left, and a wait out of range are said under their fields', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  await page.goto(`/c/${clinicOf(page)}/settings`);
  const first = page.locator('#visits [id^="item-"]').first();
  const minutes = first.getByLabel('Minutes', { exact: true });
  await minutes.fill('');
  await saysUnder(page, minutes, 'Type the minutes, 5 to 240.');
  await minutes.fill('300');
  await saysUnder(page, minutes, 'Type the minutes, 5 to 240.');
  await minutes.fill('30');
  await expect(minutes).not.toHaveAttribute('aria-invalid', 'true');

  // a notice longer than the furthest date: the furthest-date field is marked too, and reads the same reason
  await first.getByTestId('visit-more-options').locator('summary').click();
  await first.getByRole('spinbutton', { name: /book at least this far ahead/ }).fill('72');
  const furthest = first.getByRole('spinbutton', { name: /book at most this many days ahead/ });
  await furthest.fill('2');
  await saysUnder(page, furthest, 'No day can be booked');
  await furthest.fill('');
  await first.getByRole('spinbutton', { name: /book at least this far ahead/ }).fill('');

  // the usual vet's wait: a number out of range is said, never put back without a word
  const usual = page.getByRole('radio', { name: /usual .* first/i });
  await usual.click();
  const wait = page.getByLabel(/Wait for the usual .* up to, in days/);
  await wait.fill('45');
  await saysUnder(page, wait, 'Use 1 to 30 days.');
  await wait.blur();
  await expect(page.getByText(/Use 1 to 30 days\. It stays at \d+\./)).toBeVisible();
  await page.reload(); // nothing saved
});

test('D1: the emergency hospital address says its minimum and is not filled from the browser', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  await page.goto(`/c/${clinicOf(page)}/settings/emergencies`);
  const refer = page.getByRole('radio', { name: /hospital/i }).first();
  await refer.click();
  const address = page.locator('#hospital-address');
  await expect(address).toHaveAttribute('autocomplete', 'off');
  await expect(address).toHaveAttribute('minlength', '5');
  const hint = await address.getAttribute('aria-describedby');
  expect(hint).toBeTruthy();
  await expect(page.locator(`[id="${hint!.split(' ')[0]}"]`)).toContainText('At least 5 characters');
  await page.reload();
});

test('D1: each webhook endpoint\'s switch and record-id box name the endpoint', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  await page.goto(`/c/${clinicOf(page)}/settings/integrations`);
  // a receiver on this machine, as webhooks.spec does: an address that does not resolve is refused before it is added
  const receiver = createServer((_req, res) => res.end('ok'));
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/d1`;
  await page.getByLabel('URL').fill(url);
  await page.getByRole('button', { name: 'Add endpoint' }).click();
  await page.getByRole('button', { name: 'Done' }).click();
  const endpoint = page.getByTestId('webhook-endpoint').filter({ hasText: url });
  await expect(endpoint.getByRole('switch', { name: `On: ${url}` })).toBeVisible();
  await expect(endpoint.getByRole('checkbox', { name: `Leave out record ids: ${url}` })).toBeVisible();
  // and it goes again
  await endpoint.getByRole('button', { name: /Remove|Delete/ }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: /Remove|Delete/ }).click();
  receiver.close();
});

test('D1: the doctor panel says a missing gender and visit types under them, and an add-box error under the box', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  await page.getByRole('link', { name: 'Doctors' }).click();
  await page.getByRole('button', { name: 'Add doctor' }).click();
  const panel = page.getByRole('dialog', { name: 'Add doctor' });
  await panel.getByLabel('Name').fill('Dr. Ada Quill');
  await panel.getByLabel('All visit types').uncheck();
  await panel.getByRole('button', { name: 'Save' }).click();
  // no second dialog over the panel: the reasons are on the fields
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await saysUnder(page, panel.getByLabel('Gender'), 'Choose their gender');
  const group = panel.getByRole('group', { name: 'Visit types they do' });
  await saysUnder(page, group, 'Choose at least one visit type they do.');

  // the add boxes: nothing typed is refused under the box that took it
  const specialty = panel.getByRole('combobox', { name: 'Specialty' });
  await specialty.click();
  await page.getByRole('listbox', { name: 'Choices for specialty' }).getByRole('option', { name: 'Add a specialty…' }).click();
  await panel.getByLabel('New specialty').fill('   ');
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  await saysUnder(page, panel.getByLabel('New specialty'), 'Type the new value first.');
  await panel.getByRole('button', { name: 'Cancel' }).first().click();

  await panel.getByRole('button', { name: 'Add one to the list…' }).click();
  const sees = panel.getByLabel(/New value for sees/);
  await sees.fill('   ');
  await sees.press('Enter');
  await saysUnder(page, sees, 'Type the new value first.');
  await page.keyboard.press('Escape');
});

test('D1: an import file is measured in characters, as the server measures it, and a too-long one is said under the box', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  await page.getByRole('link', { name: 'Doctors' }).click();
  await page.getByRole('button', { name: 'Import' }).click();
  const box = page.locator('input[type="file"]');
  // 1.1 million accented letters: 2.2 MB as bytes, but under the server's 2,000,000 characters
  await box.setInputFiles({ name: 'accents.csv', mimeType: 'text/csv', buffer: Buffer.from(`name\n${'é'.repeat(1_100_000)}\n`, 'utf8') });
  await expect(page.getByText('accents.csv')).toBeVisible();
  await expect(page.getByText(/larger than 2 MB|longer than/)).toHaveCount(0);
  await box.setInputFiles({ name: 'long.csv', mimeType: 'text/csv', buffer: Buffer.from(`name\n${'a'.repeat(2_000_001)}\n`, 'utf8') });
  await saysUnder(page, box, 'That file is longer than 2,000,000 characters. Split it into smaller files.');
});

test('D2: a refused Settings save says each problem under its field, with no dialog, and the cursor goes to the first one', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  await page.goto(`/c/${clinicOf(page)}/settings`);
  // a VIP caller name with no letter: only the server refuses it
  await page.getByRole('button', { name: /VIP caller/ }).first().click();
  const who = page.locator('#vip').getByLabel('Who').first();
  await who.fill('!!');
  await page.locator('#vip').getByLabel(/Phone number/).first().fill('(303) 555-0177');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await saysUnder(page, who, /./);
  await noDialog(page);
  await expect(who).toBeFocused();
  // said once: the card does not list it again
  const message = await page.locator(`[id="${(await who.getAttribute('aria-describedby'))!.split(' ').at(-1)}"]`).textContent();
  await expect(page.locator('#vip').getByText(message!, { exact: true })).toHaveCount(1);
  await page.reload();
});

test('D2: on a phone the Settings save bar sits above the menu, so its message and Save changes can be reached', async ({ browser }) => {
  const page = await openAs(browser, 'manager', (p) => p.setViewportSize({ width: 390, height: 844 }));
  await page.goto(`/c/${clinicOf(page)}/settings`);
  const minutes = page.locator('#visits [id^="item-"]').first().getByLabel('Minutes', { exact: true });
  await minutes.fill('25');
  const save = page.getByRole('button', { name: 'Save changes' });
  const menu = page.getByRole('navigation', { name: 'Main' }).last();
  const [bar, nav] = [await save.boundingBox(), await menu.boundingBox()];
  expect(bar!.y + bar!.height).toBeLessThanOrEqual(nav!.y + 1);
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(save).toHaveCount(0);
});
