// SPDX-License-Identifier: AGPL-3.0-only
import { groupSlotsByDay, saysClockTime, type Slot } from '@attendra/core';
import type { CallState } from '../call-state';
import { ordinalIn } from './visit-pick';

/**
 * The offer is the truth (batch I, foundation 2026-12-16 1.1). A booking uses a time from the latest offer only: each
 * find_slots that offers times replaces the offer before it, and an id from an older offer, or one never offered, is
 * refused with the current offer said again. While the caller is answering the offer, the time their words pick ("the
 * first one", "la segunda", "10:30") is worked out here, in code, against the offer as it was spoken; when the model
 * handed another id, the picked one wins (`corrected`). A test call offered Friday the 11th, the caller said "the first
 * time you said", and the model handed the first time of an earlier search, Friday the 4th, which was booked.
 */
export type OfferPick =
  | { slot: Slot; corrected: boolean }
  | { refused: 'slot_not_offered' | 'slot_not_in_offer'; offer: Slot[] };

/** The latest offer's times in the order the caller heard them: by day, then by time (offerTimesLine's order). */
export function offerInSpokenOrder(state: CallState, timeZone: string): Slot[] {
  const slots = state.offerIds.map((id) => state.offered.get(id)).filter((s): s is Slot => !!s);
  return groupSlotsByDay(slots, timeZone).flatMap((d) => d.slots);
}

/** The one time of the offer the caller's words name: a clock time said, else an ordinal ("the first one"), else null. */
export function pickedByWords(words: string, offer: readonly Slot[], timeZone: string): Slot | null {
  if (!words || !offer.length) return null;
  const byTime = offer.filter((s) => saysClockTime(words, s.start, timeZone));
  if (byTime.length === 1) return byTime[0]!;
  // a clock time that fits several of the times (10:00 on two days) names none of them by itself
  if (byTime.length > 1) return null;
  const nth = ordinalIn(words, offer.length);
  return nth === null ? null : offer[nth] ?? null;
}

/** The slot a propose_booking may stage for `slotId`, bound to the latest offer. */
export function pickFromOffer(state: CallState, slotId: string, timeZone: string): OfferPick {
  const offer = offerInSpokenOrder(state, timeZone);
  if (!offer.length) return { refused: 'slot_not_offered', offer };
  const asked = state.memory.asked;
  // the caller's answer to the offer, when the offer is the question waiting
  const words = asked?.kind === 'slot_offer' ? state.latestCallerWordsAfter(asked.askedAt) : '';
  const byWords = pickedByWords(words, offer, timeZone);
  if (byWords) return { slot: byWords, corrected: byWords.id !== slotId };
  const slot = offer.find((s) => s.id === slotId);
  if (slot) return { slot, corrected: false };
  // an id from an earlier offer on the call is stale; one never offered at all was made up
  return { refused: state.offered.has(slotId) ? 'slot_not_in_offer' : 'slot_not_offered', offer };
}
