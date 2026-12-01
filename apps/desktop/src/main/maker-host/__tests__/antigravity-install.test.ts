import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as agent from '@cindy/maker-core/agents/antigravity';
import * as transport from '@cindy/maker-core/agents/antigravity-transport';
import * as session from '../../appSessionState';
import * as download from '../antigravity-download';
import * as runtime from '../antigravity-runtime';
import { buildAntigravityAgent, getAntigravityAccounts } from '../antigravity-host';
import * as proxyBridge from '../cli-proxy-bridge';
import { createMakerLogger } from '../logger-adapter';
import { resolveDesktopOutboundProxy } from '../outbound-proxy-resolver';

// Unit: the account host used to retire the running CLI on installation.
// A newer manifest with a failed probe must preserve connection.json, and a
// compatible preview must only affect new sessions after explicit activation.
it.runIf(runtime.supportsAntigravityRuntime())(
  'prepares a verified upgrade without interrupting the working CLI',
  async () => {
    const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'agy-install-test-'));
    const ownerId = 'managed-install-test-owner';
    const storage = path.join(directory, 'google-subscription', createHash('sha256').update(ownerId).digest('hex').slice(0, 24));
    const configPath = path.join(storage, 'connection.json');
    const managed = path.join(storage, 'managed-runtimes', 'antigravity');
    const readConfig = async () => JSON.parse(await fs.readFile(configPath, 'utf8'));
    vi.spyOn(session, 'getActiveAppSession').mockReturnValue({ mode: 'local', dataOwnerId: ownerId, generation: 1 });
    const release = vi.spyOn(download, 'fetchAntigravityRelease').mockResolvedValue({ version: '1.5.9', url: 'test', sha512: 'a'.repeat(128) });
    const fetchBinary = vi.spyOn(download, 'downloadAntigravityRelease').mockImplementation(async (_fetcher, _release, _platform, stage) => {
      const file = path.join(stage, 'agy.exe');
      await fs.writeFile(file, 'mock runtime');
      return file;
    });
    vi.spyOn(runtime, 'assertVerifiedAntigravityBinary').mockImplementation(file => file);
    const signature = vi.spyOn(runtime, 'verifyAntigravityBinary').mockImplementation(async file => file);
    const spawn = vi.spyOn(transport, 'spawnAcp').mockImplementation(() => ({} as ReturnType<typeof transport.spawnAcp>));
    const probe = vi.spyOn(agent, 'probeAntigravityRuntime').mockResolvedValue(undefined);
    const bridgeUrl = 'http://127.0.0.1:17893';
    const bridge = vi.spyOn(proxyBridge, 'ensureCliProxyBridge').mockResolvedValue(bridgeUrl);
    const proxyKeys = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'];
    if (process.platform !== 'win32') proxyKeys.push('https_proxy', 'http_proxy', 'all_proxy');
    for (const key of proxyKeys) {
      vi.stubEnv(key, undefined);
    }
    const retire = vi.fn(async () => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const agy = buildAntigravityAgent(directory, createMakerLogger('agy-install-test'), undefined, retire)!;
      const accounts = getAntigravityAccounts()!;
      const initial = await accounts.install();
      const first = await readConfig();
      expect(initial).toMatchObject({ configured: true, connected: false, runtime: { version: '1.5.9' } });
      expect(signature.mock.invocationCallOrder[0]).toBeLessThan(probe.mock.invocationCallOrder[0]);

      // Unit: desktop launch with no shell proxy must supply the system proxy
      // bridge to both isolated runtime probes and login (old tests only checked compatibility).
      expect(bridge).toHaveBeenCalledWith(resolveDesktopOutboundProxy);
      expect(spawn.mock.calls[0]?.[3]).toMatchObject({ httpsProxy: bridgeUrl, isolatedHome: expect.any(String) });
      const stopAtSpawn = new Error('test stops before native OAuth');
      spawn.mockImplementationOnce(() => { throw stopAtSpawn; });
      await expect(agy.triggerLogin()).rejects.toThrow(stopAtSpawn);
      expect(spawn.mock.lastCall?.[3]).toMatchObject({ httpsProxy: bridgeUrl, profileStorage: true });

      const explicitKey = process.platform === 'win32' ? 'HTTPS_PROXY' : 'https_proxy';
      vi.stubEnv(explicitKey, 'http://explicit-proxy.example:8080');
      const bridgeCalls = bridge.mock.calls.length;
      spawn.mockImplementationOnce(() => { throw stopAtSpawn; });
      await expect(agy.triggerLogin()).rejects.toThrow(stopAtSpawn);
      expect(spawn.mock.lastCall?.[3]).toMatchObject({ httpsProxy: undefined });
      expect(bridge).toHaveBeenCalledTimes(bridgeCalls);
      vi.stubEnv(explicitKey, undefined);

      expect(await accounts.install()).toMatchObject({ activeId: initial.activeId });
      expect(fetchBinary).toHaveBeenCalledTimes(1);
      expect(retire).not.toHaveBeenCalled();

      await fs.writeFile(configPath, JSON.stringify({ ...first, disconnectedProfiles: [] }));
      const original = await readConfig();
      const tasks: Array<{ methods: string[]; close: ReturnType<typeof vi.fn> }> = [];
      spawn.mockImplementation((_binary, _args, _cwd, options) => {
        if (options?.isolatedHome) return {} as ReturnType<typeof transport.spawnAcp>;
        const task = { methods: [] as string[], close: vi.fn(async () => {}) };
        tasks.push(task);
        let listener: ((line: string) => void) | undefined;
        return {
          close: task.close,
          onLine: onLine => { listener = onLine; return () => { listener = undefined; }; },
          onClose: () => () => {},
          write(line) {
            const { id, method } = JSON.parse(line);
            task.methods.push(method);
            if (id === undefined) return;
            let result: object = {};
            if (method === 'initialize') result = { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' }, authMethods: [{ id: 'oauth-personal' }] };
            if (method === 'session/new') result = {
              sessionId: 'test-session',
              models: { currentModelId: 'gemini-test', availableModels: [{ modelId: 'gemini-test', name: 'Gemini' }] },
              _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } },
            };
            queueMicrotask(() => listener?.(JSON.stringify({ jsonrpc: '2.0', id, result })));
          },
        };
      });
      // Unit, startSession → CLI launch: older profiles have no native timer
      // guard. Before spawning, recover any hooks left in the atomic backup
      // and add the exact native matcher without covering MCP scheduler calls.
      const pathFromLogin = spawn.mock.lastCall![1];
      const hookPath = path.join(pathFromLogin[pathFromLogin.indexOf('--gemini-dir') + 1], 'config', 'hooks.json');
      await fs.mkdir(path.dirname(hookPath), { recursive: true });
      await fs.writeFile(`${hookPath}.bak`, JSON.stringify({ custom: { enabled: false } }));
      const options = { workingDir: directory, providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'bypassPermissions' as const };
      const oldSession = await agy.startSession(options);
      const hooks = JSON.parse(await fs.readFile(hookPath, 'utf8'));
      expect(hooks.custom).toEqual({ enabled: false });
      const [hook] = hooks['cindy-antigravity-native-schedule'].PreToolUse;
      const matcher = new RegExp(hook.matcher);
      expect(matcher.test('schedule')).toBe(true);
      expect(matcher.test('mcp_cindy_scheduler_schedule_create')).toBe(false);
      expect(spawn.mock.lastCall?.[1]).toContain('--dangerously-skip-permissions');

      release.mockResolvedValue({ version: '1.5.10', url: 'test', sha512: 'b'.repeat(128) });
      expect(await accounts.checkUpdate()).toMatchObject({ runtime: { version: '1.5.9', latestVersion: '1.5.10', updateAvailable: true } });
      expect(fetchBinary).toHaveBeenCalledTimes(1);
      const priorProbes = probe.mock.calls.length;
      signature.mockRejectedValueOnce(new Error('invalid Google signature'));
      await expect(accounts.update('1.5.10')).rejects.toThrow('invalid Google signature');
      expect(probe).toHaveBeenCalledTimes(priorProbes);
      expect(await readConfig()).toEqual(original);
      probe.mockRejectedValueOnce(new Error('incompatible ACP'));
      await expect(accounts.update('1.5.10')).rejects.toThrow('incompatible ACP');
      expect(await readConfig()).toEqual(original);
      expect(await fs.readdir(managed)).toEqual([path.basename(path.dirname(first.binaryPath))]);
      expect(retire).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(fetchBinary).toHaveBeenCalledTimes(4), { interval: 5 });
      expect(await readConfig()).toEqual(original);
      expect(await accounts.update('1.5.10')).toMatchObject({
        configured: true, activeId: initial.activeId, runtime: { version: '1.5.10', updateAvailable: false },
      });
      expect(fetchBinary).toHaveBeenCalledTimes(4);
      expect(release).toHaveBeenCalledTimes(2);
      const last = await readConfig();
      expect(last.binaryPath).not.toBe(first.binaryPath);
      expect(last.managedRelease).toBe('b'.repeat(128));
      expect(last.profiles).toEqual(first.profiles);
      expect(retire).not.toHaveBeenCalled();
      expect(tasks[0].close).not.toHaveBeenCalled();
      await oldSession.send({ type: 'user', content: 'Continue on the running CLI' });
      expect(tasks[0].methods).toContain('session/prompt');
      const newSession = await agy.startSession(options);
      expect(spawn.mock.lastCall?.[0]).toBe(last.binaryPath);
      await newSession.close();
      await oldSession.close();

      await accounts.remove(initial.activeId!);
      const callsBeforeReconnect = fetchBinary.mock.calls.length;
      const reconnected = await accounts.install();
      expect(reconnected).toMatchObject({ configured: true, connected: false });
      expect(reconnected.activeId).not.toBe(initial.activeId);
      expect(reconnected.activeId).not.toBeNull();
      expect(fetchBinary).toHaveBeenCalledTimes(callsBeforeReconnect);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);
