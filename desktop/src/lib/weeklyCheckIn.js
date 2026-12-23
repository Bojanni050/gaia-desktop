/**
 * The occasional "how are you?" — now and then Gaia opens a conversation herself when the app
 * starts. At most once a week, and by no means every week. Kept on this device only.
 *
 * She picks a random moment one to three weeks ahead and asks at the first launch after it. A
 * moment rather than a chance per launch, so opening the app often does not make it weekly.
 */
import { NAME } from './greeting';

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_GAP_MS = 3 * WEEK_MS;

const NEXT_KEY = 'gaia.checkIn.next';

/** The opening line when this launch is one of those times, else null. */
export function weeklyCheckIn({ now = Date.now(), random = Math.random, storage = localStorage } = {}) {
  const next = Date.parse(storage.getItem(NEXT_KEY) || '');
  if (now < next) return null;
  // At least a week ahead, which is what keeps her to once a week.
  storage.setItem(NEXT_KEY, new Date(now + WEEK_MS + random() * (MAX_GAP_MS - WEEK_MS)).toISOString());
  // With no moment picked yet (first launch with this), this launch only picks one.
  if (Number.isNaN(next)) return null;
  return (storage.getItem('gaia.lang') || 'nl') === 'nl' ? `Hoe is het, ${NAME}?` : `How are you, ${NAME}?`;
}
