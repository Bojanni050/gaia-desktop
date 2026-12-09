/**
 * The conversation contract between Gaia Desktop and Gaia Cloud.
 *
 * The desktop sends plain user turns and renders plain replies. Identity,
 * memory, intent and reasoning all happen server-side: this file declares
 * the envelope, nothing more. When the cloud-side endpoint grows streaming,
 * only the transport beneath this seam changes.
 */
/**
 * @param {Array} messages
 * @param {string} [conversationId] the thread's own local id — carried
 *   through so the server can save/append the transcript under it
 *   (conversationStore.js). Chat history, never Hindsight: the raw log a
 *   person reopens, not a reflective memory. Omit it for a turn that
 *   shouldn't be saved (there currently isn't one, but the contract
 *   doesn't require it).
 */
function buildTurnBody(messages, conversationId) {
  const body = {
    // Only role/content cross the seam, plus the one field the server needs
    // to keep a readable chat log: the turn's own time (`createdAt`). Absent
    // on messages that predate timestamps, in which case it's simply left
    // off the envelope rather than sent as null.
    messages: messages.map(({ role, content, createdAt }) => {
      const message = { role, content };
      if (createdAt) message.createdAt = createdAt;
      return message;
    }),
  };
  if (conversationId) body.conversationId = conversationId;
  // Attachments belong to whichever user turn just triggered this request —
  // never re-sent for older turns already in history, and never carrying
  // the file bytes themselves (those already live in the library from
  // upload; only their ids cross this seam).
  const last = messages[messages.length - 1];
  if (last && last.role === 'user' && Array.isArray(last.attachmentIds) && last.attachmentIds.length > 0) {
    body.attachmentIds = last.attachmentIds;
  }
  return body;
}

export function buildTurnRequest(messages, conversationId) {
  return { method: 'post', path: 'conversation/turn', body: buildTurnBody(messages, conversationId) };
}

/**
 * The streaming path's body — same shape as buildTurnRequest's, minus the
 * ServerRequest envelope (server_stream_turn posts straight to
 * `conversation/turn`, there's no method/path to carry). Note:
 * attachmentIds is included for shape-consistency but currently has no
 * effect server-side — performStreamingTurn doesn't resolve attachments
 * into the prompt the way the non-streaming path does (gaia-api/src/
 * server.js); a pre-existing gap shared with Web, not introduced here.
 */
export function buildStreamTurnBody(messages, conversationId, { desktop = false, desktopSkills = [], desktopTools = [], desktopRoots = [], desktopPlaces = {}, desktopIndex = false } = {}) {
  const body = buildTurnBody(messages, conversationId);
  // Declares that this client can carry out actions on this computer, and which ones. Left off
  // entirely otherwise: the server then never offers the tool.
  if (desktop) {
    body.desktop = true;
    // The skills this machine can really carry out (the app opens pages on its own; file work needs
    // Desktop Commander). The server narrows its tool to this list, so Gaia is never offered a skill
    // that would fail here. Absent means "all of them", which is what older builds send.
    if (Array.isArray(desktopSkills) && desktopSkills.length > 0) body.desktopSkills = desktopSkills;
    // The tools the person's own MCP servers offer, as this machine sees them right now. The server
    // turns each into its own tool and owns the names and the confirmation policy.
    if (Array.isArray(desktopTools) && desktopTools.length > 0) body.desktopTools = desktopTools;
    // Where she may look, so she can find things herself instead of asking for paths.
    if (Array.isArray(desktopRoots) && desktopRoots.length > 0) body.desktopRoots = desktopRoots;
    // Where the person's Desktop, Documents and Downloads really are, so she starts in the right place.
    if (desktopPlaces && Object.keys(desktopPlaces).length > 0) body.desktopPlaces = desktopPlaces;
    // The computer's search index (Everything) is installed and running: she may search by name
    // across drives, folders included.
    if (desktopIndex === true) body.desktopIndex = true;
  }
  return body;
}

export function parseReply(response) {
  const reply = response?.body?.reply;
  if (typeof reply === 'string' && reply.length > 0) {
    return reply;
  }
  throw new Error('Gaia Server returned no reply');
}

// --- chat history (history/HistorySection.jsx) -----------------------------
// Plain JSON, reached through the same generic server_request seam as a
// turn — unlike the library, nothing here is a file upload.

export function buildHistoryListRequest() {
  return { method: 'get', path: 'conversations' };
}

export function buildHistoryGetRequest(id) {
  return { method: 'get', path: `conversations/${id}` };
}

export function buildHistoryDeleteRequest(id) {
  return { method: 'delete', path: `conversations/${id}` };
}

export function parseHistoryList(response) {
  const conversations = response?.body?.conversations;
  return Array.isArray(conversations) ? conversations : [];
}

export function parseHistoryConversation(response) {
  const messages = response?.body?.messages;
  if (!Array.isArray(messages)) {
    throw new Error('Gaia Server returned no conversation');
  }
  return { meta: response.body.meta || {}, messages };
}

// --- cognition review (cognition/UnderstandingRail.jsx) ---------------------
// The human Absolute Override. Derived statements Logos is still weighing live
// server-side; the person lists them and moves one forward or lets it go.
// Plain JSON over the same generic server_request seam — never a file.

/** The pending/testing statements awaiting review. */
export function buildCognitionListRequest() {
  return { method: 'get', path: 'cognition/hypotheses' };
}

export function buildCognitionTestRequest(id) {
  return { method: 'post', path: `cognition/hypotheses/${id}/test` };
}

export function buildCognitionRejectRequest(id, reason) {
  const request = { method: 'post', path: `cognition/hypotheses/${id}/reject` };
  if (reason) request.body = { reason };
  return request;
}

/**
 * The human reopen — the only way out of the rejected quarantine. `rejected`
 * is terminal for every automatic path; the reason is required.
 */
export function buildCognitionReopenRequest(id, reason) {
  return { method: 'post', path: `cognition/hypotheses/${id}/reopen`, body: { reason } };
}

/**
 * An open question is not confirmed or rejected — it is ANSWERED, with the
 * human's own words (or the option the server offered). Answering changes no
 * status and mirrors nothing; it only records the answer, and the question then
 * leaves the review list. `question_shape` on the record names the control.
 */
export function buildCognitionAnswerRequest(id, answer) {
  return { method: 'post', path: `cognition/hypotheses/${id}/answer`, body: { answer } };
}

/**
 * `confirm` is the only path to `confirmed`. `supersedes` names the older,
 * contradicting statements this confirmation replaces (the server marks them
 * rejected as `consolidatie`); `rationale` is the human-readable "why now".
 */
export function buildCognitionConfirmRequest(id, { supersedes, rationale, statement } = {}) {
  const request = { method: 'post', path: `cognition/hypotheses/${id}/confirm` };
  const body = {};
  if (Array.isArray(supersedes) && supersedes.length > 0) body.supersedes = supersedes;
  if (rationale) body.rationale = rationale;
  // `statement` is the human's own nuanced re-wording ("Nuanceren"); the
  // server writes it together with the confirmation as one audited act.
  if (statement) body.statement = statement;
  if (Object.keys(body).length > 0) request.body = body;
  return request;
}

export function parseCognitionList(response) {
  const hypotheses = response?.body?.hypotheses;
  return Array.isArray(hypotheses) ? hypotheses : [];
}

// --- taking a memory back (conversation/MessageView.jsx) --------------------
// The person points at one specific thing Gaia said and says it is not true.
// `quote` is that sentence — the text they selected in her reply — and it is
// what the server matches against what is actually in memory; `correction` is
// what is true instead, when they choose to say. The answer is never an error:
// `status` is 'retracted', 'ambiguous' (with `candidates` to pick from) or
// 'not_found', and `message` is the wording to show as it is.

export function buildMemoryRetractRequest(quote, correction) {
  const request = { method: 'post', path: 'memory/retract', body: { quote } };
  if (correction) request.body.correction = correction;
  return request;
}

export function parseMemoryRetraction(response) {
  const body = response?.body;
  if (!body || typeof body.status !== 'string') {
    throw new Error('Gaia Server returned no retraction');
  }
  return body;
}

// --- Kairos episodes (logos/EpisodeTimeline.jsx) ----------------------------
// Episodes Logos has recognised: a time block it read as one coherent activity.
// Each carries its own interpretation plus the raw captures it was drawn from,
// so the UI can always step back from interpretation to observation. Plain JSON
// over the same generic server_request seam — the card separates the two; this
// seam only carries them.
//
// Server side is the Kairos pipeline (gaia-api): GET /kairos/episodes returns
// { data, pagination } of derived episodes, each `epistemic_status:
// 'interpretation'` with `sources` pointing back to the raw observations. The
// card wants a different shape (title/interpretation/context/observations), so
// adaptKairosEpisode is the one translation point — the card is never made to
// know the server's field names.

/** The episodes Kairos has synthesised, newest first. */
export function buildEpisodeListRequest(query = {}) {
  const params = new URLSearchParams();
  if (query.page) params.set('page', String(query.page));
  if (query.limit) params.set('limit', String(query.limit));
  if (query.since) params.set('since', query.since);
  const suffix = params.toString() ? `?${params}` : '';
  return { method: 'get', path: `kairos/episodes${suffix}` };
}

/**
 * The raw observations behind one episode — the audit path from interpretation
 * down to evidence. Reads Kairos's own proxy (GET /kairos/episodes/:id/evidence),
 * never Foundation directly.
 */
export function buildEpisodeEvidenceRequest(id) {
  return { method: 'get', path: `kairos/episodes/${encodeURIComponent(id)}/evidence` };
}

/**
 * Maps one Kairos episode (server shape) to the shape EpisodeCard renders.
 * Only fields we actually have are populated: no confidence score, no session —
 * an honest absence beats a fabricated number. The evidence is left empty here
 * and loaded on demand by the card, so the list stays one cheap call.
 *
 * `title` is the synthesizer's own one-line statement of what happened. Older
 * episodes (or a model that omitted it) carry '' — then the app name is the
 * only honest heading we have, so it falls back to primary_app.
 */
export function adaptKairosEpisode(episode) {
  if (!episode || typeof episode !== 'object') return null;
  const apps = Array.isArray(episode.involved_apps) ? episode.involved_apps : [];
  const primary = episode.primary_app || apps[0] || '';
  const title = typeof episode.title === 'string' ? episode.title.trim() : '';
  return {
    id: episode.id,
    startTime: episode.start_time,
    endTime: episode.end_time,
    title: title || primary || null,
    interpretation: episode.summary || '',
    epistemicStatus: episode.epistemic_status || 'interpretation',
    context: apps.map((application) => ({ application, type: 'application' })),
    sources: Array.isArray(episode.sources) ? episode.sources : [],
    observations: [],
  };
}

/**
 * Normalizes the episodes envelope. Defensive on shape because this crosses a
 * seam outside this repo: a server that predates the endpoint degrades to the
 * empty state rather than crashing. Accepts both the Kairos `{ data: [...] }`
 * envelope and a bare array.
 */
export function parseEpisodeList(response) {
  const body = response?.body;
  const raw = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(raw)) return [];
  return raw.map(adaptKairosEpisode).filter(Boolean);
}

/**
 * Normalizes the evidence envelope: `{ episode, observations }` where each
 * observation is Foundation's raw ingest object (`{ object, episodes }`).
 * Maps to the fields EpisodeCard's evidence rows read.
 */
export function parseEpisodeEvidence(response) {
  const observations = response?.body?.observations;
  if (!Array.isArray(observations)) return [];
  return observations.map((entry) => {
    const object = entry?.object || {};
    const tags = Array.isArray(object.tags) ? object.tags : [];
    return {
      id: object.id || entry?.id || '',
      timestamp: object.occurred_at || object.ingested_at || null,
      application: tags[0] || null,
      windowTitle: object.title || null,
      ocrText: object.content || '',
      uia: null,
      screenshot: null,
    };
  });
}

// --- research jobs (work Gaia put out at Hermes) ----------------------------
// A research turn is answered immediately and the findings arrive later: the
// server writes them into the conversation, so nothing about the result crosses
// this seam. What does cross it is the queue — that something is running, that
// a run is waiting on a decision, and that a finished job has not been seen yet
// — plus the two things a person can do: answer, and acknowledge.
//
// The queue is a plain ask (GET research/jobs) rather than a subscription,
// because a run can outlive the window, a reconnect, or the app itself; only a
// durable ask survives that. Server-side: researchRoutes.js.

/**
 * The three lists, kept apart on purpose: work in progress, a QUESTION waiting
 * for a person, and work that ended unseen. A client must not be able to
 * silence a question by acknowledging a result.
 */
export function buildResearchJobsRequest() {
  return { method: 'get', path: 'research/jobs' };
}

export function parseResearchJobs(response) {
  const list = (value) => (Array.isArray(value) ? value : []);
  return {
    running: list(response?.body?.running),
    awaiting: list(response?.body?.awaiting),
    finished: list(response?.body?.finished),
  };
}

/** Marks one finished job as seen, so it is announced exactly once. */
export function buildResearchAckRequest(id) {
  return { method: 'post', path: `research/jobs/${encodeURIComponent(id)}/ack` };
}

/**
 * The person's decision on a run that parked. `choice` must be one of the job's
 * own `approval.choices` — the server refuses anything else, and Gaia decides
 * nothing here: this forwards a human decision, the only moment a run is
 * granted permission.
 */
export function buildResearchApprovalRequest(id, choice) {
  return { method: 'post', path: `research/jobs/${encodeURIComponent(id)}/approval`, body: { choice } };
}

/**
 * The question in a job, when there is one, narrowed to what the card needs.
 * Absent for every job that is not waiting on a person.
 */
export function parseResearchApproval(job) {
  const approval = job?.approval;
  if (!approval || typeof approval.command !== 'string' || approval.command.length === 0) return null;
  return {
    command: approval.command,
    description: typeof approval.description === 'string' ? approval.description : '',
    choices: Array.isArray(approval.choices) && approval.choices.length > 0
      ? approval.choices.filter((choice) => typeof choice === 'string')
      : ['once', 'deny'],
  };
}

/**
 * The research job a turn just started, when there is one. The turn's own reply
 * never carries the findings — only the fact that something is running.
 */
export function parseTurnResearch(response) {
  const research = response?.body?.research;
  return research && typeof research === 'object' ? research : null;
}
