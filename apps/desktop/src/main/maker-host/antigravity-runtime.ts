import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GOOGLE_MAC_REQUIREMENT = 'anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"';
const WINDOWS_SIGNATURE_CHECK = `
$ErrorActionPreference = 'Stop'
$file = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:CINDY_AGY_VERIFY_PATH))
$signature = Get-AuthenticodeSignature -LiteralPath $file
if ($signature.Status -ne 'Valid' -or !$signature.SignerCertificate -or
    $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -cne 'Google LLC') { exit 1 }
exit 0
`;
const verificationCache = new Map<string, string>();

export function supportsAntigravityRuntime(platform = process.platform, arch = process.arch): boolean {
  return (platform === 'win32' && arch === 'x64') || (platform === 'darwin' && arch === 'arm64');
}

function fingerprint(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.size === 0n) throw new Error('ANTIGRAVITY_UNVERIFIED_RUNTIME');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':');
}

function candidateFingerprint(binary: string): string {
  if (!supportsAntigravityRuntime() || !path.isAbsolute(binary)
    || fs.realpathSync(binary) !== binary
    || !/^(?:agy|antigravity)(?:\.exe)?$/i.test(path.basename(binary))
    || (process.platform === 'win32' && !/\.exe$/i.test(binary))) {
    throw new Error('ANTIGRAVITY_UNVERIFIED_RUNTIME');
  }
  fs.accessSync(binary, fs.constants.X_OK);
  return fingerprint(binary);
}

function signatureCommand(binary: string) {
  const options = { timeout: 15_000, windowsHide: true, stdio: 'ignore' as const };
  if (process.platform === 'win32') return {
    file: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_SIGNATURE_CHECK, 'utf16le').toString('base64')],
    options: { ...options, env: { ...process.env, CINDY_AGY_VERIFY_PATH: Buffer.from(binary).toString('base64') } },
  };
  return { file: '/usr/bin/codesign', args: ['--verify', '--strict', '-R', `=${GOOGLE_MAC_REQUIREMENT}`, binary], options };
}

function cacheVerifiedBinary(binary: string, before: string, verified: boolean): string {
  if (!verified || fingerprint(binary) !== before || fs.realpathSync(binary) !== binary) {
    throw new Error('ANTIGRAVITY_UNVERIFIED_RUNTIME');
  }
  if (verificationCache.size >= 16) {
    const oldest = verificationCache.keys().next().value;
    if (oldest !== undefined) verificationCache.delete(oldest);
  }
  verificationCache.set(binary, before);
  return before;
}

/** Check the OS signature before the CLI receives any account, workspace, or ACP arguments. */
export function assertVerifiedAntigravityBinary(binary: string): string {
  const before = candidateFingerprint(binary);
  if (verificationCache.get(binary) === before) return before;
  verificationCache.delete(binary);
  const { file, args, options } = signatureCommand(binary);
  const result = spawnSync(file, args, options);
  return cacheVerifiedBinary(binary, before, result.status === 0 && !result.error);
}

/** Installation and background staging verify cold binaries off the main thread. */
export async function verifyAntigravityBinary(binary: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const before = candidateFingerprint(binary);
  if (verificationCache.get(binary) === before) return before;
  verificationCache.delete(binary);
  const { file, args, options } = signatureCommand(binary);
  const verified = await new Promise<boolean>(resolve => {
    const child = spawn(file, args, { ...options, signal });
    let failed = false;
    child.once('error', () => { failed = true; });
    child.once('close', code => resolve(code === 0 && !failed));
  });
  signal?.throwIfAborted();
  return cacheVerifiedBinary(binary, before, verified);
}
