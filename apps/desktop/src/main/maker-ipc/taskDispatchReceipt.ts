import { createHash } from 'node:crypto';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { truncateSummary } from '../mcp-integrations/taskPhase.js';
import { INTERRUPTED_BACKGROUND_WORK_IDS, type AgentEvent, type AntigravityToolActivity, type Session } from '@cindy/maker-core';

/** Bind the remote authorization to the status-only effect, rather than an ordinary send. */
export const TASK_STATUS_RECEIPT_OPERATION = 'task-status-receipt';

export function taskDispatchClientId(sessionId: string, remote = false): string {
  // Remote queue restoration treats the authorization as ephemeral.
  return `${remote ? 'remote-task-action:' : ''}task-dispatch:${sessionId}`;
}

export interface TaskDispatchInput {
  clientId: string;
  origin: Extract<NonNullable<AgentInputQueuedMessage['origin']>, { kind: 'session' }>;
}

export interface TaskDispatchOutcome {
  status: 'finished' | 'failed' | 'cancelled' | 'interrupted' | 'blocked' | 'waiting';
  text?: string;
  assistantId?: string;
}

export type FinishTaskDispatch = (outcome: TaskDispatchOutcome) => Promise<void>;

type BackgroundRuntime = Pick<Session, 'agentKind' | 'onEvent' | 'onStatusChange'>;

/** Keep the original dispatch binding after the input coordinator advances the queue. */
export function deferTaskDispatchWhileBackgroundRuns(
  runtime: BackgroundRuntime,
  work: { ids: readonly string[]; hasNativeSchedule?: boolean },
  finish: FinishTaskDispatch,
): FinishTaskDispatch {
  if (!work.ids.length) return finish;
  const pending = new Set(work.ids);
  let observedOutcome: TaskDispatchOutcome | undefined;
  let settle!: (outcome: TaskDispatchOutcome) => void;
  const settled = new Promise<TaskDispatchOutcome>(resolve => { settle = resolve; });
  const stop = () => { unsubscribeEvents(); unsubscribeStatus(); };
  const complete = (outcome: TaskDispatchOutcome) => {
    observedOutcome = outcome;
    stop();
    settle(outcome);
  };
  const interrupt = () => complete({
    status: 'interrupted',
    text: 'The task runtime exited or restarted before its background work completed.',
  });
  const record = (id: unknown, status: unknown) => {
    if (typeof id !== 'string' || (status !== 'completed' && status !== 'failed' && status !== 'stopped')) return;
    if (!pending.delete(id)) return;
    if (status === 'failed') {
      complete({ status: 'failed', text: 'Background work failed after the task replied. Check the child task for details.' });
    } else if (status === 'stopped') {
      complete({ status: 'cancelled', text: 'Background work was stopped after the task replied.' });
    } else if (pending.size === 0) {
      complete({ status: 'finished', text: 'The tracked background work completed after the task replied. Check the child task for the result.' });
    }
  };
  // Subscribe at the foreground terminal event, before persistence or queue drain
  // can yield to a fast exit. These listeners belong to this exact runtime.
  const unsubscribeEvents = runtime.onEvent((event: AgentEvent) => {
    if (event.hostProjection || event.source !== runtime.agentKind) return;
    if (event[INTERRUPTED_BACKGROUND_WORK_IDS]?.some(id => pending.has(id))) {
      interrupt();
      return;
    }
    if (event.type === 'agent_task_update' && runtime.agentKind === 'claude-code') {
      const update = event.data as { taskId?: unknown; status?: unknown } | undefined;
      record(update?.taskId, update?.status);
    } else if (event.type === 'antigravity_tool_activity') {
      const activity = event.data as AntigravityToolActivity;
      if (activity.kind === 'process_exited') interrupt();
      if (activity.kind === 'command_exited') record(activity.toolUseId, activity.status);
    } else if (event.type === 'tool_result_full' && runtime.agentKind === 'antigravity') {
      const result = event.data as { toolUseId?: unknown; isError?: boolean } | undefined;
      record(result?.toolUseId, result?.isError ? 'failed' : 'completed');
    }
  });
  const unsubscribeStatus = runtime.onStatusChange(status => {
    if (status === 'closed') interrupt();
  });
  return async outcome => {
    if (outcome.status === 'finished') {
      // Some native timers wake the CLI without emitting a matching ACP tool
      // terminal. Tell the parent that the foreground reply had pending work.
      if (work.hasNativeSchedule && !observedOutcome) {
        await finish({ status: 'waiting', text: 'The task replied while native background work was still pending.' });
      }
      await finish(await settled);
    } else {
      stop();
      settle(outcome);
      await finish(outcome);
    }
  };
}

export function taskDispatchInput(
  item: Pick<AgentInputQueuedMessage, 'clientId' | 'origin' | 'retrySourceClientId' | 'supersedesUserClientId' | 'autoResume'> | undefined,
): TaskDispatchInput | undefined {
  if (item?.origin?.kind !== 'session' || item.origin.taskDispatch !== true
    || !item.origin.senderSessionId || item.origin.automaticTaskReceipt) return;
  const retryOf = item.retrySourceClientId ?? item.supersedesUserClientId;
  if (retryOf && !item.autoResume) return;
  return { clientId: retryOf ?? item.clientId, origin: item.origin };
}

export function readTaskDispatchParent(agentMeta: string | null, sessionId: string): string | undefined {
  if (!agentMeta) return;
  try {
    const origin = JSON.parse(agentMeta)?.origin;
    if (origin?.kind === 'session' && origin.taskDispatch === true && origin.dispatchedChildSessionId === sessionId
      && typeof origin.senderSessionId === 'string' && origin.senderSessionId !== sessionId) return origin.senderSessionId;
  } catch { /* Legacy messages may have no parseable metadata. */ }
}

/** Renderer input may keep its display origin, but cannot mint a reply binding. */
export function stripTaskDispatchOrigin<T>(origin: T): T {
  if (!origin || typeof origin !== 'object' || !('kind' in origin) || origin.kind !== 'session') return origin;
  const sanitized = { ...origin } as T & Record<string, unknown>;
  delete sanitized.taskDispatch;
  delete sanitized.dispatchedChildSessionId;
  delete sanitized.automaticTaskReceipt;
  return sanitized;
}

interface ReceiptAccess {
  readTask(sessionId: string, input: TaskDispatchInput, assistantId?: string): Promise<{
    parentSessionId?: string;
    childAddress?: string;
    title?: string | null;
    assistantText?: string;
  } | undefined>;
  deliver(receipt: { childSessionId: string; parentSessionId: string; title?: string | null; clientId: string; message: string;
    dispatchClientId?: string; isTerminal?: boolean; admit?: () => boolean }): Promise<void>;
}

interface DispatchTurn {
  clientId: string;
  outbound: Set<Promise<void>>;
  sent: boolean;
  finished: boolean;
  waiting?: Promise<void>;
}

export function createTaskDispatchReceipts(deps: {
  captureAccess(): ReceiptAccess | undefined;
  warn(sessionId: string): void;
}) {
  const turns = new Map<string, DispatchTurn>();
  const getTurn = (sessionId: string, clientId: string): DispatchTurn => {
    const existing = turns.get(sessionId);
    if (existing?.clientId === clientId) return existing;
    const turn: DispatchTurn = { clientId, outbound: new Set(), sent: false, finished: false };
    turns.set(sessionId, turn);
    return turn;
  };
  return {
    replyCheck(sessionId: string, input: TaskDispatchInput): () => Promise<boolean> {
      const turn = getTurn(sessionId, input.clientId);
      return async () => {
        await Promise.all(turn.outbound);
        return turn.sent;
      };
    },
    trackSend<T extends { ok: boolean }>(
      sessionId: string, input: TaskDispatchInput | undefined, targetSessionId: string, send: () => Promise<T>,
    ): Promise<T> {
      if (!input || input.origin.senderSessionId !== targetSessionId) return send();
      const turn = getTurn(sessionId, input.clientId);
      // Register before entering the delivery code. A terminal may arrive while it is awaiting acceptance.
      const result = Promise.resolve().then(send);
      const accepted = result.then(result => {
        // An uncertain remote delivery may already have reached the parent.
        turn.sent ||= result.ok || ('errorCode' in result && result.errorCode === 'DELIVERY_UNKNOWN');
      }, () => {});
      turn.outbound.add(accepted);
      void accepted.then(() => turn.outbound.delete(accepted));
      return result;
    },
    capture(sessionId: string, input: TaskDispatchInput | undefined): FinishTaskDispatch | undefined {
      if (!input || input.origin.senderSessionId === sessionId) return;
      const access = deps.captureAccess();
      if (!access) return;
      const turn = getTurn(sessionId, input.clientId);
      const deliver = async (outcome: TaskDispatchOutcome) => {
        try {
          await Promise.all(turn.outbound);
          if (turn.sent) return;
          const task = await access.readTask(sessionId, input, outcome.assistantId);
          const parentSessionId = input.origin.senderSessionId;
          if (!task || task.parentSessionId !== parentSessionId) return;
          const title = truncateSummary(redactSensitiveText((task.title || 'Untitled task').slice(0, 1024)), 160);
          const text = outcome.status === 'finished'
            ? task.assistantText?.trim() || outcome.text?.trim() || ''
            : outcome.text?.trim() || task.assistantText?.trim() || '';
          const summary = truncateSummary(redactSensitiveText(text.slice(0, 4096)), 800);
          const identity = outcome.status === 'waiting'
            ? [sessionId, input.clientId, 'waiting'] : [sessionId, input.clientId];
          const clientId = 'task-status:' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
          const message = [
            'Automatic task status receipt',
            `session_id: ${task.childAddress ?? sessionId}`,
            `title: ${JSON.stringify(title)}`,
            `status: ${outcome.status}`,
            ...(summary ? [`summary: ${JSON.stringify(summary)}`] : []),
          ].join('\n');
          await access.deliver({ childSessionId: sessionId, parentSessionId, title, clientId, message,
            dispatchClientId: input.clientId, isTerminal: outcome.status === 'finished' || outcome.status === 'failed' });
        } catch {
          deps.warn(sessionId);
        }
      };
      return async outcome => {
        if (turn.finished) return;
        if (outcome.status === 'waiting') {
          await (turn.waiting ??= deliver(outcome));
        } else {
          turn.finished = true;
          await turn.waiting;
          await deliver(outcome);
        }
      };
    },
    clear(sessionId: string) {
      turns.delete(sessionId);
    },
  };
}
