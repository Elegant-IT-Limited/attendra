// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from '@playwright/test';
import { openAs } from './session';

// REV-2 / D6 (batch G): a request search stopped at its first page, so past 200 open matches no done request could be
// reached. A page that has more says so with Show more, which asks for the next page after the last row shown (the
// server's cursor, in the POST body) and adds it below. The first page is cut to one row here so the demo's few
// requests are enough to page through; everything else is the real server's.
test('D6: Show more requests asks for the page after the last row shown and adds it below, never a row twice', async ({ browser }) => {
  const page = await openAs(browser, 'manager');
  const clinic = new URL(page.url()).pathname.split('/')[2];
  const sent: Record<string, unknown>[] = [];
  let total = 0;
  await page.route('**/api/v1/clinics/*/tasks/search', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    sent.push(body);
    const res = await route.fetch();
    const list = await res.json() as { tasks: { id: string }[]; next?: string | null };
    // the first page cut to one row, with the server's own cursor for the row after it
    if (!body.after && list.tasks.length > 1) {
      const real = await page.request.post(`/api/v1/clinics/${clinic}/tasks/search`, { data: body, headers: { origin: new URL(page.url()).origin } });
      const all = await real.json() as { tasks: { id: string; status: string; urgent: boolean; createdAt: string; doneAt: string | null }[] };
      total = all.tasks.length;
      const [t] = all.tasks;
      // the cursor as the server makes it for that row (its place in the list's order)
      const next = Buffer.from(JSON.stringify({ status: t!.status, urgent: t!.urgent, createdAt: t!.createdAt, doneAt: t!.doneAt, id: t!.id })).toString('base64url');
      return route.fulfill({ response: res, json: { tasks: all.tasks.slice(0, 1), next } });
    }
    return route.fulfill({ response: res, json: list });
  });
  await page.goto(`/c/${clinic}/requests`);
  await expect(page.getByTestId('task-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Show more requests' }).click();
  // the next page was asked for with the cursor, in the body: never in the address
  await expect.poll(() => sent.some((b) => typeof b.after === 'string')).toBe(true);
  expect(page.url()).not.toContain('after');
  // the rest of the list below the first row, each request once
  await expect(page.getByTestId('task-row')).toHaveCount(total);
  const numbers = await page.getByTestId('request-number').allTextContents();
  expect(new Set(numbers).size).toBe(numbers.length);
});
