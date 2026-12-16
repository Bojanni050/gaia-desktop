import { describe, it, expect, afterEach } from 'vitest';
import { activityLabel, stepProgressLabel } from './stepProgress';
import { LANGUAGES } from '../lib/lexicon';

/**
 * The server's `step` frame is a fact (position, step type, status); this
 * module is the presentation half — how that fact reads to a person while
 * a multi-step plan is still running.
 */
describe('stepProgressLabel', () => {
  it('renders each plan step type in Gaia\'s own activity words', () => {
    expect(stepProgressLabel({ index: 1, total: 2, type: 'retrieval' })).toBe(
      'Step 1 of 2 - searching...'
    );
    expect(stepProgressLabel({ index: 1, total: 2, type: 'reasoning' })).toBe(
      'Step 1 of 2 - thinking it through...'
    );
    expect(stepProgressLabel({ index: 2, total: 2, type: 'generation' })).toBe(
      'Step 2 of 2 - answering...'
    );
    expect(stepProgressLabel({ index: 1, total: 1, type: 'capability' })).toBe(
      'Step 1 of 1 - looking it up...'
    );
  });

  it('falls back to a neutral activity for a step type it does not know', () => {
    expect(stepProgressLabel({ index: 3, total: 4, type: 'someday-thing' })).toBe(
      'Step 3 of 4 - working...'
    );
  });

  it('never names machinery — activity, not the capability behind it', () => {
    const label = stepProgressLabel({
      id: 'step-1',
      index: 1,
      total: 3,
      type: 'retrieval',
      status: 'start',
      capability: 'conversation_search',
    });
    expect(label).not.toContain('conversation_search');
    expect(label).not.toContain('step-1');
  });

  it('returns null when there is no progress to show', () => {
    expect(stepProgressLabel(null)).toBeNull();
    expect(stepProgressLabel(undefined)).toBeNull();
    expect(stepProgressLabel({})).toBeNull();
    expect(stepProgressLabel({ type: 'retrieval' })).toBeNull();
  });
});

describe('activityLabel', () => {
  afterEach(() => localStorage.removeItem('gaia.lang'));

  const activity = (kind) => ({ type: 'activity', activity: kind, status: 'start' });

  it('says she is thinking until the server reports something more specific', () => {
    expect(activityLabel(null)).toBe('Gaia denkt na…');
  });

  it('says what a running tool call amounts to, in the chosen language', () => {
    expect(activityLabel(activity('web'))).toBe('Gaia zoekt op het web…');
    expect(activityLabel(activity('recall'))).toBe('Gaia zoekt in haar geheugen…');
    expect(activityLabel(activity('computer'))).toBe('Gaia werkt op je computer…');
    localStorage.setItem('gaia.lang', 'en');
    expect(activityLabel(activity('web'))).toBe('Gaia is searching the web…');
  });

  it('has words in both languages for every kind the server sends', () => {
    for (const lang of ['nl', 'en']) {
      for (const key of ['Thinking', 'Web', 'Recall', 'Remember', 'Forget', 'Conversation', 'Page', 'Computer', 'Tool']) {
        expect(LANGUAGES[lang]['activity' + key], lang + ' ' + key).toBeTruthy();
      }
    }
  });

  it('never shows an activity it does not know by its raw name', () => {
    expect(activityLabel(activity('mcp_cortexiq_recall'))).toBe('Gaia denkt na…');
    expect(activityLabel(activity('toString'))).toBe('Gaia denkt na…');
  });

  it('still renders a plan step', () => {
    expect(activityLabel({ index: 1, total: 2, type: 'retrieval' })).toBe('Step 1 of 2 - searching...');
  });
});
