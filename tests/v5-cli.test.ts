import { describe, it, expect, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPathForHome, dataDirForHome, isolatedEnv } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '..', 'dist', 'main.js');
let tmpHome: string;

beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-v5-cli-')); });

function cli(args: string[], options: { cwd?: string; extraEnv?: NodeJS.ProcessEnv } = {}): { code: number; out: string } {
  try {
    const out = execFileSync('node', [CLI, ...args], {
      encoding: 'utf8', cwd: options.cwd || tmpHome,
      env: isolatedEnv(tmpHome, { RAMCP_TOKEN: '', DANA_AUTH_TOKEN: '', ...options.extraEnv }),
    });
    return { code: 0, out };
  } catch (e: any) {
    return { code: e.status ?? 1, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

const cfg = () => JSON.parse(fs.readFileSync(configPathForHome(tmpHome), 'utf8'));

describe('v5 CLI: read-only commands have no initialization side effects', () => {
  it('status/url/doctor/audit/token list do not create config or token', () => {
    for (const args of [['status'], ['url'], ['doctor'], ['audit'], ['token', 'list'], ['schedule', 'list']]) {
      const result = cli(args);
      if (args[0] !== 'schedule') expect(result.code, args.join(' ')).toBe(1);
      expect(result.out, args.join(' ')).toMatch(/not initialized|no scheduled tasks|\[no scheduled/);
      expect(fs.existsSync(configPathForHome(tmpHome)), `side effect from ${args.join(' ')}`).toBe(false);
    }
  });
});

describe('v5 CLI: validated token and config operations', () => {
  beforeEach(() => { expect(cli(['init']).code).toBe(0); });

  it('rejects invalid token roles, limits, expiry, approval and scopes', () => {
    const invalid = [
      ['token', 'add', '--name', 'bad-role', '--role', 'auditorr'],
      ['token', 'add', '--name', 'bad-rpm', '--rpm', 'abc'],
      ['token', 'add', '--name', 'zero-rpm', '--rpm', '0'],
      ['token', 'add', '--name', 'bad-date', '--expires', 'not-a-date'],
      ['token', 'add', '--name', 'old-date', '--expires', '2000-01-01'],
      ['token', 'add', '--name', 'bad-approval', '--approval', 'yes'],
      ['token', 'add', '--name', 'bad-scope', '--scopes', 'filesystem,typo'],
    ];
    for (const args of invalid) expect(cli(args).code, args.join(' ')).toBe(1);
    expect(cfg().tokens).toHaveLength(1);
    const ok = cli(['token', 'add', '--name', 'valid', '--role', 'auditor', '--rpm', '30', '--expires', '2099-01-01', '--approval', 'required', '--scopes', 'shell']);
    expect(ok.code).toBe(0);
    const token = cfg().tokens.find((t: any) => t.name === 'valid');
    expect(token).toMatchObject({ role: 'auditor', max_requests_per_minute: 30, approval_mode: 'approval-required', scopes: ['shell'] });
    expect(Number.isFinite(new Date(token.expires).getTime())).toBe(true);
  });

  it('token revoke requires an explicit selector', () => {
    expect(cli(['token', 'add', '--name', 'second']).code).toBe(0);
    const missing = cli(['token', 'revoke']);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain('explicit token');
    expect(cfg().tokens).toHaveLength(2);
  });

  it('validates config import, leaves existing config untouched and backs up valid replacement', () => {
    const before = fs.readFileSync(configPathForHome(tmpHome), 'utf8');
    const bad = path.join(tmpHome, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify({ tokens: [{ id: 'x', name: 'n', token: 'short', created: 'now', scopes: [], shell_enabled: false, allowed_paths: [], denied_paths: [] }] }));
    const rejected = cli(['config', 'import', bad]);
    expect(rejected.code).toBe(1);
    expect(rejected.out).toContain('Import rejected');
    expect(fs.readFileSync(configPathForHome(tmpHome), 'utf8')).toBe(before);
    expect(fs.readdirSync(dataDirForHome(tmpHome)).some((name) => name.startsWith('config.json.bak-'))).toBe(false);
    const good = path.join(tmpHome, 'good.json');
    fs.writeFileSync(good, before);
    expect(cli(['config', 'import', good]).code).toBe(0);
    expect(fs.readdirSync(dataDirForHome(tmpHome)).some((name) => name.startsWith('config.json.bak-'))).toBe(true);
  });

  it('export forces mode 0600 on an existing output and defaults outside the working directory', () => {
    const out = path.join(tmpHome, 'existing.json');
    fs.writeFileSync(out, 'old');
    expect(cli(['config', 'export', '--out', out]).code).toBe(0);
    if (process.platform !== 'win32') expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    const work = path.join(tmpHome, 'work');
    fs.mkdirSync(work);
    const local = path.join(work, 'ramcp-export.json');
    fs.writeFileSync(local, 'do not overwrite');
    expect(cli(['config', 'export'], { cwd: work }).code).toBe(0);
    expect(fs.readFileSync(local, 'utf8')).toBe('do not overwrite');
    const homeBackup = path.join(tmpHome, 'ramcp-export.json');
    expect(fs.existsSync(homeBackup)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(homeBackup).mode & 0o777).toBe(0o600);
  });
});

describe('v5 CLI: audit, webhooks and schedule validation', () => {
  beforeEach(() => { expect(cli(['init']).code).toBe(0); });

  it('rejects invalid audit filters and fails closed when audit is disabled', () => {
    expect(cli(['audit', '--since', 'not-a-date']).code).toBe(1);
    expect(cli(['audit', '--limit', 'abc']).code).toBe(1);
    expect(cli(['audit', '--limit', '-1']).code).toBe(1);
    const config = cfg();
    config.audit.enabled = false;
    fs.writeFileSync(configPathForHome(tmpHome), JSON.stringify(config));
    expect(cli(['audit', 'chain']).code).toBe(2);
    const json = cli(['audit', '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual([]);
  });

  it('rejects webhook events that can never fire and removes misleading stats', () => {
    expect(cli(['webhook', 'add', '--url', 'https://hooks.example.test/x', '--events', 'tool.error,typo.event']).code).toBe(1);
    expect(cfg().webhooks).toHaveLength(0);
    expect(cli(['webhook', 'add', '--url', 'https://hooks.example.test/x', '--events', 'tool.error']).code).toBe(0);
    const list = cli(['webhook', 'list']);
    expect(list.code).toBe(0);
    expect(list.out).not.toContain('session stats');
  });

  it('reports corrupt schedules and rejects unsupported subcommands', () => {
    fs.mkdirSync(dataDirForHome(tmpHome), { recursive: true });
    const file = path.join(dataDirForHome(tmpHome), 'schedule.json');
    fs.writeFileSync(file, '{not valid json');
    expect(cli(['schedule', 'list']).code).toBe(1);
    fs.writeFileSync(file, '[]');
    expect(cli(['schedule', 'list']).code).toBe(0);
    expect(cli(['schedule', 'remove', 'x']).code).toBe(1);
  });
});
