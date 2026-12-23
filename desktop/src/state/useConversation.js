/**
 * Conversation state — turns over the Gaia Cloud seam, in-memory threads.
 *
 * This hook owns no cognition: it sends user text through serverApi and
 * appends whatever reply the server returns. SOUL, memory, intent and
 * reasoning never run here. The one thing added on top of that reply —
 * speaking it via playSpeech (synthesis and playback in Rust), gated by lib/language.js's
 * shouldSpeak over the voice GET /speech/info describes (Dutch only when
 * the voice pronounces it — Xiaomi's TTS model only manages
 * Chinese/English) — is presentation, not cognition: it runs strictly
 * after a reply already exists, never changes what was said, and its own
 * failure can never affect the turn (see runTurn).
 */
import { useCallback, useRef, useState } from 'react';
import { buildStreamTurnBody } from './contract';
import { phraseTurnError } from './phrases';
import { getSpeechInfo } from '../server/api';
import { playSpeech, speaksReplies, stopSpeech } from '../lib/speech';
import { detectLanguage, shouldSpeak } from '../lib/language';

let counter = 1;
const localId = () => `${Date.now()}-${counter++}`;

export function useConversation(server, desktop) {
  const [threads, setThreads] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [busy, setBusy] = useState(false);
  // True once the assistant's reply has started arriving — distinct from
  // `busy` (which also covers the pre-first-token wait) so Conversation.jsx
  // can swap the thinking indicator for the live-updating message at the
  // right moment, not a beat too early or too late.
  const [streaming, setStreaming] = useState(false);
  // Plan progress (Gaia Server's responseEngine sends each step of a
  // multi-step plan as a `step` frame): which step is running right now.
  // Presentation state only — it never enters the transcript, it clears the
  // moment content starts arriving (the live message is the more specific
  // thing to show by then), and `finally` clears it so a failed turn can
  // never leave a stale "Step 2 of 3" hanging over the thread.
  const [progress, setProgress] = useState(null);
  // The turn in flight, if any. A turn that was cancelled (the user interrupted) may finish after a new
  // one has started; only the current turn is allowed to touch the busy/streaming state.
  const currentTurn = useRef(null);

  const active = threads.find((t) => t.id === activeId) || null;

  const newThread = useCallback(() => {
    const thread = { id: localId(), title: null, messages: [] };
    setThreads((prev) => [thread, ...prev]);
    setActiveId(thread.id);
  }, []);

  const openThread = useCallback((id) => {
    setActiveId(id);
  }, []);

  /**
   * Gaia speaks first: a new conversation that opens with her line. It is ordinary history, so
   * the reply goes to Gaia Cloud together with what she asked. Never takes over a conversation
   * that is already on screen.
   */
  const openWith = useCallback((content) => {
    const id = localId();
    const message = { id: localId(), role: 'assistant', content, createdAt: new Date().toISOString() };
    setThreads((prev) => [{ id, title: null, messages: [message] }, ...prev]);
    setActiveId((current) => current ?? id);
  }, []);

  /**
   * Loads a conversation the History panel fetched from Gaia Cloud
   * (historyApi.get) into the active thread list, keyed by the same id
   * the server already knows it by — so continuing the conversation from
   * here appends to the same saved transcript rather than starting a new
   * one. Replaces the thread if it's already open (e.g. re-opening after
   * it fell out of the in-session list).
   */
  const hydrateThread = useCallback((id, messages, title) => {
    const firstUser = messages.find((m) => m.role === 'user');
    const thread = {
      id,
      // Gaia's own name for the conversation when the caller has it (the
      // History list row carries the title Gaia Server stores, so an
      // AI-named thread keeps its name when reopened). Falling back to the
      // opening line is the same honest last resort the server uses.
      title: title || (firstUser ? firstUser.content.slice(0, 48) : null),
      messages: messages.map((m) => ({ ...m, id: localId() })),
    };
    setThreads((prev) => {
      const exists = prev.some((t) => t.id === id);
      return exists ? prev.map((t) => (t.id === id ? thread : t)) : [thread, ...prev];
    });
    setActiveId(id);
  }, []);

  const deleteThread = useCallback((id) => {
    setThreads((prev) => {
      const next = prev.filter((t) => t.id !== id);
      setActiveId((current) => (current === id ? next[0]?.id ?? null : current));
      return next;
    });
  }, []);

  /**
   * Perform a turn for an already-built history, streaming the reply in as
   * it arrives. The assistant message is created empty on the first delta
   * (not before — until then the thinking indicator is still the honest
   * state) and grown in place from there.
   */
  const runTurn = useCallback(
    async (threadId, history) => {
      // A new turn supersedes whatever Gaia was still saying: cut the
      // previous reply off the moment a new one is asked for, rather than
      // letting her talk over the answer she is about to give. Playback is
      // presentation-only, so this never touches the turn itself.
      stopSpeech();
      const turn = { requestId: null, cancelled: false };
      currentTurn.current = turn;
      setBusy(true);
      const assistantId = localId();
      // Stamped the moment the reply first exists — the turn time is when the
      // answer was actually said, not whenever the next turn happens to
      // re-save the transcript. Held in a closure (not state) so the same
      // value rides every streaming delta.
      let assistantCreatedAt = null;
      // Tracked outside the state updaters below (which must stay pure —
      // React StrictMode double-invokes them in dev, so mutating a closure
      // variable from inside one would drop or duplicate the first delta).
      // "does the thread already have this message" is instead derived
      // fresh from `prev` each time, making both updaters idempotent.
      let receivedAny = false;
      // Gaia Server's calm failure wording, when it reported one on the
      // already-open stream (`error` frame). Kept only so the failure
      // below is reported for the reason it actually happened — the phrase
      // the user sees is still phrases.js's own calm wording.
      let serverFailure = null;

      // What Gaia kept in the shared memory while answering (`memory` frames). A light next to the reply
      // says so; the frame can arrive before the first word, so it is held here and attached to the reply
      // as soon as there is one (and again at the end).
      const kept = [];
      const attachKept = () => {
        if (kept.length === 0) return;
        setThreads((prev) =>
          prev.map((t) => {
            if (t.id !== threadId) return t;
            return { ...t, messages: t.messages.map((m) => (m.id === assistantId ? { ...m, kept: [...kept] } : m)) };
          })
        );
      };

      let fullReasoning = '';
      const appendToAssistant = (text) => {
        if (!text) return;
        receivedAny = true;
        if (!assistantCreatedAt) assistantCreatedAt = new Date().toISOString();
        setStreaming(true);
        setThreads((prev) =>
          prev.map((t) => {
            if (t.id !== threadId) return t;
            const exists = t.messages.some((m) => m.id === assistantId);
            if (!exists) {
              return { ...t, messages: [...t.messages, { id: assistantId, role: 'assistant', content: text, createdAt: assistantCreatedAt, ...(kept.length ? { kept: [...kept] } : {}) }] };
            }
            return {
              ...t,
              messages: t.messages.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + text } : m
              ),
            };
          })
        );
      };

      try {
        // threadId doubles as the server's conversationId — Gaia Cloud
        // saves/appends the transcript under it (conversationStore.js),
        // which is what lets History reopen this same thread later.
        // Desktop actions ride this same stream (`desktop` frames), so the turn only says it can
        // carry them out when the person allowed it. Which skills is a separate question: opening a
        // page needs nothing but the switch, file work needs Desktop Commander. A probe that fails
        // is simply "not that skill": the turn goes ahead with what does work.
        let desktopSkills = [];
        try {
          desktopSkills = desktop ? await desktop.availableSkills() : [];
        } catch (_) { /* unavailable */ }
        // The person's own MCP servers are the second source of desktop work: their tools are
        // announced per turn, because only this machine knows what they offer. A server that does
        // not answer simply offers nothing; the turn goes ahead with what does work.
        let desktopTools = [];
        try {
          desktopTools = desktop ? await desktop.availableTools() : [];
        } catch (_) { /* unavailable */ }
        const canDesktop = desktopSkills.length > 0 || desktopTools.length > 0;
        if (turn.cancelled) return;
        let desktopRoots = [];
        let desktopPlaces = {};
        let desktopIndex = false;
        try {
          // Folders and the search index only matter to the file skills.
          if (desktopSkills.some((skill) => skill !== 'open-url')) {
            desktopRoots = await desktop.allowedRoots();
            desktopPlaces = await desktop.knownPlaces();
            desktopIndex = await desktop.isIndexAvailable();
          }
        } catch (_) { /* she then just does not know the folders */ }
        const body = buildStreamTurnBody(history, threadId, { desktop: canDesktop, desktopSkills, desktopTools, desktopRoots, desktopPlaces, desktopIndex });
        const fullReply = await server.streamTurn(body, (delta) => {
          // Deltas already on their way when the turn was cancelled are dropped.
          if (turn.cancelled) return;
          // Plan progress rides its OWN frame and is never content: show
          // it while that step runs, drop it the instant the step ends
          // (the next step's `start` — or the reply itself — takes over).
          if (delta.step) {
            setProgress(delta.step.status === 'start' ? delta.step : null);
            return;
          }
          if (delta.desktop) {
            if (desktop) desktop.handleFrame(delta.desktop);
            return;
          }
          if (delta.memory) {
            kept.push(delta.memory);
            attachKept();
            return;
          }
          // Gaia's own name for this conversation, arriving once on the first
          // turn, after the reply (conversationTitle.js on Gaia Server). It
          // replaces the opening line the thread was showing meanwhile.
          if (delta.title?.text) {
            setThreads((prev) => prev.map((t) => (t.id === threadId ? { ...t, title: delta.title.text } : t)));
            return;
          }
          if (delta.error) serverFailure = delta.error;
          // Content has begun: the growing message now says more than any
          // "Step 2 of 3" line could.
          setProgress(null);
          if (delta.reasoningContent) fullReasoning += delta.reasoningContent;
          appendToAssistant(delta.content);
        }, turn);
        // Interrupted while the last bytes arrived: what is on screen stays, nothing is spoken.
        if (turn.cancelled) return;
        // A turn that streamed no content deltas at all (empty reply) must
        // surface as a failure rather than leaving a blank bubble — either
        // the server reported the failure on the stream itself (calm
        // `error` frame, once progress had already opened it) or the reply
        // never arrived at all.
        if (!receivedAny || !fullReply) {
          throw new Error(serverFailure || 'Gaia Server returned no reply');
        }
        attachKept();
        if (fullReasoning) {
          setThreads((prev) =>
            prev.map((t) => {
              if (t.id !== threadId) return t;
              return {
                ...t,
                messages: t.messages.map((m) =>
                  m.id === assistantId ? { ...m, reasoning: fullReasoning } : m
                ),
              };
            })
          );
        }
        // Gaia's voice — strictly a presentation step on the reply that
        // just arrived. Fire-and-forget: text is already the canonical,
        // already-displayed Gaia response; a TTS failure (not configured,
        // provider hiccup, playback denied) must never affect the turn
        // that already succeeded, so it's caught and swallowed here, same
        // posture as reflectOnTurn/history-save on the server side.
        //
        // Gated by what the configured voice pronounces (GET /speech/info,
        // read from the provider — never judged from the reply): a Dutch-
        // speaking voice (Mistral Voxtral) speaks any reply, while a
        // Chinese/English-only one (Xiaomi voicedesign) only gets English-
        // looking text — Dutch comes back badly mispronounced rather than
        // rejected, so that must be checked before ever calling
        // speechApi (see lib/language.js's own comment). An unreachable
        // or older server answers no info at all, and the gate falls back
        // to the legacy English-only behavior: staying quiet is the safe
        // failure mode.
        (async () => {
          try {
            // Switched off in Settings: no request of any kind, so no speech provider is called.
            if (!speaksReplies()) return;
            const info = await getSpeechInfo(server.request);
            if (!shouldSpeak(fullReply, info && info.languages)) return;
            // Synthesis and playback both happen in Rust (speech_play).
            await playSpeech(fullReply, detectLanguage(fullReply));
          } catch (error) {
            // Never affects the turn — text is already canonical and shown.
            // But don't hide it either: a silent swallow is exactly what once
            // concealed a CSP-blocked blob URL (see tauri.conf.json's csp).
            console.warn('[speech] playback failed:', error);
          }
        })();
      } catch (error) {
        // An interruption is not a failure: the text received so far stays, with no error bubble.
        if (turn.cancelled) return;
        const phrase = phraseTurnError(error);
        if (!assistantCreatedAt) assistantCreatedAt = new Date().toISOString();
        setThreads((prev) =>
          prev.map((t) => {
            if (t.id !== threadId) return t;
            const exists = t.messages.some((m) => m.id === assistantId);
            if (exists) {
              return {
                ...t,
                messages: t.messages.map((m) =>
                  m.id === assistantId ? { ...m, content: phrase, failed: true } : m
                ),
              };
            }
            return { ...t, messages: [...t.messages, { id: assistantId, role: 'assistant', content: phrase, failed: true, createdAt: assistantCreatedAt }] };
          })
        );
      } finally {
        if (currentTurn.current === turn) {
          currentTurn.current = null;
          setBusy(false);
          setStreaming(false);
          setProgress(null);
          // Whatever is still open when the turn ends is over: the server has expired it.
          if (desktop) desktop.abortAll();
        }
      }
    },
    [server, desktop]
  );

  /**
   * Stops the turn in flight (the user interrupted Gaia). The connection is closed through Rust so
   * Gaia Cloud can stop generating; the reply received so far stays in the thread. Returns whether a
   * turn was running.
   */
  const cancel = useCallback(() => {
    const turn = currentTurn.current;
    if (!turn || turn.cancelled) return false;
    turn.cancelled = true;
    currentTurn.current = null;
    if (turn.requestId && server.cancelTurn) {
      Promise.resolve(server.cancelTurn(turn.requestId)).catch(() => {});
    }
    setBusy(false);
    setStreaming(false);
    setProgress(null);
    // Interrupted: close prompts and let running actions go (the closed stream expires them server-side).
    if (desktop) desktop.abortAll();
    return true;
  }, [server, desktop]);

  const send = useCallback(
    (rawText, attachments = [], options = {}) => {
      const content = rawText.trim();
      if (!content || (busy && !options.interrupt)) return;
      // Spoken over a running turn: the new question replaces it.
      if (options.interrupt) cancel();

      const base = active || { id: localId(), title: null, messages: [] };
      const threadId = base.id;
      // `attachments` (full metadata) is kept for rendering the chip in
      // MessageView; `attachmentIds` is the only part buildTurnRequest
      // actually sends on — file bytes never pass through this hook, they
      // already reached the library at upload time.
      const userMessage = {
        id: localId(),
        role: 'user',
        content,
        createdAt: new Date().toISOString(),
        attachments,
        attachmentIds: attachments.map((a) => a.id),
      };
      const history = [...base.messages, userMessage];

      setThreads((prev) => {
        const exists = prev.some((t) => t.id === threadId);
        const thread = {
          id: threadId,
          title: base.title || content.slice(0, 48),
          messages: history,
        };
        return exists ? prev.map((t) => (t.id === threadId ? thread : t)) : [thread, ...prev];
      });
      setActiveId(threadId);
      return runTurn(threadId, history);
    },
    [active, busy, runTurn, cancel]
  );

  /**
   * Retry a message: drop it and everything after it, then resend the
   * history that came before it. Works for any assistant message — failed
   * or successful — so the person can ask for a different version of any
   * reply, not just a failed one.
   */
  const retry = useCallback(
    (messageId) => {
      const thread = threads.find((t) => t.id === activeId);
      if (!thread || busy) return { ok: false };
      const index = thread.messages.findIndex((m) => m.id === messageId);
      if (index === -1) return { ok: false };
      const history = thread.messages.slice(0, index);
      if (!history.some((m) => m.role === 'user')) return { ok: false };

      setThreads((prev) => prev.map((t) => (t.id === thread.id ? { ...t, messages: history } : t)));
      runTurn(thread.id, history);
      return { ok: true };
    },
    [threads, activeId, busy, runTurn]
  );

  /**
   * Retry the LAST assistant message in the active thread — the slash
   * command `/retry` path. Finds the last assistant message, drops it,
   * and resends the history before it.
   */
  const retryLast = useCallback(() => {
    const thread = threads.find((t) => t.id === activeId);
    if (!thread || busy) return { ok: false };
    // Find the last assistant message.
    let lastAssistantIndex = -1;
    for (let i = thread.messages.length - 1; i >= 0; i--) {
      if (thread.messages[i].role === 'assistant') {
        lastAssistantIndex = i;
        break;
      }
    }
    if (lastAssistantIndex === -1) return { ok: false };
    const history = thread.messages.slice(0, lastAssistantIndex);
    if (!history.some((m) => m.role === 'user')) return { ok: false };

    setThreads((prev) => prev.map((t) => (t.id === thread.id ? { ...t, messages: history } : t)));
    runTurn(thread.id, history);
    return { ok: true };
  }, [threads, activeId, busy, runTurn]);

  /**
   * Undo the last turn: remove the last user message and everything after
   * it (the assistant reply, any retries, etc.). The thread goes back to
   * the state before that user message was sent.
   */
  const undoLast = useCallback(() => {
    const thread = threads.find((t) => t.id === activeId);
    if (!thread || busy) return { ok: false };
    // Find the last user message.
    let lastUserIndex = -1;
    for (let i = thread.messages.length - 1; i >= 0; i--) {
      if (thread.messages[i].role === 'user') {
        lastUserIndex = i;
        break;
      }
    }
    if (lastUserIndex === -1) return { ok: false };

    const history = thread.messages.slice(0, lastUserIndex);
    setThreads((prev) => prev.map((t) => (t.id === thread.id ? { ...t, messages: history } : t)));
    return { ok: true };
  }, [threads, activeId, busy]);

  return {
    threads, active, activeId, busy, streaming, progress,
    newThread, openThread, openWith, deleteThread, hydrateThread,
    send, retry, retryLast, undoLast, cancel,
  };
}
