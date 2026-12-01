// SPDX-License-Identifier: AGPL-3.0-only
/* global process */
// A vitest reporter for pnpm tamallist (H6): writes the run's unhandled errors (an unhandled rejection, an error thrown
// outside a test) to the file in TAMALLIST_UNHANDLED_FILE as JSON. vitest's JSON report has no record of them: a run
// with one fails, but no test or file in that report says so, and the deploy gate must never take it for a timeout.
import { writeFileSync } from 'node:fs';

const save = (errors) => {
  const file = process.env.TAMALLIST_UNHANDLED_FILE;
  if (!file) return;
  const list = (errors ?? []).map((e) => ({ message: String(e?.message ?? e ?? 'unhandled error').split('\n')[0].slice(0, 300) }));
  writeFileSync(file, JSON.stringify(list));
};

export default class TamallistUnhandledReporter {
  onTestRunEnd(_modules, unhandledErrors) { save(unhandledErrors); }
}
