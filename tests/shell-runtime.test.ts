import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SHELL_NAMES, availableShells, buildShellInvocation, executeShell, resolveShell,
  buildCmdBatchScript, prepareShellInvocation,
  type ConcreteShell,
} from '../src/core/shell.js';

const POSIX_TEST_SHELLS: ConcreteShell[] = ['bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'pwsh'];
const WINDOWS_TEST_SHELLS: ConcreteShell[] = ['pwsh', 'powershell', 'cmd'];

const existing = {
  os: 'win32' as const,
  find: (bin: string) => bin === 'cmd.exe' ? 'C:\\Windows\\System32\\cmd.exe' : null,
  exists: () => false,
  env: { SystemRoot: 'C:\\Windows' },
};

describe('shell resolution and argv construction (pure)', () => {
  it('exposes every supported shell in the public enum', () => {
    expect(SHELL_NAMES).toEqual(['auto', 'bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd']);
  });

  it('auto prefers PowerShell 7, then Windows PowerShell, then cmd.exe', () => {
    const pwsh = resolveShell('auto', { ...existing, find: (b) => b === 'pwsh.exe' ? 'C:\\pwsh.exe' : existing.find(b) });
    expect(pwsh.shell).toBe('pwsh');
    const powershell = resolveShell('auto', { ...existing, find: (b) => b === 'powershell.exe' ? 'C:\\powershell.exe' : existing.find(b) });
    expect(powershell.shell).toBe('powershell');
    expect(resolveShell('auto', existing).shell).toBe('cmd');
  });

  it('auto prefers portable POSIX shells, then fish as a last resort', () => {
    const order: ConcreteShell[] = ['bash', 'zsh', 'sh', 'dash', 'ksh', 'fish'];
    for (let i = 0; i < order.length; i++) {
      const installed = new Set<string>(order.slice(i));
      const result = resolveShell('auto', { os: 'posix', find: (b) => installed.has(b) ? `/usr/bin/${b}` : null });
      expect(result.shell).toBe(order[i]);
    }
  });

  it('explicit selection never silently substitutes another shell', () => {
    expect(() => resolveShell('fish', { os: 'posix', find: () => null })).toThrow(/not installed/);
    expect(() => resolveShell('fish', { os: 'win32', find: () => 'C:\\fish.exe' })).toThrow(/not supported/);
    expect(() => resolveShell('cmd', { os: 'posix', find: () => '/bin/cmd' })).toThrow(/not supported/);
    expect(() => resolveShell('powershell', { os: 'posix', find: () => '/bin/powershell' })).toThrow(/not supported/);
    expect(resolveShell('pwsh', { os: 'posix', find: (b) => b === 'pwsh' ? '/usr/local/bin/pwsh' : null }).shell).toBe('pwsh');
  });

  it('builds native login flags for each POSIX shell family', () => {
    const bash = buildShellInvocation(resolveShell('bash', { os: 'posix', find: () => '/bin/bash' }), 'echo "a b"');
    expect(bash.args).toEqual(['-lc', 'echo "a b"']);
    const zsh = buildShellInvocation(resolveShell('zsh', { os: 'posix', find: () => '/bin/zsh' }), 'print hi');
    expect(zsh.args).toEqual(['-lc', 'print hi']);
    const fish = buildShellInvocation(resolveShell('fish', { os: 'posix', find: () => '/usr/bin/fish' }), 'echo hi');
    expect(fish.args).toEqual(['-lc', 'echo hi']);
    for (const name of ['sh', 'dash', 'ksh'] as const) {
      const inv = buildShellInvocation(resolveShell(name, { os: 'posix', find: () => `/bin/${name}` }), 'echo hi');
      expect(inv.args).toEqual(['-c', 'echo hi']);
    }
  });

  it('passes PowerShell commands without shell interpolation and wraps UTF-8 + exit code handling', () => {
    const inv = buildShellInvocation(resolveShell('powershell', { ...existing, find: (b) => b === 'powershell.exe' ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' : null }), 'Write-Output "سلام راوی"; $x = 1');
    expect(inv.args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(inv.args[4], 'base64').toString('utf16le');
    expect(script).toContain('Write-Output "سلام راوی"; $x = 1');
    expect(script).toContain('OutputEncoding');
    expect(script).toContain('exit [int]$__ramcpExit');
    expect(inv.windowsVerbatimArguments).toBeUndefined();
  });

  it('materializes cmd.exe commands in a private UTF-8 batch and passes its path verbatim', () => {
    const command = 'echo "hello world" & echo سلام & exit /b 3';
    const inv = prepareShellInvocation(resolveShell('cmd', existing), command);
    const batchPath = inv.args[4].slice(1, -1);
    expect(inv.shell).toBe('cmd');
    expect(inv.file).toContain('cmd.exe');
    expect(inv.windowsVerbatimArguments).toBe(true);
    expect(inv.args.slice(0, 4)).toEqual(['/d', '/q', '/s', '/c']);
    expect(inv.args[4]).toMatch(/^".+\.cmd"$/);
    expect(fs.readFileSync(batchPath, 'utf8')).toBe(buildCmdBatchScript(command));
    expect(fs.readFileSync(batchPath, 'utf8')).toMatch(/^@echo off\r\nchcp 65001>nul\r\n/);
    expect(fs.readFileSync(batchPath, 'utf8')).toContain('echo سلام');
    expect(inv.cleanup).toBeTypeOf('function');
    inv.cleanup();
    expect(fs.existsSync(path.dirname(batchPath))).toBe(false);
  });

  it('requires cmd.exe commands to be materialized rather than interpolated', () => {
    expect(() => buildShellInvocation(resolveShell('cmd', existing), 'echo unsafe')).toThrow(/must be materialized/);
  });
});

describe('real shell execution on this host', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-shell-real-'));
  afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* already gone */ } });

  const installed = availableShells();
  const candidates = [...new Set([...POSIX_TEST_SHELLS, ...WINDOWS_TEST_SHELLS])];
  for (const shell of candidates) {
    const shouldRun = installed.includes(shell);
    it.skipIf(!shouldRun)(`${shell}: runs shell-specific syntax, UTF-8 and quotes with exit code 0`, async () => {
      const script = successScript(shell);
      const result = await executeShell(script, { shell, cwd: tmp, timeoutMs: 20_000 });
      const stdout = result.stdout.replace(/\r\n/g, '\n');
      expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(stdout).toContain(successMarker(shell));
      expect(stdout).toContain('unicode:سلام');
      // cmd.exe's echo preserves surrounding quotes; POSIX printf does not.
      expect(stdout).toContain(shell === 'cmd' ? 'quote:"a b"' : 'quote:a b');
    }, 20_000);

    it.skipIf(!shouldRun)(`${shell}: preserves non-zero exit code and output before failure`, async () => {
      const result = await executeShell(failureScript(shell), { shell, timeoutMs: 20_000 });
      expect(result.exitCode, `stderr: ${result.stderr}`).toBe(7);
      expect(result.stdout).toContain('before-fail');
      expect(result.timedOut).toBe(false);
    }, 20_000);

    it.skipIf(!shouldRun)(`${shell}: honors cwd`, async () => {
      const result = await executeShell(shell === 'cmd' ? 'cd' : shell === 'pwsh' || shell === 'powershell' ? '(Get-Location).Path' : 'pwd', { shell, cwd: tmp });
      expect(result.exitCode, `stderr: ${result.stderr}`).toBe(0);
      expect(fs.realpathSync.native(result.stdout.trim())).toBe(fs.realpathSync.native(tmp));
    }, 20_000);

    it.skipIf(!shouldRun)(`${shell}: kills the command on timeout instead of hanging`, async () => {
      const started = Date.now();
      const result = await executeShell(timeoutScript(shell), { shell, timeoutMs: 250 });
      const elapsed = Date.now() - started;
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).not.toBe(0);
      expect(elapsed).toBeLessThan(5_000);
    }, 10_000);
  }
});

function successMarker(shell: ConcreteShell): string {
  if (shell === 'cmd') return 'cmd-ok';
  if (shell === 'pwsh' || shell === 'powershell') return `ok:${shell}:`;
  return `ok:${shell}:`;
}

function successScript(shell: ConcreteShell): string {
  switch (shell) {
    case 'bash':
      return `printf 'ok:bash:%s\\n' "$BASH_VERSION"; printf 'unicode:%s\\n' 'سلام'; printf 'quote:%s\\n' 'a b'`;
    case 'zsh':
      return `print -r -- "ok:zsh:$ZSH_VERSION"; print -r -- 'unicode:سلام'; print -r -- 'quote:a b'`;
    case 'fish':
      return `printf 'ok:fish:%s\\n' "$FISH_VERSION"; printf 'unicode:%s\\n' 'سلام'; printf 'quote:%s\\n' 'a b'`;
    case 'sh':
    case 'dash':
    case 'ksh':
      return `printf 'ok:${shell}:%s\\n' "$$"; printf 'unicode:%s\\n' 'سلام'; printf 'quote:%s\\n' 'a b'`;
    case 'powershell':
    case 'pwsh':
      return `Write-Output "ok:${shell}:$($PSVersionTable.PSVersion.Major)"; Write-Output 'unicode:سلام'; Write-Output 'quote:a b'`;
    case 'cmd':
      return 'echo cmd-ok & echo unicode:سلام & echo quote:"a b"';
  }
}

function failureScript(shell: ConcreteShell): string {
  if (shell === 'cmd') return 'echo before-fail & exit /b 7';
  if (shell === 'pwsh' || shell === 'powershell') {
    return "Write-Output 'before-fail'; if ($PSVersionTable.PSEdition -eq 'Desktop' -or $IsWindows) { cmd /c exit 7 } else { sh -c 'exit 7' }";
  }
  return "printf 'before-fail\\n'; exit 7";
}

function timeoutScript(shell: ConcreteShell): string {
  if (shell === 'cmd') return 'ping -n 10 127.0.0.1 >nul';
  if (shell === 'pwsh' || shell === 'powershell') return 'Start-Sleep -Seconds 8';
  return 'sleep 8';
}
