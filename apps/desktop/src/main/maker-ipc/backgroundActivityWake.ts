const CLEAR_GRACE_MS = 1_000;
const PROBE_INTERVAL_MS = 5_000;
const PROBE_DISCOVERY_MS = 30_000;
export const BACKGROUND_ACTIVITY_WAKE_PREFIX = 'background-activity-wake:';

/** Session.send reserves the next generation before rechecking the queue guard. */
export function ownsBackgroundWakeReservation(
  completedGeneration: number, currentGeneration: number, wakeId: string | undefined, activeInputId: string | null,
): boolean {
  return !!wakeId && currentGeneration === completedGeneration + 1 && activeInputId === wakeId;
}

interface BackgroundWakeAccess {
  parentId?: string;
  isCurrent(): boolean;
  hasActivity(): boolean;
  probeActivity?(): Promise<boolean>;
  mayStartLate?: boolean;
  hasReplied?(): Promise<boolean>;
  wake(isCurrent: () => boolean): Promise<void>;
}

export function createBackgroundActivityWake(warn: (sessionId: string) => void) {
  interface Cycle {
    access: BackgroundWakeAccess;
    startedAt: number;
    detected: boolean;
    used: boolean;
    replied: boolean;
    replies: Set<Promise<void>>;
    timer?: ReturnType<typeof setTimeout>;
    checking: boolean;
  }
  const cycles = new Map<string, Cycle>();
  const forget = (id: string) => {
    clearTimeout(cycles.get(id)?.timer);
    cycles.delete(id);
  };
  function schedule(id: string, cycle: Cycle, delay: number) {
    clearTimeout(cycle.timer);
    cycle.timer = setTimeout(() => { void check(id, cycle); }, delay);
    cycle.timer.unref?.();
  }
  async function check(id: string, cycle: Cycle) {
    cycle.timer = undefined;
    const { access } = cycle;
    const current = () => cycles.get(id) === cycle && access.isCurrent();
    if (!current() || cycle.used) return;
    cycle.checking = true;
    try {
      const probing = access.probeActivity;
      const probed = probing ? await probing() : false;
      if (!current()) return;
      if (probed || access.hasActivity()) {
        cycle.detected = true;
        if (probing) schedule(id, cycle, PROBE_INTERVAL_MS);
        return;
      }
      if (!cycle.detected) {
        if (probing && access.mayStartLate && Date.now() - cycle.startedAt < PROBE_DISCOVERY_MS)
          schedule(id, cycle, PROBE_INTERVAL_MS);
        return;
      }
      // A native turn or an explicit reply can win while the activity read awaits.
      await Promise.all(cycle.replies);
      if (await access.hasReplied?.()) cycle.replied = true;
      if (!current()) return;
      if (access.hasActivity()) {
        if (probing) schedule(id, cycle, PROBE_INTERVAL_MS);
        return;
      }
      if (cycle.replies.size) {
        schedule(id, cycle, CLEAR_GRACE_MS);
        return;
      }
      cycle.used = true;
      if (!cycle.replied) {
        await access.wake(() => current() && !cycle.replied && !cycle.replies.size && !access.hasActivity());
      }
    } catch {
      if (current()) warn(id);
    } finally {
      cycle.checking = false;
    }
  }
  return {
    completed(id: string, access: BackgroundWakeAccess) {
      forget(id);
      const cycle = { access, startedAt: Date.now(), detected: access.hasActivity(), used: false,
        replied: false, replies: new Set<Promise<void>>(), checking: false };
      cycles.set(id, cycle);
      if (access.probeActivity || cycle.detected) schedule(id, cycle, CLEAR_GRACE_MS);
    },
    activityChanged(id: string) {
      const cycle = cycles.get(id);
      if (!cycle || cycle.used || !cycle.access.isCurrent()) return;
      if (cycle.access.hasActivity()) cycle.detected = true;
      if (!cycle.checking && cycle.detected) schedule(id, cycle, CLEAR_GRACE_MS);
    },
    trackReply<T extends { ok: boolean }>(childId: string, parentId: string, send: () => Promise<T>): Promise<T> {
      const cycle = cycles.get(childId);
      if (!cycle || cycle.access.parentId !== parentId) return send();
      const result = Promise.resolve().then(send);
      const accepted = result.then(reply => {
        cycle.replied ||= reply.ok || ('errorCode' in reply && reply.errorCode === 'DELIVERY_UNKNOWN');
      }, () => {});
      cycle.replies.add(accepted);
      void accepted.then(() => cycle.replies.delete(accepted));
      return result;
    },
    cancel: forget,
  };
}
