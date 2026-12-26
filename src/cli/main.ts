import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadConfig, tryLoadConfig, saveConfig, generateToken, newTokenRecord,
  configPath, configDir, primaryToken,
  type RamcpConfig, type TokenRecord,
} from '../core/config.js';
import { resolveReal, TOOL_SCOPES } from '../core/policy.js';
import { AuditLog } from '../core/audit.js';
import { listApprovals, decideApproval } from '../core/approvals.js';
import {
  platform, isWindows, isMac, isLinux, hasSystemd, which, platformLabel,
  readRuntimeState, clearRuntimeState,
} from '../core/platform.js';
import { ensureCloudflared, resolveCloudflared } from '../core/tunnel.js';
import { type TunnelProviderName } from '../core/tunnel-providers.js';
import { TUNNEL_PROVIDER_NAMES, isTunnelProviderName } from '../core/tunnel-types.js';
import { parseTailscaleStatus, resolveTailscaleBin, runTailscaleCli } from '../core/tailscale.js';
import { describeShells } from '../core/shell.js';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));

// ---------------------------------------------------------------------------
// help
// ---------------------------------------------------------------------------
const HELP = `${PKG.name} v${PKG.version} — turn any machine into an AI-agent-accessible endpoint
Runs on Linux, macOS, and Windows.

Usage:
  ramcp <command> [options]

Getting started:
  init [--paths a,b]            Create config + first token
  start [--tunnel] [--provider P] [--direct] [--port P] Run the gateway
  stop                          Stop a foreground/detached gateway (not a service)
  tunnel [--provider P|--stable] [--debug] [--direct] Start gateway + URL
      providers: auto|localhostrun|cloudflare|pinggy|nport|tailscale|tailscale-serve
      --stable = --provider tailscale: stable public Funnel URL (fixed Tailscale HTTPS name)
      --provider tailscale-serve: stable, private to devices in your tailnet
      --tailscale-port P         Funnel/Serve HTTPS port (default 443; Funnel: 443, 8443, 10000)
  url [token]                   Print the connector URL for a chatbot
  doctor                        Diagnose everything in one pass
  status                        Config + service summary
  update [--dry-run] [--force]  Update to the latest npm release
  upgrade [--dry-run] [--force] Alias for update
  version

Paths the AI may touch (per token):
  policy [--token N]                    Show policy
  policy allow <path...> [--token N]    Allow one or more directories
  policy deny <path...>  [--token N]    Deny directories
  policy shell on|off    [--token N]    Toggle shell execution
  policy scopes <groups> [--token N]    Limit to tool groups (or 'all')
  policy readonly on|off                Global read-only kill-switch

Tokens:
  token list [--json]
  token add --name N [--paths a,b] [--shell] [--scopes g,g] [--role auditor|developer|deployer|admin]
            [--read-only] [--rpm N] [--expires YYYY-MM-DD]
  token show [N] [--full] | token rotate [N] | token revoke N
  approvals list | approvals approve ID | approvals reject ID
            Decide approval-required shell commands from the operator terminal

Audit:
  audit [--tool T] [--since ISO] [--limit N] [--json]
  audit chain                   Verify tamper-evident hash chain

Service (autostart):
  service install [--tunnel] [--stable|--provider P] [--tailscale-port P] [--domain D]
                                systemd (Linux) / launchd (macOS) / schtasks (Windows)
  service start | stop | restart | uninstall | logs [-f] | status

Other:
  schedule list [--json]
  scopes                        List available tool groups

Webhooks:
  webhook add --url https://… [--events tool.error,tool.success]
  webhook list | off URL | on URL | remove URL

Config:
  config show | export [--out FILE] | import FILE [--merge]
      export defaults to ~/ramcp-export.json (mode 0600)

Options:
  -h, --help                    Show this help
  --json                        Machine-readable output where supported
`;

// ---------------------------------------------------------------------------
// arg parser
// ---------------------------------------------------------------------------
interface Args {
  command: string;
  sub: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

function parseArgs(argv: string[]): Args {
  const [command = '', ...rest] = argv;
  const sub: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  // Flags that always take a value (so `--paths /a /b` still works positionally)
  const valueFlags = new Set(['name', 'paths', 'deny', 'scopes', 'rpm', 'expires', 'token', 'host', 'port', 'domain', 'tool', 'since', 'limit', 'tools', 'url', 'events', 'out', 'note', 'role', 'commands', 'approval', 'provider', 'direct-port', 'tailscale-port']);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const eq = key.indexOf('=');
      if (eq > 0) { values.set(key.slice(0, eq), key.slice(eq + 1)); continue; }
      const next = rest[i + 1];
      if (valueFlags.has(key) && next !== undefined && !next.startsWith('--')) {
        values.set(key, next);
        i++;
      } else {
        flags.add(key);
      }
    } else if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) {
      for (const c of a.slice(1)) flags.add(c);
    } else {
      sub.push(a);
    }
  }
  return { command, sub, flags, values };
}

const jsonOut = (args: Args) => args.flags.has('json');
const splitList = (s?: string) => (s || '').split(',').map(x => x.trim()).filter(Boolean);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function findToken(cfg: RamcpConfig, idOrName?: string): TokenRecord {
  if (!idOrName) return primaryToken(cfg);
  const t = cfg.tokens.find(t => t.id === idOrName || t.name === idOrName);
  if (!t) {
    console.error(`Token "${idOrName}" not found. Try \`ramcp token list\`.`);
    process.exit(1);
  }
  return t;
}

const mask = (t: string) => t.slice(0, 6) + '…' + t.slice(-4);

function requireConfig(): RamcpConfig {
  const cfg = tryLoadConfig();
  if (!cfg) {
    console.error('Remote Access MCP is not initialized. Run `ramcp init` first.');
    process.exit(1);
  }
  return cfg;
}

/** Bracket IPv6 literals when embedding a host in a URL or Host header. */
function formatHostPort(host: string, port: number): string {
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
}

/** A wildcard bind address is reachable locally via loopback, not literally. */
function localConnectHost(host: string): string {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '::1';
  return host.replace(/^\[|\]$/g, '');
}

function localBaseUrl(cfg: RamcpConfig, host = cfg.host, port = cfg.port): string {
  return `http://${formatHostPort(localConnectHost(host), port)}`;
}

function run(cmd: string, args: string[]): string {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return ''; }
}

function banner(): string {
  return `
  ___                        _____
 | _ \\__ _ __ _ ___ _ _   |_   _|__ _ _ _ __ _ ___
 |   / _\` / _\` / -_) '_|    | |/ - \\ '_| '_/ _\` / -_)
 |_|_\\__,_\\__, \\___|_|      |_|\\___/_| |_| \\__,_\\___|
          |___/         ${PKG.name} v${PKG.version}
`;
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------
function cmdInit(args: Args): void {
  const existing = fs.existsSync(configPath());
  const cfg = existing ? loadConfig() : null;
  const extraPaths = [...splitList(args.values.get('paths')), ...args.sub].map(resolveReal);

  if (cfg && cfg.tokens.length) {
    if (extraPaths.length) {
      const t = primaryToken(cfg);
      for (const p of extraPaths) if (!t.allowed_paths.includes(p)) t.allowed_paths.push(p);
      saveConfig(cfg);
      console.log(`Added ${extraPaths.length} path(s) to token "${t.name}".`);
      return;
    }
    console.log(`Config already exists with ${cfg.tokens.length} token(s) — nothing to do.`);
    console.log('Add paths:   ramcp policy allow <dir>');
    console.log('Add tokens:  ramcp token add --name <name>');
    return;
  }

  const fresh: RamcpConfig = cfg || {
    host: '127.0.0.1',
    port: 8765,
    public_host: '',
    mcp_path: '/mcp',
    log_level: 'info',
    audit: { enabled: true, db_path: path.join(configDir(), 'audit.jsonl') },
    read_only: false,
    webhooks: [],
    tokens: [],
  };
  const rec = newTokenRecord({ name: 'default', allowed_paths: extraPaths });
  fresh.tokens.push(rec);
  saveConfig(fresh);

  console.log(banner());
  console.log(`platform:  ${platformLabel()}`);
  console.log(`config:    ${configPath()}`);
  console.log(`token:     ${mask(rec.token)}  (full: ramcp token show --full)`);
  console.log(`paths:     ${extraPaths.length ? extraPaths.join(', ') : '(none — add with `ramcp policy allow <dir>`)'}`);
  console.log(`
Next steps:
  1. ramcp policy allow ~/projects     # what the AI may read/write
  2. ramcp policy shell on             # optional: allow commands
  3. ramcp tunnel --stable             # stable public HTTPS URL via Tailscale Funnel
     or: ramcp tunnel                  # ephemeral public URL (no Tailscale needed)
     or: ramcp service install         # autostart on a server with a domain
`);
}

// ---------------------------------------------------------------------------
// start / tunnel
// ---------------------------------------------------------------------------
function tunnelProviderArg(args: Args): TunnelProviderName | 'auto' | undefined {
  const raw = args.values.get('provider');
  if (args.flags.has('stable')) {
    if (raw && raw !== 'tailscale') {
      console.error('--stable is an alias for --provider tailscale; do not combine it with a different --provider.');
      process.exit(1);
    }
    return 'tailscale';
  }
  if (raw === undefined) return undefined;
  if (raw === 'auto' || isTunnelProviderName(raw)) return raw;
  console.error(`Unknown tunnel provider "${raw}". Choose one of: auto, ${TUNNEL_PROVIDER_NAMES.join(', ')}.`);
  console.error('Stable public HTTPS address: ramcp tunnel --stable (uses Tailscale Funnel).');
  process.exit(1);
}

function tailscalePortArg(args: Args): number | undefined {
  const raw = args.values.get('tailscale-port');
  if (raw === undefined) return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid --tailscale-port "${raw}": expected an integer from 1 to 65535.`);
    process.exit(1);
  }
  return port;
}

function portArg(args: Args, key: string): number | undefined {
  const raw = args.values.get(key);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    console.error(`Invalid --${key} "${raw}": expected an integer from 1 to 65535.`);
    process.exit(1);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid --${key} "${raw}": expected an integer from 1 to 65535.`);
    process.exit(1);
  }
  return port;
}

async function cmdStart(args: Args): Promise<void> {
  const { runServer } = await import('../server/run.js');
  const tunnelProvider = tunnelProviderArg(args);
  const tailscaleHttpsPort = tailscalePortArg(args);
  await runServer({
    host: args.values.get('host'),
    port: portArg(args, 'port'),
    readOnly: args.flags.has('read-only'),
    tunnel: args.flags.has('tunnel'),
    tunnelProvider,
    tailscaleHttpsPort,
    direct: args.flags.has('direct'),
    directPort: portArg(args, 'direct-port'),
    debug: args.flags.has('debug'),
  });
}

async function cmdTunnel(args: Args): Promise<void> {
  const { runServer } = await import('../server/run.js');
  const tunnelProvider = tunnelProviderArg(args);
  const tailscaleHttpsPort = tailscalePortArg(args);
  await runServer({
    host: args.values.get('host'),
    port: portArg(args, 'port'),
    readOnly: args.flags.has('read-only'),
    tunnel: !args.flags.has('direct'),
    tunnelProvider,
    tailscaleHttpsPort,
    direct: args.flags.has('direct'),
    directPort: portArg(args, 'direct-port'),
    debug: args.flags.has('debug'),
  });
}

function cmdStop(): void {
  requireConfig();
  const rt = readRuntimeState();
  if (!rt) {
    console.log('No foreground/detached gateway is running.');
    return;
  }
  if (serviceIsInstalled() && serviceIsActive()) {
    console.error('The gateway is running as a managed service. Use `ramcp service stop` (sudo on Linux) instead.');
    process.exit(1);
  }
  try { process.kill(rt.pid, 'SIGTERM'); }
  catch (e: any) {
    if (e?.code !== 'ESRCH') { console.error(`Could not stop pid ${rt.pid}: ${e?.message || e}`); process.exit(1); }
  }
  const deadline = Date.now() + 6000;
  let alive = true;
  while (Date.now() < deadline) {
    // A graceful gateway removes runtime.json before exiting. Its PID can
    // briefly remain visible as a zombie to a programmatic parent that is
    // blocked waiting for this CLI, so rely on the runtime record as well.
    if (!readRuntimeState()) { alive = false; break; }
    try { process.kill(rt.pid, 0); } catch { alive = false; break; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  if (alive) {
    console.error(`Gateway pid ${rt.pid} did not stop within 6s.`);
    process.exit(1);
  }
  clearRuntimeState();
  console.log(`Stopped gateway pid ${rt.pid}.`);
}

// ---------------------------------------------------------------------------
// url
// ---------------------------------------------------------------------------
function cmdUrl(args: Args): void {
  const cfg = requireConfig();
  const t = findToken(cfg, args.sub[0] || args.values.get('token'));

  // A live tunnel (pid-checked) wins: its URL only exists while that
  // gateway process runs, and it is the address chatbots must use right now.
  const rt = readRuntimeState();
  if (rt?.tunnel_url) {
    const base = rt.tunnel_url.replace(/\/+$/, '');
    console.log(`${base}/${t.token}${cfg.mcp_path}`);
    console.log(`\n(live tunnel — pid ${rt.pid}, since ${rt.started})`);
    return;
  }
  if (rt?.direct_url) {
    const base = rt.direct_url.replace(/\/+$/, '');
    console.log(`${base}/${t.token}${cfg.mcp_path}`);
    console.log(`\n(live direct HTTP — port ${rt.direct_port}, pid ${rt.pid})`);
    return;
  }

  if (cfg.public_host) console.log(`https://${cfg.public_host}/${t.token}${cfg.mcp_path}`);
  else {
    // A running gateway may have been started with --host/--port (runtime.json
    // records the actual bound endpoint), not the configured defaults.
    const host = rt?.host ?? cfg.host;
    const port = rt?.port ?? cfg.port;
    console.log(`${localBaseUrl(cfg, host, port)}/${t.token}${cfg.mcp_path}`);
    console.log('\n(local URL — run `ramcp tunnel` for a public https link)');
  }
}

// ---------------------------------------------------------------------------
// token
// ---------------------------------------------------------------------------
function cmdToken(args: Args): void {
  const cfg = requireConfig();
  const sub = args.sub[0];

  if (sub === 'list' || !sub) {
    if (jsonOut(args)) {
      console.log(JSON.stringify(cfg.tokens.map(t => ({
        id: t.id, name: t.name, created: t.created, expires: t.expires || null,
        scopes: t.scopes, role: t.role || null, approval_mode: t.approval_mode || 'auto', command_allowlist: t.command_allowlist || [], read_only: !!t.read_only, shell: t.shell_enabled,
        allowed_paths: t.allowed_paths, denied_paths: t.denied_paths,
        rpm: t.max_requests_per_minute || null,
        fingerprint: AuditLog.fingerprint(t.token),
      })), null, 2));
      return;
    }
    for (const t of cfg.tokens) {
      const bits = [
        t.id,
        t.name.padEnd(16),
        `shell:${t.shell_enabled ? 'on ' : 'off'}`,
        `ro:${t.read_only ? 'yes' : 'no '}`,
        `paths:${t.allowed_paths.length}`,
        t.role ? `role:${t.role}` : '',
        t.expires ? `expires:${t.expires.slice(0, 10)}` : '',
        t.scopes.length ? `scopes:${t.scopes.join('|')}` : '',
      ].filter(Boolean);
      console.log(bits.join('  '));
    }
    return;
  }

  if (sub === 'add') {
    const name = args.values.get('name') || args.sub[1];
    if (!name) { console.error('--name is required'); process.exit(1); }
    if (cfg.tokens.some(t => t.name === name)) { console.error(`Token "${name}" already exists`); process.exit(1); }
    const allowedRoles = ['auditor', 'developer', 'deployer', 'admin'];
    const role = args.values.get('role');
    if (role !== undefined && !allowedRoles.includes(role)) {
      console.error(`Unknown role "${role}". Choose: ${allowedRoles.join(', ')}.`);
      process.exit(1);
    }
    let rpm: number | undefined;
    if (args.values.has('rpm')) {
      const raw = args.values.get('rpm')!;
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > 1_000_000) {
        console.error(`Invalid --rpm "${raw}": expected a positive integer.`);
        process.exit(1);
      }
      rpm = n;
    }
    let expires: string | undefined;
    if (args.values.has('expires')) {
      const raw = args.values.get('expires')!;
      const when = new Date(raw);
      if (!Number.isFinite(when.getTime())) { console.error(`Invalid --expires "${raw}": use an ISO date such as 2027-01-31.`); process.exit(1); }
      if (when.getTime() <= Date.now()) { console.error(`--expires "${raw}" is in the past; the token would be unusable.`); process.exit(1); }
      expires = when.toISOString();
    }
    let approval: 'auto' | 'approval-required' | undefined;
    if (args.values.has('approval')) {
      const raw = args.values.get('approval')!;
      if (raw === 'auto') approval = 'auto';
      else if (raw === 'required' || raw === 'approval-required') approval = 'approval-required';
      else { console.error(`Invalid --approval "${raw}": choose auto or required.`); process.exit(1); }
    }
    let scopes = splitList(args.values.get('scopes'));
    if (scopes.length === 1 && scopes[0] === 'all') scopes = [];
    const unknownScopes = scopes.filter(s => !(s in TOOL_SCOPES));
    if (unknownScopes.length) {
      console.error(`Unknown scope group(s): ${unknownScopes.join(', ')}. Available: ${Object.keys(TOOL_SCOPES).join(', ')}`);
      process.exit(1);
    }
    const rec = newTokenRecord({
      name,
      shell_enabled: args.flags.has('shell') ? true : args.flags.has('no-shell') ? false : undefined,
      allowed_paths: splitList(args.values.get('paths')).map(resolveReal),
      denied_paths: splitList(args.values.get('deny')).map(resolveReal),
      scopes,
      read_only: args.flags.has('read-only'),
      max_requests_per_minute: rpm,
      expires,
      role: role as TokenRecord['role'],
      command_allowlist: splitList(args.values.get('commands')),
      approval_mode: approval,
    });
    cfg.tokens.push(rec);
    saveConfig(cfg);
    console.log(`Token "${name}" created (${rec.id})`);
    if (cfg.public_host) console.log(`URL: https://${cfg.public_host}/${rec.token}${cfg.mcp_path}`);
    else console.log(`URL: ${localBaseUrl(cfg)}/${rec.token}${cfg.mcp_path}`);
    return;
  }

  if (sub === 'show') {
    const t = findToken(cfg, args.sub[1] || args.values.get('token'));
    console.log(args.flags.has('full') ? t.token : `${t.name}: ${mask(t.token)} (--full for the complete token)`);
    return;
  }

  if (sub === 'rotate') {
    const t = findToken(cfg, args.sub[1] || args.values.get('token'));
    t.token = generateToken();
    saveConfig(cfg);
    console.log(`Token "${t.name}" rotated: ${t.token}`);
    console.log('Old token is dead. Update your chatbot connector.');
    return;
  }

  if (sub === 'revoke') {
    const selector = args.sub[1] || args.values.get('token');
    if (!selector) { console.error('Usage: ramcp token revoke <id|name> (an explicit token is required).'); process.exit(1); }
    const t = findToken(cfg, selector);
    if (cfg.tokens.length === 1) { console.error('Cannot revoke the last token.'); process.exit(1); }
    cfg.tokens = cfg.tokens.filter(x => x !== t);
    saveConfig(cfg);
    console.log(`Token "${t.name}" (${t.id}) revoked.`);
    return;
  }

  console.log('Usage: ramcp token <list|add|show|rotate|revoke> …');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// policy — multi-path, token-selectable
// ---------------------------------------------------------------------------
function cmdPolicy(args: Args): void {
  const cfg = requireConfig();
  const action = args.sub[0] || 'show';

  // Global switch (no token selector)
  if (action === 'readonly') {
    const val = args.sub[1];
    if (val !== 'on' && val !== 'off') { console.error('Usage: ramcp policy readonly on|off'); process.exit(1); }
    cfg.read_only = val === 'on';
    saveConfig(cfg);
    console.log(`Global read-only: ${cfg.read_only ? 'ON — all mutating tools refused' : 'off'}`);
    return;
  }

  const t = findToken(cfg, args.values.get('token'));
  const rest = args.sub.slice(1);

  if (action === 'allow' || action === 'deny') {
    const targets = [...rest, ...splitList(args.values.get('paths'))].map(resolveReal);
    if (!targets.length) { console.error(`Usage: ramcp policy ${action} <path> [path...] [--token N]`); process.exit(1); }
    for (const p of targets) {
      if (action === 'allow') {
        t.denied_paths = t.denied_paths.filter(d => d !== p);
        if (!t.allowed_paths.includes(p)) t.allowed_paths.push(p);
      } else {
        t.allowed_paths = t.allowed_paths.filter(a => a !== p);
        if (!t.denied_paths.includes(p)) t.denied_paths.push(p);
      }
    }
    saveConfig(cfg);
    console.log(`${action === 'allow' ? 'Allowed' : 'Denied'} for "${t.name}":`);
    for (const p of targets) console.log(`  ${p}`);
    return;
  }

  if (action === 'shell') {
    const val = rest[0];
    if (val !== 'on' && val !== 'off') { console.error('Usage: ramcp policy shell on|off [--token N]'); process.exit(1); }
    t.shell_enabled = val === 'on';
    saveConfig(cfg);
    console.log(`Shell for "${t.name}": ${t.shell_enabled ? 'enabled' : 'disabled'}`);
    return;
  }

  if (action === 'scopes') {
    const raw = rest.join(',') || args.values.get('scopes') || '';
    if (!raw) { console.error('Usage: ramcp policy scopes <group,group|all> [--token N]'); process.exit(1); }
    if (raw === 'all') {
      t.scopes = [];
    } else {
      const groups = splitList(raw);
      const unknown = groups.filter(g => !(g in TOOL_SCOPES));
      if (unknown.length) {
        console.error(`Unknown scope group(s): ${unknown.join(', ')}`);
        console.error(`Available: ${Object.keys(TOOL_SCOPES).join(', ')}`);
        process.exit(1);
      }
      t.scopes = groups;
    }
    saveConfig(cfg);
    console.log(`Scopes for "${t.name}": ${t.scopes.length ? t.scopes.join(', ') : '(all tools)'}`);
    return;
  }

  // show
  if (jsonOut(args)) {
    console.log(JSON.stringify({
      token: t.name, allowed_paths: t.allowed_paths, denied_paths: t.denied_paths,
      shell: t.shell_enabled, read_only: !!t.read_only, scopes: t.scopes,
      global_read_only: cfg.read_only,
    }, null, 2));
    return;
  }
  console.log(`token:      ${t.name} (${t.id})`);
  console.log(`allowed:    ${t.allowed_paths.length ? '\n  ' + t.allowed_paths.join('\n  ') : '(none — the AI can read nothing)'}`);
  console.log(`denied:     ${t.denied_paths.length ? '\n  ' + t.denied_paths.join('\n  ') : '(none)'}`);
  console.log(`shell:      ${t.shell_enabled ? 'enabled' : 'disabled'}`);
  console.log(`read_only:  ${t.read_only ? 'yes' : 'no'}${cfg.read_only ? '  (global read-only is ON)' : ''}`);
  console.log(`scopes:     ${t.scopes.length ? t.scopes.join(', ') : '(all tools)'}`);
}

function cmdScopes(): void {
  for (const [group, tools] of Object.entries(TOOL_SCOPES)) {
    console.log(`${group.padEnd(12)} ${tools.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------
function cmdAudit(args: Args): void {
  const cfg = requireConfig();
  const verifying = args.sub[0] === 'chain' || args.flags.has('verify');
  if (!cfg.audit.enabled) {
    if (verifying) { console.error('Audit log is disabled; hash chain cannot be verified.'); process.exit(2); }
    if (jsonOut(args)) console.log('[]');
    else console.log('Audit log is disabled.');
    return;
  }
  const audit = new AuditLog(cfg.audit.db_path);

  if (verifying) {
    const bad = audit.verify();
    console.log(bad === null ? '✔ hash chain intact' : `✖ TAMPERED — first bad entry: line ${bad}`);
    process.exit(bad === null ? 0 : 2);
  }

  let since: number | undefined;
  if (args.values.has('since')) {
    since = new Date(args.values.get('since')!).getTime();
    if (!Number.isFinite(since)) { console.error(`Invalid --since "${args.values.get('since')}": expected an ISO date/time.`); process.exit(1); }
  }
  let limit = 50;
  if (args.values.has('limit')) {
    const raw = args.values.get('limit')!;
    limit = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      console.error(`Invalid --limit "${raw}": expected an integer from 1 to 1000.`); process.exit(1);
    }
  }
  const rows = audit.query({
    tool: args.values.get('tool'),
    since,
    limit,
  });
  if (jsonOut(args)) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (!rows.length) { console.log('(no audit entries)'); return; }
  for (const r of rows) {
    console.log(`${new Date(r.ts).toISOString().slice(0, 19)}  fp:${r.token_fingerprint}  ${r.tool.padEnd(22)} ${r.is_error ? 'ERR' : 'ok '} ${r.duration_ms}ms`);
  }
}

function cmdApprovals(args: Args): void {
  if (!tryLoadConfig()) { console.error('Remote Access MCP is not initialized. Run `ramcp init` first.'); process.exit(1); }
  const action = args.sub[0] || 'list';
  if (action === 'list') {
    const rows = listApprovals('pending');
    if (jsonOut(args)) { console.log(JSON.stringify(rows, null, 2)); return; }
    if (!rows.length) { console.log('(no pending approvals)'); return; }
    for (const a of rows) console.log(`${a.id} | ${a.created} | shell:${a.shell || 'auto'} | cwd:${a.cwd || '(inherit)'} | ${a.command.slice(0, 160)}`);
    return;
  }
  if (action !== 'approve' && action !== 'reject') {
    console.error('Usage: ramcp approvals list | approve <id> | reject <id>');
    process.exit(1);
  }
  const id = args.sub[1];
  if (!id) { console.error(`Usage: ramcp approvals ${action} <id>`); process.exit(1); }
  const updated = decideApproval(id, undefined, action === 'approve', 'cli-operator');
  if (!updated) { console.error(`Approval ${id} not found.`); process.exit(1); }
  console.log(`Approval ${id}: ${updated.status} (by cli-operator)`);
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------
async function cmdDoctor(args: Args): Promise<void> {
  const results: Array<[string, string]> = [];
  const ok = (n: string, m: string) => results.push([`✔ ${n}`, m]);
  const bad = (n: string, m: string) => results.push([`✖ ${n}`, m]);
  const warn = (n: string, m: string) => results.push([`⚠ ${n}`, m]);

  const cfg = tryLoadConfig();
  if (!cfg) {
    console.log('✖ config        not initialized — run `ramcp init` first');
    process.exitCode = 1;
    return;
  }
  ok('platform', platformLabel());
  ok('config', configPath());

  if (cfg.tokens.length) {
    const withPaths = cfg.tokens.filter(t => t.allowed_paths.length).length;
    ok('tokens', `${cfg.tokens.length} configured, ${withPaths} with path access`);
    if (!withPaths) warn('paths', 'no token has any allowed path — add with `ramcp policy allow <dir>`');
  } else {
    bad('tokens', 'none — run `ramcp init`');
  }

  // port / gateway — prefer the endpoint recorded by the live process; it
  // may have been started with --port/--host different from config.json.
  const rt = readRuntimeState();
  const probeHost = rt?.host ?? cfg.host;
  const probePort = rt?.port ?? cfg.port;
  const connectHost = localConnectHost(probeHost);
  const inUse = await new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(true));
    srv.once('listening', () => srv.close(() => resolve(false)));
    srv.listen(probePort, probeHost);
  });
  const svcActive = serviceIsActive();
  if (inUse) {
    try {
      const resp = await fetch(`http://${formatHostPort(connectHost, probePort)}/health`, { signal: AbortSignal.timeout(4000) });
      const body = (await resp.json()) as { status?: string; version?: string };
      body.status === 'ok'
        ? ok('gateway', `healthy on ${formatHostPort(probeHost, probePort)} (v${body.version})`)
        : bad('gateway', `unexpected reply: ${JSON.stringify(body)}`);
    } catch {
      warn('gateway', `port ${probePort} is in use but /health did not answer — another app?`);
    }
  } else {
    warn('gateway', `not running — start with \`ramcp tunnel\` or \`ramcp start\``);
  }
  if (svcActive) ok('service', `${serviceLabel()} active`);
  else if (serviceIsInstalled()) warn('service', `${serviceLabel()} installed but not active`);

  // tunnel readiness
  const shells = describeShells();
  if (shells.defaultShell) ok('shell', `${shells.defaultShell} (auto) · installed: ${shells.available.join(', ') || 'none'}`);
  else warn('shell', 'no supported shell found — `run_command` is unavailable');
  const cf = resolveCloudflared();
  cf ? ok('tunnel', `cloudflared ready (${cf})`) : warn('tunnel', 'cloudflared not installed yet — `ramcp tunnel` downloads it automatically');
  const ts = resolveTailscaleBin();
  if (!ts) {
    warn('tailscale', 'CLI not found — optional; needed only for `ramcp tunnel --stable`');
  } else {
    const tsStatus = await runTailscaleCli(ts, ['status', '--json'], 8_000);
    if (tsStatus.code !== 0) {
      warn('tailscale', `CLI found (${ts}) but status failed: ${(tsStatus.stderr || tsStatus.stdout || 'daemon unreachable').trim().split('\n')[0]}`);
    } else {
      try {
        const status = parseTailscaleStatus(tsStatus.stdout);
        if (status.backendState === 'Running' && status.dnsName) {
          ok('tailscale', `${status.backendState} · ${status.dnsName} (use \`ramcp tunnel --stable\` for Funnel)`);
        } else {
          warn('tailscale', `state ${status.backendState}${status.dnsName ? ` · ${status.dnsName}` : ' · no DNS name'}`);
        }
      } catch (e: any) {
        warn('tailscale', e?.message || 'invalid status output');
      }
    }
  }

  // live tunnel state (a running `ramcp tunnel` in another terminal)
  if (rt?.tunnel_url) {
    try {
      const resp = await fetch(`${rt.tunnel_url}/health`, { signal: AbortSignal.timeout(8000) });
      const body = (await resp.json()) as { status?: string };
      body.status === 'ok'
        ? ok('tunnel-live', `${rt.tunnel_url} (pid ${rt.pid})`)
        : warn('tunnel-live', `edge answered ${resp.status}`);
    } catch (e: any) {
      warn('tunnel-live', `runtime state says pid ${rt.pid}, but unreachable (${e.message})`);
    }
  }

  // public reachability
  if (cfg.public_host) {
    try {
      const resp = await fetch(`https://${cfg.public_host}/health`, { signal: AbortSignal.timeout(8000) });
      const body = (await resp.json()) as { status?: string };
      body.status === 'ok' ? ok('public', `https://${cfg.public_host} reachable`) : warn('public', `edge answered ${resp.status}`);
    } catch (e: any) {
      warn('public', `https://${cfg.public_host} unreachable (${e.message})`);
    }
  }

  // audit
  if (cfg.audit.enabled) {
    const file = cfg.audit.db_path.replace(/\.db$/, '') + (cfg.audit.db_path.endsWith('.jsonl') ? '' : '.jsonl');
    if (fs.existsSync(file) || fs.existsSync(cfg.audit.db_path)) {
      const a = new AuditLog(cfg.audit.db_path);
      const t = a.verify();
      t === null ? ok('audit', 'hash chain intact') : bad('audit', `tampered at line ${t}`);
    } else {
      warn('audit', 'enabled, no entries yet');
    }
  }

  for (const [n, m] of results) console.log(`${n.padEnd(14)} ${m}`);
  process.exitCode = results.some(r => r[0].startsWith('✖')) ? 1 : 0;
}

// ---------------------------------------------------------------------------
// service — systemd / launchd / schtasks
// ---------------------------------------------------------------------------
const SERVICE_NAME = 'remote-access-mcp';
const SYSTEMD_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`;
const LAUNCHD_LABEL = 'ir.amiralimanzar.ramcp';
const launchdFile = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
const SCHTASK_NAME = 'RemoteAccessMCP';

function serviceLabel(): string {
  if (hasSystemd()) return 'systemd unit';
  if (isMac()) return 'launchd agent';
  if (isWindows()) return 'scheduled task';
  return 'service';
}

function serviceIsInstalled(): boolean {
  if (hasSystemd()) return fs.existsSync(SYSTEMD_FILE);
  if (isMac()) return fs.existsSync(launchdFile());
  if (isWindows()) return run('schtasks', ['/query', '/tn', SCHTASK_NAME]).length > 0;
  return false;
}

function serviceIsActive(): boolean {
  if (hasSystemd()) return run('systemctl', ['is-active', SERVICE_NAME]).trim() === 'active';
  if (isMac()) return run('launchctl', ['list']).includes(LAUNCHD_LABEL);
  if (isWindows()) return /Running/i.test(run('schtasks', ['/query', '/tn', SCHTASK_NAME, '/fo', 'LIST', '/v']));
  return false;
}

function serviceCommand(action: 'start' | 'stop' | 'restart'): void {
  if (hasSystemd()) {
    if (process.getuid?.() !== 0) {
      console.error(`service ${action} requires root (sudo).`);
      process.exit(1);
    }
    try {
      execFileSync('systemctl', [action, SERVICE_NAME], { stdio: 'inherit' });
      console.log(`✔ ${SERVICE_NAME}: ${action} completed`);
    } catch (e: any) {
      const detail = String(e?.stderr || e?.stdout || e?.message || 'unknown error').trim();
      console.error(`✖ ${SERVICE_NAME}: ${action} failed`);
      if (detail) console.error(detail.slice(-4000));
      process.exit(1);
    }
    return;
  }
  if (isMac()) {
    if (!fs.existsSync(launchdFile())) {
      console.error('launchd agent is not installed. Run `ramcp service install` first.');
      process.exit(1);
    }
    try {
      if (action === 'stop') run('launchctl', ['unload', '-w', launchdFile()]);
      else {
        run('launchctl', ['unload', '-w', launchdFile()]);
        execFileSync('launchctl', ['load', '-w', launchdFile()], { stdio: 'inherit' });
      }
      console.log(`✔ ${SERVICE_NAME}: ${action} completed`);
    } catch (e: any) {
      console.error(`✖ ${SERVICE_NAME}: ${action} failed: ${e.message}`);
      process.exit(1);
    }
    return;
  }
  if (isWindows()) {
    if (!serviceIsInstalled()) {
      console.error('scheduled task is not installed. Run `ramcp service install` first.');
      process.exit(1);
    }
    try {
      if (action === 'stop' || action === 'restart') execFileSync('schtasks', ['/end', '/tn', SCHTASK_NAME], { stdio: 'inherit' });
      if (action === 'start' || action === 'restart') execFileSync('schtasks', ['/run', '/tn', SCHTASK_NAME], { stdio: 'inherit' });
      console.log(`✔ ${SERVICE_NAME}: ${action} completed`);
    } catch (e: any) {
      console.error(`✖ ${SERVICE_NAME}: ${action} failed: ${e.message}`);
      process.exit(1);
    }
    return;
  }
  console.error(`No supported service manager on ${platform()}.`);
  process.exit(1);
}

function cmdService(args: Args): void {
  const sub = args.sub[0] || '';
  if (sub === 'start' || sub === 'stop' || sub === 'restart') return serviceCommand(sub);
  if (sub === 'install') return installService(args);
  if (sub === 'uninstall') return uninstallService();
  if (sub === 'status') return cmdStatus();
  if (sub === 'logs') {
    if (hasSystemd()) {
      const f = args.flags.has('f') || args.flags.has('follow') ? ['-f'] : [];
      try { execFileSync('journalctl', ['-u', SERVICE_NAME, '-n', '100', ...f], { stdio: 'inherit' }); }
      catch (e: any) { console.error(e.message); process.exit(1); }
      return;
    }
    const log = path.join(configDir(), 'gateway.log');
    if (!fs.existsSync(log)) { console.log(`No log file at ${log}`); return; }
    if (args.flags.has('f') || args.flags.has('follow')) {
      console.log(`(following ${log} — Ctrl+C to stop)`);
      let offset = fs.statSync(log).size;
      setInterval(() => {
        let s: number;
        try { s = fs.statSync(log).size; } catch { return; }
        // Rotation/truncation: restart from the beginning of the new file.
        if (s < offset) offset = 0;
        if (s > offset) {
          const fd = fs.openSync(log, 'r');
          const buf = Buffer.alloc(s - offset);
          const read = fs.readSync(fd, buf, 0, buf.length, offset);
          fs.closeSync(fd);
          if (read > 0) { process.stdout.write(buf.subarray(0, read).toString()); offset += read; }
        }
      }, 700);
      return;
    }
    const content = fs.readFileSync(log, 'utf8').split('\n').slice(-100).join('\n');
    console.log(content);
    return;
  }
  console.log('Usage: ramcp service <start|stop|restart|install [--domain D]|uninstall|logs [-f]|status>');
  process.exit(1);
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function systemdQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * `sudo ramcp service install` normally sees root's HOME. The operator did
 * their init/policy as their own user, so read that user's config and point
 * the unit at the same HOME. Falls back to root's own config for setups that
 * deliberately initialized as root.
 */
function serviceInstallContext(): { cfg: RamcpConfig; home: string } {
  if (hasSystemd() && process.getuid?.() === 0 && process.env.SUDO_USER && process.env.SUDO_USER !== 'root') {
    try {
      const passwd = execFileSync('getent', ['passwd', process.env.SUDO_USER], { encoding: 'utf8' }).trim().split(':');
      const home = passwd[5];
      if (home && path.isAbsolute(home)) {
        const candidate = path.join(home, '.config', 'remote-access-mcp', 'config.json');
        if (fs.existsSync(candidate)) {
          const cfg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as RamcpConfig;
          if (Array.isArray(cfg.tokens)) return { cfg, home };
        }
      }
    } catch { /* fall through to the running user's config */ }
  }
  return { cfg: requireConfig(), home: os.homedir() };
}

function installService(args: Args): void {
  if (hasSystemd() && process.getuid?.() !== 0) {
    console.error('systemd install requires root (sudo).');
    process.exit(1);
  }
  const { cfg, home: serviceHome } = serviceInstallContext();
  const nodeBin = process.execPath;
  const entry = path.join(PKG_ROOT, 'dist', 'server', 'run.js');
  const dryRun = args.flags.has('dry-run');
  const provider = tunnelProviderArg(args);
  const tailscalePort = tailscalePortArg(args);
  const wantTunnel = args.flags.has('tunnel') || provider !== undefined || tailscalePort !== undefined;
  const serviceArgs: string[] = [];
  if (wantTunnel) serviceArgs.push('--tunnel');
  if (provider) serviceArgs.push('--provider', provider);
  if (tailscalePort !== undefined) serviceArgs.push('--tailscale-port', String(tailscalePort));
  const domain = args.values.get('domain') || '';
  if (domain && !hasSystemd()) {
    console.error('--domain writes an nginx vhost and is supported only on Linux hosts with systemd. Remove --domain on macOS/Windows.');
    process.exit(1);
  }

  // ---- Linux (systemd) ----
  if (hasSystemd()) {
    const unit = `[Unit]
Description=Remote Access MCP Gateway
After=network.target

[Service]
Type=simple
ExecStart=${[nodeBin, entry, ...serviceArgs].map(systemdQuote).join(' ')}
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production
Environment=HOME=${systemdQuote(serviceHome)}

[Install]
WantedBy=multi-user.target
`;
    if (dryRun) { console.log(`--- ${SYSTEMD_FILE} ---\n${unit}`); return; }
    fs.writeFileSync(SYSTEMD_FILE, unit);
    execFileSync('systemctl', ['daemon-reload']);
    execFileSync('systemctl', ['enable', '--now', SERVICE_NAME]);
    console.log(`✔ systemd service installed and started: ${SERVICE_NAME}`);
    if (domain) installNginx(domain, cfg, dryRun);
    else console.log('Tip: --domain mcp.example.com also writes an nginx vhost.');
    return;
  }

  // ---- macOS (launchd, per-user, no sudo) ----
  if (isMac()) {
    const out = path.join(configDir(), 'gateway.log');
    const programArguments = [nodeBin, entry, ...serviceArgs].map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${programArguments}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(out)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(out)}</string>
  <key>EnvironmentVariables</key>
  <dict><key>HOME</key><string>${xmlEscape(os.homedir())}</string></dict>
</dict>
</plist>
`;
    if (dryRun) { console.log(`--- ${launchdFile()} ---\n${plist}`); return; }
    fs.mkdirSync(path.dirname(launchdFile()), { recursive: true });
    fs.writeFileSync(launchdFile(), plist);
    run('launchctl', ['unload', launchdFile()]);
    execFileSync('launchctl', ['load', '-w', launchdFile()]);
    console.log(`✔ launchd agent installed: ${LAUNCHD_LABEL}`);
    console.log(`  logs: ${out}`);
    return;
  }

  // ---- Windows (Scheduled Task at logon, no admin needed) ----
  if (isWindows()) {
    // Provider names and the Tailscale port are validated simple tokens, and
    // numeric ports need no quoting; only the two executable paths do.
    const cmd = `"${nodeBin}" "${entry}"${serviceArgs.length ? ` ${serviceArgs.join(' ')}` : ''}`;
    if (dryRun) {
      console.log(`schtasks /create /tn ${SCHTASK_NAME} /tr ${cmd} /sc onlogon /rl limited /f`);
      return;
    }
    try {
      execFileSync('schtasks', ['/create', '/tn', SCHTASK_NAME, '/tr', cmd, '/sc', 'onlogon', '/rl', 'limited', '/f'], { stdio: 'inherit' });
      execFileSync('schtasks', ['/run', '/tn', SCHTASK_NAME], { stdio: 'inherit' });
      console.log(`✔ scheduled task installed and started: ${SCHTASK_NAME}`);
      console.log('  note: the task runs at logon for this user; use `ramcp status` and `ramcp doctor` to inspect it.');
    } catch (e: any) {
      console.error(`schtasks failed: ${e.message}`);
      process.exit(1);
    }
    return;
  }

  console.error(`No supported service manager on ${platform()}. Run \`ramcp start\` manually or use your own supervisor.`);
  process.exit(1);
}

function installNginx(domain: string, cfg: RamcpConfig, dryRun: boolean): void {
  const nginxFile = `/etc/nginx/sites-available/${domain}`;
  const vhost = `server {
    listen 80;
    listen [::]:80;
    server_name ${domain};

    # TLS terminates upstream (Cloudflare/CDN or your own LB).
    location / {
        proxy_pass http://${cfg.host}:${cfg.port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # SSE / streaming support — critical for MCP Streamable HTTP
        proxy_buffering off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        client_max_body_size 64m;
    }

    access_log /var/log/nginx/${domain}.access.log;
    error_log  /var/log/nginx/${domain}.error.log;
}
`;
  if (dryRun) { console.log(`--- ${nginxFile} ---\n${vhost}`); return; }
  fs.writeFileSync(nginxFile, vhost);
  const link = `/etc/nginx/sites-enabled/${domain}`;
  if (!fs.existsSync(link)) fs.symlinkSync(nginxFile, link);
  try {
    execFileSync('nginx', ['-t']);
    execFileSync('systemctl', ['reload', 'nginx']);
    console.log(`✔ nginx vhost installed: ${domain} → ${cfg.host}:${cfg.port}`);
  } catch (e: any) {
    console.error(`nginx config test failed:\n${e.stdout || e.message}`);
    process.exit(1);
  }
}

function uninstallService(): void {
  if (hasSystemd()) {
    if (process.getuid?.() !== 0) { console.error('uninstall requires root (sudo).'); process.exit(1); }
    if (fs.existsSync(SYSTEMD_FILE)) {
      run('systemctl', ['disable', '--now', SERVICE_NAME]);
      fs.unlinkSync(SYSTEMD_FILE);
      execFileSync('systemctl', ['daemon-reload']);
      console.log('✔ systemd service removed');
    } else console.log('Service not installed.');
    const sitesDir = '/etc/nginx/sites-enabled';
    if (fs.existsSync(sitesDir)) {
      const cfg = tryLoadConfig();
      if (cfg) for (const f of fs.readdirSync(sitesDir)) {
        try {
          if (fs.readFileSync(path.join(sitesDir, f), 'utf8').includes(`proxy_pass http://${cfg.host}:${cfg.port}`)) {
            fs.unlinkSync(path.join(sitesDir, f));
            console.log(`✔ nginx vhost removed: ${f}`);
          }
        } catch { /* skip */ }
      }
      run('nginx', ['-t']) && run('systemctl', ['reload', 'nginx']);
    }
    return;
  }
  if (isMac()) {
    if (fs.existsSync(launchdFile())) {
      run('launchctl', ['unload', '-w', launchdFile()]);
      fs.unlinkSync(launchdFile());
      console.log('✔ launchd agent removed');
    } else console.log('Agent not installed.');
    return;
  }
  if (isWindows()) {
    try {
      execFileSync('schtasks', ['/delete', '/tn', SCHTASK_NAME, '/f'], { stdio: 'inherit' });
      console.log('✔ scheduled task removed');
    } catch { console.log('Task not installed.'); }
    return;
  }
  console.log(`Nothing to uninstall on ${platform()}.`);
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------
function cmdStatus(): void {
  const cfg = requireConfig();
  const rt = readRuntimeState();
  console.log(`platform:          ${platformLabel()}`);
  console.log(`config:            ${configPath()}`);
  console.log(`${serviceLabel()}:${' '.repeat(Math.max(1, 19 - serviceLabel().length - 1))}${serviceIsInstalled() ? (serviceIsActive() ? 'installed, active' : 'installed, inactive') : 'not installed'}`);
  console.log(`listen:            ${formatHostPort(rt?.host ?? cfg.host, rt?.port ?? cfg.port)}${cfg.mcp_path}${rt ? '  (live)' : '  (configured)'}`);
  console.log(`gateway process:   ${rt ? `running (pid ${rt.pid})` : 'not running'}`);
  console.log(`public_host:       ${cfg.public_host || '(none — use `ramcp tunnel`)'}`);
  console.log(`live tunnel:       ${rt?.tunnel_url || '(none)'}`);
  console.log(`direct HTTP:       ${rt?.direct_url || '(none)'}`);
  console.log(`tokens:            ${cfg.tokens.length}`);
  console.log(`allowed paths:     ${cfg.tokens.reduce((n, t) => n + t.allowed_paths.length, 0)}`);
  console.log(`audit:             ${cfg.audit.enabled ? 'on' : 'off'}`);
  console.log(`read_only:         ${cfg.read_only ? 'on' : 'off'}`);
}

// ---------------------------------------------------------------------------
// schedule / update
// ---------------------------------------------------------------------------
function cmdSchedule(args: Args): void {
  const action = args.sub[0] || 'list';
  if (action !== 'list') {
    console.error('Usage: ramcp schedule list [--json]');
    process.exit(1);
  }
  const p = path.join(configDir(), 'schedule.json');
  if (!fs.existsSync(p)) {
    if (jsonOut(args)) { console.log('[]'); return; }
    console.log('(no scheduled tasks)');
    return;
  }
  let tasks: any;
  try { tasks = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e: any) { console.error(`Cannot parse ${p}: ${e?.message || e}`); process.exit(1); }
  if (!Array.isArray(tasks)) { console.error(`Cannot read ${p}: expected a JSON array of scheduled tasks.`); process.exit(1); }
  if (jsonOut(args)) { console.log(JSON.stringify(tasks, null, 2)); return; }
  if (!tasks.length) { console.log('(no scheduled tasks)'); return; }
  for (const t of tasks) console.log(`${t.id} | ${t.enabled ? 'on' : 'off'} | ${t.command} | next: ${t.next_run || t.run_at || '-'}${t.ownerFingerprint ? '' : ' | unowned/legacy'}`);
}

export function compareVersions(a: string, b: string): number | null {
  const parse = (value: string) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
    if (!m) return null;
    return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
  };
  const x = parse(a), y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] > y.nums[i] ? 1 : -1;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, undefined, { numeric: true });
}

async function cmdUpdate(args: Args): Promise<void> {
  console.log(`current: v${PKG.version}`);
  const latest = await fetch('https://registry.npmjs.org/remote-access-mcp/latest', { signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json' } })
    .then(r => { if (!r.ok) throw new Error(`registry returned HTTP ${r.status}`); return r.json(); })
    .then((j: unknown) => (j as { version?: unknown }).version)
    .catch(() => null);
  if (typeof latest !== 'string' || compareVersions(latest, '0.0.0') === null) { console.error('could not reach npm registry or received an invalid version'); process.exit(1); }
  const order = compareVersions(PKG.version, latest);
  if (order === 0) { console.log('already up to date'); return; }
  console.log(`latest:  v${latest}`);
  if (order === 1 && !args.flags.has('force')) {
    console.log('current version is newer than the registry release; use `ramcp update --force` to install the registry version anyway');
    return;
  }
  if (args.flags.has('dry-run')) { console.log('(dry-run — no changes)'); return; }
  const spec = `remote-access-mcp@${latest}`;
  try {
    if (isWindows()) {
      // Node cannot execFile a .cmd shim directly on Windows; invoke it through
      // the command interpreter with a fixed, validated version string.
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npm.cmd install -g ${spec}`], { stdio: 'inherit' });
    } else {
      execFileSync('npm', ['install', '-g', spec], { stdio: 'inherit' });
    }
  } catch (error: any) {
    console.error(`update failed: ${error?.code || error?.message || 'npm install failed'}`);
    if (isLinux()) console.error('If npm reports EACCES, configure a user-owned npm prefix (nvm/fnm/Volta or `npm config set prefix ~/.local`) or run the npm install with sudo.');
    process.exit(1);
  }
  if (serviceIsInstalled()) {
    let restarted = false;
    let reason = '';
    try {
      if (hasSystemd()) {
        if (process.getuid?.() !== 0) reason = 'systemd restart requires root';
        else { execFileSync('systemctl', ['restart', SERVICE_NAME], { stdio: 'ignore' }); restarted = true; }
      } else if (isMac()) {
        execFileSync('launchctl', ['unload', '-w', launchdFile()], { stdio: 'ignore' });
        execFileSync('launchctl', ['load', '-w', launchdFile()], { stdio: 'ignore' });
        restarted = true;
      } else if (isWindows()) {
        execFileSync('schtasks', ['/end', '/tn', SCHTASK_NAME], { stdio: 'ignore' });
        execFileSync('schtasks', ['/run', '/tn', SCHTASK_NAME], { stdio: 'ignore' });
        restarted = true;
      }
    } catch (e: any) { reason = e?.message || String(e); }
    if (restarted) console.log(`service restarted on v${latest}`);
    else {
      console.error(`package updated to v${latest}, but the installed service was not restarted${reason ? ` (${reason})` : ''}.`);
      const hint = hasSystemd() ? 'sudo ramcp service restart' : isMac() ? 'ramcp service restart' : 'ramcp service restart';
      console.error(`Run \`${hint}\` to load the new version.`);
    }
  }
}

// ---------------------------------------------------------------------------
// webhook — outbound notifications
// ---------------------------------------------------------------------------
function cmdWebhook(args: Args): void {
  const cfg = requireConfig();
  const sub = args.sub[0] || 'list';

  if (sub === 'add') {
    const url = args.values.get('url');
    if (!url || !/^https?:\/\//.test(url)) { console.error('Usage: ramcp webhook add --url https://… [--events tool.error,tool.success]'); process.exit(1); }
    let events = splitList(args.values.get('events') || 'tool.error');
    const allowedEvents = new Set(['tool.error', 'tool.success', '*']);
    const invalid = events.filter(e => !allowedEvents.has(e));
    if (invalid.length || !events.length) {
      console.error(`Invalid webhook event(s): ${invalid.join(', ') || '(none)'}. Supported: tool.error, tool.success, *`);
      process.exit(1);
    }
    if (events.includes('*')) events = ['*'];
    cfg.webhooks!.push({ url, events, enabled: true });
    saveConfig(cfg);
    console.log(`✔ webhook added: ${url}`);
    console.log(`  events: ${events.join(', ')}`);
    console.log(`  (fires fire-and-forget after tool calls; 5s timeout, deduped within 10s)`);
    return;
  }

  if (sub === 'remove') {
    const i = cfg.webhooks!.findIndex(w => w.url === args.sub[1]);
    if (i === -1) { console.error('No webhook with that URL.'); process.exit(1); }
    cfg.webhooks!.splice(i, 1);
    saveConfig(cfg);
    console.log('✔ removed');
    return;
  }

  if (sub === 'off' || sub === 'on') {
    const w = cfg.webhooks!.find(w => w.url === args.sub[1]);
    if (!w) { console.error('No webhook with that URL.'); process.exit(1); }
    w.enabled = sub === 'on';
    saveConfig(cfg);
    console.log(`✔ ${w.url} ${w.enabled ? 'enabled' : 'disabled'}`);
    return;
  }

  // list
  if (!cfg.webhooks!.length) { console.log('(no webhooks — add with `ramcp webhook add --url …`)'); return; }
  for (const w of cfg.webhooks!) {
    console.log(`${w.enabled ? '✔' : '⏸'}  ${w.url}`);
    console.log(`     events: ${w.events.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// config — export / import / show
// ---------------------------------------------------------------------------
function cmdConfig(args: Args): void {
  const sub = args.sub[0] || 'show';

  if (sub === 'export') {
    const cfg = requireConfig();
    const out = path.resolve(args.values.get('out') || path.join(os.homedir(), 'ramcp-export.json'));
    const snapshot = JSON.parse(JSON.stringify(cfg)) as typeof cfg;
    // strip nothing — export is a full backup by design; tokens are the
    // secrets that make the backup useful. Warn loudly instead.
    fs.writeFileSync(out, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    try { fs.chmodSync(out, 0o600); } catch { /* Windows ACLs / unsupported FS */ }
    console.log(`✔ exported ${cfg.tokens.length} token(s), ${(cfg.webhooks || []).length} webhook(s) → ${out}`);
    console.log('⚠ this file contains live tokens — store it encrypted and delete when done.');
    return;
  }

  if (sub === 'import') {
    const file = args.sub[1];
    if (!file) { console.error('Usage: ramcp config import <file> [--merge]'); process.exit(1); }
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e: any) { console.error(`cannot read ${file}: ${e.message}`); process.exit(1); }
    const merge = args.flags.has('merge');
    const errors = validateImportedConfig(raw, !merge);
    if (errors.length) {
      console.error(`Import rejected; existing config was not changed:\n${errors.map(x => `  - ${x}`).join('\n')}`);
      process.exit(1);
    }
    const incoming = raw as RamcpConfig;
    const backup = () => {
      if (!fs.existsSync(configPath())) return;
      const dst = `${configPath()}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.copyFileSync(configPath(), dst);
      try { fs.chmodSync(dst, 0o600); } catch { /* best effort */ }
      console.log(`Previous config backed up → ${dst}`);
    };
    if (merge) {
      const cfg = requireConfig();
      for (const t of incoming.tokens) {
        if (cfg.tokens.some(x => x.token === t.token)) continue;
        if (cfg.tokens.some(x => x.id === t.id)) { console.error(`Import rejected: token id "${t.id}" already exists with a different secret.`); process.exit(1); }
      }
      // merge: keep local identity (host/port/domain/paths), union tokens,
      // add webhooks that are new.
      const existingUrls = new Set((cfg.webhooks || []).map(w => w.url));
      for (const w of incoming.webhooks || []) if (!existingUrls.has(w.url)) cfg.webhooks!.push({ url: w.url, events: [...w.events], enabled: w.enabled });
      for (const t of incoming.tokens) if (!cfg.tokens.some(x => x.token === t.token)) cfg.tokens.push(t);
      backup();
      saveConfig(cfg);
      console.log('✔ merged (local host/port/domain and existing entries preserved)');
    } else {
      backup();
      saveConfig(incoming);
      console.log(`✔ imported ${incoming.tokens.length} token(s) — replaced existing config`);
      console.log('(restart the service or reconnect clients to apply)');
    }
    return;
  }

  // show
  const cfg = requireConfig();
  console.log(JSON.stringify(cfg, null, 2));
}

function validateImportedConfig(raw: unknown, full: boolean): string[] {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['not a ramcp config object'];
  const c = raw as Record<string, any>;
  const isStringArray = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string');
  if (full) {
    if (typeof c.host !== 'string' || !c.host.trim()) errors.push('host must be a non-empty string');
    if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) errors.push('port must be an integer from 1 to 65535');
    if (typeof c.mcp_path !== 'string' || !/^\/[A-Za-z0-9._~\/-]*$/.test(c.mcp_path)) errors.push('mcp_path must be an absolute URL path such as /mcp');
    if (typeof c.public_host !== 'string') errors.push('public_host must be a string');
    if (typeof c.log_level !== 'string') errors.push('log_level must be a string');
    if (typeof c.read_only !== 'boolean') errors.push('read_only must be a boolean');
    if (!c.audit || typeof c.audit !== 'object' || typeof c.audit.enabled !== 'boolean' || typeof c.audit.db_path !== 'string' || !c.audit.db_path) errors.push('audit must have enabled (boolean) and db_path (string)');
    if (c.webhooks !== undefined && !Array.isArray(c.webhooks)) errors.push('webhooks must be an array');
  }
  if (!Array.isArray(c.tokens)) { errors.push('tokens must be an array'); return errors; }
  const ids = new Set<string>(), secrets = new Set<string>(), names = new Set<string>();
  const roles = new Set(['auditor', 'developer', 'deployer', 'admin', ...(c.roles && typeof c.roles === 'object' ? Object.keys(c.roles) : [])]);
  c.tokens.forEach((t: any, i: number) => {
    const where = `tokens[${i}]`;
    if (!t || typeof t !== 'object' || Array.isArray(t)) { errors.push(`${where} must be an object`); return; }
    for (const key of ['id', 'name', 'token', 'created']) if (typeof t[key] !== 'string' || !t[key].trim()) errors.push(`${where}.${key} must be a non-empty string`);
    if (typeof t.token === 'string' && t.token.length < 8) errors.push(`${where}.token is too short`);
    if (typeof t.id === 'string') { if (ids.has(t.id)) errors.push(`${where}.id duplicates another token`); ids.add(t.id); }
    if (typeof t.token === 'string') { if (secrets.has(t.token)) errors.push(`${where}.token duplicates another token`); secrets.add(t.token); }
    if (typeof t.name === 'string') { if (names.has(t.name)) errors.push(`${where}.name duplicates another token`); names.add(t.name); }
    if (!isStringArray(t.scopes)) errors.push(`${where}.scopes must be an array of strings`);
    else {
      const unknown = t.scopes.filter((s: string) => !(s in TOOL_SCOPES));
      if (unknown.length) errors.push(`${where}.scopes has unknown group(s): ${unknown.join(', ')}`);
    }
    if (!isStringArray(t.allowed_paths)) errors.push(`${where}.allowed_paths must be an array of strings`);
    if (!isStringArray(t.denied_paths)) errors.push(`${where}.denied_paths must be an array of strings`);
    if (typeof t.shell_enabled !== 'boolean') errors.push(`${where}.shell_enabled must be a boolean`);
    if (t.read_only !== undefined && typeof t.read_only !== 'boolean') errors.push(`${where}.read_only must be a boolean`);
    if (t.role !== undefined && !roles.has(t.role)) errors.push(`${where}.role is not a known role`);
    if (t.expires !== undefined && (!Number.isFinite(new Date(t.expires).getTime()))) errors.push(`${where}.expires is not a valid date`);
    if (t.max_requests_per_minute !== undefined && (!Number.isInteger(t.max_requests_per_minute) || t.max_requests_per_minute < 1)) errors.push(`${where}.max_requests_per_minute must be a positive integer`);
    if (t.approval_mode !== undefined && !['auto', 'approval-required'].includes(t.approval_mode)) errors.push(`${where}.approval_mode must be auto or approval-required`);
    if (t.command_allowlist !== undefined && !isStringArray(t.command_allowlist)) errors.push(`${where}.command_allowlist must be an array of strings`);
  });
  if (c.webhooks !== undefined) {
    if (!Array.isArray(c.webhooks)) errors.push('webhooks must be an array');
    else c.webhooks.forEach((w: any, i: number) => {
      if (!w || typeof w !== 'object' || typeof w.url !== 'string' || !/^https?:\/\//.test(w.url)) errors.push(`webhooks[${i}].url must be http(s) URL`);
      else if (!isStringArray(w.events) || !w.events.length) errors.push(`webhooks[${i}].events must be a non-empty array`);
      if (typeof w?.enabled !== 'boolean') errors.push(`webhooks[${i}].enabled must be a boolean`);
    });
  }
  return errors;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
export async function main(argv: string[]): Promise<void> {
  if (argv.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
    const { launchTui } = await import('../tui/main.js');
    launchTui();
    return;
  }
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) { console.log(PKG.version); process.exit(0); }
  if (argv.length === 1 && (argv[0] === '-h' || argv[0] === '--help')) { console.log(HELP); process.exit(0); }
  const args = parseArgs(argv);
  if (args.flags.has('h') || args.flags.has('help')) { console.log(HELP); process.exit(0); }

  switch (args.command) {
    case 'init': cmdInit(args); break;
    case 'start': await cmdStart(args); break;
    case 'stop': cmdStop(); break;
    case 'tunnel': await cmdTunnel(args); break;
    case 'url': cmdUrl(args); break;
    case 'token': cmdToken(args); break;
    case 'policy': cmdPolicy(args); break;
    case 'scopes': cmdScopes(); break;
    case 'audit': cmdAudit(args); break;
    case 'approvals': cmdApprovals(args); break;
    case 'doctor': await cmdDoctor(args); break;
    case 'service': cmdService(args); break;
    case 'status': cmdStatus(); break;
    case 'schedule': cmdSchedule(args); break;
    case 'update': await cmdUpdate(args); break;
    case 'upgrade': await cmdUpdate(args); break;
    case 'webhook': cmdWebhook(args); break;
    case 'config': cmdConfig(args); break;
    case 'version': console.log(PKG.version); break;
    case '': console.log(HELP); process.exit(0); break;
    default:
      console.error(`Unknown command: ${args.command}\n`);
      console.log(HELP);
      process.exit(1);
  }
}
