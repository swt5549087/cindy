import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as appSessionState from '../../appSessionState';
import { buildAntigravityAgent, getAntigravityAccounts } from '../antigravity-host';
import { createMakerLogger } from '../logger-adapter';
import { createAntigravityUsageReader, parseAntigravityQuota } from '../antigravity-usage';
import { antigravityProvider, setAntigravityState } from '../antigravity-state';
import { ANTIGRAVITY_ACCOUNT_BUSY, summarizeAntigravityQuota } from '../../../shared/antigravityAccounts';
import { supportsAntigravityRuntime } from '../antigravity-runtime';

afterEach(() => setAntigravityState(null));
describe('native Google subscription metadata', () => {
  it('preserves model-specific tiers and fixed effort instead of flattening everything to unsupported', () => {
    setAntigravityState({ connected: true, tier: { id: 'g1-pro-tier', name: 'Google AI Pro' }, models: [
      { id: 'gemini-4-hydrogen', name: 'Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', effortDisplayNames: { xhigh: 'Extra' } },
      { id: 'gemini-pro-orchestrator-g1-pro', name: 'Orchestrator', efforts: [], defaultEffort: null },
    ] });
    const provider = antigravityProvider()!;
    expect(provider.models.antigravity?.[0]).toMatchObject({ efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', effortDisplayNames: { xhigh: 'Extra' }, supportsFastMode: false, supportsImageInput: false });
    expect(provider.models.antigravity?.[1]).toMatchObject({ efforts: [], defaultEffort: null });
    expect(provider.access?.kind).toBe('subscription'); expect(provider.routing.antigravity?.transport).toBe('acp');

    setAntigravityState({ connected: true, tier: { id: 'g1-pro-tier', name: 'Google AI Pro' }, supportsImageInput: true, models: [
      { id: 'gemini-4-hydrogen', name: 'Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    ] });
    expect(antigravityProvider()?.models.antigravity?.[0]).toMatchObject({ supportsImageInput: true });
  });
  it('does not publish another owner or an unconfigured engine into the existing catalog', () => {
    expect(antigravityProvider()).toBeNull();
    setAntigravityState({ connected: true, isCurrent: () => false, models: [] });
    expect(antigravityProvider()).toBeNull();
  });
  it('keeps Claude and GPT-OSS on the Google OAuth provider with native effort metadata', () => {
    setAntigravityState({ connected: true, tier: { id: 'g1-pro-tier', name: 'Google AI Pro' }, models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [], defaultEffort: null },
    ] });
    const provider = antigravityProvider()!;
    expect(provider).toMatchObject({ id: 'google-antigravity-subscription', agents: ['antigravity'], auth: { method: 'oauth' }, access: { kind: 'subscription' } });
    expect(provider.models.antigravity?.map(model => [model.id, model.efforts, model.defaultEffort])).toEqual([
      ['claude-opus-5-5', ['low', 'medium', 'high'], 'medium'], ['claude-sonnet-5-5', ['low', 'medium', 'high'], 'medium'], ['gpt-oss-120b-medium', [], null],
    ]);
  });
});

// Unit: Google omits zero and sometimes labels a bucket by text. The catalog
// tests above cannot catch a spent subscription being displayed as available.
describe('Google quota projection', () => {
  // Unit regression for the Windows tray showing a dash after an idle CLI.
  // Existing valid-token coverage never exercised two refreshes on an expired profile.
  it.each([-1, 60_000])('renews a token with %i ms remaining once for concurrent readers', async (remainingMs) => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), 'cindy-test-google-renewal-'));
    const tokenPath = join(directory, 'antigravity-oauth-token');
    const writeToken = (remaining: number) => writeFileSync(tokenPath, JSON.stringify({
      token: { access_token: 'fixture-access', expiry: new Date(Date.now() + remaining).toISOString() },
    }), { mode: 0o600 });
    try {
      writeToken(remainingMs);
      const renew = vi.fn(async () => { writeToken(600_000); });
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ cloudaicompanionProject: 'test-project' }))
        .mockResolvedValueOnce(Response.json({ groups: [{ displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.75 }] }] }));
      const read = createAntigravityUsageReader(fetcher, { renew });
      const signal = new AbortController().signal;
      const latest = await Promise.all([read(tokenPath, 1, signal, () => {}), read(tokenPath, 1, signal, () => {})]);
      expect(latest).toMatchObject([
        [{ secondary: { usedPercent: 25 } }],
        [{ secondary: { usedPercent: 25 } }],
      ]);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('preserves model-group windows and treats an omitted spent fraction as zero remaining', () => {
    const timestamp = '2026-11-18T10:00:00Z';
    const result = parseAntigravityQuota({ groups: [
      { displayName: 'Gemini Models', buckets: [
        { displayName: '5-hour limit', remainingFraction: 0.75, resetTime: timestamp },
        { window: 'weekly', resetTime: timestamp },
      ] },
      { displayName: 'Claude and GPT models', buckets: [
        { window: 'weekly', remainingFraction: 0, disabled: true },
        { window: 'weekly', remainingFraction: 0.2, resetTime: timestamp },
      ] },
    ] }, 42);
    expect(result).toMatchObject([
      { limitName: 'Gemini Models', updatedAt: 42,
        primary: { usedPercent: 25, windowMinutes: 300, resetsAt: Date.parse(timestamp) / 1000 },
        secondary: { usedPercent: 100, windowMinutes: 10_080 } },
      { limitName: 'Claude and GPT models', primary: null, secondary: { usedPercent: 80 } },
    ]);
  });

  // Unit: a missing project was observed with an otherwise current token.
  // Exercise the actual reader to prevent an unauthorized follow-up or false zero.
  it('queries quota for the project returned by Google and stops when Google returns no project', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-test-google-quota-'));
    const tokenPath = join(directory, 'antigravity-oauth-token');
    try {
      writeFileSync(tokenPath, JSON.stringify({
        token: { access_token: 'invalid-test-token', expiry: new Date(Date.now() + 600_000).toISOString() },
      }), { mode: 0o600 });
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ cloudaicompanionProject: 'test-project' }))
        .mockResolvedValueOnce(Response.json({ groups: [{
          displayName: 'Gemini Models', buckets: [{ window: 'session', remainingFraction: 0.75 }],
        }] }))
        .mockResolvedValueOnce(Response.json({ allowedTiers: [] }));
      const signal = new AbortController().signal;
      const read = createAntigravityUsageReader(fetcher);
      const scope = () => undefined;
      const [first, second] = await Promise.all([read(tokenPath, 1, signal, scope), read(tokenPath, 1, signal, scope)]);
      expect(first).toMatchObject([{ limitName: 'Gemini Models', primary: { usedPercent: 25, windowMinutes: 300 } }]);
      expect(second).toEqual(first);
      expect(fetcher).toHaveBeenNthCalledWith(2,
        'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
        expect.objectContaining({ body: JSON.stringify({ project: 'test-project' }) }),
        expect.any(Function));
      await expect(read(tokenPath, 2, signal, scope)).resolves.toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Unit: the reader must keep Gemini usage visible when Google supplies only
  // other groups or an empty summary. Existing coverage always gets Gemini from
  // the summary, so it cannot catch a missing fallback or a mixed-family result.
  it.each([false, true])('reads Gemini model buckets when the summary has a Claude group: %s', async (hasClaude) => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-test-google-model-quota-'));
    const tokenPath = join(directory, 'antigravity-oauth-token');
    const now = Date.now();
    const shortReset = new Date(now + 3_600_000).toISOString();
    const longReset = new Date(now + 2 * 86_400_000).toISOString();
    try {
      writeFileSync(tokenPath, JSON.stringify({
        token: { access_token: 'fixture-access', expiry: new Date(now + 600_000).toISOString() },
      }), { mode: 0o600 });
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ cloudaicompanionProject: 'test-project' }))
        .mockResolvedValueOnce(Response.json({ groups: hasClaude ? [{
          displayName: 'Claude and GPT models',
          buckets: [{ window: 'session', remainingFraction: 0.5, resetTime: shortReset }],
        }] : [] }))
        .mockResolvedValueOnce(Response.json({ buckets: [
          { modelId: 'gemini-pro', remainingFraction: 0.75, resetTime: shortReset },
          { modelId: 'gemini-flash', remainingFraction: 0.5, resetTime: shortReset },
          { modelId: 'gemini-pro', remainingFraction: 0.25, resetTime: longReset },
          { modelId: 'claude-sonnet', remainingFraction: 0, resetTime: shortReset },
          { modelId: 'gpt-oss', remainingFraction: 0, resetTime: longReset },
          { modelId: 'gemini-expired', remainingFraction: 0, resetTime: new Date(now - 1000).toISOString() },
        ] }));
      const report = vi.fn();
      const read = createAntigravityUsageReader(fetcher, { report });
      const result = await read(tokenPath, 1, new AbortController().signal, () => {});
      expect(result).toHaveLength(hasClaude ? 2 : 1);
      expect(result.at(-1)).toMatchObject({ limitName: 'Gemini Models',
        primary: { usedPercent: 50, windowMinutes: 300, resetsAt: Math.floor(Date.parse(shortReset) / 1000) },
        secondary: { usedPercent: 75, windowMinutes: 10_080, resetsAt: Math.floor(Date.parse(longReset) / 1000) },
      });
      if (hasClaude) expect(result[0]).toMatchObject({ limitName: 'Claude and GPT models', primary: { usedPercent: 50 } });
      expect(fetcher).toHaveBeenNthCalledWith(3,
        'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota',
        expect.objectContaining({ body: JSON.stringify({ project: 'test-project' }), method: 'POST',
          headers: expect.objectContaining({ Authorization: 'Bearer fixture-access' }),
          redirect: 'error', signal: expect.any(AbortSignal) }),
        expect.any(Function));
      expect(report).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Unit, createAntigravityUsageReader: alternating single-window model replies
  // used to drop a live Gemini allowance. The single-response case above cannot
  // catch this, expiry of an omitted window, or reuse across account identities.
  it('retains the other Gemini window until it resets or the account changes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-test-google-quota-windows-'));
    const tokenPath = join(directory, 'antigravity-oauth-token');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const hour = 60 * 60_000;
    const writeToken = (email: string) => writeFileSync(tokenPath, JSON.stringify({
      id_token_email: email,
      token: { access_token: 'fixture-access', expiry: new Date(start + 20 * hour).toISOString() },
    }), { mode: 0o600 });
    const bucket = (remainingFraction: number, reset: number) => ({
      modelId: 'gemini-pro', remainingFraction, resetTime: new Date(start + reset).toISOString(),
    });
    let reply = bucket(0.75, 9 * hour);
    const fetcher = vi.fn<typeof fetch>(async url => Response.json(
      String(url).endsWith(':loadCodeAssist') ? { cloudaicompanionProject: 'project' }
        : String(url).endsWith(':retrieveUserQuotaSummary') ? { groups: [] } : { buckets: [reply] },
    ));
    const read = createAntigravityUsageReader(fetcher);
    const readProfile = () => read(tokenPath, 1, new AbortController().signal, () => {});
    try {
      writeToken('first@example.test');
      expect(await readProfile()).toMatchObject([{ primary: null, secondary: { usedPercent: 25 } }]);
      clock.mockReturnValue(start + 4 * 60_000);
      reply = bucket(0.5, hour);
      expect(await readProfile()).toMatchObject([{ primary: { usedPercent: 50 }, secondary: { usedPercent: 25 } }]);
      clock.mockReturnValue(start + 5 * hour);
      reply = bucket(0.25, 9 * hour);
      expect(await readProfile()).toMatchObject([{ primary: null, secondary: { usedPercent: 75 } }]);
      writeToken('second@example.test');
      reply = bucket(0.5, 6 * hour);
      expect(await readProfile()).toMatchObject([{ primary: { usedPercent: 50 }, secondary: null }]);
    } finally {
      clock.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Unit: a failed model request must preserve the usable summary. Existing
  // error coverage only fails the summary itself, where no fresh data exists.
  it('preserves the Claude summary and reports only the status when model quota fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-test-google-partial-quota-'));
    const tokenPath = join(directory, 'antigravity-oauth-token');
    try {
      writeFileSync(tokenPath, JSON.stringify({
        token: { access_token: 'fixture-access', expiry: new Date(Date.now() + 600_000).toISOString() },
      }), { mode: 0o600 });
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ cloudaicompanionProject: 'test-project' }))
        .mockResolvedValueOnce(Response.json({ groups: [{
          displayName: 'Claude and GPT models', buckets: [{ window: 'weekly', remainingFraction: 0.75 }],
        }] }))
        .mockResolvedValueOnce(new Response('sensitive-response', { status: 503 }));
      const report = vi.fn();
      const read = createAntigravityUsageReader(fetcher, { report });
      const signal = new AbortController().signal;
      const result = await read(tokenPath, 1, signal, () => {});
      expect(result).toMatchObject([{ limitName: 'Claude and GPT models', secondary: { usedPercent: 25 } }]);
      expect(summarizeAntigravityQuota(result, Date.now())).toEqual({ primary: null, secondary: null });
      expect(await read(tokenPath, 1, signal, () => {})).toEqual(result);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(report.mock.calls).toEqual([[{ reason: 'http', stage: 'read-model-quota', status: 503 }]]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Unit: the tray lost last-good values on a single failed request. A 429, malformed
  // response or thrown transport error must not erase a still-live window or leak detail.
  it('keeps only still-live history and retries with scrubbed diagnostics', async () => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), 'cindy-test-google-fallback-'));
    const tokenPath = join(directory, 'antigravity-oauth-token');
    const now = Date.now();
    try {
      writeFileSync(tokenPath, JSON.stringify({
        token: { access_token: 'secret-access', expiry: new Date(now + 3_600_000).toISOString() },
      }), { mode: 0o600 });
      const project = () => Response.json({ cloudaicompanionProject: 'secret-project' });
      const quota = () => Response.json({ groups: [{ displayName: 'Gemini Models', buckets: [
        { window: 'session', remainingFraction: 0.5, resetTime: new Date(now + 182_000).toISOString() },
      ] }, { displayName: 'Claude Models', buckets: [
        { window: 'weekly', remainingFraction: 0.75, resetTime: new Date(now + 3_600_000).toISOString() },
      ] }] });
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(project()).mockResolvedValueOnce(quota())
        .mockRejectedValueOnce(new Error('proxy contains secret-proxy'))
        .mockResolvedValueOnce(project()).mockResolvedValueOnce(new Response('secret-response', { status: 429, headers: { 'retry-after': '20' } }))
        .mockResolvedValueOnce(project()).mockResolvedValueOnce(Response.json({ secret: 'secret-response' }))
        .mockResolvedValueOnce(Response.json({ buckets: [] }))
        .mockResolvedValueOnce(project()).mockResolvedValueOnce(quota());
      const report = vi.fn();
      const read = createAntigravityUsageReader(fetcher, { report });
      const signal = new AbortController().signal;
      const refresh = (scope = 1) => read(tokenPath, scope, signal, () => {});
      expect((await refresh())[0]).toMatchObject({ primary: { usedPercent: 50 }, updatedAt: now });
      vi.setSystemTime(now + 183_000);
      const retained = [
        { limitName: 'Gemini Models', primary: null, secondary: null, updatedAt: now },
        { limitName: 'Claude Models', secondary: { usedPercent: 25 }, updatedAt: now },
      ];
      const stale = await refresh();
      expect(stale).toMatchObject(retained);
      expect(summarizeAntigravityQuota(stale, Date.now())).toEqual({ primary: null, secondary: null });
      expect(await refresh()).toMatchObject(retained);
      expect(fetcher).toHaveBeenCalledTimes(3);
      vi.setSystemTime(now + 198_000);
      expect(await refresh()).toMatchObject(retained);
      vi.setSystemTime(now + 213_000);
      expect(await refresh()).toMatchObject(retained);
      expect(fetcher).toHaveBeenCalledTimes(5);
      vi.setSystemTime(now + 218_000);
      expect(await refresh()).toMatchObject(retained);
      vi.setSystemTime(now + 233_000);
      expect((await refresh())[1]).toMatchObject({ secondary: { usedPercent: 25 }, updatedAt: now + 233_000 });
      expect(report.mock.calls).toEqual([
        [{ reason: 'network-or-proxy', stage: 'load-project' }],
        [{ reason: 'http', stage: 'read-quota', status: 429 }],
        [{ reason: 'missing-fields', stage: 'read-model-quota' }],
      ]);
      fetcher.mockRejectedValueOnce(new Error('offline'));
      expect(await refresh(2)).toEqual([]);
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Unit: repeated refreshes while the CLI cannot renew must not launch more
  // processes before the cooldown, and a failed CLI error may contain secrets.
  it('backs off unsuccessful renewal independently from the short quota retry', async () => {
    vi.useFakeTimers();
    const directory = mkdtempSync(join(tmpdir(), 'cindy-test-google-backoff-'));
    const tokenPath = join(directory, 'antigravity-oauth-token');
    const now = Date.now();
    try {
      writeFileSync(tokenPath, JSON.stringify({
        token: { access_token: 'secret-access', expiry: new Date(now - 1).toISOString() },
      }), { mode: 0o600 });
      const renew = vi.fn().mockRejectedValueOnce(new Error('secret-cli-error')).mockResolvedValueOnce(undefined);
      const fetcher = vi.fn<typeof fetch>();
      const report = vi.fn();
      const read = createAntigravityUsageReader(fetcher, { renew, report });
      const signal = new AbortController().signal;
      const refresh = () => read(tokenPath, 1, signal, () => {});
      expect(await refresh()).toEqual([]);
      vi.setSystemTime(now + 15_000);
      expect(await refresh()).toEqual([]);
      expect(renew).toHaveBeenCalledTimes(1);
      vi.setSystemTime(now + 30_000);
      expect(await refresh()).toEqual([]);
      expect(renew).toHaveBeenCalledTimes(2);
      expect(fetcher).not.toHaveBeenCalled();
      expect(report.mock.calls).toEqual([
        [{ reason: 'token-expiring' }], [{ reason: 'renewal-failed' }],
        [{ reason: 'token-expiring' }], [{ reason: 'token-not-renewed' }],
      ]);
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

// Unit regression from the installed arm64 app: an unconfigured connection
// must still register its agent and publish a disconnected Settings entry.
// The older snapshot-only test never invoked the real BaseAgent constructor.
it.runIf(supportsAntigravityRuntime())('offers Google setup before a runtime has been configured', async () => {
  const owner = vi.spyOn(appSessionState, 'getActiveAppSession')
    .mockReturnValue({ mode: 'local', dataOwnerId: 'test-owner', generation: 1 });
  try {
    const agent = buildAntigravityAgent(join(tmpdir(), 'cindy-unconfigured-antigravity-test'), createMakerLogger('test'));
    expect(agent?.kind).toBe('antigravity');
    expect(antigravityProvider()).toMatchObject({ id: 'google-antigravity-subscription', models: { antigravity: [] } });
    expect(getAntigravityAccounts()?.read()).toMatchObject({ configured: false, connected: false, accounts: [] });
    await expect(agent?.getAuthState()).resolves.toMatchObject({ authenticated: false });
  } finally { owner.mockRestore(); }
});

// Unit: legacy and independent profiles share a catalog but have different
// storage ownership. Use real temporary directories, without a native CLI.
it.runIf(supportsAntigravityRuntime())('retires idle tasks before active removal and only deletes the selected profile', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cindy-google-profiles-'));
  const owner = vi.spyOn(appSessionState, 'getActiveAppSession')
    .mockReturnValue({ mode: 'local', dataOwnerId: 'test-owner', generation: 1 });
  const root = join(directory, 'google-subscription', createHash('sha256').update('test-owner').digest('hex').slice(0, 24));
  const active = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const spare = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const activeDirectory = join(root, 'profiles', active);
  const spareDirectory = join(root, 'profiles', spare);
  const legacyDirectory = join(root, '.gemini');
  const configPath = join(root, 'connection.json');
  const readConfig = () => JSON.parse(readFileSync(configPath, 'utf8'));
  try {
    mkdirSync(activeDirectory, { recursive: true });
    mkdirSync(legacyDirectory);
    symlinkSync(legacyDirectory, spareDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(configPath, JSON.stringify({
      enabled: true, binaryPath: join(directory, 'fake-official-agy'),
      profiles: ['default', active, spare], activeProfile: active, disconnectedProfiles: [spare],
      profileIdentities: { [active]: 'fixture-digest' },
    }));
    const retire = vi.fn(async () => {}).mockRejectedValueOnce(new Error(ANTIGRAVITY_ACCOUNT_BUSY));
    buildAntigravityAgent(directory, createMakerLogger('test'), undefined, retire);
    const accounts = getAntigravityAccounts()!;
    await expect(accounts.remove(spare)).rejects.toThrow('ANTIGRAVITY_PROFILE_PATH_INVALID');
    expect(retire).not.toHaveBeenCalled();
    expect(existsSync(legacyDirectory)).toBe(true);
    await expect(accounts.remove(active)).rejects.toThrow(ANTIGRAVITY_ACCOUNT_BUSY);
    expect(existsSync(activeDirectory)).toBe(true);
    expect(readConfig().activeProfile).toBe(active);
    await expect(accounts.remove(active)).resolves.toMatchObject({ activeId: 'default' });
    expect(existsSync(activeDirectory)).toBe(false);
    expect(readConfig().profileIdentities).toEqual({});
    expect(existsSync(spareDirectory)).toBe(true);
    rmSync(spareDirectory); // Remove the test's own link so the empty profile can be removed.
    await expect(accounts.remove(spare)).resolves.toMatchObject({ activeId: 'default' });
    await expect(accounts.remove('default')).resolves.toMatchObject({ activeId: null, connected: false, accounts: [] });
    await expect(accounts.usage()).resolves.toMatchObject({ activeId: null, usage: [] });
    expect(existsSync(legacyDirectory)).toBe(true);
  } finally {
    owner.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

// Unit: clicking Add again after cancelling uses the selected blank profile.
it.runIf(supportsAntigravityRuntime())('reuses a tokenless sign-in draft without replacing an existing credential file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cindy-google-draft-'));
  const owner = vi.spyOn(appSessionState, 'getActiveAppSession')
    .mockReturnValue({ mode: 'local', dataOwnerId: 'test-owner', generation: 1 });
  const root = join(directory, 'google-subscription', createHash('sha256').update('test-owner').digest('hex').slice(0, 24));
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'connection.json'), JSON.stringify({ enabled: true, binaryPath: join(directory, 'fake-official-agy') }));
    buildAntigravityAgent(directory, createMakerLogger('test'));
    const accounts = getAntigravityAccounts()!;
    const first = await accounts.add();
    expect(first.accounts).toHaveLength(2);
    await expect(accounts.add()).resolves.toMatchObject({ activeId: first.activeId, accounts: first.accounts });
    const storage = join(root, 'profiles', first.activeId!, '.gemini', 'antigravity-cli');
    mkdirSync(storage, { recursive: true });
    writeFileSync(join(storage, 'antigravity-oauth-token'), '{}', { mode: 0o600 });
    const fresh = await accounts.add();
    expect(fresh.accounts).toHaveLength(3);
    expect(fresh.activeId).not.toBe(first.activeId);
    expect(readFileSync(join(storage, 'antigravity-oauth-token'), 'utf8')).toBe('{}');
  } finally {
    owner.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});
