import { L } from '../lib/lexicon';

/**
 * Plan progress → the words the thinking row shows while a multi-step plan
 * is still running (Gaia Server's Decision Engine composes plans; its
 * responseEngine sends each step's progress as a `step` frame; THIS module
 * only decides how that fact reads to a person).
 *
 * A frame names a plan step in the Decision Engine's own vocabulary —
 * retrieval / reasoning / generation / capability — and never the
 * capability behind it, so the wording here is activity, not machinery:
 * "searching", not "calling conversation_search". Presentation only; it
 * can never change what Gaia is doing or what her answer will be.
 */

const ACTIVITY = {
  retrieval: 'searching',
  reasoning: 'thinking it through',
  generation: 'answering',
  capability: 'looking it up',
};

/**
 * @param {{ index?: number, total?: number, type?: string }|null} progress
 *   the `step` payload of a `{ status: 'start' }` frame
 * @returns {string|null} e.g. "Step 2 of 3 - searching...", or null when
 *   there is no progress to show (the sequenced thinking message then
 *   remains the honest state).
 */
export function stepProgressLabel(progress) {
  if (!progress || typeof progress.index !== 'number' || typeof progress.total !== 'number') {
    return null;
  }
  const activity = ACTIVITY[progress.type] || 'working';
  return `Step ${progress.index} of ${progress.total} - ${activity}...`;
}

// The live path has no plan: while a tool runs, Gaia Server sends a step frame
// of `{ type: 'activity', activity }` instead. Only these kinds have words.
const ACTIVITY_KEYS = {
  web: 'activityWeb',
  recall: 'activityRecall',
  remember: 'activityRemember',
  forget: 'activityForget',
  conversation: 'activityConversation',
  page: 'activityPage',
  computer: 'activityComputer',
  tool: 'activityTool',
};

/**
 * The one line next to the pulsing orb: the tool activity or plan step that is
 * running, and otherwise that Gaia is thinking. Never empty, and an activity
 * this client does not know reads as thinking rather than as its raw name.
 * @param {object|null} progress the running `step` payload, if any
 * @returns {string}
 */
export function activityLabel(progress) {
  if (progress?.type === 'activity') {
    const known = Object.prototype.hasOwnProperty.call(ACTIVITY_KEYS, progress.activity);
    return L[known ? ACTIVITY_KEYS[progress.activity] : 'activityThinking'];
  }
  return stepProgressLabel(progress) || L.activityThinking;
}
