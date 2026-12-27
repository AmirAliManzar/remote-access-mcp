import blessed from 'blessed';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import {
  loadConfig, tryLoadConfig, saveConfig, newTokenRecord,
  configPath, configDir, type RamcpConfig,
} from '../core/config.js';
import { resolveReal } from '../core/policy.js';
import { readRuntimeState, hasSystemd, isMac, isWindows } from '../core/platform.js';
import type { TunnelProviderName } from '../core/tunnel-providers.js';
import { resolveTailscaleBin } from '../core/tailscale.js';

const APP = 'Remote Access MCP';
const SERVICE_NAME = 'remote-access-mcp';
const SYSTEMD_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`;
const LAUNCHD_LABEL = 'ir.amiralimanzar.ramcp';
const TASK_NAME = 'RemoteAccessMCP';
const launchdFile = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);

type Screen = blessed.Widgets.Screen;
type Box = blessed.Widgets.BoxElement;

const glyph = {
  ok: '●',
  off: '○',
  warn: '▲',
};

/** Providers offered by the Connection menu (order is shared with the setup wizard). */
const TUNNEL_CHOICES: Array<{ label: string; args: string[] }> = [
  { label: 'Auto-select (recommended)', args: ['tunnel', '--provider', 'auto'] },
  { label: 'Tailscale Funnel — stable public HTTPS', args: ['tunnel', '--stable'] },
  { label: 'Tailscale Serve — stable, private to tailnet', args: ['tunnel', '--provider', 'tailscale-serve'] },
  { label: 'Pinggy — quick SSH tunnel', args: ['tunnel', '--provider', 'pinggy'] },
  { label: 'Cloudflare Quick Tunnel — ephemeral', args: ['tunnel', '--provider', 'cloudflare'] },
  { label: 'localhost.run — quick SSH tunnel', args: ['tunnel', '--provider', 'localhostrun'] },
  { label: 'NPort — quick SSH tunnel', args: ['tunnel', '--provider', 'nport'] },
  { label: 'Direct HTTP — needs a reachable port', args: ['tunnel', '--direct'] },
];

function choiceNeedsTailscale(args: string[]): boolean {
  if (args.includes('--stable')) return true;
  const index = args.indexOf('--provider');
  return index >= 0 && ['tailscale', 'tailscale-serve'].includes(args[index + 1] || '');
}

function tunnelUnavailableReason(args: string[]): string | null {
  if (choiceNeedsTailscale(args) && !resolveTailscaleBin()) return 'Tailscale CLI is not installed';
  return null;
}

function tailscaleInstallHelp(): string {
  const binaryHint = isMac()
    ? 'ramcp finds the app CLI automatically at:\n  /Applications/Tailscale.app/Contents/MacOS/Tailscale'
    : isWindows()
      ? 'Install Tailscale for Windows and sign in; ramcp finds tailscale.exe on PATH.'
      : 'Install Tailscale for Linux (https://tailscale.com/download/linux), then sign in.';
  return [
    'Tailscale is not installed on this machine, so this connection cannot start.',
    '',
    '1. Install Tailscale and sign in to this Mac:',
    '   https://tailscale.com/download/mac',
    '2. Connect this device in the Tailscale app.',
    '3. In the Tailscale admin console enable MagicDNS and HTTPS',
    '   Certificates, then enable Funnel for this device.',
    '',
    binaryHint,
    '',
    'No Tailscale account? Press Enter, choose Connection again, and pick',
    'Auto-select or Cloudflare Quick Tunnel — neither needs Tailscale.',
  ].join('\n');
}

function makeScreen(): Screen {
  const screen = blessed.screen({
    smartCSR: true,
    title: 'Remote Access MCP',
    fullUnicode: true,
    dockBorders: true,
    cursor: { artificial: true, blink: true, shape: 'line', color: 'cyan' },
  });
  screen.key(['q', 'C-c'], () => process.exit(0));
  return screen;
}

function clear(screen: Screen): void {
  screen.children.slice(0).forEach((c) => c !== screen && c.destroy());
  // Detach any one-shot global Enter handlers left by a previous screen.
  screen.program.removeAllListeners('key enter');
}

function header(screen: Screen, subtitle = ''): Box {
  const title = subtitle && subtitle !== APP ? `${APP}  ${subtitle}` : APP;
  return blessed.box({
    parent: screen,
    top: 0, left: 0, right: 0, height: 3,
    tags: true,
    content: `{bold}{cyan-fg}${title}{/cyan-fg}{/bold}`,
    border: { type: 'line' },
    style: { border: { fg: 'cyan' }, fg: 'white' },
  });
}

function footer(screen: Screen, text = '↑↓ Navigate   Enter Select   q Quit'): Box {
  return blessed.box({
    parent: screen,
    bottom: 0, left: 0, right: 0, height: 3,
    content: ` ${text}`,
    border: { type: 'line' },
    style: { border: { fg: 'gray' }, fg: 'gray' },
  });
}

function card(parent: Screen | Box, title: string, top: number, left: string | number, width: string | number, height: number): Box {
  return blessed.box({
    parent,
    top, left, width, height,
    label: ` ${title} `,
    tags: true,
    border: { type: 'line' },
    padding: { left: 1, right: 1 },
    style: { border: { fg: 'gray' }, label: { fg: 'cyan' }, fg: 'white' },
  });
}

function statusLine(label: string, state: 'ok' | 'warn' | 'off', value: string): string {
  const symbol = state === 'ok' ? `{green-fg}${glyph.ok}{/green-fg}` : state === 'warn' ? `{yellow-fg}${glyph.warn}{/yellow-fg}` : `{gray-fg}${glyph.off}{/gray-fg}`;
  return `${symbol} {bold}${label.padEnd(15)}{/bold} ${value}`;
}

function dashboard(screen: Screen, notice = ''): void {
  clear(screen);
  header(screen, 'Remote Access MCP');
  const cfg = loadConfig();
  const rt = readRuntimeState();
  const running = !!rt;
  const tunnel = !!rt?.tunnel_url;
  const direct = !!rt?.direct_url;

  const overview = card(screen, 'STATUS', 4, 1, '48%', 11);
  overview.setContent([
    '',
    statusLine('MCP Server', running ? 'ok' : 'off', running ? `Running · PID ${rt!.pid}` : 'Stopped'),
    statusLine('Connection', running ? 'ok' : 'off', running ? 'Listening locally' : 'Offline'),
    statusLine('Tunnel', tunnel ? 'ok' : direct ? 'ok' : 'off', tunnel ? 'Public URL assigned' : direct ? 'Direct HTTP' : 'Not connected'),
    statusLine('Authentication', cfg.tokens.length ? 'ok' : 'warn', cfg.tokens.length ? `${cfg.tokens.length} token(s)` : 'No tokens'),
    statusLine('Audit', cfg.audit.enabled ? 'ok' : 'warn', cfg.audit.enabled ? 'Enabled' : 'Disabled'),
    '',
    `{gray-fg}${cfg.host}:${cfg.port}${cfg.mcp_path}${running ? '  ·  live runtime is authoritative' : ''}{/gray-fg}`,
  ].join('\n'));

  const publicBox = card(screen, 'PUBLIC ENDPOINT', 4, '51%', '48%', 11);
  const publicUrl = rt?.tunnel_url || rt?.direct_url || (cfg.public_host ? `https://${cfg.public_host}${cfg.mcp_path}` : '—');
  const endpointState = rt?.tunnel_url || rt?.direct_url ? 'Live runtime endpoint' : cfg.public_host ? 'Configured endpoint · server currently stopped' : 'No public endpoint configured';
  publicBox.setContent(`\n {bold}{cyan-fg}${publicUrl}{/cyan-fg}{/bold}\n\n {gray-fg}${endpointState}{/gray-fg}\n\n {gray-fg}Full connector URL includes your token: \`ramcp url\`{/gray-fg}`);

  const menu = blessed.list({
    parent: screen, top: 16, left: 1, width: '98%', height: 10,
    label: ' MENU ', border: { type: 'line' },
    keys: true, vi: false, mouse: false,
    items: ['Server', 'Connection', 'Access', 'System', 'Setup', 'Quit'],
    style: {
      border: { fg: 'gray' }, selected: { bg: 'cyan', fg: 'black', bold: true },
      item: { fg: 'white', bold: false },
    },
    tags: true,
  });
  footer(screen, notice || undefined);
  screen.append(menu);
  menu.focus();
  menu.on('select', (_item, index) => {
    if (index === 0) serverMenu(screen);
    else if (index === 1) tunnelMenu(screen);
    else if (index === 2) tokenMenu(screen);
    else if (index === 3) systemMenu(screen);
    else if (index === 4) wizard(screen);
    else process.exit(0);
  });
  screen.render();
}

function nodeLaunchArgs(args: string[]): string[] {
  return [...process.execArgv, process.argv[1], ...args];
}

function readLogTail(log: string, maxBytes = 4000): string {
  try {
    const size = fs.statSync(log).size;
    const length = Math.min(size, maxBytes);
    const fd = fs.openSync(log, 'r');
    try {
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

function readLogSince(log: string, offset: number, maxBytes = 16000): string {
  try {
    const size = fs.statSync(log).size;
    if (size <= offset) return '';
    const length = Math.min(size - offset, maxBytes);
    const fd = fs.openSync(log, 'r');
    try {
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

function runCommand(screen: Screen, args: string[]): void {
  clear(screen);
  const box = card(screen, 'OPERATION', 4, 2, '96%', 20);
  const startedAt = Date.now();
  const commandText = `ramcp ${args.join(' ')}`;
  footer(screen, `Running: ${commandText.slice(0, 90)}`);
  let output = '';
  let finished = false;
  const append = (data: Buffer | string) => {
    output += data.toString();
    // Raw command output must not be interpreted as blessed colour markup.
    const safe = output.replace(/\{/g, '\\{');
    box.setContent(`\n{gray-fg}$ ${commandText}{/gray-fg}\n\n${safe.slice(-14000)}`);
    screen.render();
  };
  try {
    const child = spawn(process.execPath, nodeLaunchArgs(args), { stdio: ['ignore', 'pipe', 'pipe'], env: process.env, windowsHide: true });
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (error: Error) => {
      if (finished) return;
      finished = true;
      showOperationResult(screen, box, commandText, output, null, error, Date.now() - startedAt);
    });
    child.on('close', (code, signal) => {
      if (finished) return;
      finished = true;
      showOperationResult(screen, box, commandText, output, code, signal ? new Error(`terminated by signal ${signal}`) : null, Date.now() - startedAt);
    });
    screen.render();
  } catch (error) {
    showOperationResult(screen, box, commandText, output, null, error instanceof Error ? error : new Error(String(error)), Date.now() - startedAt);
  }
}

function showOperationResult(screen: Screen, box: Box, commandText: string, output: string, code: number | null, error: Error | null, elapsedMs: number): void {
  const ok = code === 0 && !error;
  const reportId = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
  const detail = error?.message || (code === null ? 'process ended without an exit code' : `exit code ${code}`);
  const cleanOutput = (output.trim() || '(no output)').replace(/\{/g, '\\{');
  const color = ok ? 'green-fg' : 'red-fg';
  const state = ok ? '✓ Completed successfully' : '✗ Operation failed';
  // Put the verdict and error first. A verbose provider log used to push the
  // most important line below the fixed-height card, leaving only raw output.
  box.setContent(`\n{gray-fg}$ ${commandText}{/gray-fg}\n\n{${color}}${state}{/${color}}${error ? `\n{bold}Error:{/bold} ${detail.replace(/\{/g, '\\{')}` : ''}\n{bold}Report ID:{/bold} ${reportId}   {bold}Exit:{/bold} ${code === null ? 'n/a' : code}   {bold}Time:{/bold} ${elapsedMs}ms\n\n${cleanOutput.slice(-4000)}\n\n{gray-fg}Send the Report ID and this output when reporting a failure.{/gray-fg}`);
  footer(screen, 'Enter Back   q Quit');
  screen.onceKey('enter', () => dashboard(screen));
  screen.render();
}

function showNotice(screen: Screen, title: string, body: string, isError = false, back: () => void = () => dashboard(screen)): void {
  clear(screen);
  header(screen, title);
  const box = card(screen, isError ? 'ACTION NEEDED' : 'NOTICE', 4, 3, '94%', 19);
  box.setContent(`\n ${body.replace(/\{/g, '\\{')}`);
  footer(screen, 'Enter Back   q Quit');
  screen.onceKey('enter', back);
  screen.render();
}

function serviceInstalled(): boolean {
  try {
    if (hasSystemd()) return fs.existsSync(SYSTEMD_FILE);
    if (isMac()) return fs.existsSync(launchdFile());
    if (isWindows()) {
      execFileSync('schtasks', ['/query', '/tn', TASK_NAME], { stdio: 'ignore', windowsHide: true });
      return true;
    }
  } catch { /* not installed / manager unavailable */ }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start `ramcp start` or `ramcp tunnel` as a detached process. The long-lived
 * gateway must never block the TUI event loop. Output is appended to
 * gateway.log inside the config directory and tails are shown on failure.
 */
async function startDetached(screen: Screen, args: string[], label: string): Promise<void> {
  clear(screen);
  const log = path.join(configDir(), 'gateway.log');
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const beforeSize = fs.existsSync(log) ? fs.statSync(log).size : 0;
  // Same height as runCommand's result card: failure details, exit code and
  // Report ID must remain visible; an 11-row card clipped the verdict.
  const box = card(screen, label.toUpperCase(), 4, 3, '94%', 20);
  box.setContent(`\n {yellow-fg}Starting in the background…{/yellow-fg}\n\n Command: ramcp ${args.join(' ')}\n Log file: ${log}`);
  footer(screen, 'Please wait — this does not block the interface');
  screen.render();
  const startedAt = Date.now();
  const commandText = `ramcp ${args.join(' ')}`;
  type DetachedExit = { code?: number | null; signal?: NodeJS.Signals | null; error?: Error };
  const exitState: { value: DetachedExit | null } = { value: null };
  let child: ReturnType<typeof spawn>;
  try {
    const fd = fs.openSync(log, 'a', 0o600);
    try {
      child = spawn(process.execPath, nodeLaunchArgs(args), {
        cwd: process.cwd(), env: process.env, detached: true, windowsHide: true,
        stdio: ['ignore', fd, fd],
      });
    } finally { fs.closeSync(fd); }
    child.once('error', (error: Error) => { exitState.value = { error }; });
    child.once('exit', (code, signal) => { exitState.value = { code, signal }; });
    child.unref();
  } catch (error) {
    showOperationResult(screen, box, commandText, readLogTail(log), null, error instanceof Error ? error : new Error(String(error)), Date.now() - startedAt);
    return;
  }
  const wantsTunnel = args[0] === 'tunnel' || args.includes('--tunnel') || args.includes('--direct');
  const deadline = Date.now() + (wantsTunnel ? 20_000 : 8_000);
  let rt = null as ReturnType<typeof readRuntimeState>;
  let tunnelFailure: string | null = null;
  while (Date.now() < deadline) {
    await sleep(150);
    if (exitState.value) break;
    if (wantsTunnel) {
      // A failed tunnel start leaves the local gateway alive by design. The
      // failure is written to the log, so surface it instead of leaving the
      // TUI dashboard stuck on "Not connected" with no explanation.
      const failed = /\[tunnel\] failed:\s*([^\r\n]+)/.exec(readLogSince(log, beforeSize));
      if (failed) { tunnelFailure = failed[1].trim(); break; }
    }
    rt = readRuntimeState();
    if (rt && rt.pid === child.pid) {
      if (!wantsTunnel || rt.tunnel_url || rt.direct_url) break;
    }
  }
  const newOutput = readLogSince(log, beforeSize);
  if (tunnelFailure) {
    // Stop the half-configured local gateway so Connection can be retried
    // immediately; it never obtained a public endpoint.
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    const stopDeadline = Date.now() + 2000;
    while (!exitState.value && Date.now() < stopDeadline) await sleep(100);
    if (!exitState.value) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    await sleep(120);
    const exitedAfterFailure = exitState.value as DetachedExit | null;
    showOperationResult(screen, box, commandText, readLogSince(log, beforeSize) || newOutput, null,
      new Error(`Tunnel setup failed: ${tunnelFailure}`), Date.now() - startedAt);
    return;
  }
  const exited = exitState.value as DetachedExit | null;
  if (exited) {
    const error = exited.error || new Error(exited.signal ? `terminated by signal ${exited.signal}` : `exited with code ${exited.code} before the gateway became ready`);
    showOperationResult(screen, box, commandText, newOutput || readLogTail(log), exited.code ?? null, error, Date.now() - startedAt);
    return;
  }
  if (rt && rt.pid === child.pid) {
    const pending = wantsTunnel && !rt.tunnel_url && !rt.direct_url;
    dashboard(screen, pending
      ? `● Gateway started (PID ${rt.pid}); the tunnel is still connecting. Reopen Server → Refresh in a moment.`
      : `● Gateway started in background · PID ${rt.pid} · logs: ${log}`);
    return;
  }
  showOperationResult(screen, box, commandText, newOutput || readLogTail(log), null, new Error('Gateway did not report a ready endpoint before the timeout.'), Date.now() - startedAt);
}

function sectionMenu(screen: Screen, title: string, items: string[], actions: Array<() => void>): void {
  clear(screen);
  header(screen, title);
  const list = blessed.list({
    parent: screen, top: 5, left: 3, width: '94%', height: Math.min(items.length + 3, 17),
    label: ` ${title.toUpperCase()} `, border: { type: 'line' }, keys: true, tags: true,
    items,
    style: { border: { fg: 'gray' }, selected: { bg: 'cyan', fg: 'black', bold: true }, item: { fg: 'white' } },
  });
  footer(screen); screen.append(list); list.focus(); screen.render();
  list.on('select', (_item, index) => actions[index]?.());
}

function privilegedOrRun(screen: Screen, args: string[]): void {
  if (hasSystemd() && process.getuid?.() !== 0) {
    showNotice(screen, 'Administrator Required', `This action manages a systemd unit and needs root.\n\nQuit the TUI and run:\n\n  sudo ramcp ${args.join(' ')}\n\nYour configuration is per-user; keep using the same terminal account for CLI setup.`);
    return;
  }
  runCommand(screen, args);
}

function serverMenu(screen: Screen): void {
  const installed = serviceInstalled();
  const rt = readRuntimeState();
  if (installed) {
    sectionMenu(screen, 'Server', [
      'Start MCP service',
      'Restart MCP service',
      'Stop MCP service',
      'Service Status',
      'Stop background gateway (non-service)',
      'Refresh Dashboard',
      'Back',
    ], [
      () => privilegedOrRun(screen, ['service', 'start']),
      () => privilegedOrRun(screen, ['service', 'restart']),
      () => privilegedOrRun(screen, ['service', 'stop']),
      () => runCommand(screen, ['service', 'status']),
      () => runCommand(screen, ['stop']),
      () => dashboard(screen),
      () => dashboard(screen),
    ]);
    return;
  }
  if (rt) {
    sectionMenu(screen, 'Server', ['Stop background gateway', 'Refresh Dashboard', 'Back'], [
      () => runCommand(screen, ['stop']),
      () => dashboard(screen),
      () => dashboard(screen),
    ]);
    return;
  }
  sectionMenu(screen, 'Server', ['Start MCP in background', 'Install autostart service', 'Refresh Dashboard', 'Back'], [
    () => { void startDetached(screen, ['start'], 'Start MCP'); },
    () => privilegedOrRun(screen, ['service', 'install']),
    () => dashboard(screen),
    () => dashboard(screen),
  ]);
}

function systemMenu(screen: Screen): void {
  sectionMenu(screen, 'System', ['Update Remote Access MCP', 'Diagnostics', 'Logs', 'Back'], [
    () => runCommand(screen, ['update']),
    () => diagnostics(screen),
    () => logs(screen),
    () => dashboard(screen),
  ]);
}

function tunnelMenu(screen: Screen): void {
  const rt = readRuntimeState();
  if (rt) {
    sectionMenu(screen, 'Connection', ['Stop running gateway', 'Keep current connection', 'Back'], [
      () => runCommand(screen, ['stop']),
      () => dashboard(screen),
      () => dashboard(screen),
    ]);
    return;
  }
  const items = [...TUNNEL_CHOICES.map((c) => tunnelUnavailableReason(c.args) ? `${c.label} — unavailable` : c.label), 'Back'];
  const actions = [...TUNNEL_CHOICES.map((c) => () => {
    if (tunnelUnavailableReason(c.args)) {
      showNotice(screen, 'Tailscale Not Installed', tailscaleInstallHelp(), true, () => tunnelMenu(screen));
      return;
    }
    void startDetached(screen, c.args, 'Open Connection');
  }), () => dashboard(screen)];
  sectionMenu(screen, 'Connection', items, actions);
}

function input(screen: Screen, title: string, value: string, done: (value: string) => void, cancel: () => void): void {
  const box = card(screen, title, 11, 4, '92%', 7);
  box.setContent('\n  Path to allow (leave empty for no filesystem access):');
  const text = blessed.textbox({
    parent: box, top: 2, left: 2, right: 2, height: 3,
    inputOnFocus: true, value, keys: true, border: { type: 'line' },
    style: { border: { fg: 'cyan' }, focus: { border: { fg: 'green' } } },
  });
  footer(screen, 'Enter Confirm   Esc Cancel (nothing is written until you finish setup)');
  text.focus(); screen.render();
  text.once('submit', (v: string) => done(v.trim()));
  text.once('cancel', () => cancel());
}

function wizard(screen: Screen): void {
  clear(screen);
  header(screen, fs.existsSync(configPath()) ? 'Setup · Existing Installation' : 'First-time Setup');
  const existing = tryLoadConfig();
  if (existing) {
    const cfg = existing;
    const box = card(screen, 'SETUP', 5, 3, '94%', 9);
    box.setContent(`\n {bold}Remote Access MCP is already configured.{/bold}\n\n Config: {cyan-fg}${configPath()}{/cyan-fg}\n Tokens: ${cfg.tokens.length}\n Endpoint: ${cfg.host}:${cfg.port}${cfg.mcp_path}\n\n Continue to add another allowed directory?`);
    const list = blessed.list({
      parent: screen, top: 16, left: 6, width: '88%', height: 5, keys: true,
      items: ['Continue setup', 'Back'], border: { type: 'line' },
      style: { border: { fg: 'gray' }, selected: { bg: 'cyan', fg: 'black', bold: true } },
    });
    footer(screen); screen.append(list); list.focus(); screen.render();
    list.once('select', (_x, i) => i === 0 ? setupPaths(screen, cfg) : dashboard(screen));
    return;
  }
  const fresh: RamcpConfig = {
    host: '127.0.0.1', port: 8765, public_host: '', mcp_path: '/mcp', log_level: 'info',
    audit: { enabled: true, db_path: path.join(configDir(), 'audit.jsonl') }, read_only: false, tokens: [],
  };
  setupPaths(screen, fresh);
}

function setupPaths(screen: Screen, cfg: RamcpConfig): void {
  clear(screen);
  header(screen, 'Setup · Step 1 of 3 · Access');
  const info = card(screen, 'ACCESS', 4, 4, '92%', 6);
  info.setContent('\n Choose the first directory the default token may access.\n You can grant more paths later with `ramcp policy allow <dir>`.');
  input(screen, 'Allowed Directory', '', (value) => {
    if (cfg.tokens.length) {
      const t = cfg.tokens[0];
      if (value) {
        const p = resolveReal(value);
        if (!t.allowed_paths.includes(p)) t.allowed_paths.push(p);
      }
    } else {
      const paths = value ? [resolveReal(value)] : [];
      cfg.tokens.push(newTokenRecord({ name: 'default', allowed_paths: paths }));
    }
    if (value === '') {
      // Explicit empty input preserves existing paths in the existing-config path.
      if (!cfg.tokens.length) cfg.tokens.push(newTokenRecord({ name: 'default', allowed_paths: [] }));
    }
    saveConfig(cfg);
    setupTunnel(screen);
  }, () => process.exit(0));
}

function setupTunnel(screen: Screen): void {
  clear(screen);
  header(screen, 'Setup · Step 2 of 3 · Connection');
  const items = ['Local only (add a tunnel later)', ...TUNNEL_CHOICES.map((c) => tunnelUnavailableReason(c.args) ? `${c.label} — unavailable` : c.label)];
  const list = blessed.list({
    parent: screen, top: 5, left: 4, width: '92%', height: Math.min(items.length + 3, 16),
    label: ' How should the gateway connect? ', border: { type: 'line' }, keys: true,
    items,
    style: { border: { fg: 'gray' }, selected: { bg: 'cyan', fg: 'black', bold: true }, item: { fg: 'white' } },
  });
  footer(screen); screen.append(list); list.focus(); screen.render();
  list.once('select', (_x, index) => {
    if (index === 0) finishWizard(screen, ['start']);
    else {
      const choice = TUNNEL_CHOICES[index - 1];
      if (tunnelUnavailableReason(choice.args)) {
        showNotice(screen, 'Tailscale Not Installed', tailscaleInstallHelp(), true, () => setupTunnel(screen));
      } else finishWizard(screen, choice.args);
    }
  });
}

function finishWizard(screen: Screen, startArgs: string[]): void {
  clear(screen);
  header(screen, 'Setup · Step 3 of 3 · Ready');
  const box = card(screen, 'READY', 4, 3, '94%', 11);
  const cfg = loadConfig();
  box.setContent(`\n {bold}{green-fg}✓ Remote Access MCP configuration saved{/green-fg}{/bold}\n\n Config: ${configPath()}\n Tokens: ${cfg.tokens.length} · Paths: ${cfg.tokens[0]?.allowed_paths.length || 0}\n\n {gray-fg}Starting runs the gateway in the background, so this interface stays responsive.{/gray-fg}\n\n Start the MCP server now?`);
  const list = blessed.list({
    parent: screen, top: 17, left: 5, width: '90%', height: 5, keys: true, border: { type: 'line' },
    items: ['Start now', 'Open dashboard', 'Exit'],
    style: { border: { fg: 'gray' }, selected: { bg: 'cyan', fg: 'black', bold: true }, item: { fg: 'white' } },
  });
  screen.append(list); list.focus(); footer(screen); screen.render();
  list.once('select', (_x, index) => {
    if (index === 0) { void startDetached(screen, startArgs, 'Start MCP'); }
    else if (index === 1) dashboard(screen);
    else process.exit(0);
  });
}

function tokenMenu(screen: Screen): void {
  clear(screen);
  header(screen, 'Tokens & Access');
  const cfg = loadConfig();
  const box = card(screen, 'TOKENS', 4, 2, '96%', 17);
  const lines = cfg.tokens.slice(0, 10).map((t) => ` {green-fg}${glyph.ok}{/green-fg} {bold}${t.name}{/bold}  ${t.id}  paths:${t.allowed_paths.length}  shell:${t.shell_enabled ? 'on' : 'off'}`);
  if (cfg.tokens.length > 10) lines.push(` … and ${cfg.tokens.length - 10} more (use ramcp token list)`);
  box.setContent(`\n${lines.join('\n')}\n\n {gray-fg}Existing tokens stay masked. Creating a token reveals its secret once on this screen; press Enter when you have stored it.{/gray-fg}`);
  const list = blessed.list({
    parent: screen, top: 22, left: 2, width: '96%', height: 4, keys: true,
    items: ['Generate new token', 'Back'],
    style: { selected: { bg: 'cyan', fg: 'black', bold: true }, item: { fg: 'white' } },
  });
  screen.append(list); list.focus(); footer(screen); screen.render();
  let generated = false;
  list.on('select', (_x, i) => {
    if (generated || i === 1) { dashboard(screen); return; }
    let n = cfg.tokens.length + 1;
    while (cfg.tokens.some((t) => t.name === `token-${n}`)) n++;
    const rec = newTokenRecord({ name: `token-${n}`, allowed_paths: [] });
    cfg.tokens.push(rec); saveConfig(cfg);
    box.setContent(`\n {bold}{green-fg}✓ New token created{/green-fg}{/bold}\n\n Name: {bold}${rec.name}{/bold}\n Token:\n {bold}{cyan-fg}${rec.token}{/cyan-fg}{/bold}\n\n Store it securely — the full secret is only shown here.\n Permissions: no filesystem paths, shell off, all tools. Adjust with:\n  ramcp policy allow <dir> --token ${rec.id}\n  ramcp policy scopes <groups> --token ${rec.id}`);
    list.setItems(['Done']);
    list.select(0);
    generated = true;
    footer(screen, 'Done — press Enter to return to the dashboard');
    screen.render();
  });
}

function diagnostics(screen: Screen): void {
  clear(screen);
  header(screen, 'Diagnostics');
  const cfg = loadConfig(); const rt = readRuntimeState();
  const tailscaleBin = resolveTailscaleBin();
  const box = card(screen, 'HEALTH CHECK', 4, 2, '96%', 19);
  const diagnosticLines = [
    statusLine('Configuration', 'ok', configPath()),
    statusLine('MCP Server', rt ? 'ok' : 'warn', rt ? `Running · ${rt.pid}` : 'Not running'),
    statusLine('Authentication', cfg.tokens.length ? 'ok' : 'warn', `${cfg.tokens.length} token(s)`),
    statusLine('Audit logging', cfg.audit.enabled ? 'ok' : 'warn', cfg.audit.enabled ? 'Enabled' : 'Disabled'),
    statusLine('Filesystem', cfg.tokens.some(t => t.allowed_paths.length) ? 'ok' : 'warn', `${cfg.tokens.reduce((n, t) => n + t.allowed_paths.length, 0)} allowed path(s)`),
    statusLine('Tunnel', rt?.tunnel_url ? 'ok' : 'off', rt?.tunnel_url || 'Not connected'),
    statusLine('Autostart service', serviceInstalled() ? 'ok' : 'off', serviceInstalled() ? 'Installed' : 'Not installed'),
    statusLine('Tailscale CLI', tailscaleBin ? 'ok' : 'warn', tailscaleBin || 'Not installed — choose Auto or Cloudflare for a quick tunnel'),
  ];
  box.setContent(`\n ${diagnosticLines.join('\n ')}\n\n {gray-fg}For provider-level diagnostics use \`ramcp doctor\` from the shell.{/gray-fg}`);
  footer(screen, 'Enter Back   q Quit'); screen.onceKey('enter', () => dashboard(screen)); screen.render();
}

function logs(screen: Screen): void {
  clear(screen);
  header(screen, 'Logs');
  const box = card(screen, 'RECENT OUTPUT', 4, 2, '96%', 19);
  box.setContent('\n {gray-fg}Use `ramcp service logs -f` for the live service journal.\n\nBackground processes started by the TUI write to the gateway log;\nthe TUI deliberately does not stream a second copy of the service here.{/gray-fg}');
  footer(screen, 'Enter Back   q Quit'); screen.onceKey('enter', () => dashboard(screen)); screen.render();
}

export function launchTui(): void {
  const screen = makeScreen();
  const cols = Number(screen.width), rows = Number(screen.height);
  if (cols < 88 || rows < 30) {
    clear(screen);
    header(screen, 'Terminal Too Small');
    const box = card(screen, 'RESIZE REQUIRED', 4, 2, '96%', 9);
    box.setContent(`\n Remote Access MCP needs at least 88 columns × 30 rows.\n Current size: ${cols} × ${rows}.\n\n Resize the terminal, then quit (q) and run \`ramcp\` again.`);
    footer(screen, 'q Quit');
    screen.render();
    return;
  }
  if (!tryLoadConfig()) wizard(screen);
  else dashboard(screen);
}
