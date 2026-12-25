# Unreleased

## Cross-platform shell runtime

- Add an optional `shell` parameter to `run_command`, `run_background`, `run_parallel`, and `schedule_command`: `auto`, `bash`, `zsh`, `fish`, `sh`, `dash`, `ksh`, `pwsh`, `powershell`, and `cmd`.
- `auto` prefers portable POSIX shells (`bash → zsh → sh → dash → ksh → fish`) on Linux/macOS and `pwsh → powershell → cmd` on Windows. Explicit choices are never silently substituted; unavailable or unsupported shells return an actionable error.
- Run commands through native invocations: POSIX login shells get their native flags, PowerShell uses UTF-16LE `-EncodedCommand` with UTF-8 output and exit-code preservation, and cmd.exe executes a private temporary UTF-8 batch that switches to code page 65001 (fixing Unicode and command-line length limits).
- Report real exit codes and stderr, reserve room for truncation markers, and terminate the whole process tree on timeout/cancel (process groups on POSIX, `taskkill /T /F` on Windows). Background jobs use the same shell selection and cleanup.
- Bind shell approvals to the requested shell in addition to the exact command and working directory, preventing an approval for `auto` from executing under a different shell.
- Expose `default_shell` and `available_shells` in `system_info`; `ramcp doctor` now reports detected shells.

## Stable URL with Tailscale

- Add `tailscale` (public Funnel) and `tailscale-serve` (private tailnet-only) tunnel providers. `ramcp tunnel --stable` is an alias for `--provider tailscale`.
- Resolve the installed Tailscale CLI on Linux, macOS (including app-bundle path), and Windows; verify connection and `*.ts.net` DNS identity before exposing the local gateway.
- Manage Serve/Funnel configuration without `tailscale funnel reset`: refuse conflicting services, preserve private/public visibility, reuse identical pre-existing mappings read-only, and record ownership of mappings ramcp creates.
- Clean up only ramcp-owned mappings on graceful shutdown, adopt orphaned mappings after a crash, and roll back a newly installed mapping when public health verification fails.
- Keep the stable URL during health failures: reconcile in place rather than rotating to random tunnel providers; auto/recovery rotation remains limited to ephemeral providers.
- Support Tailscale HTTPS ports 443, 8443, and 10000 (Funnel), plus `--tailscale-port`; persist the selected provider and pass tunnel/provider flags through `service install`.
- Add English and Persian operator guides covering setup, persistence, security, verification, and Iran/unstable-Internet limitations.

## Installers, services, and tests

- Rewrite the Unix installer for Linux (glibc/Debian-based) and macOS: use existing Node.js 18+, otherwise verify and install official Node.js LTS, and fall back to a per-user npm prefix without sudo.
- Add a Windows PowerShell installer for Windows PowerShell 5.1 and PowerShell 7: per-user official Node.js zip with SHA-256 verification when needed, npm install with fallback prefix, and cmd/PowerShell next steps.
- Support `ramcp --version` / `-v`, which the installers and scripts can use for verification.
- Fix direct `node dist/server/run.js` detection on Windows and paths containing spaces/non-ASCII characters (previously the process exited silently when started this way).
- Quote/escape service paths for systemd and launchd, XML-escape launchd paths, and avoid claiming a non-existent Windows task log file.
- Make the existing test suite portable across Linux/macOS/Windows (OS-specific data directories, hermetic Windows env, permission assertions, cross-platform job command) and fix the runtime-state test to terminate its gateway instead of waiting for a 20-second timeout.
- Add pure argv tests, real shell integration tests (syntax, UTF-8, quoting, cwd, exit code, timeout), MCP end-to-end `run_command` tests, and Tailscale fake-CLI lifecycle/conflict/cleanup/health tests.
- Extend CI with Linux/macOS/Windows test jobs and real-shell coverage. Live Tailscale tailnet verification remains an operator step documented in the guide.

# 4.6.12

- Prevent overlapping tunnel recovery loops on the 3-second health monitor interval.
- Lock recovery before asynchronous supervisor/provider waits so only one recovery attempt can run at a time.
- Keep localhost.run supervisor reconnect handling isolated from concurrent Pinggy/Cloudflare/NPort failover attempts.

# 4.6.11

- Prevent Windows localhost.run supervisor reconnects from being mistaken for immediate provider failure.
- Give the localhost.run supervisor time to establish a replacement public endpoint before global tunnel failover.
- Re-verify the supervisor's new endpoint before rotating to another provider.

# 4.6.10

- Stop treating Direct HTTP as an automatic fallback when a tunnel fails.
- Direct HTTP now starts only when explicitly requested with `--direct` or enabled in configuration.
- On laptops behind NAT/private networks, a failed tunnel now reports the tunnel failure instead of exposing a misleading `<server-ipv4>` connector.
- Keep tunnel recovery/failover separate from Direct HTTP fallback.

# 4.6.9

- Replace the Windows localhost.run batch supervisor with a Node-based SSH supervisor that survives remote SSH disconnects and reconnects automatically.
- Keep the tunnel provider process alive across localhost.run remote-side session closures so the outer health monitor does not unnecessarily fail over to other providers.
- Preserve public URL detection and health verification across reconnects.
- Fix Windows NPort execution by invoking the resolved `npx.cmd` through the Windows shell without double-quoting the executable path.

# 4.6.7

- Fix Windows localhost.run SSH sessions by forcing the interactive PTY shape expected by localhost.run.
- Fix Windows NPort execution without relying on `shell: true`; launch command scripts through `cmd.exe` with explicit argument quoting.

# Changelog

## 4.6.6

- Harden Windows localhost.run SSH lifecycle by keeping the reverse tunnel attached to the Windows console stdin instead of using detached child-process semantics.
- Add `--debug` tunnel diagnostics with provider PID, command details, stdout/stderr snapshots, and temporary debug log paths.
- Harden Windows NPort execution through `npx.cmd` shell invocation.


## 4.6.5

- Hardened localhost.run SSH session lifetime on Windows by detaching the OpenSSH child from terminal lifecycle events and keeping its remote shell active.
- Added `nport` as an additional zero-config HTTPS tunnel provider for machines without public IPs or port forwarding.
- Added provider URL parsing and health verification for nport.
- Expanded automatic recovery to include nport and avoid immediately looping on a failed provider.

## 4.6.4

- Fix `ramcp update` on Windows by invoking `npm.cmd` instead of the POSIX `npm` executable name.
- Report a concise update failure instead of leaking an unhandled `spawnSync npm ENOENT` stack trace.
- Fix Windows SSH tunnel lifecycle by explicitly disabling pseudo-terminal allocation (`-T`).
- Hide the OpenSSH child console on Windows without changing tunnel process lifetime.


## 4.6.2

- Fixed Auto tunnel recovery repeatedly selecting the failed preferred provider.
- Recovery now rotates through every alternative provider before retrying the failed provider.
- Recovery logs the complete provider order and individual provider failures.

## 4.6.0 - Tunnel Recovery & Health Monitoring

- Hardened automatic tunnel recovery: detect reverse-SSH process death immediately, check public health every 3 seconds, and fail over to another provider before retrying the failed provider.
- Cloudflare Quick Tunnel now follows the same real Remote Access MCP health verification as SSH-based providers before being exposed as ready.

- Verifies public tunnel health against the actual Remote Access MCP `/health` payload instead of accepting any HTTP response.
- Detects provider-side failures such as localhost.run `503 No Tunnel here` as unhealthy.
- Adds continuous tunnel health monitoring with consecutive-failure protection against transient network errors.
- Automatically reconnects a failed tunnel and verifies the replacement before declaring recovery.
- Supports provider failover during recovery and persists the provider/URL that successfully recovered.
- Clears tunnel monitoring during graceful shutdown so recovery cannot race process teardown.
- Keeps local MCP service healthy even when the public tunnel is unavailable.

## 4.5.0 - Public Documentation & Agentic Positioning

- Reworked the public README around the core mission: turning MCP-compatible chatbots into practical agents that can operate on real laptops, desktops, VMs, and servers.
- Documented cross-platform usage, agentic workflows, security boundaries, background jobs, parallel execution, automation, plugins, and integrations.
- Added concise localized README editions for Persian, Chinese, Turkish, Russian, and Arabic audiences.
- Updated npm package description to clearly communicate the agentic machine-access use case.

## 4.5.0 - TUI & CLI Reliability

- Added explicit `ramcp service start|stop|restart` commands so the TUI never calls unsupported service actions.
- TUI server actions now use the service manager when an installed service is available instead of launching a foreground gateway that can block the UI.
- Added structured TUI operation reports with command, exit code, elapsed time, error detail, and a unique report ID for actionable failure reports.
- Added safe handling for child-process spawn/termination errors and empty output.
- Improved TUI header rendering to avoid duplicate branding when no subtitle is needed.
- Improved service-operation errors with actionable root/permission and service-manager diagnostics.
- Updated CLI help to document all service lifecycle commands.
- Hardened operational flows so unsupported states are detected and presented instead of falling through to generic usage errors.

## 4.4.0 - TUI UX & Reliability

- Fixed Blessed tag rendering so status cards and formatted values are rendered instead of showing raw markup.
- Renamed the TUI header and terminal title to `Remote Access MCP`, and aligned all remaining setup-wizard wording (no stray codename).
- Improved the dashboard to show the configured public endpoint even when the MCP server is stopped.
- Reorganized the main navigation into Server, Connection, Access, System, and Setup sections.
- Added dedicated Server and System menus to reduce navigation ambiguity and keep operational actions separated.


## 4.3.0 - TUI Experience

- Added an interactive terminal UI when `ramcp` is launched without arguments from an interactive terminal.
- Added a guided first-run setup wizard for filesystem access and connection/tunnel selection.
- Added an environment-focused dashboard for MCP runtime, connection, tunnel, authentication and audit status.
- Added interactive tunnel/provider selection for Auto, Pinggy, Cloudflare, localhost.run and Direct HTTP.
- Added TUI views for tokens/access, diagnostics and operational output while preserving the existing script-friendly CLI commands.
- Kept TUI scope limited to Remote Access MCP; it does not act as a general server control center.
- Added the Blessed terminal UI runtime dependency and packaging support.

## 4.2.0 - Persistent Public Access

- Added direct HTTP fallback on high dynamic ports only.
- Reserved common public/service ports such as 80, 443, 8443, 2083, 2087 and 2096.
- Added automatic UFW allow/cleanup for direct HTTP ports when available.
- Added public IPv4 detection and direct connector URL output.
- Added preferred tunnel provider persistence so auto mode retries the last successful provider first.
- Persisted the last tunnel URL as historical state without presenting stale URLs as live.
- `ramcp url` now reports the live direct HTTP connector when active.


## 4.1.0 - Multi-Provider Tunnels

- Added pluggable tunnel providers: Cloudflare Quick Tunnel, Pinggy, and localhost.run.
- Added `--provider cloudflare|pinggy|localhostrun|auto` selection and automatic fallback.
- Cloudflare Quick Tunnel URL parsing now explicitly rejects `api.trycloudflare.com`, preventing the control-plane API endpoint from being shown as the public MCP URL.
- Provider selection remains opt-in; existing production `mcp.amiralimanzar.ir` configuration is not changed by tunnel provider support.


## 4.0.0 - Final Hardening

### Security & Reliability
- Hardened plugin registry mutations with a cross-process lock and atomic lockfile replacement.
- Plugin installation now cleans up partial destinations on failure and revalidates the copied manifest before fingerprinting.
- Final release verification covers build, type checking, the complete regression suite, dependency audit, diff hygiene, production boot, Codebase Memory isolation, plugin sandbox behavior, tamper detection, and concurrent plugin installation.
- No automatic publishing or registry distribution is performed by the release process.

## 3.9.0 - Plugin Isolation & Ecosystem

### Added
- Out-of-process MCP plugin hosting with short-lived child processes.
- Plugin manifest validation, SHA-256 installation fingerprints and fail-closed integrity verification.
- Namespaced plugin tools (`plugin_<name>__<tool>`) with token-scope and read-only gates.
- Node filesystem permission isolation, dedicated plugin `data/` write area, optional child-process permission, Linux network namespace isolation and deny-by-default network controls.
- Bounded plugin startup/execution time and explicit `RAMCP_PLUGIN_UNSANDBOXED=1` escape hatch for operators who intentionally accept local-trust execution.

### Changed
- The old `trusted: true` in-process plugin model is no longer a security boundary and is not accepted by the installer.
- There is no automatic remote plugin registry/download path; plugin installation remains local and explicit.

## 3.1.2 - Critical Packaging Fix

### Fixed
- **`ramcp` / `remote-access-mcp` commands were broken in published 3.1.0 and 3.1.1**: the `bin` entries pointed at `dist/cli.js`, which stopped being generated when the duplicate `src/cli.ts` entry was removed. Bin entries now point at the real entry `dist/main.js`.
- CI's smoke test had been failing on this since 3.0.2 — the release workflow (which lacks the smoke step) kept publishing broken tarballs.

## 3.1.1 - Security & Reliability Hardening

### Fixed
- Hardened command allowlists against shell chaining, redirection, substitution and other operator-based bypasses.
- Removed production dependency audit findings by pinning the vulnerable `qs` transitive dependency through an npm override.
- Hardened managed filesystem change sets with pre-mutation capture, create/delete tracking and resumable rollback.
- Made background job persistence safe across concurrent gateway processes with locking, merged writes and live-owner protection.
- Made shell approvals durable across restarts and bound them to the exact command and working directory.
- Approvals are now atomically single-use and record the approving token fingerprint.
- Required explicit `trusted: true` for local plugins and prevented plugin entrypoints from escaping their plugin directory.
- Implemented the `ramcp://audit` resource instead of returning a placeholder.

### Security notes
- Plugins remain an explicitly trusted in-process extension mechanism; they are not a sandbox.
- Health watchers persist their configuration and recover after gateway restart; a single live gateway process owns each watcher, and they remain application-level timers rather than OS services.


## 3.1.0 - Parallel Workers & Agent Operations

### Added
- Bounded background job worker pool with persistent job metadata, output capture, cancellation, timeouts and retries.
- `run_parallel` for bounded parallel shell task execution.
- Binary-safe `upload_file` / `download_file` with size limits and SHA-256 verification.
- Command allowlists, approval mode and approval decisions for shell operations.
- Transaction-style change sets with backup, commit and rollback.
- MySQL/PostgreSQL/Redis CLI-based database query support with environment-held credentials.
- Structured system and service diagnostics.
- Health watchers with webhook alerts.
- MCP Resources for system, services, network, projects and audit context.
- MCP Prompts for diagnosis, deployment, security audit and project inspection.
- Token roles: auditor, developer, deployer and admin.
- Local trusted plugin manifest/install/remove/list management.

### Compatibility
- Node.js 18+ remains supported.


All notable changes to Remote Access MCP are documented here.

## [3.0.2] - 2026-09-01

- Standardized the core runtime requirement at Node.js 18+.
- Moved optional MCP integrations out of the mandatory dependency set so the core gateway can install on supported Node.js 18 environments.
- Hardened the dedicated Codebase Memory runtime isolation used by Remote Access MCP.
- Kept Codebase Memory state separate from other services on the same machine.
- Added regression coverage for per-instance runtime, cache, data, and workspace paths.

## [3.0.1]

- Initial 3.0.x patch release before the documentation, packaging, and isolation hardening in 3.0.2.

## [3.0.0] - 2026-09-01

- Removed fleet / multi-server orchestration to keep the gateway focused on one machine per instance.
- Retained webhooks and configuration backup/restore as local gateway capabilities.
- Improved transport compatibility and security boundaries around local operations.

## [2.x]

See the repository history for changes from the 2.x development line.

## 4.6.3

- Fix SSH tunnel lifecycle on Windows by keeping the SSH stdin stream open instead of closing it immediately.
- Prevent localhost.run and Pinggy tunnels from exiting after successfully exposing and verifying a public URL.
- Harden tunnel recovery against provider process termination after initial health verification.
