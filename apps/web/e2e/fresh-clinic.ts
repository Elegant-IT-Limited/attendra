// SPDX-License-Identifier: AGPL-3.0-only
import { type Browser, expect, type Page } from '@playwright/test';
import { E2E_PROVISIONING_TOKEN } from './auth-state';
import { testDate } from './clock';
import { newContext, signInPatiently } from './session';

/**
 * A clinic of the test's own, opened the way the hosting layer opens one, with its owner signed in (FND-1115-9, batch G
 * D6). A test that books "a few minutes from now" on the shared demo clinic depended on the hour the suite ran: the demo
 * day's own visits took those minutes, and near the clinic's midnight "today" ended under the test. Here the clinic is
 * empty, and its time zone is the first US one where it is between 01:00 and 15:00 on the suite's clock (E2E_CLOCK), so
 * its day always has hours left. Made-up names, example addresses and 555-01xx numbers only.
 */
const ZONES = [
  ['America/Denver', '+17205550171'], ['America/New_York', '+12125550171'], ['America/Chicago', '+13125550171'], ['America/Los_Angeles', '+14155550171'],
  ['America/Puerto_Rico', '+17875550171'], ['Pacific/Honolulu', '+18085550171'], ['Pacific/Guam', '+16715550171'],
] as const;
const hourIn = (zone: string, at: Date) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(at));
/** The clinic's own date for an instant. */
export const dayIn = (zone: string, at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(at);

export interface FreshClinic { page: Page; clinicId: string; zone: string; owner: { name: string; email: string } }

export async function freshClinic(browser: Browser, label: string): Promise<FreshClinic> {
  const [zone, phone] = ZONES.find(([z]) => hourIn(z, testDate()) >= 1 && hourIn(z, testDate()) < 15) ?? ZONES[0];
  const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const owner = { name: 'Quinn Harlow', email: `quinn.${run}@fresh-clinic-demo.test`, password: 'fresh clinic owner passphrase' };
  const page = await (await newContext(browser)).newPage();
  await page.goto('/sign-in');
  const headers = { authorization: `Bearer ${E2E_PROVISIONING_TOKEN}` };
  const clinic = `${label} ${run}`;
  const res = await page.request.post('/api/v1/provisioning/accounts', { headers, data: { organization: { name: clinic }, clinic: { name: clinic, timezone: zone, industry: 'vet', phone }, owner } });
  expect(res.status(), await res.text()).toBe(201);
  const { clinicId } = await res.json() as { clinicId: string };
  expect((await page.request.post('/api/v1/provisioning/email-confirmations', { headers, data: { email: owner.email } })).status()).toBe(204);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password').fill(owner.password);
  await signInPatiently(page, () => page.getByRole('button', { name: 'Sign in', exact: true }).click());
  await expect(page).toHaveURL(new RegExp(`/c/${clinicId}`), { timeout: 30_000 });
  return { page, clinicId, zone, owner: { name: owner.name, email: owner.email } };
}
