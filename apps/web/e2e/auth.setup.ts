import { expect, test as setup } from '@playwright/test';
import { STATE } from './auth-state';

for (const [role, label] of [['manager', 'Practice manager'], ['frontdesk', 'Front desk'], ['cedarpark', 'Cedar Park front desk']] as const) {
  setup(`sign in as ${role}`, async ({ page }) => {
    await page.goto('/sign-in');
    // the form stays for every other login
    await expect(page.getByLabel('Email')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
    // one click on a demo login signs in
    await page.getByRole('button', { name: label, exact: true }).click();
    await expect(page).toHaveURL(/\/c\/[^/]+$/); // the Today screen
    await page.context().storageState({ path: STATE[role] });
  });
}

// FLK-3, -8, -9, -14: next dev compiles each page the first time it is opened, and in a full run the first spec to open
// a page paid that compile inside its own 15 s check (a cold Settings tab, the clinic switcher, the texts page, the
// clinic page after sign-in). Every dashboard page is opened once here, before any spec, so specs time the page and
// not the compiler. Nothing is checked or changed: a page that fails to open fails its own spec later. Texts is left
// out: opened here first, texts-polish TX2 found its row shut after Handled (seen 2026-12-17, passes without it).
setup('open every dashboard page once (compile ahead)', async ({ browser }) => {
  setup.setTimeout(300_000);
  const context = await browser.newContext({ storageState: STATE.manager });
  const page = await context.newPage();
  await page.goto('/');
  await page.waitForURL(/\/c\/[^/]+/);
  const clinic = new URL(page.url()).pathname.split('/')[2]!;
  for (const path of ['/calls', '/requests', '/schedule', '/patients', '/doctors', '/tasks', '/team', '/audit', '/quality', '/test-call',
    '/settings', '/settings/texting', '/settings/emergencies', '/settings/fields', '/settings/knowledge', '/settings/integrations', '/settings/api-keys']) {
    await page.goto(`/c/${clinic}${path}`, { waitUntil: 'domcontentloaded', timeout: 120_000 }).catch(() => undefined);
  }
  await context.close();
});
