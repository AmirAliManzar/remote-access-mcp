import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { buildApp, type GatewayState } from '../src/server/app.js';
import { availableShells, resolveShell, type ConcreteShell } from '../src/core/shell.js';

const TEST_TOKEN = 'shell-tool-token-123456';
let server: http.Server;
let baseUrl: string;
let rpcId = 0;

beforeAll(async () => {
  const { createGatewayState } = await import('../src/server/app.js');
  const state: GatewayState = createGatewayState();
  state.cfg = {
    host: '127.0.0.1', port: 0, public_host: '', mcp_path: '/mcp', log_level: 'silent',
    audit: { enabled: false, db_path: 'unused.jsonl' }, read_only: false,
    tokens: [{
      id: 'shell', name: 'shell', token: TEST_TOKEN, created: new Date().toISOString(),
      scopes: [], shell_enabled: true, allowed_paths: [], denied_paths: [],
    }],
  };
  state.audit = null;
  const { app } = buildApp(state);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function rpc(method: string, params: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${baseUrl}/${TEST_TOKEN}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await res.text();
  const match = text.match(/data: (.+)$/m);
  return JSON.parse(match ? match[1] : text);
}

async function run(arguments_: Record<string, unknown>): Promise<{ isError: boolean; text: string; raw: any }> {
  const msg = await rpc('tools/call', { name: 'run_command', arguments: arguments_ });
  return { isError: msg.result?.isError === true, text: msg.result?.content?.[0]?.text ?? '', raw: msg };
}

const okScripts: Record<ConcreteShell, string> = {
  bash: 'echo mcp-ok:bash',
  zsh: 'echo mcp-ok:zsh',
  fish: 'echo mcp-ok:fish',
  sh: 'echo mcp-ok:sh',
  dash: 'echo mcp-ok:dash',
  ksh: 'echo mcp-ok:ksh',
  pwsh: "Write-Output 'mcp-ok:pwsh'",
  powershell: "Write-Output 'mcp-ok:powershell'",
  cmd: 'echo mcp-ok:cmd',
};

describe('run_command over MCP', () => {
  it('advertises the shell parameter unconditionally in the tool schema', async () => {
    const msg = await rpc('tools/list', {});
    const tool = msg.result.tools.find((t: any) => t.name === 'run_command');
    expect(tool).toBeTruthy();
    expect(tool.inputSchema.properties.shell).toBeTruthy();
    expect(tool.inputSchema.properties.shell.enum).toEqual(expect.arrayContaining(['auto', 'bash', 'zsh', 'fish', 'pwsh', 'powershell', 'cmd']));
  });

  it('defaults to auto and reports the selected shells from system_info', async () => {
    const result = await run({ command: 'echo auto-shell-ok' });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain('auto-shell-ok');
    const info = await rpc('tools/call', { name: 'system_info', arguments: {} });
    const text = info.result.content[0].text;
    expect(text).toContain(`default_shell: ${resolveShell('auto').shell}`);
    expect(text).toContain('available_shells:');
  });

  const installed = availableShells();
  for (const shell of Object.keys(okScripts) as ConcreteShell[]) {
    it.skipIf(!installed.includes(shell))(`executes shell=${shell} end-to-end and preserves its syntax`, async () => {
      const result = await run({ command: okScripts[shell], shell });
      expect(result.isError, result.text).toBe(false);
      expect(result.text.trim()).toContain(`mcp-ok:${shell}`);
    }, 20_000);
  }

  it('returns isError with the real non-zero exit code', async () => {
    const result = await run({ command: 'node -e "process.exit(7)"' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('exited with code 7');
  });

  it('times out promptly, including child processes, and reports the selected shell', async () => {
    const started = Date.now();
    const result = await run({ command: 'node -e "setTimeout(()=>{},8000)"', timeout_ms: 1000 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('timed out after 1s');
    expect(result.text).toContain(`using ${resolveShell('auto').shell}`);
  }, 10_000);

  it('truncates oversized output with an explicit marker', async () => {
    const result = await run({ command: 'node -e "process.stdout.write(\'x\'.repeat(70000))"' });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/output truncated|context-engine truncated/);
    expect(result.text.length).toBeLessThan(61_000);
  });

  it('rejects a shell that is unsupported on this platform without falling back', async () => {
    const unsupported = process.platform === 'win32' ? 'fish' : 'cmd';
    const result = await run({ command: 'echo should-not-run', shell: unsupported });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`Shell "${unsupported}" is not supported on this platform`);
  });
});
