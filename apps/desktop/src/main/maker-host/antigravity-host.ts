import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { hasProxyEnvConfig } from '@cindy/anthropic-compat-proxy';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { AntigravityAgent, antigravityNativeResumeId, isAntigravitySubscriptionModel, probeAntigravityRuntime } from '@cindy/maker-core/agents/antigravity';
import { spawnAcp } from '@cindy/maker-core/agents/antigravity-transport';
import type { AgentDeps } from '@cindy/maker-core';
import { antigravitySubscriptionArgs, assertAntigravityGenerationAllowed, assertAntigravitySubscriptionSettings, installAntigravityScheduleHook } from './antigravity-policy.js';
import { ANTIGRAVITY_ACCOUNT_BUSY, type AntigravityAccountsView } from '../../shared/antigravityAccounts.js';
import type { SubscriptionCodexUsageBucket } from '../../shared/subscriptionAccounts.js';
import { readAntigravityToken, createAntigravityUsageReader } from './antigravity-usage.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import { resolveDesktopOutboundProxy } from './outbound-proxy-resolver.js';
import { ensureCliProxyBridge } from './cli-proxy-bridge.js';
import { antigravityConnected, setAntigravityState } from './antigravity-state.js';

import { assertVerifiedAntigravityBinary, supportsAntigravityRuntime, verifyAntigravityBinary } from './antigravity-runtime.js';
import { watchAntigravityCommandExits } from './antigravity-command-exits.js';
import { clearAntigravityProcessActivity } from './claude-session-background-activity.js';

import { downloadAntigravityRelease, fetchAntigravityRelease, managedAntigravityPlatform } from './antigravity-download.js';

const LEGACY_PROFILE = 'default';
const PROFILE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_PROFILES = 32;
const UPDATE_CHECK_MS = 24 * 60 * 60_000;
const UPDATE_RETRY_MS = 15 * 60_000;
type Connection = Record<string, unknown>;
type Release = Awaited<ReturnType<typeof fetchAntigravityRelease>>;

function isNewerRelease(latest: string, installed: string): boolean {
  const previous = installed.split('.').map(Number);
  const difference = latest.split('.').map((part, index) => Number(part) - previous[index]).find(value => value !== 0);
  return (difference ?? 0) > 0;
}

async function resolveAntigravityHttpsProxy(): Promise<string | undefined> {
  if (hasProxyEnvConfig()) return undefined;
  // The CLI uses HTTPS for Google OAuth and generation. Resolve the system
  // route for each CONNECT destination so PAC can route those hosts separately.
  return ensureCliProxyBridge(resolveDesktopOutboundProxy).catch(() => undefined);
}

interface AntigravityAccounts {
  assertOwner(): void;
  assertActiveAccount(id: string): void;
  read(): AntigravityAccountsView;
  configure(binaryPath: string): Promise<AntigravityAccountsView>;
  install(): Promise<AntigravityAccountsView>;
  checkUpdate(): Promise<AntigravityAccountsView>;
  update(expectedVersion: string): Promise<AntigravityAccountsView>;
  add(): Promise<AntigravityAccountsView>;
  select(id: string): Promise<AntigravityAccountsView>;
  remove(id: string): Promise<AntigravityAccountsView>;
  usage(): Promise<AntigravityAccountsView>;
}
let currentAccounts: AntigravityAccounts | null = null;
let stopRuntimeUpdates: (() => void) | undefined;
const quotaChangeListeners = new Set<() => void>();
export function onAntigravityQuotaChanged(listener: () => void): () => void {
  quotaChangeListeners.add(listener);
  return () => { quotaChangeListeners.delete(listener); };
}
function notifyAntigravityQuotaChanged(): void {
  for (const listener of [...quotaChangeListeners]) {
    try { listener(); } catch { /* ignore listener failure */ }
  }
}
export function getAntigravityAccounts(): AntigravityAccounts | null {
  return currentAccounts;
}

interface Binding {
  binary: string;
  id: string;
  version: number;
  config: Connection;
}

/** Local opt-in only. Never alters defaults, another engine or a companion profile. */
function createAntigravityAgent(
  userData: string,
  logger: AgentDeps['logger'],
  prepareTools?: (opts: import('@cindy/maker-core').StartSessionOptions) => Promise<{ mcpServers: Array<Record<string, unknown>>; dispose(): void }>,
  closeTaskSessions?: () => Promise<void>,
  canWakeTaskSession?: (sessionId: string, instanceId: string) => boolean,
): AntigravityAgent | null {
  stopRuntimeUpdates?.();
  stopRuntimeUpdates = undefined;
  currentAccounts = null;
  setAntigravityState(null);
  if (!supportsAntigravityRuntime()) return null;

  const owner = getActiveAppSession().dataOwnerId;
  const fence = activeOwnerScopeKey();
  const isOwner = () => owner !== null && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === fence;
  const assertOwner = () => { if (!isOwner()) throw new Error('ANTIGRAVITY_OWNER_CHANGED'); };
  const ownerKey = createHash('sha256').update(owner ?? 'local').digest('hex').slice(0, 24);
  const root = path.join(userData, 'google-subscription', ownerKey);
  const configPath = path.join(root, 'connection.json');
  const managedRoot = path.join(root, 'managed-runtimes', 'antigravity');
  const platform = managedAntigravityPlatform();
  const ownerDirectory = (directory: string, create = false): void => {
    let current = fs.realpathSync(userData);
    for (const component of path.relative(userData, directory).split(path.sep)) {
      current = path.join(current, component);
      try {
        if (!fs.lstatSync(current).isDirectory()) throw new Error('ANTIGRAVITY_PROFILE_PATH_INVALID');
      } catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        fs.mkdirSync(current, { mode: 0o700 });
      }
    }
  };
  const readConnection = (): Connection => {
    assertOwner();
    try {
      ownerDirectory(root);
      const fd = fs.openSync(configPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let value: unknown;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) throw new Error('ANTIGRAVITY_CONFIG_INVALID');
        value = JSON.parse(fs.readFileSync(fd, 'utf8'));
      } finally { fs.closeSync(fd); }
      if (typeof value === 'object' && value && !Array.isArray(value)) return value as Connection;
      throw new Error('ANTIGRAVITY_CONFIG_INVALID');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  };
  const writeConnection = (next: Connection): void => {
    assertOwner();
    ownerDirectory(root, true);
    const temporary = `${configPath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, configPath);
    } finally { fs.rmSync(temporary, { force: true }); }
  };

  const profileIds = (config: Connection): string[] => {
    if (config.profiles === undefined) return typeof config.binaryPath === 'string' ? [LEGACY_PROFILE] : [];
    if (!Array.isArray(config.profiles) || config.profiles.length > MAX_PROFILES
      || !config.profiles.every(id => typeof id === 'string' && (id === LEGACY_PROFILE || PROFILE_ID.test(id)))
      || new Set(config.profiles).size !== config.profiles.length) throw new Error('ANTIGRAVITY_CONFIG_INVALID');
    return config.profiles;
  };
  const activeId = (config: Connection): string | null => {
    const ids = profileIds(config);
    if (config.activeProfile === undefined) return ids.includes(LEGACY_PROFILE) ? LEGACY_PROFILE : null;
    if (config.activeProfile === null && ids.length === 0) return null;
    if (typeof config.activeProfile !== 'string' || !ids.includes(config.activeProfile)) throw new Error('ANTIGRAVITY_CONFIG_INVALID');
    return config.activeProfile;
  };
  const disconnected = (config: Connection, id: string): boolean => id === LEGACY_PROFILE
    ? config.authDisconnected === true
    : Array.isArray(config.disconnectedProfiles) && config.disconnectedProfiles.includes(id);
  const setDisconnected = (config: Connection, id: string, value: boolean): Connection => {
    if (id === LEGACY_PROFILE) return { ...config, authDisconnected: value };
    const ids = Array.isArray(config.disconnectedProfiles) ? config.disconnectedProfiles.filter(profile => profile !== id) : [];
    if (value) ids.push(id);
    return { ...config, disconnectedProfiles: ids };
  };
  const profileDirectory = (id: string) => path.join(root, 'profiles', id);
  const geminiHome = (id: string) => path.join(id === LEGACY_PROFILE ? root : profileDirectory(id), '.gemini');
  const tokenPath = (id: string) => path.join(geminiHome(id), 'antigravity-cli', 'antigravity-oauth-token');
  const privateTokenPath = (id: string): string | null => {
    const file = tokenPath(id);
    try {
      ownerDirectory(path.dirname(file));
      return file;
    } catch { return null; }
  };
  const getToken = (id: string) => {
    const file = privateTokenPath(id);
    return file ? readAntigravityToken(file) : null;
  };

  const profileIdentity = (config: Connection, id: string): string | undefined => {
    const identities = config.profileIdentities;
    if (!identities || typeof identities !== 'object' || Array.isArray(identities)) return undefined;
    const saved = (identities as Record<string, unknown>)[id];
    return typeof saved === 'string' ? saved : undefined;
  };
  const identityDigest = (identity: string | undefined) =>
    identity ? createHash('sha256').update(identity.trim().toLowerCase()).digest('hex') : undefined;
  const assertProfileIdentity = (config: Connection, id: string) => {
    const expected = profileIdentity(config, id);
    if (expected && identityDigest(getToken(id)?.identity) !== expected) {
      throw new Error('ANTIGRAVITY_ACCOUNT_IDENTITY_CHANGED');
    }
  };

  let version = 0;
  let changingAccount = false;
  let lastUsage: { id: string; version: number; buckets: SubscriptionCodexUsageBucket[] } | null = null;
  const assertAccountIdle = () => {
    if (changingAccount) throw new Error(ANTIGRAVITY_ACCOUNT_BUSY);
  };
  const transports = new Map<ReturnType<typeof spawnAcp>, string>();
  const getBinding = (): Binding => {
    const config = readConnection();
    const id = activeId(config);
    if (config.enabled !== true || !id || typeof config.binaryPath !== 'string' || !path.isAbsolute(config.binaryPath)) {
      throw new Error('ANTIGRAVITY_BINARY_UNAVAILABLE');
    }
    return { binary: config.binaryPath, id, version, config };
  };
  const isCurrentBinding = (binding: Binding, allowRuntimeUpgrade = false): boolean => {
    if (!isOwner() || binding.version !== version) return false;
    try {
      const current = getBinding();
      return current.id === binding.id && (allowRuntimeUpgrade || current.binary === binding.binary);
    } catch { return false; }
  };
  const assertCurrentBinding = (binding: Binding, allowRuntimeUpgrade = false): void => {
    if (!isCurrentBinding(binding, allowRuntimeUpgrade)) throw new Error('ANTIGRAVITY_CONNECTION_CHANGED');
  };
  const checkPolicy = (binding: Binding, initializeSettings = true, allowRuntimeUpgrade = false): void => {
    assertCurrentBinding(binding, allowRuntimeUpgrade);
    const geminiDir = geminiHome(binding.id);
    const settingsPath = path.join(geminiDir, 'antigravity-cli', 'settings.json');
    ownerDirectory(path.dirname(settingsPath), initializeSettings);
    if (initializeSettings && !fs.existsSync(settingsPath)) {
      fs.writeFileSync(settingsPath, JSON.stringify({ useG1Credits: false, modelProvider: '', agentMode: '', toolPermission: 'strict' }), { mode: 0o600, flag: 'wx' });
    }
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    const sharedPath = path.join(geminiDir, 'config', 'config.json');
    let user: Record<string, unknown> = {};
    if (fs.existsSync(sharedPath)) {
      const shared = JSON.parse(fs.readFileSync(sharedPath, 'utf8')) as { userSettings?: Record<string, unknown> };
      user = shared.userSettings ?? {};
    }
    assertAntigravitySubscriptionSettings(settings, user);
  };
  const clearState = () => setAntigravityState({ isCurrent: isOwner, connected: false, models: [] });
  clearState();

  const agent = new AntigravityAgent({
    get binaryPath() {
      const { binary } = getBinding();
      assertVerifiedAntigravityBinary(binary);
      return binary;
    },
    logger, runtimeConfig: {},
    auth: { getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}) },
  }, {
    async connect(cwd, opts, assertQuotaBinding) {
      assertAccountIdle();
      assertQuotaBinding?.();
      let binding = getBinding();
      const stableSession = opts !== undefined;
      const sessionScope = binding.id === LEGACY_PROFILE ? '' : `antigravity-profile:${binding.id}:`;
      assertVerifiedAntigravityBinary(binding.binary);
      if (stableSession) assertProfileIdentity(binding.config, binding.id);
      checkPolicy(binding, !assertQuotaBinding);
      const tools = opts && prepareTools ? await prepareTools(opts) : undefined;
      try {
        const httpsProxy = await resolveAntigravityHttpsProxy();
        // MCP and proxy preparation yield. Recheck the owner and profile before spawning.
        assertAccountIdle();
        assertQuotaBinding?.();
        assertCurrentBinding(binding, true);
        binding = getBinding();
        checkPolicy(binding, !assertQuotaBinding);
        if (stableSession) assertProfileIdentity(readConnection(), binding.id);
        assertVerifiedAntigravityBinary(binding.binary);
        const geminiDir = geminiHome(binding.id);
        if (stableSession) {
          const hookDir = path.join(geminiDir, 'config');
          ownerDirectory(hookDir, true);
          installAntigravityScheduleHook(path.join(hookDir, 'hooks.json'));
        }
        const transport = spawnAcp(binding.binary, antigravitySubscriptionArgs(geminiDir, opts?.permissionMode, !!tools?.mcpServers.length),
          cwd, { profileStorage: binding.id !== LEGACY_PROFILE, httpsProxy });
        let observingLateExit = false;
        const tracked = { ...transport, async close() {
          try {
            await transport.close();
            transports.delete(tracked);
          } catch (error) {
            const { sessionId, sessionInstanceId } = opts ?? {};
            if (!observingLateExit && sessionId && sessionInstanceId && transport.whenExited) {
              observingLateExit = true;
              // Explicit session close can fence the event stream before a late exit.
              void transport.whenExited.then(() => clearAntigravityProcessActivity(sessionId, sessionInstanceId));
            }
            throw error;
          }
        } };
        transports.set(tracked, binding.id);
        void transport.whenExited?.then(() => transports.delete(tracked));
        const { sessionId, sessionInstanceId } = opts ?? {};
        return {
          sessionScope, isCurrent: () => isCurrentBinding(binding, true),
          useCachedAuthentication: stableSession && !antigravityNativeResumeId(opts.resumeSessionId, sessionScope) && binding.id !== LEGACY_PROFILE,
          mcpServers: tools?.mcpServers, dispose: tools?.dispose,
          transport: tracked,
          watchCommandExits: (sessionId, onExit) => watchAntigravityCommandExits(geminiHome(binding.id), sessionId, onExit),
          canWakeAfterCommandExit: sessionId && sessionInstanceId && canWakeTaskSession
            ? () => canWakeTaskSession(sessionId, sessionInstanceId)
            : undefined,
          assertSubscriptionOnly: async () => checkPolicy(binding, !assertQuotaBinding, true),
          assertGenerationAllowed: async () => {
            assertCurrentBinding(binding, true);
            const current = readConnection();
            assertProfileIdentity(current, binding.id);
            assertAntigravityGenerationAllowed({ ...current, authDisconnected: disconnected(current, binding.id) });
          },
        };
      } catch (error) { tools?.dispose(); throw error; }
    },
    async assertSessionAllowed() {
      assertAccountIdle();
      const binding = getBinding();
      if (disconnected(binding.config, binding.id)) throw new Error('Google 订阅连接已断开，请先重新连接。');
      assertProfileIdentity(binding.config, binding.id);
    },
    async authenticated() {
      assertAccountIdle();
      const { config, id } = getBinding();
      const token = id === LEGACY_PROFILE ? null : getToken(id);
      if (id !== LEGACY_PROFILE && !token?.accessToken) throw new Error('ANTIGRAVITY_PROFILE_TOKEN_UNAVAILABLE');
      const expected = profileIdentity(config, id);
      const actual = identityDigest(token?.identity);
      if (expected && expected !== actual) throw new Error('ANTIGRAVITY_ACCOUNT_IDENTITY_CHANGED');
      if (actual && !expected) {
        const identities = config.profileIdentities && typeof config.profileIdentities === 'object'
          ? config.profileIdentities
          : {};
        writeConnection(setDisconnected({ ...config, profileIdentities: { ...identities, [id]: actual } }, id, false));
      } else if (disconnected(config, id)) {
        writeConnection(setDisconnected(config, id, false));
      }
    },
    disconnected() {
      assertAccountIdle();
      const { config, id } = getBinding();
      writeConnection(setDisconnected(config, id, true));
      for (const request of quotaReads) request.abort();
      lastUsage = null;
      version += 1;
      clearState();
      notifyAntigravityQuotaChanged();
    },
    modelsChanged(models, tier, capabilities) {
      assertOwner();
      const admitted = models.filter(m => isAntigravitySubscriptionModel(m.id));
      setAntigravityState({
        isCurrent: isOwner,
        connected: true,
        models: admitted,
        tier: tier && { ...tier },
        ...(capabilities?.supportsImageInput !== undefined ? { supportsImageInput: capabilities.supportsImageInput } : {}),
      });
      notifyAntigravityQuotaChanged();
      void currentAccounts?.usage().catch(() => undefined);
    },
  });

  const managedRuntime = (config: Connection) => {
    const binary = config.binaryPath;
    if (config.enabled !== true || typeof binary !== 'string' || typeof config.managedRelease !== 'string'
      || !/^[a-f0-9]{128}$/.test(config.managedRelease) || typeof config.managedFingerprint !== 'string') return undefined;
    const directory = path.dirname(binary);
    try {
      ownerDirectory(managedRoot);
      if (path.dirname(directory) !== fs.realpathSync(managedRoot)) return undefined;
      ownerDirectory(directory);
      const version = /^(\d{1,8}\.\d{1,8}\.\d{1,8})-([a-z0-9_]+)-[a-z0-9]+$/i.exec(path.basename(directory));
      if (!version || version[2] !== platform) return undefined;
      return { binary, version: version[1], sha512: config.managedRelease, fingerprint: config.managedFingerprint };
    } catch { return undefined; }
  };
  const verifiedManagedRuntime = (config: Connection) => {
    const runtime = managedRuntime(config);
    try {
      if (runtime && assertVerifiedAntigravityBinary(runtime.binary) === runtime.fingerprint) return runtime;
    } catch { /* The runtime can be repaired from Settings. */ }
    return undefined;
  };
  let latestRelease: Release | undefined;
  let nextReleaseCheck = 0;
  let releaseCheck: Promise<Release | undefined> | undefined;
  const read = (): AntigravityAccountsView => {
    const config = readConnection();
    const active = activeId(config);
    let fingerprint: string | undefined;
    if (config.enabled === true && typeof config.binaryPath === 'string' && path.isAbsolute(config.binaryPath)) {
      try { fingerprint = assertVerifiedAntigravityBinary(config.binaryPath); } catch { /* Offer manual configuration. */ }
    }
    const configured = fingerprint !== undefined;
    const connected = configured && active !== null && !disconnected(config, active) && antigravityConnected();
    const runtime = configured ? managedRuntime(config) : undefined;
    const cachedUsage = connected && active !== null && lastUsage && lastUsage.id === active && lastUsage.version === version
      ? lastUsage.buckets
      : undefined;
    return {
      configured,
      connected,
      activeId: active,
      accounts: profileIds(config).map(id => {
        const identity = id === LEGACY_PROFILE ? undefined : getToken(id)?.identity?.trim();
        const expected = profileIdentity(config, id);
        return { id, identity: !expected || identityDigest(identity) === expected ? identity : undefined };
      }),
      ...(runtime && runtime.fingerprint === fingerprint ? { runtime: {
        version: runtime.version,
        ...(latestRelease ? {
          latestVersion: latestRelease.version,
          updateAvailable: isNewerRelease(latestRelease.version, runtime.version),
        } : {}),
      } } : {}),
      ...(cachedUsage !== undefined ? { usage: cachedUsage } : {}),
    };
  };
  const quotaReads = new Set<AbortController>();
  const changeBinding = (next: Connection) => {
    writeConnection(next);
    for (const request of quotaReads) request.abort();
    lastUsage = null;
    version += 1;
    agent.resetConnection();
    clearState();
    notifyAntigravityQuotaChanged();
  };
  const mutate = async (run: () => Promise<void>) => {
    assertOwner();
    assertAccountIdle();
    changingAccount = true;
    try { await run(); } finally { changingAccount = false; }
  };
  const quiesce = async (id: string | null, active: boolean) => {
    if (!id) return;
    // Maker retires task handles with its normal lifecycle so queued messages
    // and project resources stay attached to the Cindy task.
    if (active) await closeTaskSessions?.();
    assertOwner();
    await Promise.all([...transports].filter(([, profile]) => profile === id).map(([transport]) => transport.close()));
    assertOwner();
  };
  const refreshSelection = async () => {
    const view = read();
    if (!view.configured || !view.activeId) return view;
    const selected = getBinding();
    await agent.getAuthState();
    assertCurrentBinding(selected);
    return read();
  };
  const emptyProfile = (config: Connection, id: string): boolean => {
    if (id === LEGACY_PROFILE || !disconnected(config, id) || profileIdentity(config, id)) return false;
    try {
      ownerDirectory(path.dirname(tokenPath(id)));
      fs.lstatSync(tokenPath(id));
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  };
  const removeProfileDirectory = async (id: string, config: Connection, commit: () => void) => {
    if (id === LEGACY_PROFILE) { commit(); return; }
    const directory = profileDirectory(id);
    try { ownerDirectory(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      commit();
      return;
    }
    if (typeof config.binaryPath === 'string') {
      let binary = config.binaryPath;
      try { binary = fs.realpathSync(binary); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const relative = path.relative(fs.realpathSync(directory), binary);
      if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
        throw new Error('ANTIGRAVITY_RUNTIME_INSIDE_PROFILE');
      }
    }
    const temporary = `${directory}.removing-${randomUUID()}`;
    fs.renameSync(directory, temporary);
    try { commit(); }
    catch (error) { fs.renameSync(temporary, directory); throw error; }
    await fs.promises.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  const probeRuntime = async (binaryPath: string, signal?: AbortSignal) => {
    const binary = fs.realpathSync(binaryPath);
    const fingerprint = await verifyAntigravityBinary(binary, signal);
    const assertSameBinary = () => {
      if (assertVerifiedAntigravityBinary(binary) !== fingerprint) throw new Error('ANTIGRAVITY_RUNTIME_CHANGED');
    };
    const probeDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-agy-probe-'));
    try {
      const httpsProxy = await resolveAntigravityHttpsProxy();
      signal?.throwIfAborted();
      assertOwner();
      assertSameBinary();
      await probeAntigravityRuntime(spawnAcp(binary, antigravitySubscriptionArgs(probeDir), probeDir, {
        isolatedHome: probeDir,
        profileStorage: true,
        httpsProxy,
      }), probeDir);
    } finally {
      await fs.promises.rm(probeDir, { recursive: true, force: true });
    }
    assertSameBinary();
    return { binary, fingerprint, assertSameBinary };
  };
  type ProbedRuntime = Awaited<ReturnType<typeof probeRuntime>>;
  const configureRuntime = async ({ binary, fingerprint, assertSameBinary }: ProbedRuntime, managedRelease?: string): Promise<void> => {
    const config = readConnection();
    const previous = activeId(config);
    await quiesce(previous, true);
    assertSameBinary();
    const id = previous ?? randomUUID();
    const profiles = profileIds(config);
    changeBinding({
      ...config, binaryPath: binary, enabled: true, activeProfile: id, managedRelease,
      managedFingerprint: managedRelease ? fingerprint : undefined,
      // Legacy configurations retain their explicit generation choice.
      generationMode: config.generationMode ?? (profiles.length === 0 ? 'subscription-only' : undefined),
      profiles: profiles.includes(id) ? profiles : [...profiles, id],
      ...(profiles.length === 0 ? { disconnectedProfiles: [id] } : {}),
    });
  };
  type PreparedRuntime = ProbedRuntime & { stage: string };
  const downloadRuntime = async (release: Release, signal: AbortSignal): Promise<PreparedRuntime> => {
    assertOwner();
    signal.throwIfAborted();
    ownerDirectory(managedRoot, true);
    const stage = await fs.promises.mkdtemp(path.join(managedRoot, release.version + '-' + platform + '-'));
    try {
      const binary = await downloadAntigravityRelease(outboundFetch, release, platform, stage, signal);
      assertOwner();
      ownerDirectory(stage);
      const runtime = await probeRuntime(binary, signal);
      signal.throwIfAborted();
      assertOwner();
      return { ...runtime, stage };
    } catch (error) {
      await fs.promises.rm(stage, { recursive: true, force: true });
      throw error;
    }
  };
  let updateController = new AbortController();
  let prepared: { release: Release; result: Promise<PreparedRuntime> } | undefined;
  const discardPrepared = () => {
    const old = prepared;
    prepared = undefined;
    if (old) void old.result.then(({ stage }) => fs.promises.rm(stage, { recursive: true, force: true })).catch(() => {});
  };
  const fetchUpdateRelease = () => {
    assertOwner();
    if (releaseCheck) return releaseCheck;
    if (Date.now() < nextReleaseCheck) return Promise.resolve(latestRelease);
    const { signal } = updateController;
    const request = fetchAntigravityRelease(outboundFetch, platform, signal).then(release => {
      signal.throwIfAborted();
      assertOwner();
      if (prepared && (prepared.release.sha512 !== release.sha512 || prepared.release.version !== release.version)) discardPrepared();
      latestRelease = release;
      nextReleaseCheck = Date.now() + UPDATE_CHECK_MS;
      return release;
    }).catch(() => {
      if (!signal.aborted) nextReleaseCheck = Date.now() + UPDATE_RETRY_MS;
      return latestRelease;
    }).finally(() => { if (releaseCheck === request) releaseCheck = undefined; });
    return releaseCheck = request;
  };
  const prepareUpdate = (release: Release) => {
    if (prepared?.release.sha512 === release.sha512 && prepared.release.version === release.version) return prepared;
    discardPrepared();
    const result = downloadRuntime(release, updateController.signal).catch(error => {
      if (prepared?.result === result) prepared = undefined;
      throw error;
    });
    return prepared = { release, result };
  };
  const cancelRuntimeUpdates = () => {
    updateController.abort();
    updateController = new AbortController();
    releaseCheck = undefined;
    latestRelease = undefined;
    nextReleaseCheck = 0;
    discardPrepared();
  };
  const checkUpdate = async (prefetch = false) => {
    const runtime = managedRuntime(readConnection());
    if (!runtime) return;
    const { signal } = updateController;
    if (await verifyAntigravityBinary(runtime.binary, signal) !== runtime.fingerprint) return;
    signal.throwIfAborted();
    const release = await fetchUpdateRelease();
    signal.throwIfAborted();
    const current = managedRuntime(readConnection());
    if (prefetch && current?.binary === runtime.binary && current.sha512 === runtime.sha512
      && release && isNewerRelease(release.version, runtime.version)) {
      await prepareUpdate(release).result;
    }
  };
  const activateUpdate = async (expectedVersion: string) => {
    const previous = verifiedManagedRuntime(readConnection());
    if (!previous || !isNewerRelease(expectedVersion, previous.version)) return;
    const { signal } = updateController;
    const release = await fetchUpdateRelease();
    signal.throwIfAborted();
    if (!release || release.version !== expectedVersion) throw new Error('ANTIGRAVITY_UPDATE_CHANGED');
    const candidate = prepareUpdate(release);
    const { binary, fingerprint, assertSameBinary, stage } = await candidate.result;
    signal.throwIfAborted();
    assertAccountIdle();
    const config = readConnection();
    const current = verifiedManagedRuntime(config);
    if (current?.binary !== previous.binary || current.sha512 !== previous.sha512 || prepared !== candidate) {
      if (current?.version === release.version && current.sha512 === release.sha512) return;
      throw new Error('ANTIGRAVITY_UPDATE_CHANGED');
    }
    try {
      ownerDirectory(stage);
      assertSameBinary();
    } catch (error) {
      discardPrepared();
      throw error;
    }
    // Preserve the profile generation and transports. Subsequent spawns read
    // the new executable, while established tasks keep their verified process.
    writeConnection({ ...config, binaryPath: binary, managedRelease: release.sha512, managedFingerprint: fingerprint });
    prepared = undefined;
  };
  const readUsage = createAntigravityUsageReader(outboundFetch, {
    renew: (signal, assertCurrent) => agent.renewCachedAuthentication(signal, assertCurrent),
    report: diagnostic => {
      if (diagnostic.reason === 'token-expiring') logger.debug('Antigravity quota token needs renewal', diagnostic);
      else logger.warn('Antigravity quota read unavailable', diagnostic);
    },
  });
  currentAccounts = {
    read, assertOwner,
    assertActiveAccount(id) {
      if (getBinding().id !== id) throw new Error('ANTIGRAVITY_CONNECTION_CHANGED');
    },
    async configure(binaryPath) {
      await mutate(async () => configureRuntime(await probeRuntime(binaryPath)));
      return refreshSelection();
    },
    async install() {
      const existing = readConnection();
      if (verifiedManagedRuntime(existing) && activeId(existing)) return read();
      await mutate(async () => {
        const controller = new AbortController();
        const unsubscribe = onAppSessionInvalidated(() => controller.abort());
        let stage: string | undefined;
        let activated = false;
        try {
          const release = await fetchAntigravityRelease(outboundFetch, platform, controller.signal);
          assertOwner();
          const config = readConnection();
          const installed = verifiedManagedRuntime(config);
          if (installed && !isNewerRelease(release.version, installed.version)) {
            await configureRuntime(await probeRuntime(installed.binary, controller.signal), installed.sha512);
            return;
          }
          const runtime = await downloadRuntime(release, controller.signal);
          stage = runtime.stage;
          await configureRuntime(runtime, release.sha512);
          activated = true;
        } finally {
          unsubscribe();
          if (stage && !activated) await fs.promises.rm(stage, { recursive: true, force: true });
        }
      });
      return refreshSelection();
    },
    async checkUpdate() {
      await checkUpdate();
      return read();
    },
    async update(expectedVersion) {
      await activateUpdate(expectedVersion);
      return read();
    },
    async add() {
      await mutate(async () => {
        const config = readConnection();
        if (config.enabled !== true || typeof config.binaryPath !== 'string' || !path.isAbsolute(config.binaryPath)) {
          throw new Error('ANTIGRAVITY_BINARY_UNAVAILABLE');
        }
        const current = activeId(config);
        const profiles = profileIds(config);
        if (current && emptyProfile(config, current)) return;
        const available = profiles.find(id => emptyProfile(config, id));
        if (!available && profiles.length >= MAX_PROFILES) throw new Error('ANTIGRAVITY_ACCOUNT_LIMIT');
        const id = available ?? randomUUID();
        if (current) await quiesce(current, true);
        changeBinding(setDisconnected({ ...config, profiles: available ? profiles : [...profiles, id], activeProfile: id }, id, true));
      });
      return read();
    },
    async select(id) {
      await mutate(async () => {
        const { config, id: current } = getBinding();
        if (!profileIds(config).includes(id)) throw new Error('ANTIGRAVITY_ACCOUNT_UNKNOWN');
        if (current === id) return;
        await quiesce(current, true);
        changeBinding({ ...config, activeProfile: id });
      });
      return refreshSelection();
    },
    async remove(id) {
      let wasActive = false;
      await mutate(async () => {
        const config = readConnection();
        const current = activeId(config);
        const profiles = profileIds(config);
        if (!profiles.includes(id)) throw new Error('ANTIGRAVITY_ACCOUNT_UNKNOWN');
        wasActive = id === current;
        await quiesce(id, wasActive);
        const remaining = profiles.filter(profile => profile !== id);
        const fallback = remaining.find(profile => !disconnected(config, profile) &&
          (profile === LEGACY_PROFILE || !!getToken(profile)?.accessToken)) ?? remaining[0] ?? null;
        const next = setDisconnected({
          ...config, profiles: remaining, activeProfile: (wasActive ? fallback : current) ?? null,
        }, id, id === LEGACY_PROFILE);
        if (next.profileIdentities && typeof next.profileIdentities === 'object' && !Array.isArray(next.profileIdentities)) {
          const identities = { ...next.profileIdentities } as Record<string, unknown>;
          delete identities[id];
          next.profileIdentities = identities;
        }
        await removeProfileDirectory(id, config, () => {
          if (wasActive) changeBinding(next);
          else {
            writeConnection(next);
            notifyAntigravityQuotaChanged();
          }
        });
      });
      return wasActive ? refreshSelection() : read();
    },
    async usage() {
      if (!activeId(readConnection())) return { ...read(), usage: [] };
      const binding = getBinding();
      const { id, config } = binding;
      // The legacy CLI reads its own OS Keychain entry. Quota requests use only
      // the CLI-owned file belonging to the selected owner-local profile.
      const token = privateTokenPath(id);
      if (!token || id === LEGACY_PROFILE || disconnected(config, id)) {
        lastUsage = null;
        return { ...read(), usage: [] };
      }
      const request = new AbortController();
      quotaReads.add(request);
      const release = onAppSessionInvalidated(() => request.abort());
      try {
        const usage = await readUsage(token, binding.version, request.signal, () => {
          assertAccountIdle();
          assertCurrentBinding(binding);
          const current = readConnection();
          if (disconnected(current, id)) throw new Error('ANTIGRAVITY_CONNECTION_CHANGED');
          assertProfileIdentity(current, id);
        });
        const previous = lastUsage && lastUsage.id === id && lastUsage.version === binding.version ? lastUsage.buckets : null;
        lastUsage = { id, version: binding.version, buckets: usage };
        if (JSON.stringify(previous) !== JSON.stringify(usage)) notifyAntigravityQuotaChanged();
        return { ...read(), usage };
      } finally {
        release();
        quotaReads.delete(request);
      }
    },
  };
  if (owner !== null) {
    let timer: NodeJS.Timeout;
    const backgroundCheck = async () => {
      if (activeOwnerScopeKey() !== fence) {
        stop();
        return;
      }
      if (isOwner()) await checkUpdate(true).catch(() => {});
      if (stopRuntimeUpdates === stop) timer = setTimeout(() => void backgroundCheck(), UPDATE_CHECK_MS).unref();
    };
    const unsubscribe = onAppSessionInvalidated(cancelRuntimeUpdates);
    const stop = () => {
      clearTimeout(timer);
      unsubscribe();
      cancelRuntimeUpdates();
      if (stopRuntimeUpdates === stop) stopRuntimeUpdates = undefined;
    };
    stopRuntimeUpdates = stop;
    timer = setTimeout(() => void backgroundCheck(), 60_000).unref();
  }
  return agent;
}

/** An optional native engine must never prevent existing engines from starting. */
export function buildAntigravityAgent(...args: Parameters<typeof createAntigravityAgent>): AntigravityAgent | null {
  try { return createAntigravityAgent(...args); }
  catch { setAntigravityState(null); args[1].warn('Antigravity optional engine configuration unavailable', { code: 'ANTIGRAVITY_CONFIG_UNAVAILABLE' }); return null; }
}
