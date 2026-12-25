import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureTailscaleExposure, isValidTailscaleFunnelHostname, localGatewayTarget,
  parseTailscaleExposure, parseTailscaleStatus, releaseTailscaleExposure,
  sameGatewayTarget, startTailscaleTunnel, type TailscaleRunner,
} from '../src/core/tailscale.js';
import { startTunnelProvider } from '../src/core/tunnel-providers.js';
import { getTunnelRecoveryOrder } from '../src/server/run.js';

const HOST = 'my-mac.tail1234.ts.net';
const TARGET = 'http://127.0.0.1:8765';
const tempDirs: string[] = [];

function markerPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramcp-tailscale-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'tailscale', 'ownership.json');
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
  }
});

function ok(stdout: unknown): { code: number; stdout: string; stderr: string; timedOut: boolean } {
  return { code: 0, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: '', timedOut: false };
}

function mapping(target = TARGET, { funnel = true, host = HOST, port = 443 }: { funnel?: boolean; host?: string; port?: number } = {}): any {
  return {
    TCP: { [String(port)]: { HTTPS: true } },
    Web: { [`${host}:${port}`]: { Handlers: { '/': { Proxy: target } } } },
    AllowFunnel: funnel ? { [`${host}:${port}`]: true } : {},
  };
}

function fakeTailscale(opts: { initial?: any; failSetup?: string; failCleanup?: boolean; state?: string; dns?: string } = {}) {
  let config: any = opts.initial ? structuredClone(opts.initial) : {};
  const calls: string[][] = [];
  const runner: TailscaleRunner = async (_file, args) => {
    calls.push([...args]);
    if (args[0] === 'status' && args[1] === '--json') {
      return ok({ BackendState: opts.state ?? 'Running', Self: { DNSName: opts.dns ?? `${HOST}.` } });
    }
    if ((args[0] === 'funnel' || args[0] === 'serve') && args[1] === 'status' && args[2] === '--json') return ok(config);
    if ((args[0] === 'funnel' || args[0] === 'serve') && args.includes('--bg')) {
      if (opts.failSetup) return { code: 1, stdout: '', stderr: opts.failSetup, timedOut: false };
      const target = args[args.length - 1];
      const port = Number(args.find((a) => a.startsWith('--https='))!.split('=')[1]);
      config = mapping(target, { funnel: args[0] === 'funnel', port });
      return ok('Available on the internet');
    }
    if ((args[0] === 'funnel' || args[0] === 'serve') && args.includes('off')) {
      if (opts.failCleanup) return { code: 1, stdout: '', stderr: 'cleanup unavailable', timedOut: false };
      const port = Number(args.find((a) => a.startsWith('--https='))!.split('=')[1]);
      delete config.TCP?.[String(port)];
      for (const key of Object.keys(config.Web || {})) if (key.endsWith(`:${port}`)) delete config.Web[key];
      for (const key of Object.keys(config.AllowFunnel || {})) if (key.endsWith(`:${port}`)) delete config.AllowFunnel[key];
      return ok('');
    }
    throw new Error(`unexpected Tailscale invocation: ${args.join(' ')}`);
  };
  return { runner, calls, config: () => config };
}

describe('Tailscale status and configuration parsing', () => {
  it('reads the node DNS name and strips the trailing root dot', () => {
    expect(parseTailscaleStatus(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'My-Mac.Tail1234.ts.net.' } })))
      .toEqual({ backendState: 'Running', dnsName: 'my-mac.tail1234.ts.net' });
    expect(parseTailscaleStatus('{}')).toEqual({ backendState: 'Unknown', dnsName: null });
    expect(() => parseTailscaleStatus('not json')).toThrow(/invalid status JSON/);
  });

  it('accepts only valid *.ts.net Funnel hostnames', () => {
    expect(isValidTailscaleFunnelHostname(HOST)).toBe(true);
    expect(isValidTailscaleFunnelHostname('box.tail-scale.ts.net')).toBe(true);
    expect(isValidTailscaleFunnelHostname('box.ts.net.evil.example')).toBe(false);
    expect(isValidTailscaleFunnelHostname('box.example.com')).toBe(false);
    expect(isValidTailscaleFunnelHostname('bad_label.ts.net')).toBe(false);
    expect(isValidTailscaleFunnelHostname('-bad.ts.net')).toBe(false);
  });

  it('parses handlers and Funnel visibility for the requested hostname/port only', () => {
    const state = parseTailscaleExposure(JSON.stringify(mapping()), HOST, 443);
    expect(state.handlers).toEqual([{ mount: '/', proxy: TARGET }]);
    expect(state.funnelEnabled).toBe(true);
    expect(state.portOccupied).toBe(true);
    expect(parseTailscaleExposure(JSON.stringify(mapping()), 'other.tail.ts.net', 443).handlers).toEqual([]);
    expect(parseTailscaleExposure(JSON.stringify(mapping()), HOST, 8443).handlers).toEqual([]);
    expect(parseTailscaleExposure('', HOST, 443)).toEqual({ handlers: [], funnelEnabled: false, portOccupied: false });
    expect(() => parseTailscaleExposure('oops', HOST, 443)).toThrow(/invalid serve status JSON/);
  });

  it('normalizes loopback targets and detects equivalent proxy URLs', () => {
    expect(localGatewayTarget(undefined, 8765)).toBe(TARGET);
    expect(localGatewayTarget('0.0.0.0', 8765)).toBe(TARGET);
    expect(localGatewayTarget('localhost', 8765)).toBe(TARGET);
    expect(localGatewayTarget('::', 8765)).toBe(TARGET);
    expect(localGatewayTarget('::1', 8765)).toBe('http://[::1]:8765');
    expect(sameGatewayTarget('http://localhost:8765/', TARGET)).toBe(true);
    expect(sameGatewayTarget('http://127.0.0.1:9999', TARGET)).toBe(false);
    expect(sameGatewayTarget('https://127.0.0.1:8765', TARGET)).toBe(false);
  });
});

describe('Tailscale Funnel/Serve lifecycle (fake CLI state machine)', () => {
  it('exposes a public stable HTTPS URL and removes its own mapping on release', async () => {
    const fake = fakeTailscale();
    const marker = markerPath();
    const logs: string[] = [];
    const exposure = await ensureTailscaleExposure({
      port: 8765, host: '127.0.0.1', bin: '/fake/tailscale', runner: fake.runner, markerPath: marker,
      now: () => new Date('2026-01-02T03:04:05.000Z'), log: (m) => logs.push(m),
    });
    expect(exposure.url).toBe(`https://${HOST}`);
    expect(exposure.ownedByRamcp).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    const ownership = JSON.parse(fs.readFileSync(marker, 'utf8'));
    expect(ownership).toMatchObject({ version: 1, hostname: HOST, httpsPort: 443, target: TARGET, mode: 'funnel', ownerPid: process.pid });
    expect(fake.calls).toContainEqual(['funnel', '--bg', '--yes', '--https=443', TARGET]);
    expect(fake.calls.some((c) => c.includes('reset'))).toBe(false);
    expect(await releaseTailscaleExposure(exposure)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fake.config().Web).toEqual({});
    expect(fake.calls).toContainEqual(['funnel', '--https=443', 'off']);
  });

  it('reuses a pre-existing identical Funnel mapping read-only without touching its marker or config', async () => {
    const fake = fakeTailscale({ initial: mapping() });
    const marker = markerPath();
    const exposure = await ensureTailscaleExposure({ port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: marker });
    expect(exposure.ownedByRamcp).toBe(false);
    expect(fake.calls.some((c) => c.includes('--bg'))).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    expect(await releaseTailscaleExposure(exposure)).toBe(true);
    expect(fake.calls.some((c) => c.includes('off'))).toBe(false);
    expect(fake.config().AllowFunnel[`${HOST}:443`]).toBe(true);
  });

  it('adopts an orphaned ramcp-owned mapping after a crash and cleans it up on the next exit', async () => {
    const fake = fakeTailscale({ initial: mapping() });
    const marker = markerPath();
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({
      version: 1, bin: '/fake/tailscale', hostname: HOST, httpsPort: 443, target: TARGET,
      mode: 'funnel', ownerPid: 999999, createdAt: new Date().toISOString(),
    }));
    const exposure = await ensureTailscaleExposure({ port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: marker });
    expect(exposure.ownedByRamcp).toBe(true);
    expect(fake.calls.some((c) => c.includes('--bg'))).toBe(false);
    expect(await releaseTailscaleExposure(exposure)).toBe(true);
    expect(fake.config().Web).toEqual({});
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('refuses to overwrite a different handler on the same hostname and port', async () => {
    const fake = fakeTailscale({ initial: mapping('http://127.0.0.1:3000') });
    const marker = markerPath();
    await expect(ensureTailscaleExposure({ port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: marker }))
      .rejects.toThrow(/already mapped to another service/);
    expect(fake.calls.some((c) => c.includes('--bg'))).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fake.config().Web[`${HOST}:443`].Handlers['/'].Proxy).toBe('http://127.0.0.1:3000');
  });

  it('refuses to overwrite another TCP/Web service that has no HTTP handler', async () => {
    const fake = fakeTailscale({ initial: { TCP: { '443': { HTTPS: true } } } });
    await expect(ensureTailscaleExposure({ port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: markerPath() }))
      .rejects.toThrow(/already claimed by another/);
    expect(fake.calls.some((c) => c.includes('--bg'))).toBe(false);
  });

  it('does not silently make an existing private Serve mapping public', async () => {
    const fake = fakeTailscale({ initial: mapping(TARGET, { funnel: false }) });
    await expect(ensureTailscaleExposure({ port: 8765, mode: 'funnel', bin: '/fake/tailscale', runner: fake.runner, markerPath: markerPath() }))
      .rejects.toThrow(/private service public/);
    expect(fake.calls.some((c) => c.includes('--bg'))).toBe(false);
  });

  it('does not report a public Funnel mapping as private tailnet-only Serve', async () => {
    const fake = fakeTailscale({ initial: mapping(TARGET, { funnel: true }) });
    await expect(ensureTailscaleExposure({ port: 8765, mode: 'serve', bin: '/fake/tailscale', runner: fake.runner, markerPath: markerPath() }))
      .rejects.toThrow(/currently exposed publicly/);
    expect(fake.calls.some((c) => c.includes('--bg'))).toBe(false);
  });

  it('creates tailnet-only Serve without enabling Funnel and supports custom HTTPS ports', async () => {
    const fake = fakeTailscale();
    const marker = markerPath();
    const exposure = await ensureTailscaleExposure({ port: 8765, mode: 'serve', httpsPort: 8443, bin: '/fake/tailscale', runner: fake.runner, markerPath: marker });
    expect(exposure.url).toBe(`https://${HOST}:8443`);
    expect(fake.calls).toContainEqual(['serve', '--bg', '--yes', '--https=8443', TARGET]);
    expect(fake.config().AllowFunnel?.[`${HOST}:8443`]).toBeUndefined();
    expect(await releaseTailscaleExposure(exposure)).toBe(true);
    expect(fake.calls).toContainEqual(['serve', '--https=8443', 'off']);
  });

  it('rejects unsupported Funnel ports before touching Tailscale', async () => {
    const fake = fakeTailscale();
    await expect(ensureTailscaleExposure({ port: 8765, httpsPort: 9443, bin: '/fake/tailscale', runner: fake.runner, markerPath: markerPath() }))
      .rejects.toThrow(/only supports HTTPS ports/);
    expect(fake.calls).toEqual([]);
  });

  it('reports disconnected Tailscale with an actionable login hint', async () => {
    const fake = fakeTailscale({ state: 'NeedsLogin' });
    await expect(ensureTailscaleExposure({ port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: markerPath() }))
      .rejects.toThrow(/not logged in.*tailscale up/);
    expect(fake.calls).toEqual([['status', '--json']]);
  });

  it('rejects non-ts.net node names', async () => {
    const fake = fakeTailscale({ dns: 'box.example.com.' });
    await expect(ensureTailscaleExposure({ port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: markerPath() }))
      .rejects.toThrow(/usable \*\.ts\.net DNS name/);
  });

  it('surfaces Funnel enablement errors, leaves no marker or mapping, and includes an admin-console hint', async () => {
    const fake = fakeTailscale({ failSetup: 'funnel is not enabled for this tailnet' });
    const marker = markerPath();
    await expect(ensureTailscaleExposure({ port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: marker }))
      .rejects.toThrow(/funnel setup failed.*Tailscale admin console/is);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fake.config()).toEqual({});
  });

  it('keeps the ownership marker when cleanup fails so a later run can retry', async () => {
    const fake = fakeTailscale({ failCleanup: true });
    const marker = markerPath();
    const exposure = await ensureTailscaleExposure({ port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: marker });
    const logs: string[] = [];
    exposure.log = (m) => logs.push(m);
    expect(await releaseTailscaleExposure(exposure)).toBe(false);
    expect(fs.existsSync(marker)).toBe(true);
    expect(logs.join('\n')).toMatch(/marker kept for retry/);
  });
});

describe('stable tunnel handle and supervisor policy', () => {
  it('keeps the same URL during recover() and only releases its own mapping on stop()', async () => {
    const fake = fakeTailscale();
    const marker = markerPath();
    const handle = await startTailscaleTunnel({ port: 8765, host: '127.0.0.1', mode: 'funnel', bin: '/fake/tailscale', runner: fake.runner, markerPath: marker });
    expect(handle.stable).toBe(true);
    expect(handle.child).toBeNull();
    expect(handle.provider).toBe('tailscale');
    const url = handle.url;
    const bgCalls = () => fake.calls.filter((c) => c.includes('--bg')).length;
    expect(bgCalls()).toBe(1);
    await handle.recover!();
    expect(handle.url).toBe(url);
    expect(bgCalls()).toBe(1);
    await handle.stop();
    expect(fs.existsSync(marker)).toBe(false);
    expect(fake.calls.some((c) => c.includes('off'))).toBe(true);
  });

  it('uses API health verification for the stable endpoint and rolls back a failed mapping', async () => {
    const fake = fakeTailscale();
    const marker = markerPath();
    const verified: string[] = [];
    const handle = await startTailscaleTunnel({
      port: 8765, bin: '/fake/tailscale', runner: fake.runner, markerPath: marker,
      expectedVersion: '4.6.12',
      verifyHealth: async (url, version) => { verified.push(`${url}@${version}`); return { healthy: true }; },
    });
    expect(verified).toEqual([`https://${HOST}@4.6.12`]);
    expect(handle.url).toBe(`https://${HOST}`);
    await handle.stop();

    const failingFake = fakeTailscale();
    const failingMarker = markerPath();
    await expect(startTailscaleTunnel({
      port: 8765, bin: '/fake/tailscale', runner: failingFake.runner, markerPath: failingMarker,
      expectedVersion: '4.6.12', healthTimeoutMs: 20,
      verifyHealth: async () => ({ healthy: false, reason: 'DNS not ready' }),
    })).rejects.toThrow(/failed health verification: DNS not ready/);
    expect(failingFake.calls.some((c) => c.includes('off'))).toBe(true);
    expect(fs.existsSync(failingMarker)).toBe(false);
  });

  it('dispatches provider tailscale through the shared provider API', async () => {
    const fake = fakeTailscale();
    const marker = markerPath();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any) => {
      expect(String(input)).toBe(`https://${HOST}/health`);
      return new Response(JSON.stringify({ status: 'ok', service: 'remote-access-mcp', version: '4.6.12' }), { status: 200 });
    }) as typeof fetch;
    try {
      const handle = await startTunnelProvider('tailscale', {
        port: 8765, expectedVersion: '4.6.12', healthTimeoutMs: 100,
        tailscaleBin: '/fake/tailscale', tailscaleRunner: fake.runner, tailscaleMarkerPath: marker,
      });
      expect(handle.provider).toBe('tailscale');
      expect(handle.url).toBe(`https://${HOST}`);
      await handle.stop();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('never rotates a failed stable provider to a random tunnel', () => {
    expect(getTunnelRecoveryOrder('tailscale', 'tailscale')).toEqual(['tailscale']);
    expect(getTunnelRecoveryOrder('tailscale-serve', 'cloudflare')).toEqual(['tailscale-serve']);
    expect(getTunnelRecoveryOrder('cloudflare', 'tailscale')).toEqual(['pinggy', 'localhostrun', 'nport', 'cloudflare']);
  });
});
