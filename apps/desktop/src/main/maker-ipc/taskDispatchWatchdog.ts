import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { truncateSummary } from '../mcp-integrations/taskPhase.js';

const WATCHDOG_MS = 10 * 60_000;

export interface WatchedDispatch {
  parentId: string;
  childId: string;
  clientId: string;
}

interface ChildSnapshot {
  childAddress?: string;
  phase: string;
  lastActivityAt?: number | null;
  lastReply?: string;
}

interface WatchdogAccess {
  read(): Promise<ChildSnapshot | undefined>;
  remind(message: string, isCurrent: () => boolean): Promise<void>;
}

export function createTaskDispatchWatchdog(warn: (childId: string) => void) {
  interface Watch extends WatchedDispatch {
    access: WatchdogAccess;
    timer?: ReturnType<typeof setTimeout>;
    startedAt: number;
    replies: Set<Promise<void>>;
  }
  const watches = new Map<string, Watch>();
  const key = (parentId: string, childId: string) => JSON.stringify([parentId, childId]);
  const current = (watch: Watch) => watches.get(key(watch.parentId, watch.childId)) === watch;
  const clear = (watch: Watch) => {
    if (current(watch)) watches.delete(key(watch.parentId, watch.childId));
    clearTimeout(watch.timer);
  };
  const arm = (watch: Watch) => {
    watch.timer = setTimeout(() => { void expire(watch); }, WATCHDOG_MS);
    watch.timer.unref?.();
  };
  async function expire(watch: Watch) {
    if (!current(watch)) return;
    try {
      const child = await watch.access.read();
      if (!current(watch)) return;
      if (child?.phase === 'running' || watch.replies.size > 0) {
        arm(watch);
        return;
      }
      if (child) {
        const idle = Math.max(0, Math.floor((Date.now() - Math.max(watch.startedAt, child.lastActivityAt ?? 0)) / 60_000));
        const summary = truncateSummary(redactSensitiveText(child.lastReply?.slice(-4096) ?? ''));
        await watch.access.remind([
          'Task dispatch watchdog',
          `sessionId: ${JSON.stringify(child.childAddress ?? watch.childId)}`,
          `phase: ${JSON.stringify(child.phase)}`,
          `idle_minutes: ${idle}`,
          `summary: ${JSON.stringify(summary)}`,
        ].join('\n'), () => current(watch) && watch.replies.size === 0);
      }
    } catch {
      if (current(watch) && watch.replies.size > 0) {
        arm(watch);
        return;
      }
      if (current(watch)) warn(watch.childId);
    }
    clear(watch);
  }

  return {
    start(dispatch: WatchedDispatch, access: WatchdogAccess) {
      const id = key(dispatch.parentId, dispatch.childId);
      const existing = watches.get(id);
      if (existing?.clientId === dispatch.clientId) return;
      if (existing) clear(existing);
      const watch = { ...dispatch, access, startedAt: Date.now(), replies: new Set<Promise<void>>() };
      watches.set(id, watch);
      arm(watch);
    },
    settle(dispatch: WatchedDispatch) {
      const watch = watches.get(key(dispatch.parentId, dispatch.childId));
      if (watch?.clientId === dispatch.clientId) clear(watch);
    },
    trackReply<T extends { ok: boolean }>(childId: string, parentId: string, send: () => Promise<T>): Promise<T> {
      const watch = watches.get(key(parentId, childId));
      if (!watch) return send();
      const result = Promise.resolve().then(send);
      const settled = result.then(reply => {
        if (reply.ok || ('errorCode' in reply && reply.errorCode === 'DELIVERY_UNKNOWN')) clear(watch);
      }, () => {});
      watch.replies.add(settled);
      void settled.then(() => watch.replies.delete(settled));
      return result;
    },
    cancelSession(sessionId: string) {
      for (const watch of watches.values()) {
        if (watch.parentId === sessionId || watch.childId === sessionId) clear(watch);
      }
    },
  };
}
