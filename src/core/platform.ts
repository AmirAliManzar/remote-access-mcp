import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export type Platform = 'linux' | 'darwin' | 'win32';

export function platform(): Platform {
  const p = process.platform;
  if (p === 'win32' || p === 'darwin' || p === 'linux') return p;
  // Treat other POSIX (freebsd, openbsd…) as linux — same tooling surface.
  return 'linux';
}

export const isWindows = () => platform() === 'win32';
export const isMac = () => platform() === 'darwin';
export const isLinux = () => platform() === 'linux';

const whichCache = new Map<string, string | null>();

/** Locate an executable on PATH. Cached. Cross-platform (where.exe / which). */
export function which(bin: string): string | null {
  if (whichCache.has(bin)) return whichCache.get(bin)!;
  let found: string | null = null;
  try {
    const finder = isWindows() ? 'where' : 'which';
    const out = execFileSync(finder, [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    found = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || null;
  } catch {
    found = null;
  }
  whichCache.set(bin, found);
  return found;
}

/** Where per-user data (config, audit, tunnel binary) lives on this OS. */
export function dataDir(): string {
  if (isWindows()) {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'remote-access-mcp');
  }
  if (isMac()) {
    return path.join(os.homedir(), 'Library', 'Application Support', 'remote-access-mcp');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'remote-access-mcp');
}

/**
 * Legacy Linux/mac location (~/.config/remote-access-mcp) used by v1/v2.
 * loadConfig() migrates from here to dataDir() on first run.
 */
export function legacyDataDir(): string {
  return path.join(os.homedir(), '.config', 'remote-access-mcp');
}

/**
 * Ephemeral runtime state (live tunnel URL, pid) — deliberately NOT config.
 * A tunnel URL is valid only while the process runs, so persisting it into
 * config.json would clobber a server's real public_host.
 */
export function runtimeStatePath(): string {
  return path.join(dataDir(), 'runtime.json');
}

export interface RuntimeState {
  pid: number;
  tunnel_url?: string;
  tunnel_provider?: string;
  direct_url?: string;
  direct_port?: number;
  host: string;
  port: number;
  started: string;
}

export function writeRuntimeState(state: RuntimeState): void {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(runtimeStatePath(), JSON.stringify(state, null, 2), { mode: 0o600 });
}

export function clearRuntimeState(): void {
  try { fs.unlinkSync(runtimeStatePath()); } catch { /* already gone */ }
}

/** Read runtime state, but only if the owning process is still alive. */
export function readRuntimeState(): RuntimeState | null {
  try {
    const s = JSON.parse(fs.readFileSync(runtimeStatePath(), 'utf8')) as RuntimeState;
    try {
      process.kill(s.pid, 0); // signal 0 = existence check
    } catch {
      return null; // stale file from a crashed/stopped gateway
    }
    return s;
  } catch {
    return null;
  }
}

/** Path separators/casing differ — normalize for policy comparisons. */
export function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  // Windows and macOS default to case-insensitive filesystems.
  const cased = (isWindows() || isMac()) ? resolved.toLowerCase() : resolved;
  return isWindows() ? cased.replace(/\\/g, '/') : cased;
}

/** Does this platform have systemd (service install target)? */
export function hasSystemd(): boolean {
  return isLinux() && fs.existsSync('/run/systemd/system');
}

/** Human label for banners and `ramcp doctor`. */
export function platformLabel(): string {
  return `${platform()} ${os.release()} (${os.arch()})`;
}

/**
 * True when the module identified by `metaUrl` is the script Node was asked to
 * run. Comparing import.meta.url with `file://${argv[1]}` fails on Windows
 * (file:///D:/... vs file://D:\...) and for paths containing spaces or
 * non-ASCII characters because URLs are percent-encoded. Use real paths on
 * both sides and the same platform-aware comparison as the policy engine.
 */
export function isMainModule(metaUrl: string, argvPath: string | undefined = process.argv[1]): boolean {
  if (!argvPath) return false;
  try {
    const self = fs.realpathSync.native(fileURLToPath(metaUrl));
    const entry = fs.realpathSync.native(path.resolve(argvPath));
    return normalizePathForCompare(self) === normalizePathForCompare(entry);
  } catch {
    return false;
  }
}
