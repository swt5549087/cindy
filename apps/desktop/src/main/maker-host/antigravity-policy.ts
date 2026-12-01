import fs from 'node:fs';
import { NATIVE_SCHEDULE_DISABLED } from '@cindy/maker-core/agents/antigravity';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

/** Install a pre-execution denial in the gemini directory owned by Cindy.
 * CLI permission lists cover shell and MCP tools but do not cover native timers.
 */
export function installAntigravityScheduleHook(hooksPath: string): void {
  for (const file of [hooksPath, `${hooksPath}.bak`]) {
    const stats = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stats && (!stats.isFile() || stats.nlink !== 1 || stats.size > 1024 * 1024)) {
      throw new Error('ANTIGRAVITY_HOOKS_INVALID');
    }
  }
  const existing: unknown = JSON.parse(readAtomicFileSync(hooksPath) ?? '{}');
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('ANTIGRAVITY_HOOKS_INVALID');
  const hooks = existing as Record<string, unknown>;

  const denial = JSON.stringify({
    decision: 'deny',
    reason: NATIVE_SCHEDULE_DISABLED,
  });
  // The CLI runs hooks through cmd /s /c on Windows. Its built-in echo
  // preserves the JSON quotes and avoids resolving a program in the workspace.
  const command = process.platform === 'win32'
    ? `echo ${denial}`
    : `printf '%s\\n' '${denial}'`;
  const group = 'cindy-antigravity-native-schedule';
  const policy = {
    PreToolUse: [{ matcher: '^schedule$', hooks: [{ type: 'command', command, timeout: 5 }] }],
  };
  if (JSON.stringify(hooks[group]) === JSON.stringify(policy)) return;
  atomicWriteFileSync(hooksPath, `${JSON.stringify({ ...hooks, [group]: policy }, null, 2)}\n`);
}

/** Defaults follow the official Antigravity CLI settings schema.
 * The CLI removes keys equal to defaults when saving. Reject overrides and bad types.
 * The host admits only a signature-verified CLI that speaks personal OAuth ACP.
 */
export function assertAntigravitySubscriptionSettings(settings: Record<string, unknown>, user: Record<string, unknown> = {}): void {
  const safeDefaults = (value: Record<string, unknown>) =>
    (value.useG1Credits === undefined || value.useG1Credits === false) &&
    (value.modelProvider === undefined || value.modelProvider === '') &&
    (value.agentMode === undefined || value.agentMode === '') &&
    (value.enableAdc === undefined || value.enableAdc === false) &&
    value.gcp === undefined;
  if (!safeDefaults(settings) || !safeDefaults(user) || settings.toolPermission !== 'strict' || (user.toolPermission !== undefined && user.toolPermission !== 'strict')) {
    throw new Error('ANTIGRAVITY_SUBSCRIPTION_ONLY_REQUIRED');
  }
}

/** Generation is opt-in for this connection. Native credits policy is supplied
 * independently through the CLI's session settings on every launch. */
export function assertAntigravityGenerationAllowed(config: Record<string, unknown>): void {
  if (config.authDisconnected === true) throw new Error('Google 订阅连接已断开，请先在 Cindy 中重新连接。');
  if (config.generationMode !== 'subscription-only') throw new Error('Google 生成已暂停，本次没有发送请求。');
}

/** CLI session override applies to the same process serving ACP. */
export function antigravitySubscriptionArgs(geminiDir: string, permissionMode?: string, httpMcp = false): string[] {
  if (permissionMode && !['ask', 'default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions'].includes(permissionMode)) throw new Error('ANTIGRAVITY_PERMISSION_UNSUPPORTED');
  const full = permissionMode === 'bypassPermissions';
  const toolPermission = full ? 'always-proceed' : permissionMode === 'auto' || permissionMode === 'acceptEdits' ? 'request-review' : 'strict';
  const nativeSettings = JSON.stringify({ useG1Credits: false, modelProvider: '', toolPermission, ...(full ? { allowNonWorkspaceAccess: true } : {}) });
  return ['--settings', nativeSettings, 'acp', ...(httpMcp ? ['--process-per-session'] : []),
    ...(full ? ['--dangerously-skip-permissions'] : []), '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli', '--disable-telemetry'];
}
