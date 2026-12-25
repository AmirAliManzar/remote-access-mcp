import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, which } from './platform.js';
import type { TunnelHandle } from './tunnel.js';

/**
 * Stable HTTPS endpoint through Tailscale Funnel (public) or Serve
 * (tailnet-only). Tailscale owns DNS, TLS and reconnection; this module only
 * manages the node's Serve config and never kills/restarts tailscaled.
 *
 * Cleanup is deliberately ownership-aware: a mapping created by ramcp is
 * removed on clean shutdown, while a pre-existing identical mapping configured
 * by the operator is reused read-only. We never call `tailscale funnel reset`,
 * because that would erase unrelated services on the same node.
 */

export type TailscaleMode = 'funnel' | 'serve';
export const TAILSCALE_FUNNEL_PORTS = [443, 8443, 10000] as const;

export interface TailscaleCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type TailscaleRunner = (file: string, args: string[], timeoutMs: number) => Promise<TailscaleCommandResult>;

export interface TailscaleStatus {
  backendState: string;
  dnsName: string | null;
}

export interface TailscaleWebHandler {
  mount: string;
  /** Proxy URL for reverse-proxy handlers; null for file/text handlers. */
  proxy: string | null;
}

export interface TailscaleExposureState {
  handlers: TailscaleWebHandler[];
  funnelEnabled: boolean;
  /** Any Serve entry (TCP/Web) already claims this HTTPS port. */
  portOccupied: boolean;
}

export interface TailscaleOwnership {
  version: 1;
  bin: string;
  hostname: string;
  httpsPort: number;
  target: string;
  mode: TailscaleMode;
  ownerPid: number;
  createdAt: string;
}

export interface TailscaleEnsureOptions {
  port: number;
  host?: string;
  mode?: TailscaleMode;
  httpsPort?: number;
  bin?: string;
  runner?: TailscaleRunner;
  markerPath?: string;
  log?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export interface TailscaleExposure {
  url: string;
  bin: string;
  mode: TailscaleMode;
  hostname: string;
  httpsPort: number;
  target: string;
  ownedByRamcp: boolean;
  markerPath: string;
  runner: TailscaleRunner;
  log: (message: string) => void;
}

export const runTailscaleCli: TailscaleRunner = (file, args, timeoutMs) => new Promise((resolve) => {
  execFile(file, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  }, (error: any, stdout, stderr) => {
    const timedOut = Boolean(error?.killed && (error?.signal === 'SIGTERM' || error?.signal === 'SIGKILL'));
    resolve({
      code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
      stdout: String(stdout || ''),
      stderr: String(stderr || ''),
      timedOut,
    });
  });
});

/** Find the Tailscale CLI, including GUI installs whose bin dir is not on PATH. */
export function resolveTailscaleBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.RAMCP_TAILSCALE_BIN;
  if (override) {
    if (override.includes('/') || override.includes('\\')) return fs.existsSync(override) ? override : null;
    return which(override) || null;
  }
  const fromPath = process.platform === 'win32'
    ? (which('tailscale.exe') || which('tailscale'))
    : which('tailscale');
  if (fromPath) return fromPath;

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = process.platform === 'win32'
    ? [
        path.join(programFiles, 'Tailscale', 'tailscale.exe'),
        path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe'),
        path.join(localAppData, 'Tailscale', 'tailscale.exe'),
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
          path.join(home, 'Applications', 'Tailscale.app', 'Contents', 'MacOS', 'Tailscale'),
          '/opt/homebrew/bin/tailscale',
          '/usr/local/bin/tailscale',
        ]
      : [
          '/usr/bin/tailscale',
          '/usr/local/bin/tailscale',
          '/usr/sbin/tailscale',
          '/snap/bin/tailscale',
        ];
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* next */ }
  }
  return null;
}

export function parseTailscaleStatus(jsonText: string): TailscaleStatus {
  let raw: any;
  try { raw = JSON.parse(jsonText); }
  catch { throw new Error('Tailscale returned invalid status JSON.'); }
  const dnsValue = typeof raw?.Self?.DNSName === 'string' ? raw.Self.DNSName.trim().replace(/\.$/, '').toLowerCase() : '';
  return {
    backendState: typeof raw?.BackendState === 'string' ? raw.BackendState : 'Unknown',
    dnsName: dnsValue || null,
  };
}

/** A Funnel address must be an HTTPS name in the tailnet's *.ts.net domain. */
export function isValidTailscaleFunnelHostname(hostname: string): boolean {
  if (!/\.ts\.net$/i.test(hostname) || hostname.length > 253) return false;
  return hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

export function parseTailscaleExposure(
  jsonText: string,
  hostname: string,
  httpsPort: number,
): TailscaleExposureState {
  const empty: TailscaleExposureState = { handlers: [], funnelEnabled: false, portOccupied: false };
  if (!jsonText.trim()) return empty;
  let raw: any;
  try { raw = JSON.parse(jsonText); }
  catch { throw new Error('Tailscale returned invalid serve status JSON.'); }
  if (!raw || typeof raw !== 'object') return empty;

  const wantHost = hostname.toLowerCase();
  const portKey = String(httpsPort);
  const web = raw.Web && typeof raw.Web === 'object' ? raw.Web : {};
  const webKey = Object.keys(web).find((key) => key.toLowerCase() === `${wantHost}:${portKey}`);
  const webEntry = webKey ? web[webKey] : undefined;
  const rawHandlers = webEntry && typeof webEntry === 'object' && webEntry.Handlers && typeof webEntry.Handlers === 'object'
    ? webEntry.Handlers
    : {};
  const handlers: TailscaleWebHandler[] = Object.entries(rawHandlers).map(([mount, value]: [string, any]) => ({
    mount,
    proxy: value && typeof value.Proxy === 'string' ? value.Proxy : null,
  }));

  const allowFunnel = raw.AllowFunnel && typeof raw.AllowFunnel === 'object' ? raw.AllowFunnel : {};
  const funnelKey = Object.keys(allowFunnel).find((key) => key.toLowerCase() === `${wantHost}:${portKey}`);
  const funnelEnabled = Boolean(funnelKey && allowFunnel[funnelKey] === true);
  const tcp = raw.TCP && typeof raw.TCP === 'object' ? raw.TCP : {};
  const tcpForPort = tcp[portKey];
  const portOccupied = Boolean(tcpForPort) || handlers.length > 0;
  return { handlers, funnelEnabled, portOccupied };
}

/** Canonical local URL Tailscale should proxy to. */
export function localGatewayTarget(host: string | undefined, port: number): string {
  let h = (host || '127.0.0.1').trim();
  if (h === '0.0.0.0' || h === '::' || h === '[::]') h = '127.0.0.1';
  if (h === 'localhost') h = '127.0.0.1';
  if (h.includes(':') && !h.startsWith('[')) h = `[${h}]`;
  return `http://${h}:${port}`;
}

function normalizedProxy(target: string): string | null {
  try {
    const u = new URL(target);
    if (u.protocol !== 'http:') return null;
    let host = u.hostname.toLowerCase();
    if (host === 'localhost') host = '127.0.0.1';
    return `http://${host}:${u.port || '80'}${u.pathname.replace(/\/+$/, '') || '/'}`;
  } catch {
    return null;
  }
}

export function sameGatewayTarget(proxy: string | null, target: string): boolean {
  if (!proxy) return false;
  const a = normalizedProxy(proxy);
  const b = normalizedProxy(target);
  return a !== null && b !== null && a === b;
}

export function tailscaleHttpsUrl(hostname: string, httpsPort: number): string {
  return httpsPort === 443 ? `https://${hostname}` : `https://${hostname}:${httpsPort}`;
}

function readOwnership(markerPath: string): TailscaleOwnership | null {
  try {
    const value = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (value?.version !== 1 || typeof value.hostname !== 'string' || typeof value.httpsPort !== 'number'
      || typeof value.target !== 'string' || (value.mode !== 'funnel' && value.mode !== 'serve')) return null;
    return value as TailscaleOwnership;
  } catch {
    return null;
  }
}

function writeOwnership(markerPath: string, value: TailscaleOwnership): void {
  fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
  const tmp = `${markerPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, markerPath);
}

function removeOwnership(markerPath: string): void {
  try { fs.unlinkSync(markerPath); } catch { /* already gone */ }
}

function matchesOwnership(marker: TailscaleOwnership | null, exposure: Pick<TailscaleExposure, 'hostname' | 'httpsPort' | 'target' | 'mode'>): boolean {
  return Boolean(marker && marker.hostname === exposure.hostname && marker.httpsPort === exposure.httpsPort
    && marker.target === exposure.target && marker.mode === exposure.mode);
}

function commandDetail(result: TailscaleCommandResult): string {
  const detail = (result.stderr || result.stdout).trim();
  return detail ? detail.slice(-1500) : `exit code ${result.code ?? 'null'}`;
}

function tailscaleActionError(action: string, result: TailscaleCommandResult): Error {
  const detail = commandDetail(result);
  const lower = detail.toLowerCase();
  const hints: string[] = [];
  if (result.timedOut) hints.push('The Tailscale CLI timed out; check whether the Tailscale daemon and control connection are reachable.');
  if (/access denied|permission denied|must be run as root|operator/.test(lower)) {
    hints.push('On Linux grant your user access with `sudo tailscale set --operator=$USER` (or run ramcp as root), then retry.');
  }
  if (/funnel|https|certificate|not enabled|node attribute|nodeattr/.test(lower)) {
    hints.push('In the Tailscale admin console enable HTTPS certificates, allow Funnel for this node, and make sure `tailscale up` is connected.');
  }
  return new Error(`Tailscale ${action} failed: ${detail}${hints.length ? `\nHint: ${hints.join(' ')}` : ''}`);
}

function backendStateError(state: string, bin: string): Error {
  if (state === 'NeedsLogin' || state === 'NoState') {
    return new Error(`Tailscale is not logged in (state: ${state}). Run \`${bin} up\` (or connect the Tailscale app), then retry.`);
  }
  if (state === 'Stopped') {
    return new Error(`Tailscale is stopped (state: ${state}). Start Tailscale or run \`${bin} up\`, then retry.`);
  }
  return new Error(`Tailscale is not connected (state: ${state}). Wait for it to connect or run \`${bin} up\`, then retry.`);
}

async function readServeState(
  bin: string, mode: TailscaleMode, hostname: string, httpsPort: number, runner: TailscaleRunner,
): Promise<TailscaleExposureState> {
  const result = await runner(bin, [mode, 'status', '--json'], 15_000);
  if (result.code !== 0) throw tailscaleActionError(`${mode} status`, result);
  return parseTailscaleExposure(result.stdout, hostname, httpsPort);
}

/**
 * Create/reuse the Tailscale Serve or Funnel mapping for this gateway.
 * Throws with an actionable message when Tailscale is missing/disconnected,
 * HTTPS is unavailable, or another service already owns the hostname/port.
 */
export async function ensureTailscaleExposure(options: TailscaleEnsureOptions): Promise<TailscaleExposure> {
  const mode: TailscaleMode = options.mode ?? 'funnel';
  const httpsPort = options.httpsPort ?? 443;
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`Invalid local gateway port for Tailscale: ${options.port}`);
  }
  if (mode === 'funnel' && !(TAILSCALE_FUNNEL_PORTS as readonly number[]).includes(httpsPort)) {
    throw new Error(`Tailscale Funnel only supports HTTPS ports ${TAILSCALE_FUNNEL_PORTS.join(', ')} (got ${httpsPort}).`);
  }
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) {
    throw new Error(`Invalid Tailscale HTTPS port: ${httpsPort}`);
  }

  const log = options.log || (() => {});
  const runner = options.runner || runTailscaleCli;
  const bin = options.bin || resolveTailscaleBin(options.env);
  if (!bin) {
    const install = process.platform === 'win32'
      ? 'Install Tailscale for Windows from https://tailscale.com/download and sign in.'
      : process.platform === 'darwin'
        ? 'Install Tailscale for macOS (Mac App Store or standalone from https://tailscale.com/download), open it and sign in.'
        : 'Install Tailscale on Linux (for Debian/Ubuntu: `curl -fsSL https://tailscale.com/install.sh | sh`), then run `sudo tailscale up`.';
    throw new Error(`Tailscale CLI was not found. ${install} After setup, verify with \`tailscale status\`.`);
  }
  const markerPath = options.markerPath || path.join(dataDir(), 'tailscale', 'ownership.json');
  const target = localGatewayTarget(options.host, options.port);

  const statusResult = await runner(bin, ['status', '--json'], 15_000);
  if (statusResult.code !== 0) throw tailscaleActionError('status', statusResult);
  const status = parseTailscaleStatus(statusResult.stdout);
  if (status.backendState !== 'Running') throw backendStateError(status.backendState, bin);
  if (!status.dnsName || !isValidTailscaleFunnelHostname(status.dnsName)) {
    throw new Error('Tailscale did not report a usable *.ts.net DNS name. Sign in to Tailscale, enable MagicDNS/HTTPS for the tailnet, and retry.');
  }
  const hostname = status.dnsName;
  const url = tailscaleHttpsUrl(hostname, httpsPort);
  const current = await readServeState(bin, mode, hostname, httpsPort, runner);
  const ownership: TailscaleOwnership = {
    version: 1,
    bin,
    hostname,
    httpsPort,
    target,
    mode,
    ownerPid: process.pid,
    createdAt: (options.now || (() => new Date()))().toISOString(),
  };

  if (!current.handlers.length) {
    if (current.portOccupied) {
      throw new Error(`Tailscale HTTPS port ${httpsPort} on ${hostname} is already claimed by another TCP/Web service. Refusing to overwrite it.`);
    }
    log(`tailscale: exposing ${target} at ${url} (${mode === 'funnel' ? 'public Funnel' : 'tailnet-only Serve'})`);
    const install = await runner(bin, [mode, '--bg', '--yes', `--https=${httpsPort}`, target], 30_000);
    if (install.code !== 0) throw tailscaleActionError(`${mode} setup`, install);
    try {
      const after = await readServeState(bin, mode, hostname, httpsPort, runner);
      const exact = after.handlers.length === 1 && after.handlers[0].mount === '/' && sameGatewayTarget(after.handlers[0].proxy, target);
      const visibilityOk = mode === 'funnel' ? after.funnelEnabled : !after.funnelEnabled;
      if (!exact || !visibilityOk) {
        throw new Error(`Tailscale ${mode} setup reported success, but the resulting mapping could not be verified for ${url}.`);
      }
    } catch (error) {
      // Do not leave a mapping we created behind if verification failed.
      try { await runner(bin, [mode, `--https=${httpsPort}`, 'off'], 15_000); } catch { /* best effort */ }
      throw error;
    }
    writeOwnership(markerPath, ownership);
    return { url, bin, mode, hostname, httpsPort, target, ownedByRamcp: true, markerPath, runner, log };
  }

  const exactTarget = current.handlers.length === 1
    && current.handlers[0].mount === '/'
    && sameGatewayTarget(current.handlers[0].proxy, target);
  if (!exactTarget) {
    const found = current.handlers.map((h) => `${h.mount} -> ${h.proxy || '(non-proxy handler)'}`).join(', ');
    throw new Error(`Tailscale HTTPS port ${httpsPort} on ${hostname} is already mapped to another service (${found}). Refusing to overwrite it; stop that mapping first or choose another --tailscale-port.`);
  }
  if (mode === 'serve' && current.funnelEnabled) {
    throw new Error(`${url} is currently exposed publicly with Tailscale Funnel, but --provider tailscale-serve requested tailnet-only access. Disable Funnel for this port first.`);
  }
  if (mode === 'funnel' && !current.funnelEnabled) {
    throw new Error(`${url} is already served to the tailnet only by Tailscale Serve. Refusing to make an existing private service public; remove that Serve mapping first or use --provider tailscale-serve.`);
  }

  const marker = readOwnership(markerPath);
  const ownedByRamcp = matchesOwnership(marker, { hostname, httpsPort, target, mode });
  if (ownedByRamcp) log(`tailscale: reusing ramcp-managed mapping at ${url}`);
  else log(`tailscale: reusing pre-existing mapping at ${url} (left untouched on exit)`);
  return { url, bin, mode, hostname, httpsPort, target, ownedByRamcp, markerPath, runner, log };
}

/**
 * Remove only the mapping ramcp owns. Idempotent; never calls `reset`.
 * Returns true when cleanup succeeded or nothing was owned.
 */
export async function releaseTailscaleExposure(exposure: TailscaleExposure): Promise<boolean> {
  if (!exposure.ownedByRamcp) return true;
  const marker = readOwnership(exposure.markerPath);
  if (!matchesOwnership(marker, exposure)) {
    exposure.log(`tailscale: ${exposure.url} mapping changed since ramcp installed it; leaving it untouched.`);
    return false;
  }
  try {
    const result = await exposure.runner(exposure.bin, [exposure.mode, `--https=${exposure.httpsPort}`, 'off'], 15_000);
    if (result.code !== 0) {
      exposure.log(`tailscale: cleanup failed (${commandDetail(result).slice(0, 300)}); mapping marker kept for retry.`);
      return false;
    }
    removeOwnership(exposure.markerPath);
    exposure.log(`tailscale: released ${exposure.url}`);
    return true;
  } catch (error: any) {
    exposure.log(`tailscale: cleanup failed (${error?.message || error}); mapping marker kept for retry.`);
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface TailscaleTunnelOptions extends TailscaleEnsureOptions {
  expectedVersion?: string;
  healthTimeoutMs?: number;
  verifyHealth?: (url: string, expectedVersion?: string, timeoutMs?: number) => Promise<{ healthy: boolean; reason?: string }>;
}

/**
 * Stable tunnel handle for the gateway supervisor. Tailscale itself owns
 * connectivity; `recover()` reconciles our mapping without changing the URL.
 */
export async function startTailscaleTunnel(options: TailscaleTunnelOptions): Promise<TunnelHandle> {
  let current = await ensureTailscaleExposure(options);
  const provider = options.mode === 'serve' ? 'tailscale-serve' : 'tailscale';
  const handle: TunnelHandle = {
    url: current.url,
    child: null,
    provider,
    stable: true,
    stop: async () => { await releaseTailscaleExposure(current); },
    recover: async () => {
      const previousUrl = handle.url;
      // Preserve url on failure. Re-ensuring an already-correct mapping is a
      // no-op and does not churn Serve config while Tailscale reconnects.
      const next = await ensureTailscaleExposure(options);
      current = next;
      handle.url = next.url;
      if (next.url !== previousUrl) options.log?.(`tailscale: node DNS name changed: ${previousUrl} -> ${next.url}`);
    },
  };

  if (options.expectedVersion) {
    const verify = options.verifyHealth || (await import('./tunnel-providers.js')).verifyTunnelHealth;
    const budget = options.healthTimeoutMs ?? 45_000;
    const deadline = Date.now() + budget;
    let health = await verify(handle.url, options.expectedVersion, 5_000);
    while (!health.healthy && Date.now() < deadline) {
      await sleep(1_500);
      health = await verify(handle.url, options.expectedVersion, 5_000);
    }
    if (!health.healthy) {
      await handle.stop();
      throw new Error(`${provider} endpoint ${handle.url} failed health verification: ${health.reason || 'unknown error'}`);
    }
    options.log?.(`${provider}: endpoint verified at ${handle.url}`);
  }
  return handle;
}
