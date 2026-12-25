import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { which } from './platform.js';

/**
 * Shell execution layer.
 *
 * `run_command` used to hard-code `bash -lc` on POSIX and PowerShell on
 * Windows. That made zsh/fish invisible, lost cmd.exe's exit code on some
 * paths, and left non-ASCII output at the mercy of the OEM code page.
 *
 * This module keeps shell selection explicit, builds an invocation that does
 * not go through Node's `shell: true` quoting, and reports real exit codes.
 * Every supported shell has a distinct syntax; `auto` intentionally prefers
 * portable shells (bash/zsh/sh) instead of guessing the login shell.
 */

export const SHELL_NAMES = [
  'auto', 'bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd',
] as const;
export type ShellName = typeof SHELL_NAMES[number];
export type ConcreteShell = Exclude<ShellName, 'auto'>;

export type ShellOs = 'posix' | 'win32';

export interface ShellRuntimeContext {
  os: ShellOs;
  find: (bin: string) => string | null;
  env: NodeJS.ProcessEnv;
  exists: (file: string) => boolean;
}

export interface ResolvedShell {
  shell: ConcreteShell;
  file: string;
  os: ShellOs;
}

export interface ShellInvocation {
  shell: ConcreteShell;
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export interface ShellExecutionResult {
  shell: ConcreteShell;
  file: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** True when maxBuffer was hit (output was cut by the safety cap). */
  truncated: boolean;
  durationMs: number;
}

export interface ShellExecutionOptions {
  shell?: ShellName | string;
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  /** Dependency-injection hooks for unit tests. */
  context?: Partial<Pick<ShellRuntimeContext, 'os' | 'find' | 'exists' | 'env'>>;
}

const POSIX_SHELLS: ConcreteShell[] = ['bash', 'zsh', 'fish', 'sh', 'dash', 'ksh'];
const WINDOWS_SHELLS: ConcreteShell[] = ['pwsh', 'powershell', 'cmd'];
const POSIX_AUTO_ORDER: ConcreteShell[] = ['bash', 'zsh', 'sh', 'dash', 'ksh', 'fish'];
const WINDOWS_AUTO_ORDER: ConcreteShell[] = ['pwsh', 'powershell', 'cmd'];

function runtimeOs(): ShellOs {
  return process.platform === 'win32' ? 'win32' : 'posix';
}

function isShellName(value: string): value is ShellName {
  return (SHELL_NAMES as readonly string[]).includes(value);
}

function isConcreteShell(value: string): value is ConcreteShell {
  return value !== 'auto' && isShellName(value);
}

function defaultExists(file: string): boolean {
  if (!file) return false;
  try { return fs.existsSync(file); } catch { return false; }
}

function knownShellLocation(shell: ConcreteShell, env: NodeJS.ProcessEnv): string | null {
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  if (shell === 'powershell') {
    return `${root.replace(/[\\/]+$/, '')}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  }
  if (shell === 'cmd') {
    return env.ComSpec || `${root.replace(/[\\/]+$/, '')}\\System32\\cmd.exe`;
  }
  return null;
}

function locateConcreteShell(shell: ConcreteShell, ctx: ShellRuntimeContext): string | null {
  if (shell === 'cmd' || shell === 'powershell') {
    if (ctx.os !== 'win32') return null;
    return ctx.find(shell === 'cmd' ? 'cmd.exe' : 'powershell.exe')
      || ctx.find(shell)
      || (() => {
        const known = knownShellLocation(shell, ctx.env);
        return known && ctx.exists(known) ? known : null;
      })();
  }
  return ctx.find(shell === 'pwsh' && ctx.os === 'win32' ? 'pwsh.exe' : shell) || ctx.find(shell);
}

function shellSupportedOnOs(shell: ConcreteShell, os: ShellOs): boolean {
  if (os === 'win32') return WINDOWS_SHELLS.includes(shell);
  return POSIX_SHELLS.includes(shell) || shell === 'pwsh';
}

/**
 * Resolve a requested shell without silently substituting a different one.
 * Explicit requests fail with an actionable error when unavailable; only
 * `auto` is allowed to choose a fallback.
 */
export function resolveShell(
  requested: ShellName | string = 'auto',
  overrides: Partial<Pick<ShellRuntimeContext, 'os' | 'find' | 'exists' | 'env'>> = {},
): ResolvedShell {
  const os = overrides.os ?? runtimeOs();
  const ctx: ShellRuntimeContext = {
    os,
    find: overrides.find ?? which,
    exists: overrides.exists ?? defaultExists,
    env: overrides.env ?? process.env,
  };
  if (!isShellName(requested)) {
    throw new Error(`Unknown shell "${requested}". Supported values: ${SHELL_NAMES.join(', ')}.`);
  }

  if (requested === 'auto') {
    const order = os === 'win32' ? WINDOWS_AUTO_ORDER : POSIX_AUTO_ORDER;
    for (const candidate of order) {
      const file = locateConcreteShell(candidate, ctx);
      if (file) return { shell: candidate, file, os };
    }
    throw new Error(os === 'win32'
      ? 'No supported Windows shell found (expected pwsh, powershell, or cmd.exe).'
      : 'No supported POSIX shell found (expected bash, zsh, sh, dash, ksh, or fish).');
  }

  if (!shellSupportedOnOs(requested, os)) {
    const supported = os === 'win32' ? 'pwsh, powershell, cmd' : 'bash, zsh, fish, sh, dash, ksh, pwsh';
    throw new Error(`Shell "${requested}" is not supported on this platform. Available shells: ${supported}.`);
  }

  const file = locateConcreteShell(requested, ctx);
  if (!file) {
    throw new Error(`Shell "${requested}" is not installed or not found on PATH. Install it, choose another shell, or use shell:"auto".`);
  }
  return { shell: requested, file, os };
}

/** Concrete shell names installed on this machine. */
export function availableShells(
  overrides: Partial<Pick<ShellRuntimeContext, 'os' | 'find' | 'exists' | 'env'>> = {},
): ConcreteShell[] {
  const os = overrides.os ?? runtimeOs();
  const candidates = os === 'win32' ? WINDOWS_SHELLS : [...POSIX_SHELLS, 'pwsh' as const];
  const found: ConcreteShell[] = [];
  for (const candidate of candidates) {
    try {
      resolveShell(candidate, { ...overrides, os });
      found.push(candidate);
    } catch { /* not available on this host */ }
  }
  return found;
}

/** Short description used by tools and diagnostics. */
export function describeShells(): { defaultShell: ConcreteShell | null; available: ConcreteShell[] } {
  const available = availableShells();
  let defaultShell: ConcreteShell | null = null;
  try { defaultShell = resolveShell('auto').shell; } catch { /* no shell available */ }
  return { defaultShell, available };
}

function encodePowerShell(command: string): string {
  // Setting both streams to UTF-8 keeps non-ASCII output intact. The wrapper
  // preserves native exit codes and maps cmdlet failures to exit code 1.
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 }',
    '$OutputEncoding = [Console]::OutputEncoding',
    '$global:LASTEXITCODE = $null',
    `& {\n${command}\n}`,
    '$__ramcpOk = $?',
    '$__ramcpExit = $LASTEXITCODE',
    'if ($null -ne $__ramcpExit) { exit [int]$__ramcpExit }',
    'if ($__ramcpOk) { exit 0 }',
    'exit 1',
  ].join('\n');
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * cmd.exe batch used instead of passing the command on its command line.
 * cmd's own echo parser turns non-ASCII command-line arguments into "?" under
 * some redirected/non-console setups, and CreateProcess caps command lines at
 * ~32K. A UTF-8 batch whose first line switches to code page 65001 avoids both.
 */
export function buildCmdBatchScript(command: string): string {
  return `@echo off\r\nchcp 65001>nul\r\n${command.replace(/\r?\n/g, '\r\n')}\r\n`;
}

export interface ShellInvocationOptions {
  /** Absolute batch path prepared by prepareShellInvocation() for cmd.exe. */
  cmdBatchFile?: string;
}

/** Build the exact argv/executable pair for a resolved shell. */
export function buildShellInvocation(resolved: ResolvedShell, command: string, options: ShellInvocationOptions = {}): ShellInvocation {
  const { shell, file } = resolved;
  if (shell === 'bash' || shell === 'zsh' || shell === 'fish') {
    return { shell, file, args: ['-lc', command] };
  }
  if (shell === 'sh' || shell === 'dash' || shell === 'ksh') {
    return { shell, file, args: ['-c', command] };
  }
  if (shell === 'pwsh' || shell === 'powershell') {
    return { shell, file, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(command)] };
  }
  if (shell === 'cmd') {
    // /s strips the outer quote pair around the batch path;
    // windowsVerbatimArguments stops libuv from re-quoting it.
    if (!options.cmdBatchFile) throw new Error('cmd.exe commands must be materialized with prepareShellInvocation().');
    return {
      shell,
      file,
      args: ['/d', '/q', '/s', '/c', `"${options.cmdBatchFile}"`],
      windowsVerbatimArguments: true,
    };
  }
  throw new Error(`Unsupported shell "${String(shell)}".`);
}

export interface PreparedShellInvocation extends ShellInvocation {
  cleanup(): void;
}

/**
 * Materialize a shell-specific invocation. POSIX shells and PowerShell carry
 * the command in argv/stdin-safe form; cmd.exe gets a private temporary batch
 * file that the caller must clean up after the child closes.
 */
export function prepareShellInvocation(resolved: ResolvedShell, command: string): PreparedShellInvocation {
  if (resolved.shell !== 'cmd') {
    return { ...buildShellInvocation(resolved, command), cleanup: () => {} };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-cmd-'));
  try {
    const batch = path.join(dir, 'run.cmd');
    fs.writeFileSync(batch, buildCmdBatchScript(command), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return {
      ...buildShellInvocation(resolved, command, { cmdBatchFile: batch }),
      cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } },
    };
  } catch (error) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw error;
  }
}

/** Environment that keeps child output plain and UTF-8 across platforms. */
export function childEnv(): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: 'dumb',
    NO_COLOR: '1',
  };
  // Keep PowerShell startup deterministic and offline on every platform.
  base.POWERSHELL_TELEMETRY_OPTOUT = '1';
  base.POWERSHELL_UPDATECHECK = 'Off';
  base.DOTNET_CLI_TELEMETRY_OPTOUT = '1';
  if (process.platform !== 'win32') {
    base.LANG = process.env.LANG || (process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8');
  }
  return base;
}

export function terminateShellProcess(child: ChildProcess): void {
  if (!child.pid) {
    try { child.kill(); } catch { /* already gone */ }
    return;
  }
  if (process.platform === 'win32') {
    // cmd.exe and powershell.exe are process trees; TerminateProcess on the
    // root alone can leave grandchildren holding stdout/stderr pipes open.
    let killer: ChildProcess | null = null;
    try {
      killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => { try { child.kill(); } catch { /* already gone */ } });
    } catch {
      try { child.kill(); } catch { /* already gone */ }
    }
    return;
  }
  // POSIX children are started as their own process group. Killing only the
  // shell can leave grandchildren (sleep, test runners, build workers) alive
  // and holding stdout/stderr open, delaying timeout/cancel for seconds or
  // forever. Signal the whole group, then escalate.
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
      return true;
    } catch {
      try { child.kill(signal); } catch { /* already gone */ }
      return false;
    }
  };
  signalGroup('SIGTERM');
  const escalate = setTimeout(() => {
    signalGroup('SIGKILL');
  }, 2_000);
  escalate.unref();
}

/**
 * Execute a command and resolve with its real outcome. Only a spawn failure
 * rejects; non-zero exits and timeouts are represented in the result so
 * callers can show stdout/stderr before failing.
 */
export function executeShell(command: string, options: ShellExecutionOptions = {}): Promise<ShellExecutionResult> {
  return new Promise((resolve, reject) => {
    let invocation: PreparedShellInvocation;
    try {
      invocation = prepareShellInvocation(resolveShell(options.shell ?? 'auto', options.context), command);
    } catch (error) {
      reject(error);
      return;
    }

    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? 120_000;
    const maxBuffer = options.maxBuffer ?? 10 * 1024 * 1024;
    const env = options.env ?? (options.context?.env ? { ...childEnv(), ...options.context.env } : childEnv());
    let child: ChildProcess;
    try {
      child = spawn(invocation.file, invocation.args, {
        cwd: options.cwd || undefined,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments === true,
        // Own process group on POSIX so timeouts can kill grandchildren too.
        detached: process.platform !== 'win32',
      });
    } catch (error: any) {
      invocation.cleanup();
      reject(new Error(`Failed to start ${invocation.shell}: ${error?.message || error}`));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    let terminationRequested = false;

    const terminate = () => {
      if (terminationRequested) return;
      terminationRequested = true;
      terminateShellProcess(child);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    const collect = (target: Buffer[], chunk: Buffer) => {
      if (settled) return;
      const remaining = maxBuffer - totalBytes;
      if (remaining <= 0) {
        truncated = true;
        terminate();
        return;
      }
      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
        terminate();
      } else {
        target.push(chunk);
        totalBytes += chunk.length;
      }
    };

    child.stdout?.on('data', (chunk: Buffer | string) => collect(stdoutChunks, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer | string) => collect(stderrChunks, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      invocation.cleanup();
      reject(new Error(`Failed to start ${invocation.shell} (${invocation.file}): ${error.message}`));
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      invocation.cleanup();
      resolve({
        shell: invocation.shell,
        file: invocation.file,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: code,
        signal: signal ?? null,
        timedOut,
        truncated,
        durationMs: Date.now() - started,
      });
    });
  });
}

export class ShellCommandError extends Error {
  readonly result: ShellExecutionResult;
  constructor(result: ShellExecutionResult) {
    const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n').slice(-4000);
    const state = result.timedOut
      ? 'timed out'
      : result.exitCode === null
        ? `terminated by ${result.signal || 'unknown signal'}`
        : `exited with code ${result.exitCode}`;
    super(`${result.shell} command ${state}${detail ? `\n${detail}` : ''}`);
    this.name = 'ShellCommandError';
    this.result = result;
  }
}

/**
 * Wrapper for internal callers that expect a rejection on non-zero exit.
 * Throws ShellCommandError carrying stdout, stderr and exitCode.
 */
export async function execShell(command: string, options: ShellExecutionOptions = {}): Promise<ShellExecutionResult> {
  const result = await executeShell(command, options);
  if (result.timedOut || result.exitCode !== 0) throw new ShellCommandError(result);
  return result;
}
