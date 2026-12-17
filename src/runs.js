import { randomUUID } from 'node:crypto';
import { startHarnessRun } from './adapters.js';
import { continuationPrompt, HARNESS_META } from './delegation.js';
import { callDoneMcpTool } from './done-bridge.js';
import { withAttachments } from './files.js';

export function createRunManager(store, broadcast, demo) {
  const active = new Map();

  function execute(session, prompt, { notifyParent = true, harnessPrompt, attachments, expandedPrompt, onFinish } = {}) {
    active.get(session.id)?.abort();
    const task = expandedPrompt ?? prompt;
    harnessPrompt ??= session.harness === 'agy' && session.externalConversationId ? task : continuationPrompt(session, task);
    harnessPrompt = withAttachments(harnessPrompt, attachments);
    const { userMsg, assistantMsg, parent } = store.beginRun(session, { content: prompt, attachments, expandedPrompt });
    const ids = { sessionId: session.id, messageId: assistantMsg.id };
    broadcast('session_updated', { session, userMsg, assistantMsg });
    if (parent && notifyParent) broadcast('session_updated', { session: parent });

    let finished = false;
    let thoughtStart;
    function closeThought() {
      if (thoughtStart === undefined) return;
      assistantMsg.thoughtDurationMs = (assistantMsg.thoughtDurationMs || 0) + Date.now() - thoughtStart;
      thoughtStart = undefined;
    }
    function reportTool(incoming) {
      const known = incoming.id != null
        ? assistantMsg.tools.find(t => t.id === String(incoming.id))
        : assistantMsg.tools.find(t => t.name === incoming.name && t.status === 'running' && incoming.status !== 'running');
      const startedAt = known?.startedAt ?? Date.now();
      const tool = {
        ...incoming, id: String(incoming.id ?? known?.id ?? randomUUID()), startedAt,
        durationMs: incoming.durationMs ?? (incoming.status !== 'running' && known ? Date.now() - startedAt : null),
      };
      if (known) Object.assign(known, tool);
      else assistantMsg.tools.push(tool);
      broadcast('tool_event', { ...ids, tool, thoughtDurationMs: assistantMsg.thoughtDurationMs });
    }
    async function finish(result) {
      if (finished) return;
      finished = true;
      active.delete(session.id);
      closeThought();
      assistantMsg.durationMs = Date.now() - assistantMsg.ts;
      assistantMsg.status = result.stopped ? 'stopped' : result.ok ? 'done' : 'error';
      if (!assistantMsg.content && result.text) assistantMsg.content = result.text;
      if (result.error) assistantMsg.content += (assistantMsg.content ? '\n\n' : '') + result.error;
      if (assistantMsg.mode === 'plan' && assistantMsg.status === 'done' && assistantMsg.content.trim()) {
        assistantMsg.approval = { status: 'pending', planMessageId: assistantMsg.id, targetMode: 'auto' };
      }
      for (const t of assistantMsg.tools) {
        if (t.status !== 'running') continue;
        t.status = assistantMsg.status;
        t.durationMs = Date.now() - t.startedAt;
      }
      const parent = store.updateDelegationResult(session, assistantMsg);
      // Save the final message, parent card and unread flags in the same atomic snapshot.
      store.updateSession(session.id, {
        status: result.ok || result.stopped ? 'idle' : 'error', unread: true,
        durationMs: assistantMsg.durationMs,
        ...(result.conversationId ? { externalConversationId: result.conversationId } : {}),
      });
      broadcast('session_done', { session, messageId: assistantMsg.id, ok: result.ok, error: result.error || '' });
      if (parent) broadcast('session_updated', { session: parent });

      onFinish?.({ ...result, text: assistantMsg.content });
      const doneTaskId = session.doneTaskId;
      if (result.ok && assistantMsg.mode !== 'plan' && doneTaskId && !['synced', 'syncing'].includes(session.doneSync)) {
        session.doneSync = 'syncing';
        const completion = await callDoneMcpTool('done_complete_task', {
          task_id: doneTaskId,
          agent_name: `AntigravityHost (${HARNESS_META[session.harness]?.short || session.harness})`,
          summary: assistantMsg.content.replace(/[#>*`\s]+/g, ' ').trim().slice(0, 60) || 'Completed',
          subnotes: [assistantMsg.content.slice(0, 420)],
        }, store.state.doneBridge);
        if (store.getSession(session.id)) {
          store.updateSession(session.id, { doneSync: completion.ok ? 'synced' : 'error', doneSyncError: completion.error || '' });
          broadcast('session_updated', { session });
        }
        broadcast('done_synced', { taskId: doneTaskId, sessionId: session.id, ok: completion.ok, error: completion.error });
      }
    }

    try {
      const run = startHarnessRun({
        harness: session.harness, prompt: harnessPrompt, session, forceDemo: demo || session.simulated,
        onMeta(meta) {
          if (!finished && meta.conversationId) store.updateSession(session.id, { externalConversationId: meta.conversationId });
        },
        onThought(text) {
          if (finished) return;
          thoughtStart ??= Date.now();
          assistantMsg.thoughts += text;
          broadcast('thought_delta', { ...ids, text });
        },
        onTool(tool) {
          if (finished) return;
          closeThought();
          reportTool(tool);
        },
        onDelta(text) {
          if (finished) return;
          closeThought();
          assistantMsg.content += text;
          broadcast('message_delta', { ...ids, text, thoughtDurationMs: assistantMsg.thoughtDurationMs });
        },
      });
      active.set(session.id, { abort() {
        run.abort();
        void finish({ ok: false, stopped: true, error: 'Run stopped.' });
      } });
      run.done.then(finish, err => finish({ ok: false, error: err.message }));
    } catch (err) {
      void finish({ ok: false, error: err.message });
    }
    return { userMsg, assistantMsg };
  }
  return { active, execute };
}
