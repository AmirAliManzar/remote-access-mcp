# Remote Access MCP

Remote Access MCP is a self-hosted [Model Context Protocol](https://modelcontextprotocol.io) server that connects an AI client to one machine you control. The client gets typed tools for files, commands, Git, services, databases and diagnostics instead of a raw SSH session. You decide which tools and directories each token can use.

Install it on a laptop, home server, cloud VM or build box. A gateway serves one machine; it is not a fleet manager.

[![npm](https://img.shields.io/npm/v/remote-access-mcp.svg)](https://www.npmjs.com/package/remote-access-mcp)
[![CI](https://github.com/AmirAliManzar/remote-access-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/AmirAliManzar/remote-access-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.12-339933)

## A typical session

You have a failing test on a development machine and your MCP client connected to that machine. You ask:

> The checkout tests fail after the last change. Reproduce it, find the cause, patch it, and run the checkout and order tests again.

With a token that can read/write the repository and run commands, the client can list the project, read the failing test, execute it, inspect stderr and the exit code, edit the source, and rerun the tests. Each tool call is checked against the token's policy and written to the audit log. A read-only token, or a token with no allowed paths, cannot perform that workflow.

The same gateway works for debugging a server, reading logs, inspecting a database, creating a file or running a build. What the model can do is limited by the token you give it, not by the client.

## How it fits together

```text
MCP client (Claude, ChatGPT, Grok, Qwen, …)
        │  HTTPS + MCP
        ▼
Tunnel or your reverse proxy
        │
        ▼
Remote Access MCP gateway (Node.js, bound to one local port)
  token auth · path/scope/read-only policy · approvals · audit
        │
        ├─ filesystem      ├─ shell / background jobs / schedules
        ├─ Git / databases ├─ services / logs / packages
        └─ optional integrations and plugins
        │
        ▼
The machine you installed it on
```

The gateway speaks Streamable HTTP (stateful and stateless) and the older SSE transport. With a URL-path token it serves `/<token>/mcp` and `/<token>/sse`; with `Authorization: Bearer <token>` it also serves `/mcp` and `/sse`. The legacy `/mcp` alias stays available when you change `mcp_path`.

## Supported environments

Node.js **22.12 or newer** is required. CI runs on Node 22 and 24 on Linux and Windows, and Node 22 on macOS.

| Platform | Gateway and service | Shells |
|---|---|---|
| Linux (glibc, Debian/Ubuntu and derivatives) | foreground, systemd unit, optional nginx vhost | bash, zsh, fish, sh, dash, ksh when installed |
| macOS | foreground, per-user launchd agent | bash, zsh, fish, sh, dash, ksh when installed |
| Windows 10/11/Server | foreground, per-user Scheduled Task at logon | PowerShell 7 (`pwsh`), Windows PowerShell 5.1 (`powershell`), `cmd.exe` |

`shell: "auto"` picks the first available of `bash → zsh → sh → dash → ksh → fish` on Linux/macOS and `pwsh → powershell → cmd` on Windows. Naming a shell explicitly uses that shell or returns an error; it never falls back to another one. See [Shell execution](#shell-execution).

## Install

### npm

```bash
npm install -g remote-access-mcp
ramcp --version
```

Both `ramcp` and `remote-access-mcp` are installed as commands. Node is downloaded or upgraded by the installers below when needed.

The default npm install includes optional integrations (Context7 and Codebase Memory). If you want a smaller install and do not need them:

```bash
npm install -g remote-access-mcp --omit=optional
```

To upgrade later, use `ramcp update` (add `--dry-run` to see the registry version first) or reinstall with npm.

### Linux and macOS installer

```bash
curl -fsSL https://raw.githubusercontent.com/AmirAliManzar/remote-access-mcp/main/install.sh | bash
```

The script uses an existing Node 22.12+ installation when present. Otherwise it downloads the official Node 22 LTS archive from nodejs.org (or `NODE_MIRROR`), checks it against the published SHA-256 file, and installs Node and `ramcp` under `/usr/local` for root or `~/.local` for a regular user. If the existing global npm prefix is not writable it installs into `~/.local`; no sudo is needed for a user install. On a fresh Node bootstrap it installs the package into the same prefix that owns the Node symlinks, so `~/.local/bin/ramcp` is present in new shells that include `~/.local/bin` on PATH.

Useful environment variables: `RAMCP_PACKAGE_SPEC` (for example a local tarball), `NODE_VERSION_LINE` (default `22`) and `NODE_MIRROR`.

### Windows installer

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/AmirAliManzar/remote-access-mcp/main/install.ps1 -OutFile install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

Works with Windows PowerShell 5.1 and PowerShell 7. If Node 22+ is missing it downloads the official Windows Node 22 LTS zip into your user profile, verifies SHA-256, installs the package under your user npm prefix, and prints the command to add that prefix to PATH. It asks for no administrator rights. `-Package <path-or-spec>` installs a specific package or tarball; `-NodeLine` changes the LTS line.

Neither installer initializes, starts or exposes the gateway.

## Quick start

Run these commands on the machine the agent should use.

```bash
ramcp init
ramcp policy allow ~/Projects/my-app
ramcp policy shell on
ramcp tunnel --provider cloudflare
```

`ramcp tunnel` stays in the foreground and prints the public URL and connector URL. Keep it running while you use the connector. From another terminal:

```bash
ramcp url          # complete connector URL, including the token
ramcp status       # live endpoint, service and policy summary
ramcp doctor       # config, endpoint, shells, tunnel and audit checks
```

Open your MCP client's custom connector screen and use the URL printed by `ramcp url`. For a client that supports headers, use the base URL and send `Authorization: Bearer <token>`; the token never has to appear in the URL. Clients that auto-select legacy SSE work with `/<token>/sse`.

Before exposing anything to a remote client, read [Tokens and permissions](#tokens-and-permissions). A new token has no filesystem access and shell disabled. If the client connects but cannot see files, that is the first thing to check.

## The terminal UI

Run `ramcp` with no arguments in a terminal at least 88 columns by 30 rows to open the operator UI. It uses the current user's configuration directory, just like the CLI.

- **First run** is a three-step setup: allowed directory → connection type (local, Auto, Tailscale Funnel/Serve, Cloudflare, Pinggy, localhost.run, NPort or Direct HTTP) → start now or open the dashboard. Cancelling before completion writes nothing.
- **Dashboard** shows whether the gateway process is alive, its PID and live public endpoint, token count, audit state and the configured local address. The public box shows the base endpoint; use `ramcp url` for a connector URL containing the token.
- **Server** detects systemd units, launchd agents and Windows Scheduled Tasks. It can start/restart/stop the managed service, show status, or start/stop a background gateway when no service is installed. Starting a gateway or tunnel is detached: the operation screen returns to the dashboard when the endpoint is ready and does not block the UI.
- **Connection** offers the same tunnel providers as the CLI, plus Direct HTTP. If a gateway is already running it asks you to stop it before opening another connection.
- If Tailscale is not installed, the Tailscale choices are marked unavailable and selecting one explains how to install/sign in/enable MagicDNS, HTTPS certificates and Funnel. Auto-select and Cloudflare Quick Tunnel do not need Tailscale. A tunnel that fails to start shows the provider error and stops its half-configured local gateway so you can retry.
- **Access** lists tokens with paths and shell flags, and can generate one new token. The new secret is displayed on that screen until you press Enter; existing tokens stay masked. For roles, scopes and allowlists use the CLI.
- **System** runs `ramcp update`, shows local diagnostics and explains where logs live.
- `q` or Ctrl+C quits. On Linux, service actions that need root show the exact `sudo ramcp …` command to run after quitting; the TUI does not ask for or store a sudo password.

Background gateways started from the TUI append output to `gateway.log` in the configuration directory. A failed start shows the recent log, exit code and a report ID.

## Tokens and permissions

A token can be bound to:

- allowed paths and denied paths (deny wins; paths are resolved through symlinks before checking)
- tool scopes or all tools
- shell on/off, an executable allowlist, and `auto` or `approval-required` mode
- read-only mode, a requests-per-minute limit and an expiry date
- a role: `auditor`, `developer`, `deployer` or `admin`

The first `init` token is named `default`. It has no paths and no shell. Grant only what you need:

```bash
ramcp policy allow ~/Projects/my-app
ramcp policy shell on
```

For a dedicated read-only client:

```bash
ramcp token add --name reviewer \
  --paths ~/Projects/my-app \
  --scopes filesystem,git,project \
  --read-only
```

`reviewer` can inspect files and run read-only Git views, but cannot write files or run local mutating Git verbs. `read_only` also refuses shell, package/service changes, database queries, task mutations and other state-changing tools. `ramcp policy readonly on` is a global kill switch that also ends existing transports; reconnect the client after changing policy.

For a client that should execute only selected programs:

```bash
ramcp token add --name builder \
  --paths ~/Projects/my-app \
  --scopes filesystem,shell,git,jobs,project \
  --shell \
  --commands npm,node,git \
  --rpm 60
```

`--commands` is an executable allowlist checked before every foreground, background or scheduled command. Shell control operators, substitutions and chained commands are rejected when an allowlist is active. Enabling shell is still a significant grant: commands run as the gateway's operating-system user, and the filesystem path sandbox does not confine shell commands. Use a dedicated OS account, a narrow allowlist, or approval mode when that matters.

### Human approval for commands

```bash
ramcp token add --name assisted --shell --approval required --paths ~/Projects/my-app
```

`run_command` then returns an approval ID instead of running the command. Decide it from the operator terminal, outside the AI client:

```bash
ramcp approvals list
ramcp approvals approve <id>
ramcp approvals reject <id>
```

The approval is consumed once and is bound to the exact command, working directory and shell. A token can only inspect its own approvals. `approval_decide` is restricted to tokens with the `admin` or `deployer` role; a normal or role-scoped requesting token cannot approve itself. Background jobs, parallel jobs and scheduled commands do not run under `approval-required`; use approved `run_command` calls for that token.

Useful scope groups (see `ramcp scopes` for the full, version-specific list): `filesystem`, `shell`, `git`, `jobs`, `schedule`, `automation`, `project`, `planning`, `services`, `packages`, `database`, `sqlite`, `http`, `browser`, `diagnostics`, `infrastructure`, `changes`, `security`, `plugins`, `approvals`, `transfer`.

Other token operations:

```bash
ramcp token list
ramcp token show [id-or-name] --full
ramcp token rotate [id-or-name]
ramcp token revoke <id-or-name>       # an explicit selector is required
```

Names, roles, numeric rate limits, approval modes, scopes and expiry dates are validated before a token is saved. Rotating or revoking takes effect on the next request; active stateful sessions also close when configuration changes.

## Shell execution

`run_command`, `run_background`, `run_parallel` and `schedule_command` accept an optional `shell`:

`auto` (default), `bash`, `zsh`, `fish`, `sh`, `dash`, `ksh`, `pwsh`, `powershell`, `cmd`.

The selected runtime returns the real exit code, stdout and stderr. Output is UTF-8. PowerShell uses UTF-16LE encoded commands and sets UTF-8 output; `cmd.exe` runs a temporary UTF-8 batch file with code page 65001, which avoids command-line length limits and Unicode loss. POSIX invocations start their own process group and timeouts/cancellation terminate the entire group. Windows uses `taskkill /T /F` to terminate the process tree. Approval records include the requested shell.

Explicit platform mismatches fail with a clear error. For example `cmd` or `powershell` on Linux is rejected, and so is `fish` on a machine where fish is not installed. `ramcp doctor` reports the default shell and all detected runtimes; `system_info` returns the same via MCP.

## Background jobs, schedules and automations

- **Jobs:** `run_background` and `run_parallel` return job IDs; `job_status`, `job_output`, `job_list` and `job_cancel` are scoped to the owning token. The worker pool is bounded, output is capped, jobs persist metadata, can retry bounded attempts, and have per-job timeouts. Cancellation is recorded before signalling, so SIGKILL escalation and Windows `taskkill` results do not get retried as ordinary failures. Job output is not truncated by the generic context compactor.
- **Schedules:** `schedule_command` stores one-shot or recurring tasks owned by the token that created them. Only the owner can list or cancel them. Each run re-checks live policy: owner still exists, not read-only, shell enabled, scopes still allow scheduling, the command still matches the allowlist and approval mode is not `approval-required`. Runs of the action are recorded in the audit log as `scheduled_execution`. Legacy tasks with no owner record are not executed; recreate them if you rely on them.
- **Automations:** interval, tool, webhook, file and health triggers can run allowed tools. Rules are token-isolated. `automation_trigger` evaluates the rule's conditions and runs the actions for manual triggers of any rule type. Control-plane and approval tools cannot be automation actions. Actions execute through the normal policy/audit handlers.
- **Recovery:** autonomous recovery is off by default (`RAMCP_AUTONOMOUS=1` enables only what the autonomy gate allows). The minimum risk of an action is derived from the tool: shell, delete, service, package removal, database/SQL and plugin actions are treated as critical; other mutations are at least high. A rule cannot understate its action as low. High and critical autonomy still require their separate opt-in environment variables as documented in [SECURITY.md](SECURITY.md).
- **Webhooks:** `ramcp webhook add --url ... --events tool.error,tool.success` configures outbound notifications. `*` selects both. The CLI no longer prints meaningless per-process delivery counters; test the endpoint from your own monitoring.

## Stable URL with Tailscale

If you want the same HTTPS hostname across restarts, Tailscale Funnel is the built-in option:

```bash
ramcp tunnel --stable
# equivalent to: ramcp tunnel --provider tailscale
```

This prints `https://<machine>.<tailnet>.ts.net/<token>/mcp`. `--provider tailscale-serve` serves the same node name privately to devices in your tailnet. `--tailscale-port` selects 443 (default), 8443 or 10000 for Funnel as supported by Tailscale. The gateway never runs `tailscale funnel reset`. It refuses to take over a conflicting mapping, reuses an existing matching mapping read-only, cleans up a mapping it created on shutdown, records a marker to adopt after a crash, and rolls back a failed new mapping. If an established stable tunnel becomes unhealthy it reconciles the mapping and keeps the URL instead of switching to a random provider.

Prerequisites on the machine: Tailscale installed and logged in, MagicDNS and HTTPS certificates enabled for the tailnet, and Funnel enabled for the node when using public Funnel. The service installer forwards these flags:

```bash
sudo env "PATH=$PATH" ramcp service install --tunnel --stable --tailscale-port 443
```

The Tailscale CLI is detected on Linux/macOS (including the app bundle) and Windows. For details, provider trade-offs and live verification steps see [Stable HTTPS URL with Tailscale](docs/stable-url-tailscale.md) ([فارسی](docs/stable-url-tailscale.fa.md)).

**Availability caveat:** a stable name is not a guarantee that the path to it is reachable. Tailscale depends on its control plane and relays; networks that block them, or an outage at the provider, can make the endpoint unavailable while the name stays the same. Quick tunnels (Cloudflare Quick Tunnel, Pinggy, localhost.run, NPort) are easier to reach in some restricted networks but their free hostnames change when recreated. `ramcp tunnel` in auto mode chooses an available quick provider and remembers the last successful choice. Direct HTTP requires an inbound port and firewall rule. Named Cloudflare Tunnel on your own domain is a roadmap item, not implemented here.

If the gateway starts before networking/Tailscale is ready, the local gateway still listens but the tunnel may not be established; check `ramcp status`, then restart the service/process. Automatic retry on startup is on the roadmap.

## Run in the background

Without a service manager, start a detached gateway from the TUI, or run in the foreground under your own supervisor:

```bash
ramcp start                       # local gateway only
ramcp start --tunnel --provider cloudflare
ramcp stop                        # stops a foreground/detached gateway, not a managed service
```

`--port`, `--host`, `--direct`, `--direct-port`, `--read-only` and `--debug` are available on `start`. `ramcp tunnel --direct` uses a high dynamic port and checks local/edge health before reporting the endpoint. Runtime endpoints are written to `runtime.json`; `status`, `url` and `doctor` prefer the live bound host/port over the configured defaults.

### systemd (Linux)

Set up the configuration as the user who will operate it, then install the unit with sudo:

```bash
ramcp init
ramcp policy allow /srv/myapp
ramcp policy shell on
sudo env "PATH=$PATH" ramcp service install --domain mcp.example.com
ramcp url
```

The installer reads the invoking sudo user's configuration and sets the unit's `HOME` to that user, so the service and your normal CLI commands use the same config. If your user npm bin is not in sudo's `secure_path`, `sudo env "PATH=$PATH" ramcp ...` is required. A deliberately root-owned setup (`sudo ramcp init`) is also supported and then all admin commands run as root. `--domain` writes an nginx vhost and is Linux/systemd only.

```bash
sudo env "PATH=$PATH" ramcp service start
sudo env "PATH=$PATH" ramcp service restart
sudo env "PATH=$PATH" ramcp service stop
ramcp service status
sudo journalctl -u remote-access-mcp -f
sudo env "PATH=$PATH" ramcp service uninstall
```

The nginx vhost terminates nothing itself; use TLS at your reverse proxy/CDN or add certificates. For a self-contained HTTPS endpoint instead use `--tunnel --stable`.

### launchd (macOS)

```bash
ramcp service install
ramcp service start
ramcp service restart
ramcp service stop
ramcp service logs -f
ramcp service uninstall
```

The agent is per-user, runs at load, and writes `gateway.log` in the configuration directory. `service logs -f` follows appends and handles truncation/rotation. No sudo is required.

### Scheduled Task (Windows)

```powershell
ramcp service install
ramcp service status
ramcp service restart
ramcp service stop
ramcp service uninstall
```

The task runs at logon as the current user with limited privileges. It passes the same tunnel/provider/Tailscale arguments as the Unix installers. Current limitation: the Windows task does not redirect stdout/stderr to `gateway.log`, so `ramcp service logs` reports no log file there; run in the foreground or use the TUI's background start if you need captured output. `--domain` is not supported on Windows.

## Configuration, backup and audit

Configuration lives in the per-user data directory:

| Platform | Directory |
|---|---|
| Linux | `$XDG_CONFIG_HOME/remote-access-mcp` or `~/.config/remote-access-mcp` |
| macOS | `~/Library/Application Support/remote-access-mcp` |
| Windows | `%APPDATA%\remote-access-mcp` |

`config.json` stores tokens and policy and is created with mode 0600 on POSIX. `ramcp config show` prints it, including secrets. `ramcp config export [--out FILE]` writes a full backup with mode 0600; the default is `~/ramcp-export.json`, not a file in the current repository. `ramcp config import FILE` validates structure, token fields, scopes, roles, webhooks and limits before replacing the configuration, and keeps a timestamped `.bak-*` copy. `--merge` preserves local host/port/public host and unions tokens and webhooks. Imported audit paths are stored as given, so review them if you move a backup between machines.

Audit entries live in `audit.jsonl` by default and form a hash chain:

```bash
ramcp audit --limit 50
ramcp audit --tool run_command --since 2026-12-01T00:00:00Z --json
ramcp audit chain                  # exit 0 intact, exit 2 tampered or audit disabled
```

Arguments are redacted recursively by sensitive key before logging, including nested headers and automation/task action arguments. Long values are shortened. Invalid `--since`/`--limit` values are rejected rather than silently ignored. If audit is disabled, `audit chain` exits non-zero and `audit --json` returns `[]`.

Read-only commands (`status`, `url`, `doctor`, `scopes`, `audit`, `token list`, `schedule list`, `approvals list` and the TUI dashboard) do not initialize a missing configuration. If the package is not initialized they tell you to run `ramcp init`.

## Built-in tools

Version 5 registers **121 built-in tools** in these groups. The installed `ramcp scopes` output is the authoritative list for your version; `doctor` checks the environment rather than listing tools.

| Group | What it covers |
|---|---|
| Filesystem, transfer | list/read/write/edit/delete/search, file info, binary-safe upload/download with SHA-256; edit replacements are literal (`$` sequences are not expanded) |
| Shell, jobs | command execution with shell selection, process list/kill, background and parallel jobs |
| Git, project | repository inspection and local workflow; project analysis, health, impact, profiles |
| Databases | SQLite schema/query, MySQL/PostgreSQL/Redis CLI adapters, schema discovery |
| Services, packages, processes, logs | status/action with protected units, package inventory/install/remove, logs/journal, system diagnostics |
| Network | `http_request`, `web_fetch`, `port_check` with SSRF validation, local port scan and network info |
| Planning, changes | plans, snapshot/rollback, change sets, task plans with autonomy levels, agent profiles |
| Scheduling, automation, recovery | owned cron-like commands, event rules, webhooks, self-healing rules and incidents |
| Security, operations | secret scan, exposed-port review, environment masking, nginx inspection, health monitoring |
| Infrastructure, browser | Docker/Kubernetes/Cloudflare status via local CLIs where available; browser open/extract/screenshot requires optional Playwright on the host |
| Context, intelligence | context stats/cache/diff/budget, Git/GitHub/Sentry views through available credentials |
| Plugins, integrations, resources, prompts | sandboxed local plugins, optional Context7 and Codebase Memory proxies, MCP resources and prompt templates |

Some tools depend on software or credentials on the host and fail with a clear message when absent. Database tools invoke installed `mysql`, `psql` or `redis-cli`. `database_query` expects the named credential environment variable to contain a password (for Redis, `REDISCLI_AUTH`; for psql/mysql, `PGPASSWORD`/`MYSQL_PWD` are supplied to the child). PostgreSQL queries use `psql -c`, Redis commands are split into argv without a shell. The `browser_*` tools need `playwright`/`playwright-core` installed by you; they are not a core dependency.

### Git tool scope

The `git` tool is intentionally narrower than running `git` in a shell. Without `shell_enabled` it exposes read-only inspection verbs such as status, log, diff, show, grep, blame, branch/tag listing and rev-parse. Local write verbs (add, commit, checkout, stash, merge, cherry-pick, restore and similar) require `--shell`, because hooks, smudge/clean filters and merge drivers in a repository can execute code. Rebasing, bisect-run, config writes, cloning, worktrees, archives, applies, external diff/textconv and other commands that write arbitrary files or launch external programs are rejected by this tool; use `run_command` where the shell policy allows them. Git invocations disable hooks/fsmonitor/signing/pagers, ignore inherited `GIT_*` variables and pass hardened options. Read-only tokens can inspect Git but cannot mutate.

## Security notes

The short version: **tokens are capabilities**. Treat a token with shell access like a shell account, and treat plugin installation like installing software on the host.

- Filesystem tools are restricted by per-token allowed/denied paths. Resolution uses `lstat`/real paths and follows dangling symlinks to their targets before deciding, so a symlinked file cannot be used to write outside an allowed directory. Shell commands are not sandboxed to those directories once shell is enabled.
- Outbound HTTP checks the hostname and every DNS answer, pins the socket to the validated public address, revalidates every redirect, refuses HTTPS-to-HTTP downgrades, strips credentials on cross-origin redirects and bounds response size. IPv4 and IPv6 literal forms, including bracketed and IPv4-mapped addresses, are parsed rather than matched textually. Loopback, private, link-local, metadata, carrier-grade NAT, documentation and reserved ranges are refused. The optional browser validates navigation/subresource URLs; its optional Chromium process resolves names itself, so do not treat browser mode as a network sandbox.
- Plugins are out-of-process and sandboxed on Linux; installation/removal requires an `admin` role token and manifest/integrity validation. Plugin names are strictly single path segments. On macOS/Windows plugin execution stays disabled unless the host explicitly sets the unsandboxed opt-in. Only install plugins you trust.
- Git arguments are validated against a small verb/option allowlist as described above. `sqlite_query` prepares exactly one statement (never `exec`), rejects `ATTACH`, `DETACH`, `load_extension`, `VACUUM INTO` and multiple statements, and reports real change counts. SQLite, database, shell and file changes still require a non-read-only token.
- Path policy and read-only decisions are re-evaluated against live config; changing configuration closes existing stateful transports so clients reinitialize with the new policy. Scheduled runs re-check the owner token every time. Automation actions go through the same policy/audit wrapper.
- Service actions refuse protection patterns for ssh/sshd, the gateway itself, systemd/dbus/network core services and equivalent Windows services, including `.service` names. Package names cannot start with an option-like `-`.
- Secrets in audit arguments are redacted at any depth. `environment_inspect` masks sensitive key names and credentials embedded in URL userinfo/query parameters. Configuration and backup files containing live tokens are mode 0600 on POSIX.
- Plugin and optional integration tools still require the corresponding scope when token scopes are non-empty. Empty scopes mean all tools, which is why the default token should still be narrowed before remote use.

`ramcp doctor` verifies the local gateway, shells, service state, tunnel readiness and audit chain. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). This project is a permission boundary for a cooperating AI client, not a defense against an attacker who already has your OS account or a malicious client you gave shell access.

## CLI reference

| Command | Purpose |
|---|---|
| `ramcp` | Interactive TUI (real TTY required) |
| `ramcp init [--paths a,b]` | Create config and first token; add paths if already initialized |
| `ramcp start [--tunnel] [--provider P] [--direct] [--port N] [--host H] [--read-only]` | Run the gateway in the foreground |
| `ramcp stop` | Stop a foreground/detached gateway after checking it is not managed by a service |
| `ramcp tunnel [--stable\|--provider P] [--tailscale-port N] [--direct]` | Start gateway plus a quick, stable or direct connection |
| `ramcp url [token]` | Print the connector URL using the live endpoint or configured public host |
| `ramcp status` | Config, service, live listener, tunnel and direct endpoint summary |
| `ramcp doctor` | Check config, gateway health, service, shells, cloudflared, Tailscale and audit chain |
| `ramcp policy [allow\|deny\|shell\|scopes\|readonly] …` | Manage per-token paths/scopes/shell and the global read-only switch |
| `ramcp token list\|add\|show\|rotate\|revoke …` | Manage tokens; `revoke` needs an explicit ID/name |
| `ramcp approvals list\|approve ID\|reject ID` | Decide approval-required shell commands from the operator terminal |
| `ramcp schedule list [--json]` | Read persisted scheduled tasks; corrupt stores fail loudly |
| `ramcp audit [filters] \| audit chain` | Query or verify the audit log |
| `ramcp webhook add\|list\|on\|off\|remove …` | Manage tool.success/tool.error notifications |
| `ramcp service install\|start\|stop\|restart\|status\|logs [-f]\|uninstall` | Manage systemd, launchd or Scheduled Task integration |
| `ramcp config show\|export\|import …` | Inspect, back up, or validated import configuration |
| `ramcp update [--dry-run] [--force]` | Update from npm; compares versions, times out registry lookup and reports restart failures honestly |
| `ramcp scopes` / `ramcp version` / `ramcp --help` | List tool groups / print version / usage |

`update` does not require root on Linux; npm's own permissions decide. If the installed service needs root to restart, the package update is kept and the CLI tells you to run `sudo ramcp service restart`.

## Development

```bash
git clone https://github.com/AmirAliManzar/remote-access-mcp.git
cd remote-access-mcp
npm ci
npm run build       # CLI and boot tests run dist/, so build first
npm test
npm run lint
npm pack --dry-run  # prepack builds dist/ automatically
```

The test suite is hermetic (temporary HOME, no real service or token access). Shell tests execute real bash, zsh, fish, sh, dash, ksh, PowerShell 7/5.1 and cmd.exe where available, plus a fake Tailscale CLI state machine for mapping ownership, conflicts, cleanup and rollback. `.github/workflows/cross-platform.yml` runs the suite on Linux, macOS and Windows with those real shells and installer smoke tests. Tailscale integration is tested against the state machine and local HTTP servers; a real tailnet login is an operator acceptance step documented in the guide.

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for repository conventions. Security changes should include a regression test; packaging changes should be checked with a clean build and `npm pack --dry-run`.

## Documentation

- [Security model and reporting](SECURITY.md)
- [Stable HTTPS URL with Tailscale](docs/stable-url-tailscale.md) · [راهنمای فارسی](docs/stable-url-tailscale.fa.md)
- [Changelog](CHANGELOG.md)
- [Roadmap and known limitations](ROADMAP.md)
- [Contributing](CONTRIBUTING.md)
- [Persian README](README.fa.md)
- Short translations: [简体中文](README.zh-CN.md) · [Türkçe](README.tr.md) · [Русский](README.ru.md) · [العربية](README.ar.md). These summaries may lag the English README; it is the canonical documentation.

## License

MIT © Amir Ali Manzar
