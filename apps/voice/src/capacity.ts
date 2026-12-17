// SPDX-License-Identifier: AGPL-3.0-only
import type { Alerter } from '@attendra/observability';

/** The share of the box's measured capacity at which the team hears it (foundation 2026-12-16 §7: alert at 70%). */
export const CAPACITY_WARN_SHARE = 0.7;
/** How often the live calls are counted against it. */
export const CAPACITY_POLL_MS = 15_000;

/**
 * The capacity line (batch J): the calls at once this box held in its load test (ATTENDRA_CAPACITY_CALLS, from the load
 * test report). At 70% of it the team hears `capacity_high`, once until the count falls back under the line; then
 * `resolved`. Without a measured capacity nothing is watched: there is no number to compare with.
 */
export function watchCapacity(o: { capacity: number | undefined; liveCalls: () => number; alerts?: Pick<Alerter, 'alert' | 'resolved'>; pollMs?: number }) {
  const cap = o.capacity;
  if (!cap || cap <= 0) return { check: () => false, stop: () => {} };
  const line = Math.max(1, Math.ceil(cap * CAPACITY_WARN_SHARE));
  let high = false;
  const check = () => {
    const n = o.liveCalls();
    if (!high && n >= line) {
      high = true;
      o.alerts?.alert('capacity_high', `${n} calls at once: ${Math.round((n / cap) * 100)}% of the ${cap} this box held in its load test.`);
    } else if (high && n < line) {
      high = false;
      o.alerts?.resolved('capacity_high', `${n} calls at once, under ${line}.`);
    }
    return high;
  };
  const timer = setInterval(check, o.pollMs ?? CAPACITY_POLL_MS);
  timer.unref?.();
  return { check, stop: () => clearInterval(timer) };
}
