import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getFreePort, isolatedEnv } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_JS = path.resolve(__dirname, '..', 'dist', 'server', 'run.js');

/**
 * The dist/ output must boot under plain Node ESM — no bundler, no tsx,
 * no require() leakage. This test exists because exactly that class of
 * bug shipped once: tests passed under vitest (CJS interop) while the
 * production service crash-looped under pure ESM.
 */
describe('production boot (pure ESM)', () => {
  it('dist/server/run.js boots and stays alive', async () => {
    expect(fs.existsSync(RUN_JS)).toBe(true);
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-boot-'));
    const port = await getFreePort();

    const child = spawn(process.execPath, [RUN_JS], {
      env: isolatedEnv(tmpHome, {
        RAMCP_TOKEN: 'boot-check-token',
        RAMCP_PORT: String(port),
        RAMCP_HOST: '127.0.0.1',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    // Give it 2s to boot, then check it is STILL running (not crashed)
    await new Promise((r) => setTimeout(r, 2000));
    const stillAlive = child.exitCode === null && !child.killed;
    child.kill('SIGTERM');
    await Promise.race([closed, new Promise((r) => setTimeout(r, 5_000))]);
    if (child.exitCode === null) child.kill('SIGKILL');

    expect(stillAlive).toBe(true);
    expect(child.exitCode).not.toBeNull();
    expect(stderr).not.toContain('ReferenceError');
  }, 15_000);
});
