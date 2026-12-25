import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  writeRuntimeState, readRuntimeState, clearRuntimeState,
  runtimeStatePath, dataDir,
} from '../src/core/platform.js';
import { dataDirForHome, getFreePort, isolatedEnv } from './helpers.js';

// Point every helper at an isolated HOME so tests never touch real state.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-rt-'));
beforeEach(() => {
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.APPDATA = path.join(tmpHome, 'AppData', 'Roaming');
  if (fs.existsSync(runtimeStatePath())) fs.rmSync(runtimeStatePath());
});
afterAll(() => { try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* gone */ } });

describe('runtime state (live tunnel bookkeeping)', () => {
  it('round-trips a tunnel URL', () => {
    writeRuntimeState({
      pid: process.pid, tunnel_url: 'https://abc-def.trycloudflare.com',
      host: '127.0.0.1', port: 8765, started: new Date().toISOString(),
    });
    const rt = readRuntimeState();
    expect(rt?.tunnel_url).toBe('https://abc-def.trycloudflare.com');
    expect(rt?.pid).toBe(process.pid);
  });

  it('treats a dead pid as stale (returns null)', () => {
    // pid 99999999 does not exist on any realistic system
    writeRuntimeState({
      pid: 999_999_999, host: '127.0.0.1', port: 8765, started: new Date().toISOString(),
    });
    expect(readRuntimeState()).toBeNull();
  });

  it('missing file reads as null', () => {
    expect(readRuntimeState()).toBeNull();
  });

  it('clearRuntimeState removes the file', () => {
    writeRuntimeState({ pid: process.pid, host: '127.0.0.1', port: 8765, started: new Date().toISOString() });
    clearRuntimeState();
    expect(fs.existsSync(runtimeStatePath())).toBe(false);
  });
});

/**
 * The regression this guards against: the gateway used to persist the
 * temporary trycloudflare.com URL into config.json's public_host. On a
 * server with a real domain, one `ramcp tunnel` run wrecked the
 * production connector URL. The live URL must go to runtime.json only,
 * and config.json's public_host must stay untouched.
 */
describe('tunnel never clobbers config', () => {
  it('gateway writes runtime state and cleans it up on exit', async () => {
    const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-rt-live-'));
    const port = await getFreePort();
    const child = spawn(process.execPath, [
      path.resolve(__dirname, '..', 'dist', 'server', 'run.js'),
    ], {
      env: isolatedEnv(cliHome, {
        RAMCP_PORT: String(port),
        RAMCP_TOKEN: 'rt-live-check',
        RAMCP_HOST: '127.0.0.1',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    const closed = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
    const runtimeFile = path.join(dataDirForHome(cliHome), 'runtime.json');
    try {
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(runtimeFile)) {
        if (child.exitCode !== null) throw new Error(`gateway exited before writing runtime state (exit ${child.exitCode}):\n${stderr}\n${stdout}`);
        if (Date.now() > deadline) throw new Error(`gateway did not write runtime state in time: ${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // While running: runtime state exists and config public_host is untouched.
      const rt = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
      expect(rt.pid).toBe(child.pid);
      const cfgFile = findConfig(cliHome);
      if (cfgFile) {
        const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        expect(cfg.public_host).not.toContain('trycloudflare.com');
      }
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 8_000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    // Unix handles the signal and removes runtime.json in its shutdown hook.
    // Windows force-terminates a child; the dead-PID check makes a stale file
    // harmless, so only assert physical cleanup on POSIX.
    if (process.platform !== 'win32') {
      expect(fs.existsSync(runtimeFile)).toBe(false);
    }
    expect(readRuntimeState()).toBeNull();
  }, 15_000);
});

function findConfig(home: string): string | null {
  const candidates = [
    path.join(home, '.config', 'remote-access-mcp', 'config.json'),
    path.join(home, 'AppData', 'Roaming', 'remote-access-mcp', 'config.json'),
    path.join(home, 'Library', 'Application Support', 'remote-access-mcp', 'config.json'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}
