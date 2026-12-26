import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { resolveReal, isPathAllowed } from '../src/core/policy.js';
import { redactArgs } from '../src/core/audit.js';
import { RateLimiter } from '../src/core/rate-limit.js';
import { resolvePublicHost, safeHttpRequest, isBlockedIpLiteral, stripIpv6Brackets } from '../src/core/network-guard.js';
import { classifyGitArgs } from '../src/tools/git.js';
import { registerGitTools } from '../src/tools/git.js';
import { execFileSync } from 'node:child_process';
import { validateSql } from '../src/tools/sqlite.js';
import { splitRedisCommand } from '../src/tools/database.js';
import { registerFilesystemTools } from '../src/tools/filesystem.js';
import { registerPluginTools } from '../src/tools/plugins.js';
import { registerShellTools } from '../src/tools/shell.js';
import { registerJobTools } from '../src/tools/jobs.js';
import { registerScheduleTools, scheduledTaskDenial, type ScheduledTask } from '../src/tools/schedule.js';
import { registerSqliteTools } from '../src/tools/sqlite.js';
import { TaskEngine } from '../src/core/task-engine.js';
import { createRule, clearAutomationRulesForTests, dispatchAutomationEvent } from '../src/core/automation-engine.js';
import { dataDir } from '../src/core/platform.js';
import { buildApp, createGatewayState } from '../src/server/app.js';
import { parseDirectServerArgs } from '../src/server/run.js';
import { compareVersions } from '../src/cli/main.js';

/** Capture registered handlers without starting an MCP transport. */
function harness(register: (server: any, ctx: any) => void, token: Record<string, unknown> = {}) {
  const handlers = new Map<string, (args: any) => Promise<any>>();
  const server = { registerTool(name: string, _config: any, handler: any) { handlers.set(name, handler); } };
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-v5-'));
  const ctx: any = {
    cfg: { tokens: [] },
    token: {
      id: 't1', name: 'test', token: 'test-token-v5-0123456789', created: new Date().toISOString(),
      scopes: [], shell_enabled: false, allowed_paths: [source], denied_paths: [], ...token,
    },
    readOnly: false, persist() {}, audit() {}, invokeTool: async () => ({ content: [] }),
  };
  ctx.cfg.tokens = [ctx.token];
  register(server, ctx);
  return { handlers, source, ctx };
}

const cleanups: Array<() => void> = [];
afterAll(() => { for (const fn of cleanups.reverse()) fn(); });

describe('v5 path, network and parsing guards', () => {
  it('denies a dangling symlink whose target is outside the allowed tree', () => {
    const allowed = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-v5-allowed-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-v5-outside-'));
    const link = path.join(allowed, 'dangling');
    try {
      fs.symlinkSync(path.join(outside, 'new-file.txt'), link);
    } catch { return; } // unprivileged Windows may not permit symlinks
    const policy = { allowed_paths: [allowed], denied_paths: [], shell_enabled: false };
    expect(isPathAllowed(policy, link)).toBe(false);
    expect(resolveReal(link)).toBe(path.join(fs.realpathSync(outside), 'new-file.txt'));
    // Existing normal missing-file behavior remains inside the allowed root.
    expect(isPathAllowed(policy, path.join(allowed, 'missing', 'child.txt'))).toBe(true);
  });

  it('parses IPv6 forms and blocks loopback, mapped, NAT64 and reserved targets', async () => {
    expect(stripIpv6Brackets('[::1]')).toBe('::1');
    for (const ip of ['[::1]', '::1', '[::ffff:127.0.0.1]', '::ffff:7f00:1', '64:ff9b::7f00:1', 'fc00::1', 'fe80::1', '127.0.0.1', '10.1.2.3', '169.254.169.254', '100.64.0.1', '224.0.0.1']) {
      expect(isBlockedIpLiteral(ip), ip).toBe(true);
    }
    expect(isBlockedIpLiteral('93.184.216.34')).toBe(false);
    expect(isBlockedIpLiteral('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    await expect(resolvePublicHost('[::1]')).rejects.toThrow(/Refusing/);
    await expect(resolvePublicHost('rebind.example', async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }])).rejects.toThrow(/non-public/);
    await expect(resolvePublicHost('public.example', async () => [{ address: '93.184.216.34', family: 4 }])).resolves.toEqual({ host: 'public.example', address: '93.184.216.34', family: 4 });
    await expect(safeHttpRequest('http://[::ffff:127.0.0.1]:8765/health')).rejects.toThrow(/internal\/private|Refusing/);
  });

  it('redacts secrets at any nesting depth and keeps ordinary arguments', () => {
    const out = JSON.parse(redactArgs({
      url: 'https://example.test', headers: { Authorization: 'Bearer TOPSECRET', 'X-Trace': 'ok' },
      actions: [{ tool: 'http_request', args: { password: 'hunter2', apiKey: 'k', nested: { cookie: 's' } } }],
    }));
    expect(JSON.stringify(out)).not.toMatch(/TOPSECRET|hunter2|"cookie":"s"|"apiKey":"k"/);
    expect(out.headers['X-Trace']).toBe('ok');
    expect(out.url).toBe('https://example.test');
  });

  it('enforces an exact per-minute rate bucket', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
      const limiter = new RateLimiter(120, 2);
      const answers = Array.from({ length: 11 }, () => limiter.allowWithLimit('token', 10));
      expect(answers.filter(Boolean)).toHaveLength(10);
      expect(answers[10]).toBe(false);
      vi.advanceTimersByTime(6000);
      expect(limiter.allowWithLimit('token', 10)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('validates git verbs and SQL keywords without blocking strings/comments', () => {
    expect(classifyGitArgs(['status', '--short']).error).toBeUndefined();
    expect(classifyGitArgs(['branch', '--list']).mutates).toBe(false);
    expect(classifyGitArgs(['branch', 'new-name']).mutates).toBe(true);
    expect(classifyGitArgs(['add', 'file.ts']).mutates).toBe(true);
    for (const args of [['bisect', 'run', './evil'], ['config', '--file', '/tmp/x'], ['rebase', '--exec', 'sh'], ['archive', '--output=/tmp/x'], ['diff', '--no-index', '/etc/passwd', '/tmp/x'], ['clone', 'https://example.test/x'], ['remote', 'add', 'origin', 'x'], ['--exec-path=/tmp']]) {
      expect(classifyGitArgs(args).error, args.join(' ')).toBeTruthy();
    }
    expect(validateSql('SELECT 1;')).toBeNull();
    expect(validateSql("INSERT INTO t VALUES('attach');")).toBeNull();
    expect(validateSql('SELECT load_extension(\'/tmp/evil.so\')')).toMatch(/not allowed/);
    expect(validateSql("VACUUM INTO '/tmp/outside.db'")).toMatch(/VACUUM INTO/);
    expect(splitRedisCommand('SET "hello world" \'a b\' plain')).toEqual(['SET', 'hello world', 'a b', 'plain']);
    expect(() => splitRedisCommand('GET "unterminated')).toThrow(/unterminated/);
  });

  it('parses direct service launch flags including provider and Tailscale port', () => {
    expect(parseDirectServerArgs(['--tunnel', '--provider', 'tailscale', '--tailscale-port', '8443', '--read-only'])).toMatchObject({ tunnel: true, tunnelProvider: 'tailscale', tailscaleHttpsPort: 8443, readOnly: true });
    expect(parseDirectServerArgs(['--stable', '--port=9000'])).toMatchObject({ tunnel: true, tunnelProvider: 'tailscale', port: 9000 });
    expect(() => parseDirectServerArgs(['--port', '0'])).toThrow();
    expect(() => parseDirectServerArgs(['--provider', 'bogus'])).toThrow();
  });

  it('compares versions without downgrading newer builds', () => {
    expect(compareVersions('5.0.0', '5.0.0')).toBe(0);
    expect(compareVersions('5.0.1', '5.0.0')).toBe(1);
    expect(compareVersions('5.0.0', '5.0.1')).toBe(-1);
    expect(compareVersions('5.0.0', '5.0.0-beta.1')).toBe(1);
    expect(compareVersions('not-a-version', '5.0.0')).toBeNull();
  });
});

describe('v5 filesystem, plugin, approval and job guards', () => {
  it('edit_file treats dollar replacement patterns literally', async () => {
    const { handlers, source } = harness(registerFilesystemTools);
    const file = path.join(source, 'price.txt');
    fs.writeFileSync(file, 'PRICE\n');
    const result = await handlers.get('edit_file')!({ path: file, old_text: 'PRICE', new_text: '$& $$ $1', all: false });
    expect(result.isError).not.toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('$& $$ $1\n');
  });

  it('read-only tokens can inspect Git but the handler refuses mutating verbs', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-v5-git-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const { handlers, ctx } = harness(registerGitTools, { allowed_paths: [repo], shell_enabled: true, read_only: true });
    ctx.readOnly = true;
    const status = await handlers.get('git')!({ repo_path: repo, args: ['status', '--short'] });
    expect(status.isError).not.toBe(true);
    const commit = await handlers.get('git')!({ repo_path: repo, args: ['commit', '-m', 'should not run'] });
    expect(commit.isError).toBe(true);
    expect(commit.content[0].text).toMatch(/read-only/);
  });

  it('plugin_remove rejects traversal names and non-admin tokens', async () => {
    const { handlers, source } = harness(registerPluginTools, { role: 'admin' });
    fs.mkdirSync(dataDir(), { recursive: true });
    const sentinel = path.join(dataDir(), 'v5-sentinel.txt');
    fs.writeFileSync(sentinel, 'keep');
    await expect(handlers.get('plugin_remove')!({ name: '..' })).rejects.toThrow(/Invalid plugin name/);
    expect(fs.existsSync(sentinel)).toBe(true);
    const nonAdmin = harness(registerPluginTools, { allowed_paths: [source] });
    fs.writeFileSync(path.join(source, 'index.js'), 'export async function register() {}\n');
    fs.writeFileSync(path.join(source, 'manifest.json'), JSON.stringify({ name: 'admin-test', version: '1.0.0', entry: 'index.js' }));
    await expect(nonAdmin.handlers.get('plugin_install')!({ source })).rejects.toThrow(/admin role/);
    fs.rmSync(sentinel, { force: true });
  });

  it('refuses self-approval and background bypasses', async () => {
    const approvalsFile = path.join(dataDir(), 'approvals.json');
    fs.rmSync(approvalsFile, { force: true });
    const shell = harness(registerShellTools, { shell_enabled: true, approval_mode: 'approval-required' });
    const first = await shell.handlers.get('run_command')!({ command: 'echo approval-test', cwd: shell.source, shell: 'auto', timeout_ms: 5000 });
    expect(first.isError).toBe(true);
    const id = /approval_id=([a-z0-9-]+)/.exec(first.content[0].text)![1];
    const self = await shell.handlers.get('approval_decide')!({ id, approved: true });
    expect(self.isError).toBe(true);
    expect(self.content[0].text).toContain('admin or deployer');
    const jobs = harness(registerJobTools, { shell_enabled: true, approval_mode: 'approval-required' });
    expect((await jobs.handlers.get('run_background')!({ command: 'echo no', shell: 'auto', timeout_ms: 1000, max_attempts: 1 })).isError).toBe(true);
    expect((await jobs.handlers.get('run_parallel')!({ commands: ['echo no'], shell: 'auto' })).isError).toBe(true);
    fs.rmSync(approvalsFile, { force: true });
  });

  it('schedules enforce allowlist/approval, isolate owners and skip legacy rows', async () => {
    const scheduleFile = path.join(dataDir(), 'schedule.json');
    fs.rmSync(scheduleFile, { force: true });
    const approval = harness(registerScheduleTools, { shell_enabled: true, approval_mode: 'approval-required' });
    expect((await approval.handlers.get('schedule_command')!({ command: 'echo no', shell: 'auto', every_seconds: 60 })).isError).toBe(true);
    const a = harness(registerScheduleTools, { shell_enabled: true, command_allowlist: ['echo'] });
    expect((await a.handlers.get('schedule_command')!({ command: 'echo ok; uname', shell: 'auto', every_seconds: 60 })).isError).toBe(true);
    const future = new Date(Date.now() + 3600_000).toISOString();
    const created = await a.handlers.get('schedule_command')!({ command: 'echo owned', shell: 'auto', run_at: future });
    expect(created.isError).not.toBe(true);
    const id = /Scheduled task ([a-z0-9]+)/.exec(created.content[0].text)![1];
    const b = harness(registerScheduleTools, { shell_enabled: true, token: 'other-token-v5-0123456789', id: 't2' });
    expect((await b.handlers.get('list_scheduled_tasks')!({})).content[0].text).toContain('no scheduled tasks');
    expect((await b.handlers.get('cancel_scheduled_task')!({ id })).isError).toBe(true);
    expect((await a.handlers.get('cancel_scheduled_task')!({ id })).isError).not.toBe(true);
    // Runtime eligibility is shared by the server ticker and tested directly:
    // legacy ownerless rows and tokens whose live policy was narrowed are refused.
    const legacy: ScheduledTask = { id: 'legacy', command: 'echo legacy', created: new Date().toISOString(), enabled: true, next_run: future, run_at: future };
    const owner = a.ctx.token;
    const owned: ScheduledTask = { ...legacy, ownerFingerprint: 'placeholder' };
    const fp = (await import('../src/core/audit.js')).AuditLog.fingerprint(owner.token);
    owned.ownerFingerprint = fp;
    expect(scheduledTaskDenial(legacy, { tokens: [owner] })).toMatch(/owner token/);
    expect(scheduledTaskDenial(owned, { tokens: [owner] })).toBeNull();
    expect(scheduledTaskDenial(owned, { tokens: [] })).toMatch(/owner token/);
    expect(scheduledTaskDenial(owned, { tokens: [owner], read_only: true })).toMatch(/read-only/);
    expect(scheduledTaskDenial(owned, { tokens: [{ ...owner, shell_enabled: false }] })).toMatch(/shell is disabled/);
    expect(scheduledTaskDenial(owned, { tokens: [{ ...owner, approval_mode: 'approval-required' }] })).toMatch(/approval is required/);
    expect(scheduledTaskDenial({ ...owned, command: 'uname -a' }, { tokens: [owner] })).toMatch(/allowlist/);
    expect(scheduledTaskDenial(owned, { tokens: [{ ...owner, scopes: ['filesystem'] }] })).toMatch(/scopes/);
    fs.rmSync(scheduleFile, { force: true });
  });
});

describe('v5 SQLite, task and automation semantics', () => {
  it('prepares one SQLite statement and refuses multi-statement/VACUUM escapes', async () => {
    const { handlers, source } = harness(registerSqliteTools);
    const dbPath = path.join(source, 'test.db');
    const { default: Database } = await import('better-sqlite3');
    const db = new (Database as any)(dbPath);
    db.exec('CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (1);');
    db.close();
    const multi = await handlers.get('sqlite_query')!({ db_path: dbPath, sql: 'INSERT INTO t VALUES (2); DROP TABLE t; -- pragma' });
    expect(multi.isError).toBe(true);
    expect(multi.content[0].text).toMatch(/more than one statement/);
    const vacuum = await handlers.get('sqlite_query')!({ db_path: dbPath, sql: "VACUUM INTO '/tmp/outside.db'" });
    expect(vacuum.isError).toBe(true);
    const insert = await handlers.get('sqlite_query')!({ db_path: dbPath, sql: 'INSERT INTO t VALUES (3)' });
    expect(insert.isError).not.toBe(true);
    expect(insert.content[0].text).toContain('changes: 1');
    const rows = await handlers.get('sqlite_query')!({ db_path: dbPath, sql: 'SELECT count(*) AS n FROM t' });
    expect(JSON.parse(rows.content[0].text)[0].n).toBe(2);
  });

  it('task autonomy uses central mutation classification and supervised resume requires approval', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-v5-task-'));
    const calls: string[] = [];
    const engine = new TaskEngine('task-v5-token', async (name) => { calls.push(name); return { content: [{ type: 'text', text: 'ok' }] }; }, { dataDirectory: dir });
    const readonly = engine.create({ goal: 'not allowed', autonomy: 'readonly', actions: [{ id: 'a', tool: 'automation_create', arguments: {} }] });
    const readonlyResult = await engine.run(readonly.id);
    expect(readonlyResult.state).toBe('failed');
    expect(calls).toHaveLength(0);
    const supervised = engine.create({ goal: 'approve me', autonomy: 'supervised', actions: [{ id: 'a', tool: 'write_file', arguments: { path: '/tmp/x', content: 'x' } }] });
    expect((await engine.run(supervised.id)).state).toBe('awaiting_approval');
    await expect(engine.resume(supervised.id)).rejects.toThrow(/cannot be resumed from awaiting_approval/);
    expect(calls).toHaveLength(0);
    expect((await engine.approve(supervised.id)).state).toBe('completed');
    // Simulate a crash after an action was marked running.
    const crashed = engine.create({ goal: 'recover', autonomy: 'safe', actions: [{ id: 'a', tool: 'read_file', arguments: { path: '/tmp/x' } }] });
    const file = path.join(dir, 'tasks.json');
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    const row = rows.find((r: any) => r.id === crashed.id);
    row.state = 'executing'; row.actions[0].status = 'running';
    fs.writeFileSync(file, JSON.stringify(rows));
    const recovered = await Promise.race([engine.resume(crashed.id), new Promise((_, reject) => setTimeout(() => reject(new Error('resume hung')), 1500))]) as any;
    expect(recovered.state).toBe('completed');
  });

  it('manual automation trigger runs interval rules after conditions', async () => {
    clearAutomationRulesForTests();
    const rule = createRule({
      name: 'manual interval', tokenFingerprint: 'fp', enabled: true,
      trigger: { type: 'interval', intervalSeconds: 60 }, conditions: [], actions: [{ tool: 'system_info', args: {} }], nextRun: new Date(Date.now() + 60_000).toISOString(),
    });
    let called = 0;
    await dispatchAutomationEvent({ type: 'interval', tokenFingerprint: 'fp', ts: Date.now(), manual: true, origin: 'external', depth: 0 }, async () => { called++; });
    expect(called).toBe(1);
    await dispatchAutomationEvent({ type: 'interval', tokenFingerprint: 'fp', ts: Date.now(), origin: 'external', depth: 0 }, async () => { called++; });
    expect(called).toBe(1);
    clearAutomationRulesForTests();
    expect(rule.id).toBeTruthy();
  });
});

describe('v5 gateway payload integrity', () => {
  it('download_file keeps base64 JSON intact beyond the generic context limit', async () => {
    const server = http.createServer();
    const state = createGatewayState();
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-v5-download-'));
    const token = 'download-v5-token-0123456789';
    state.cfg = {
      host: '127.0.0.1', port: 0, public_host: '', mcp_path: '/mcp', log_level: 'silent',
      audit: { enabled: false, db_path: path.join(source, 'audit.jsonl') }, read_only: false,
      tokens: [{ id: 'dl', name: 'dl', token, created: new Date().toISOString(), scopes: [], shell_enabled: false, allowed_paths: [source], denied_paths: [] }],
    };
    state.audit = null;
    const { app } = buildApp(state);
    server.on('request', app);
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const original = crypto.randomBytes(30 * 1024);
      const file = path.join(source, 'blob.bin');
      fs.writeFileSync(file, original);
      const res = await fetch(`http://127.0.0.1:${port}/${token}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'download_file', arguments: { path: file } } }),
      });
      const raw = await res.text();
      const m = raw.match(/data: (.+)$/m);
      const message = JSON.parse(m ? m[1] : raw);
      expect(message.result?.isError).not.toBe(true);
      const payload = JSON.parse(message.result.content[0].text);
      expect(payload.data.length).toBeGreaterThan(32_000);
      expect(Buffer.from(payload.data, 'base64').equals(original)).toBe(true);
      expect(payload.sha256).toBe(crypto.createHash('sha256').update(original).digest('hex'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
