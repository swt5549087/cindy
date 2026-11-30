import { afterEach, describe, expect, it, vi } from 'vitest';
import { INTERRUPTED_BACKGROUND_WORK_IDS, type AgentEvent } from '@cindy/maker-core';
import { createTaskDispatchReceipts, deferTaskDispatchWhileBackgroundRuns, readTaskDispatchParent, stripTaskDispatchOrigin, taskDispatchInput, type TaskDispatchInput } from '../taskDispatchReceipt.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createBackgroundActivityWake, ownsBackgroundWakeReservation } from '../backgroundActivityWake.js';
import { createTaskDispatchWatchdog } from '../taskDispatchWatchdog.js';

// Unit regression: drive the host receipt service with the first input's persisted
// origin and a terminal callback. Existing handoff tests stop at queue acceptance,
// so they missed even a two-session dispatch with one accepted input and one done.
function setup(parent = 'parent') {
  const origin = { kind: 'session', taskDispatch: true, senderSessionId: parent, displayText: 'Work', dispatchedChildSessionId: 'child' } as const;
  const first = JSON.stringify({ origin });
  const input = taskDispatchInput({ clientId: 'request', origin });
  const deliver = vi.fn(async () => {});
  const warn = vi.fn();
  const readTask = vi.fn(async (sessionId: string, _input: TaskDispatchInput, assistantId?: string) => ({
    parentSessionId: readTaskDispatchParent(first, sessionId),
    childAddress: parent.includes('::') ? `mac-mini::${sessionId}` : sessionId,
    title: 'Child task',
    assistantText: assistantId === 'reply' ? 'Finished the work' : undefined,
  }));
  const service = createTaskDispatchReceipts({ captureAccess: () => ({ readTask, deliver }), warn });
  return { input, service, deliver, readTask, warn, origin };
}

describe('task dispatch status receipt', () => {
  // Unit: a single tracked job outlives the input, then fails or loses its
  // process. The foreground-only receipt did not wake the original parent again.
  it.each([
    [{ source: 'claude-code', type: 'agent_task_update', data: { taskId: 'job', status: 'failed' } }, 'failed'],
    [{ source: 'claude-code', type: 'status', data: {}, [INTERRUPTED_BACKGROUND_WORK_IDS]: ['job'] }, 'interrupted'],
    [{ source: 'antigravity', type: 'antigravity_tool_activity', data: { kind: 'command_exited', toolUseId: 'job', status: 'failed' } }, 'failed'],
    [{ source: 'antigravity', type: 'antigravity_tool_activity', data: { kind: 'process_exited' } }, 'interrupted'],
    [{ source: 'antigravity', type: 'tool_result_full', data: { toolUseId: 'job', isError: false } }, 'finished'],
  ] as const)('routes %j to the original dispatch parent as %s', async (event, status) => {
    const { input, service, deliver, readTask } = setup();
    let observe!: (event: AgentEvent) => void;
    const off = vi.fn();
    const offStatus = vi.fn();
    const finish = deferTaskDispatchWhileBackgroundRuns({
      agentKind: event.source,
      onEvent: listener => { observe = listener; return off; },
      onStatusChange: () => offStatus,
    }, { ids: ['job'] }, service.capture('child', input)!);
    const result = finish({ status: 'finished', assistantId: 'reply' });
    // A subsequent input must not replace the original worker-to-parent binding.
    service.capture('child', { ...input!, clientId: 'later-dispatch' });
    observe({ source: event.source, type: 'tool_result_full', data: { toolUseId: 'unrelated', isError: true } });
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();
    observe(event);
    await result;
    expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      parentSessionId: 'parent',
      message: expect.stringContaining(`status: ${status}\nsummary:`),
    }));
    expect(readTask).toHaveBeenCalledWith('child', input, undefined);
    expect(off).toHaveBeenCalledOnce();
    expect(offStatus).toHaveBeenCalledOnce();
  });

  // Unit: an ACP timer need not emit a terminal. Its waiting receipt must
  // leave the same dispatch eligible for one later terminal with a distinct ID.
  it('delivers a timer waiting receipt once before its interruption', async () => {
    const { input, service, deliver } = setup();
    const finish = service.capture('child', input)!;
    await Promise.all([finish({ status: 'waiting' }), finish({ status: 'waiting' })]);
    await finish({ status: 'interrupted' });
    const receipts = deliver.mock.calls as unknown as [{ clientId: string; message: string }][];
    expect(receipts.map(([receipt]) => receipt.message.split('\n').at(-1))).toEqual([
      'status: waiting', 'status: interrupted',
    ]);
    expect(new Set(receipts.map(([receipt]) => receipt.clientId)).size).toBe(2);
  });

  it.each(['parent', 'windows::parent'])('reports the exact turn to its persisted parent %s once', async parent => {
    const { input, service, deliver } = setup(parent);
    const finish = service.capture('child', input)!;
    await finish({ status: 'finished', assistantId: 'reply' });
    await finish({ status: 'failed', text: 'late tail' });
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      childSessionId: 'child', parentSessionId: parent, title: 'Child task', clientId: expect.stringMatching(/^task-status:/),
      message: expect.stringContaining(`session_id: ${parent.includes('::') ? 'mac-mini::child' : 'child'}\ntitle: "Child task"\nstatus: finished\nsummary: "Finished the work"`),
      dispatchClientId: 'request', isTerminal: true,
    });
  });

  it.each(['failed', 'blocked', 'interrupted'] as const)('reports a %s turn without reading the previous answer', async status => {
    const { input, service, deliver } = setup();
    await service.capture('child', input)!({ status, text: 'Could not proceed' });
    expect(deliver.mock.calls).toEqual([[expect.objectContaining({
      message: expect.stringContaining(`status: ${status}\nsummary: "Could not proceed"`),
    })]]);
  });

  it.each([true, false])('waits for an in-flight explicit reply and deduplicates only on acceptance (%s)', async accepted => {
    const { input, service, deliver } = setup();
    let settle!: (result: { ok: boolean }) => void;
    const sent = service.trackSend('child', input, 'parent', () => new Promise<{ ok: boolean }>(resolve => { settle = resolve; }));
    const finished = service.capture('child', input)!({ status: 'finished' });
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();
    settle({ ok: accepted });
    await Promise.all([finished, sent]);
    expect(deliver).toHaveBeenCalledTimes(accepted ? 0 : 1);
    const next = { ...input!, clientId: 'later-dispatch' };
    await service.capture('child', next)!({ status: 'finished' });
    expect(deliver).toHaveBeenCalledTimes(accepted ? 1 : 2);
  });

  it('leaves manual, unbound, forked and reverse receipt turns quiet', async () => {
    const { origin, service, deliver } = setup();
    const reverse: AgentInputQueuedMessage['origin'] = { kind: 'session', taskDispatch: true, senderSessionId: 'child', displayText: 'Receipt' };
    expect(service.capture('child', taskDispatchInput({ clientId: 'manual' }))).toBeUndefined();
    expect(service.capture('child', taskDispatchInput({
      clientId: 'manual-retry', retrySourceClientId: 'request', origin,
    }))).toBeUndefined();
    expect(service.capture('child', taskDispatchInput({ clientId: 'renderer', origin: stripTaskDispatchOrigin(origin) }))).toBeUndefined();
    expect(service.capture('parent', taskDispatchInput({ clientId: 'automatic', origin: { ...reverse, automaticTaskReceipt: true } }))).toBeUndefined();
    await service.capture('parent', taskDispatchInput({ clientId: 'remote-automatic', origin: reverse }))?.({ status: 'finished' });
    await service.capture('fork', taskDispatchInput({ clientId: 'forked', origin }))?.({ status: 'finished' });
    await service.capture('child', taskDispatchInput({ clientId: 'stranger', origin: { ...origin, senderSessionId: 'other' } }))?.({ status: 'finished' });
    expect(deliver).not.toHaveBeenCalled();
    expect(readTaskDispatchParent(JSON.stringify({ origin: reverse }), 'parent')).toBeUndefined();
  });
});

// Unit, engineering-conventions §3.2. The receipt tests end at delivery and
// miss a dispatched task that stays silent, or a child whose work clears
// after its turn. Drive the host controllers using one pair and fake time.
describe('task dispatch watchdog', () => {
  const tenMinutes = 600_000;
  const dispatch = { parentId: 'parent', childId: 'child', clientId: 'request' };
  afterEach(() => vi.useRealTimers());

  it('defers while the child is running and sends one structured reminder when it waits', async () => {
    vi.useFakeTimers();
    let phase = 'running';
    const notifyParent = vi.fn();
    const watchdog = createTaskDispatchWatchdog(vi.fn());
    watchdog.start(dispatch, {
      read: async () => ({ phase, lastReply: 'The build log is available.' }),
      remind: async (message, current) => { if (current()) notifyParent(message); },
    });
    await vi.advanceTimersByTimeAsync(tenMinutes);
    expect(notifyParent).not.toHaveBeenCalled();
    phase = 'waiting';
    await vi.advanceTimersByTimeAsync(tenMinutes * 3);
    expect(notifyParent).toHaveBeenCalledExactlyOnceWith([
      'Task dispatch watchdog', 'sessionId: "child"', 'phase: "waiting"', 'idle_minutes: 20',
      'summary: "The build log is available."',
    ].join('\n'));
  });

  it.each(['send', 'receipt', 'stopped', 'archived'] as const)('stays quiet after %s', async reason => {
    vi.useFakeTimers();
    const remind = vi.fn();
    const watchdog = createTaskDispatchWatchdog(vi.fn());
    watchdog.start(dispatch, {
      read: async () => reason === 'archived' ? undefined : { phase: 'finished' },
      remind,
    });
    if (reason === 'send') await watchdog.trackReply('child', 'parent', async () => ({ ok: true }));
    if (reason === 'receipt') watchdog.settle(dispatch);
    if (reason === 'stopped') watchdog.cancelSession('parent');
    await vi.advanceTimersByTimeAsync(tenMinutes);
    expect(remind).not.toHaveBeenCalled();
  });

  it('keeps the newer timer when the previous dispatch reports late', async () => {
    vi.useFakeTimers();
    const watchdog = createTaskDispatchWatchdog(vi.fn());
    const remind = vi.fn();
    const access = { read: async () => ({ phase: 'idle' }), remind };
    watchdog.start(dispatch, access);
    let accept!: (result: { ok: boolean }) => void;
    const reply = watchdog.trackReply('child', 'parent', () => new Promise<{ ok: boolean }>(resolve => { accept = resolve; }));
    await Promise.resolve();
    watchdog.start({ ...dispatch, clientId: 'new-request' }, access);
    watchdog.settle(dispatch);
    accept({ ok: true });
    await reply;
    await vi.advanceTimersByTimeAsync(tenMinutes);
    expect(remind).toHaveBeenCalledTimes(1);
  });
});

describe('background activity wake', () => {
  afterEach(() => vi.useRealTimers());

  it('admits its own next-generation reservation while fencing a competing user turn', () => {
    expect(ownsBackgroundWakeReservation(3, 4, 'wake', 'wake')).toBe(true);
    expect(ownsBackgroundWakeReservation(3, 4, 'wake', 'user')).toBe(false);
    expect(ownsBackgroundWakeReservation(3, 5, 'wake', 'wake')).toBe(false);
  });

  it.each(['event', 'probe'] as const)('wakes once after detected activity clears via %s', async source => {
    vi.useFakeTimers();
    let active = true;
    const wake = vi.fn();
    const controller = createBackgroundActivityWake(vi.fn());
    controller.completed('child', { isCurrent: () => true, hasActivity: () => source === 'event' && active,
      ...(source === 'probe' ? { probeActivity: async () => active } : {}),
      wake: async current => { if (current()) wake(); },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wake).not.toHaveBeenCalled();
    active = false;
    if (source === 'event') controller.activityChanged('child');
    await vi.advanceTimersByTimeAsync(5_000);
    active = true;
    controller.activityChanged('child');
    active = false;
    controller.activityChanged('child');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it.each(['new turn', 'stopped', 'explicit reply', 'terminal reply', 'no activity'] as const)('does not wake after %s', async reason => {
    vi.useFakeTimers();
    const wake = vi.fn();
    let active = reason !== 'no activity';
    let current = true;
    const controller = createBackgroundActivityWake(vi.fn());
    controller.completed('child', {
      parentId: 'parent', isCurrent: () => current, hasActivity: () => active, wake,
      hasReplied: async () => reason === 'terminal reply',
    });
    active = false;
    controller.activityChanged('child');
    if (reason === 'new turn') current = false;
    if (reason === 'stopped') controller.cancel('child');
    if (reason === 'explicit reply') await controller.trackReply('child', 'parent', async () => ({ ok: true }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wake).not.toHaveBeenCalled();
  });
});
