import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, tryLoadConfig, saveConfig, type RamcpConfig } from '../core/config.js';
import { buildApp } from './app.js';
import { startScheduler, scheduledTaskDenial } from '../tools/schedule.js';
import { platformLabel, writeRuntimeState, clearRuntimeState, dataDir, isMainModule } from '../core/platform.js';
import { executeShell } from '../core/shell.js';
import { type TunnelHandle } from '../core/tunnel.js';
import { startTunnelProvider, startTunnelAuto, verifyTunnelHealth, TUNNEL_PROVIDERS, type TunnelProviderName } from '../core/tunnel-providers.js';
import { isStableTunnelProvider, isTunnelProviderName } from '../core/tunnel-types.js';
import { jobManager } from '../core/jobs.js';
import { allowDirectPort, chooseDirectPort, denyDirectPort, getPublicIPv4 } from '../core/direct-http.js';
import { AuditLog } from '../core/audit.js';
import { startAutomationEngine } from '../core/automation-engine.js';

const exec = promisify(execFile);
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));

/** Persist only runtime tunnel/direct settings against the latest on-disk config. */
function updateStoredRuntime(update: (fresh: RamcpConfig) => void): void {
  try {
    const fresh = loadConfig();
    update(fresh);
    saveConfig(fresh);
  } catch { /* runtime link persistence is best effort */ }
}

/** Parse flags used by directly launched services (`node dist/server/run.js ...`). */
export function parseDirectServerArgs(argv: string[]): {
  host?: string; port?: number; readOnly?: boolean; tunnel?: boolean;
  tunnelProvider?: TunnelProviderName | 'auto'; direct?: boolean; directPort?: number;
  debug?: boolean; tailscaleHttpsPort?: number;
} {
  const opts: ReturnType<typeof parseDirectServerArgs> = {};
  const value = (i: number, flag: string): [string, number] => {
    if (i + 1 >= argv.length) throw new Error(`${flag} requires a value`);
    return [argv[i + 1], i + 2];
  };
  for (let i = 0; i < argv.length;) {
    const arg = argv[i];
    const inline = arg.startsWith('--') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined;
    const name = inline === undefined ? arg : arg.slice(0, arg.indexOf('='));
    const take = (): [string, number] => inline !== undefined ? [inline, i + 1] : value(i, name);
    if (name === '--tunnel') { opts.tunnel = true; i += inline !== undefined ? 1 : 1; }
    else if (name === '--stable') {
      if (opts.tunnelProvider && opts.tunnelProvider !== 'tailscale') throw new Error('--stable conflicts with a different --provider');
      opts.tunnel = true; opts.tunnelProvider = 'tailscale'; i++;
    } else if (name === '--direct') { opts.direct = true; i++; }
    else if (name === '--read-only') { opts.readOnly = true; i++; }
    else if (name === '--debug') { opts.debug = true; i++; }
    else if (name === '--provider') {
      const [raw, next] = take();
      if (raw !== 'auto' && !isTunnelProviderName(raw)) throw new Error(`Unknown tunnel provider "${raw}"`);
      opts.tunnelProvider = raw; opts.tunnel = true; i = next;
    } else if (name === '--tailscale-port' || name === '--port' || name === '--direct-port') {
      const [raw, next] = take();
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${name} value "${raw}"`);
      if (name === '--tailscale-port') opts.tailscaleHttpsPort = port;
      else if (name === '--port') opts.port = port;
      else opts.directPort = port;
      i = next;
    } else if (name === '--host') {
      const [raw, next] = take();
      if (!raw.trim()) throw new Error('--host requires a value');
      opts.host = raw; i = next;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

export function getTunnelRecoveryOrder(failedProvider?: TunnelProviderName, preferred?: TunnelProviderName): TunnelProviderName[] {
  // Stable providers are reconciled in place and must never rotate to a
  // random hostname. This branch is also useful documentation of that policy.
  if (failedProvider && isStableTunnelProvider(failedProvider)) return [failedProvider];
  if (!failedProvider) {
    return preferred
      ? [preferred, ...TUNNEL_PROVIDERS.filter((p) => p !== preferred)]
      : [...TUNNEL_PROVIDERS];
  }
  if (!TUNNEL_PROVIDERS.includes(failedProvider)) return [...TUNNEL_PROVIDERS];
  // Recovery after an ephemeral provider fails only rotates among ephemeral
  // providers. A stable preference is considered at startup, not as a way to
  // silently change URLs after an outage.
  const ephemeralPreferred = preferred && !isStableTunnelProvider(preferred) ? preferred : undefined;
  const baseOrder = ephemeralPreferred
    ? [ephemeralPreferred, ...TUNNEL_PROVIDERS.filter((provider) => provider !== ephemeralPreferred)]
    : [...TUNNEL_PROVIDERS];
  return [
    ...baseOrder.filter((provider) => provider !== failedProvider),
    failedProvider,
  ];
}

export async function runServer(opts: {
  host?: string;
  port?: number;
  readOnly?: boolean;
  tunnel?: boolean;
  tunnelProvider?: TunnelProviderName | 'auto';
  direct?: boolean;
  directPort?: number;
  debug?: boolean;
  tailscaleHttpsPort?: number;
} = {}): Promise<void> {
  if (!tryLoadConfig() && !process.env.RAMCP_TOKEN && !process.env.DANA_AUTH_TOKEN) {
    console.error('Remote Access MCP is not initialized. Run `ramcp init` first.');
    process.exit(1);
  }
  const { app, state } = buildApp();
  const cfg = state.cfg;
  if (!cfg.tokens.length) {
    console.error('No tokens configured. Run `ramcp init` first.');
    process.exit(1);
  }
  const host = opts.host ?? cfg.host;
  const port = opts.port ?? cfg.port;
  const forceReadOnly = opts.readOnly === true;
  if (forceReadOnly) state.cfg.read_only = true;
  const refreshLiveState = (): RamcpConfig => {
    state.reload();
    if (forceReadOnly) state.cfg.read_only = true;
    return state.cfg;
  };

  // Scheduled-task ticker. Ownership, scopes, shell opt-in, read-only,
  // command allowlist and approval mode are evaluated against the live config
  // at execution time; ownerless legacy rows are never executed.
  const scheduler = startScheduler(async (task) => {
    const started = Date.now();
    const live = refreshLiveState();
    const record = (ok: boolean, error?: string) => {
      try {
        state.audit?.record({
          ts: started, token_fingerprint: task.ownerFingerprint || 'unowned', tool: 'scheduled_execution',
          args_json: JSON.stringify({ task_id: task.id, shell: task.shell || 'auto' }),
          ok: ok ? 1 : 0, is_error: ok ? 0 : 1, duration_ms: Date.now() - started,
        });
      } catch { /* audit is best-effort here; the scheduled action still reports errors to logs */ }
      if (!ok) console.error(`[scheduler] ${task.id} denied/failed: ${error || 'unknown error'}`);
    };
    console.log(`[scheduler] ${task.id} (owner ${task.ownerFingerprint?.slice(0, 8)})`);
    try {
      const denial = scheduledTaskDenial(task, live);
      if (denial) { record(false, denial); return; }
      const result = await executeShell(task.command, { shell: task.shell || 'auto', timeoutMs: 300_000 });
      if (result.exitCode !== 0 || result.timedOut) throw new Error(`exit code ${result.exitCode ?? 'null'}${result.stderr ? `: ${result.stderr.slice(-500)}` : ''}`);
      record(true);
    } catch (e: any) {
      record(false, e?.message || String(e));
    }
  });
  scheduler.unref();

  const automation = startAutomationEngine(async (rule, action) => {
    console.log(`[automation] ${rule.id}: ${action.tool}`);
    const live = refreshLiveState();
    const owner = live.tokens.find(t => AuditLog.fingerprint(t.token) === rule.tokenFingerprint);
    if (!owner) throw new Error('Automation owner token no longer exists');
    if (live.read_only || owner.read_only) throw new Error('Automation blocked by read-only policy');
    if (!state.automationInvoke) throw new Error('Automation executor is unavailable');
    await state.automationInvoke(owner, action.tool, action.args, 1);
  }, state.cfg);
  automation.unref();

  const httpServer = createServer(app);
  let directServer: ReturnType<typeof createServer> | null = null;
  let directPort: number | undefined;
  let tunnel: TunnelHandle | null = null;
  let tunnelFailed = false;
  // Install a minimal signal handler before runtime.json becomes visible.
  // Otherwise a supervisor (or the runtime-state test) can observe readiness
  // and send SIGTERM in the tiny window before the full shutdown handler is
  // registered, causing Node's default signal termination to skip cleanup.
  const earlySignal = () => { clearRuntimeState(); process.exit(0); };
  process.once('SIGINT', earlySignal);
  process.once('SIGTERM', earlySignal);

  await new Promise<void>((resolve) => httpServer.listen(port, host, () => resolve()));

  // Live state for `ramcp url` / `ramcp doctor` in other terminals.
  // The tunnel URL is only valid while THIS process runs, so it goes to
  // runtime.json (ephemeral, pid-checked) — never into config.json, where
  // it would clobber a server's real public_host the moment someone ran
  // `ramcp tunnel` on it.
  writeRuntimeState({ pid: process.pid, host, port, started: new Date().toISOString() });

  console.log(`remote-access-mcp v${PKG.version} on ${platformLabel()}`);
  console.log(`listening:  ${host}:${port}`);
  console.log(`tokens:     ${cfg.tokens.length} | audit: ${cfg.audit.enabled ? 'on' : 'off'} | read_only: ${cfg.read_only ? 'on' : 'off'}`);

  const wantTunnel = opts.tunnel ?? cfg.tunnel?.auto_start ?? false;
  const wantDirect = opts.direct === true || cfg.direct_http?.enabled === true;
  if (wantTunnel) {
    try {
      const preferredRaw = cfg.tunnel?.preferred_provider;
      const preferred = preferredRaw && isTunnelProviderName(preferredRaw) ? preferredRaw : undefined;
      const configProvider = cfg.tunnel?.provider;
      const configured = opts.tunnelProvider
        || (configProvider === 'auto' || (configProvider && isTunnelProviderName(configProvider)) ? configProvider : 'cloudflare');
      const provider = configured === 'auto' && preferred ? preferred : configured;
      console.log(`[tunnel] provider: ${provider}${configured === 'auto' && preferred ? ' (preferred)' : ''}`);
      const tunnelOptions = {
        port, host, expectedVersion: PKG.version, debug: opts.debug,
        tailscaleHttpsPort: opts.tailscaleHttpsPort,
        log: (m: string) => console.log(`[tunnel] ${m}`),
      };
      tunnel = configured === 'auto'
        ? await startTunnelAuto(tunnelOptions, preferred)
        : await startTunnelProvider(provider as TunnelProviderName, tunnelOptions);
      cfg.tunnel = {
        ...(cfg.tunnel || { provider: 'cloudflare' as const, auto_start: false }),
        provider: configured as TunnelProviderName | 'auto',
        preferred_provider: tunnel.provider as TunnelProviderName,
        last_url: tunnel.url,
      };
      const selected = { provider: configured as TunnelProviderName | 'auto', preferred_provider: tunnel.provider as TunnelProviderName, last_url: tunnel.url };
      updateStoredRuntime((fresh) => {
        fresh.tunnel = { ...(fresh.tunnel || { provider: 'cloudflare' as const, auto_start: false }), ...selected };
      });
      writeRuntimeState({ pid: process.pid, tunnel_url: tunnel.url, tunnel_provider: tunnel.provider, host, port, started: new Date().toISOString() });
      console.log(`\npublic URL: ${tunnel.url}${cfg.mcp_path}`);
      console.log(`connector:  ${tunnel.url}/${cfg.tokens[0].token}${cfg.mcp_path}`);

      console.log(`[tunnel] verified: ${tunnel.provider === 'tailscale-serve' ? 'tailnet' : 'public'} endpoint reaches Remote Access MCP v${PKG.version}.`);

      console.log(tunnel.stable
        ? '\n(stable address: reconnects keep this URL; the temporary mapping is removed on clean shutdown)'
        : '\n(tunnel health is monitored; keep this process running — the URL dies when it exits)');
    } catch (e: any) {
      tunnelFailed = true;
      console.error(`[tunnel] failed: ${e.message}`);
      console.error('[tunnel] the gateway is still reachable locally.');
      if (wantDirect) {
        console.log('[direct] explicitly requested; starting direct HTTP.');
      } else {
        console.error('[direct] not started: direct HTTP is not an automatic tunnel fallback.');
        console.error('[direct] on laptops behind NAT, use a working tunnel provider or run `ramcp tunnel --direct` only when inbound access is available.');
      }
    }
  }

  let shuttingDown = false;
  let tunnelMonitor: NodeJS.Timeout | undefined;
  let tunnelRecovering = false;
  let monitoredProvider: TunnelProviderName | undefined = tunnel?.provider as TunnelProviderName | undefined;
  if (tunnel) {
    let consecutiveFailures = 0;
    let stableRetryAt = 0;
    // Providers can report a URL and then lose the reverse session moments
    // later. Detect both process death and public health failure quickly.
    tunnelMonitor = setInterval(async () => {
      if (tunnelRecovering || shuttingDown) return;
      let health: Awaited<ReturnType<typeof verifyTunnelHealth>> | null = null;
      if (tunnel) {
        if (tunnel.child && (tunnel.child.exitCode !== null || tunnel.child.killed)) {
          consecutiveFailures = 2;
          console.error(`[tunnel] provider process exited (${tunnel.provider})`);
        } else {
          health = await verifyTunnelHealth(tunnel.url, PKG.version, 5000);
          if (health.healthy) {
            consecutiveFailures = 0;
            return;
          }
          consecutiveFailures += 1;
          if (consecutiveFailures < 2) return;
          console.error(`[tunnel] unhealthy (${tunnel.provider}): ${health.reason || 'unknown error'}`);
        }
      } else {
        consecutiveFailures = 2;
      }

      // set the recovery lock before any await so the 3s monitor interval
      // cannot start a second recovery while this one is waiting for the
      // localhost.run supervisor or another provider.
      tunnelRecovering = true;

      // Stable tunnels never rotate to another provider: their entire value is
      // that the URL survives reconnects. Tailscale owns reconnection; we
      // periodically reconcile Serve/Funnel config without churning it on
      // every failed probe.
      if (tunnel && (tunnel.stable || isStableTunnelProvider(tunnel.provider))) {
        const stable = tunnel;
        if (Date.now() >= stableRetryAt) {
          console.error(`[tunnel] ${stable.provider} endpoint is temporarily unhealthy; keeping stable URL ${stable.url}`);
          try {
            if (stable.recover) await stable.recover();
            stableRetryAt = Date.now() + 10_000;
            writeRuntimeState({ pid: process.pid, tunnel_url: stable.url, tunnel_provider: stable.provider, host, port, started: new Date().toISOString() });
            console.log(`[tunnel] stable provider reconciled; endpoint remains ${stable.url}${cfg.mcp_path}`);
          } catch (e: any) {
            stableRetryAt = Date.now() + 10_000;
            console.error(`[tunnel] stable recovery pending (${e?.message || e}); URL preserved: ${stable.url}`);
          }
        }
        tunnelRecovering = false;
        return;
      }

      if (tunnel?.provider === 'localhostrun' && process.platform === 'win32') {
        const reconnectUrl = tunnel.url;
        console.log('[tunnel] localhostrun supervisor reconnect detected; waiting before provider failover...');
        await new Promise((resolve) => setTimeout(resolve, 12_000));
        if (tunnel && tunnel.url !== reconnectUrl) {
          const reconnectedHealth = await verifyTunnelHealth(tunnel.url, PKG.version, 5_000);
          if (reconnectedHealth.healthy) {
            console.log(`[tunnel] localhostrun supervisor recovered: ${tunnel.url}`);
            consecutiveFailures = 0;
            tunnelRecovering = false;
            return;
          }
        } else if (tunnel) {
          const retryHealth = await verifyTunnelHealth(tunnel.url, PKG.version, 5_000);
          if (retryHealth.healthy) {
            consecutiveFailures = 0;
            tunnelRecovering = false;
            return;
          }
        }
      }

      const failedTunnel = tunnel;
      const failedProvider = (failedTunnel?.provider as TunnelProviderName | undefined) || monitoredProvider || cfg.tunnel?.preferred_provider as TunnelProviderName;
      if (!failedProvider) { tunnelRecovering = false; return; }
      console.log('[tunnel] attempting automatic recovery...');
      try { await failedTunnel?.stop(); } catch {}
      tunnel = null;

      // Rotate away from the failed provider first. Do not let a preferred
      // provider pin Auto recovery to the same broken service.
      // Example: localhostrun fails -> pinggy -> nport -> cloudflare -> localhostrun.
      // Only retry the failed provider after every alternative was attempted.
      const preferredRaw = cfg.tunnel?.preferred_provider as TunnelProviderName | undefined;
      const preferred = preferredRaw && isTunnelProviderName(preferredRaw) && !isStableTunnelProvider(preferredRaw) ? preferredRaw : undefined;
      const order = getTunnelRecoveryOrder(failedProvider, preferred);
      console.log(`[tunnel] recovery order: ${order.join(' → ')}`);
      let recovered: TunnelHandle | null = null;
      const failures: string[] = [];
      for (const provider of order) {
        try {
          console.log(`[tunnel] reconnect: trying ${provider}...`);
          const candidate = await startTunnelProvider(provider, { port, host, expectedVersion: PKG.version, debug: opts.debug, tailscaleHttpsPort: opts.tailscaleHttpsPort, log: (m) => console.log(`[tunnel] ${m}`) });
          const candidateHealth = await verifyTunnelHealth(candidate.url, PKG.version, 8000);
          if (!candidateHealth.healthy) {
            failures.push(`${provider}: ${candidateHealth.reason || 'health check failed'}`);
            try { await candidate.stop(); } catch {}
            continue;
          }
          recovered = candidate;
          break;
        } catch (e: any) {
          const reason = e?.message || String(e);
          failures.push(`${provider}: ${reason}`);
          console.error(`[tunnel] ${provider} failed: ${reason}`);
        }
      }
      if (recovered) {
        tunnel = recovered;
        monitoredProvider = recovered.provider as TunnelProviderName;
        cfg.tunnel = { ...(cfg.tunnel || { provider: recovered.provider as any, auto_start: false }), preferred_provider: recovered.provider as any, last_url: recovered.url };
        const recoveredSettings = { preferred_provider: recovered.provider as TunnelProviderName, last_url: recovered.url };
        updateStoredRuntime((fresh) => {
          fresh.tunnel = { ...(fresh.tunnel || { provider: recovered.provider as TunnelProviderName, auto_start: false }), ...recoveredSettings };
        });
        writeRuntimeState({ pid: process.pid, tunnel_url: recovered.url, tunnel_provider: recovered.provider, host, port, started: new Date().toISOString() });
        console.log(`[tunnel] recovered: ${recovered.provider} → ${recovered.url}${cfg.mcp_path}`);
        consecutiveFailures = 0;
      } else {
        console.error(`[tunnel] recovery failed: ${failures.join(' | ')}`);
        tunnelFailed = true;
      }
      tunnelRecovering = false;
    }, 3_000);
    tunnelMonitor.unref();
  }

  if (wantDirect) {
    try {
      directPort = await chooseDirectPort(opts.directPort ?? cfg.direct_http?.port);
      directServer = createServer(app);
      await new Promise<void>((resolve, reject) => {
        directServer!.once('error', reject);
        directServer!.listen(directPort!, '0.0.0.0', () => { directServer!.removeListener('error', reject); resolve(); });
      });
      await allowDirectPort(directPort);
      cfg.direct_http = { enabled: false, port: directPort };
      updateStoredRuntime((fresh) => { fresh.direct_http = { enabled: false, port: directPort }; });
      const ipv4 = getPublicIPv4();
      const directUrl = ipv4 ? `http://${ipv4}:${directPort}` : `http://<server-ipv4>:${directPort}`;
      writeRuntimeState({ pid: process.pid, tunnel_url: tunnel?.url, tunnel_provider: tunnel?.provider, direct_url: directUrl, direct_port: directPort, host, port, started: new Date().toISOString() });
      console.log(`\npublic direct URL: ${directUrl}${cfg.mcp_path}`);
      console.log(`direct connector:  ${directUrl}/${cfg.tokens[0].token}${cfg.mcp_path}`);
      try {
        const r = await fetch(`http://127.0.0.1:${directPort}/health`, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        console.log('[direct] verified: local listener and MCP gateway are healthy.');
      } catch (e: any) {
        console.log(`[direct] WARNING: health check failed: ${e.message}`);
      }
    } catch (e: any) {
      if (directServer) { try { directServer.close(); } catch {} directServer = null; }
      console.error(`[direct] failed: ${e.message}`);
    }
  } else if (!tunnel && cfg.public_host) {
    console.log(`endpoint:   https://${cfg.public_host}${cfg.mcp_path}`);
  } else {
    console.log(`endpoint:   http://${host}:${port}${cfg.mcp_path}`);
    console.log(`tip: no public IP? run \`ramcp tunnel\` for an instant https URL.`);
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\nshutting down...');
    jobManager.shutdown();
    if (tunnelMonitor) clearInterval(tunnelMonitor);
    // Release a ramcp-owned Tailscale Serve/Funnel mapping before exiting.
    // A hung daemon must not stop the local gateway from closing.
    try { await Promise.race([Promise.resolve(tunnel?.stop()), new Promise((resolve) => setTimeout(resolve, 5_000))]); }
    catch { /* best-effort cleanup; stale mapping is handled on next start */ }
    if (directPort) void denyDirectPort(directPort);
    directServer?.close();
    clearRuntimeState();
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.removeListener('SIGINT', earlySignal);
  process.removeListener('SIGTERM', earlySignal);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Windows services (schtasks) stop without POSIX signals.
  process.on('exit', () => clearRuntimeState());
}

// Direct execution: `node dist/server/run.js`
if (isMainModule(import.meta.url)) {
  try { runServer(parseDirectServerArgs(process.argv.slice(2))).catch((e) => { console.error(e); process.exit(1); }); }
  catch (e: any) { console.error(e?.message || e); process.exit(2); }
}
