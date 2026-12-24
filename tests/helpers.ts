import path from 'node:path';

/**
 * Environment for a child process whose config must live under `home` on
 * every supported OS. `HOME` alone only isolates Linux/macOS; Windows reads
 * APPDATA, and Linux prefers XDG_CONFIG_HOME when it is inherited from CI.
 */
export function isolatedEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ...extra,
  };
}

/** Mirror of platform.dataDir() for a supplied home on the current OS. */
export function dataDirForHome(home: string): string {
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'remote-access-mcp');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'remote-access-mcp');
  return path.join(home, '.config', 'remote-access-mcp');
}

export function configPathForHome(home: string): string {
  return path.join(dataDirForHome(home), 'config.json');
}
