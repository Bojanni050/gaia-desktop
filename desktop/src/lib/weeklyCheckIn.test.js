import { describe, it, expect } from 'vitest';
import { weeklyCheckIn, WEEK_MS, MAX_GAP_MS } from './weeklyCheckIn';
import { NAME } from './greeting';

const NOW = Date.parse('2026-12-23T12:00:00Z');

function store(entries = {}) {
  const map = new Map(Object.entries(entries));
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
}
const ask = (storage, now, random = () => 0) => weeklyCheckIn({ now, random, storage });

describe('weeklyCheckIn', () => {
  it('only picks a moment the first time', () => {
    const storage = store();
    expect(ask(storage, NOW)).toBeNull();
    expect(ask(storage, NOW + WEEK_MS - 1)).toBeNull();
    expect(ask(storage, NOW + WEEK_MS)).toBe(`Hoe is het, ${NAME}?`);
  });

  it('is never sooner than a week again, however often the app is opened', () => {
    const storage = store({ 'gaia.checkIn.next': new Date(NOW).toISOString() });
    expect(ask(storage, NOW)).not.toBeNull();
    for (let t = NOW; t < NOW + WEEK_MS; t += WEEK_MS / 50) expect(ask(storage, t)).toBeNull();
  });

  it('can stay away for up to three weeks', () => {
    const storage = store({ 'gaia.checkIn.next': new Date(NOW).toISOString(), 'gaia.lang': 'en' });
    const last = () => 0.999999;
    expect(ask(storage, NOW, last)).toBe(`How are you, ${NAME}?`);
    expect(ask(storage, NOW + 2 * WEEK_MS)).toBeNull();
    expect(ask(storage, NOW + MAX_GAP_MS)).not.toBeNull();
  });
});
