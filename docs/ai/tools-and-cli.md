# Tools & CLI Reference

Inventory of what the gateway exposes in v5.0.0. The installed `ramcp scopes`
output and MCP `tools/list` are authoritative for a running version.
Counts: **121 built-in tool registrations / 32 scope groups**. Four MCP resources and four prompts are also listed in resource/prompt scope groups, but are not part of the 121 tool registrations. Optional MCP integrations add namespaced tools (for example Context7). `doctor` checks the environment, not the tool inventory.

Every tool handler runs inside the audit wrapper (app.ts): execution is
timed, arguments redacted, outcome appended to the hash chain, webhooks
notified. A thrown `PolicyError`/`ScopeError` becomes a normal `isError`
result — never a 500.

## Permission gate (read this first)

`assertToolPermitted({ tool, scopes, readOnly, policy?, target? })` in
`core/policy.ts` — three checks, in order:

1. **scopes** — token's `scopes[]` empty = all groups; otherwise tool must
   be in a listed group (group map in `TOOL_SCOPES`).
2. **readOnly** — token or global read-only refuses `MUTATING_TOOLS`.
3. **policy paths** — if `target` given: resolveReal() (symlinks collapsed,
   deepest existing ancestor for not-yet-existing files) → deny-list wins →
   must be inside an allow-list entry.

Scope groups: `filesystem shell system http git sqlite policy logs services
packages schedule automation project intelligence security planning ops jobs
transfer diagnostics monitoring database changes resources prompts plugins
approvals router integrations browser infrastructure context`.
(`ramcp scopes` prints them with member tools.)

## Suites

### filesystem (7) — policy-gated on every path
| Tool | Notable |
|---|---|
| `list_directory` | 2000-entry cap |
| `read_file` | `offset`/`limit` line windows |
| `write_file` | mkdir option |
| `edit_file` | exact-text replace, `all` flag |
| `delete_path` | rm -rf — destructive, policy-gated |
| `search_code` | recursive regex, skips .git/node_modules |
| `file_info` | stat essentials |

### shell (3) — behind token `shell_enabled`
| Tool | Notable |
|---|---|
| `run_command` | optional `shell` (`auto`, `bash`, `zsh`, `fish`, `sh`, `dash`, `ksh`, `pwsh`, `powershell`, `cmd`); ≤600s (min 1s); 60KB output cap with truncation marker; real exit code/stderr; cwd policy-gated |
| `process_list` | ps (POSIX) / Get-Process (Win) |
| `kill_process` | refuses gateway pid, ppid, PID 1 |

### system (3)
`system_info` · `disk_usage` (df / Get-Volume) · `network_interfaces` — all
cross-platform, no gates (read-only host facts).

### http (3) — SSRF-guarded
`http_request` · `port_check` · `web_fetch` — hostname and all DNS answers
validated, the socket is pinned to the public address, every redirect revalidated,
HTTPS downgrades and cross-origin credentials stripped. Bracketed IPv6,
IPv4-mapped/NAT64 forms, loopback/private/link-local/CGNAT/reserved/documentation
ranges and metadata hostnames are refused.

### git (1)
`git` — repository inspection (status/log/diff/show/grep/blame/branch/tag listing,
rev-parse etc.) works without shell. Local write verbs require `shell_enabled`
and are refused by read-only tokens. Rebasing, bisect-run, config writes, clone,
worktree, archive, apply, difftool, external diff/textconv and other external
command/output-path features are rejected here; use `run_command` for those.
Hooks, fsmonitor, signing and pagers are disabled, inherited `GIT_*` variables
are removed, arguments are validated and `repo_path` is policy-gated. Network
git operations are available only through the shell policy.

### sqlite (2) — policy-gated on db_path
`sqlite_query` — exactly one prepared statement (never `exec`), ATTACH/DETACH/
load_extension and VACUUM INTO refused, multi-statement text rejected, reader
statements return rows and write statements report real change counts. Database
queries require a non-read-only token. `sqlite_schema`.

### logs (3) — policy-gated paths
`tail_logs` (1MB tail read) · `search_logs` (regex + context) · `journal`
(unit-name regex validated; journalctl / mac `log show` / Get-WinEvent).

### services (2)
`service_status` · `service_action` — `PROTECTED_UNITS` regex refuses ssh,
the gateway itself, dbus/networkd/WinDefend etc. Unit names regex-validated.

### packages (3)
`package_list` / `package_install` / `package_remove` — manager auto-detected
(apt / brew / winget / choco / npm); `package_remove` refuses
nodejs/npm/nginx/openssh/systemd/remote-access-mcp.

### schedule (3)
`schedule_command` (one-shot ISO time or recurring ≥60s; optional `shell`;
requires shell token, enforces command allowlist, rejects approval-required
tokens) · `list_scheduled_tasks` · `cancel_scheduled_task`. File-backed
(`schedule.json`), a 30s in-process ticker executes them. Tasks are owned by
the creator's token fingerprint: listing/cancellation are owner-only and every
due run revalidates live owner existence/scopes/shell/read-only/allowlist/
approval mode. Ownerless legacy tasks do not execute. Runs are audited as
`scheduled_execution`.

### security (2)
`secret_scan` — 10 credential patterns (keys, AWS, GitHub, Slack, npm,
bearer, connection-string passwords); **output is masked**, only
file:line + type. `port_scan_local` — ss / lsof / Get-NetTCPConnection.

### project (2)
`analyze_project` (files/LOC/manifests/entry points, depth-capped walk) ·
`project_health_check` (git dirty, README presence, TODO density).

### planning (4)
`create_task_plan` · `task_status` (mark steps done) · `workspace_snapshot`
(content-addressed file copies) · `rollback_changes` (atomic restore).
Snapshot/rollback are in `MUTATING_TOOLS`.

### web (1)
`web_fetch` — SSRF-guarded public fetch, UA-tagged, size-capped.

### ops (2)
`environment_inspect` — env vars, secrets masked, long values truncated.
`nginx_inspect` — read-only; site names regex-validated (no traversal);
`nginx -T` summary or per-site config.

### policy (4) — token manages only its own sandbox
`list_allowed_paths` · `allow_path` · `deny_path` · `shell_enabled`. Mutations
persist via `saveConfig` and hot-reload; they cannot touch other tokens.

## New operational tools

### Jobs / workers
- `run_background` — asynchronous shell execution through a bounded worker pool; accepts optional `shell`
- `run_parallel` — queue multiple commands for bounded parallel execution
- `job_status` / `job_output` / `job_list` / `job_cancel` — inspect and control jobs

### Transfers / safety
- `upload_file` / `download_file` — binary-safe transfer with SHA-256
- `approval_decide` — decide pending shell operations; restricted to `admin`/`deployer` role tokens. Operators normally use `ramcp approvals list|approve|reject`; self-approval by the requesting token is refused.
- `change_set_begin` / `change_set_add` / `change_set_status` / `change_set_commit` / `change_set_rollback` — managed filesystem change sets; pass `change_set_id` to `write_file`, `edit_file`, and `delete_path` to capture mutations automatically. Rollback tracks missing paths (created later), restores deleted/modified paths, and can resume after partial failure.

### Diagnostics / data
- `system_diagnostics` / `diagnose_service`
- `health_watch` / `health_status` / `health_stop` — persistent application-level watchers with single-process ownership and restart recovery.
- `health_watch` / `health_status` / `health_stop`
- `database_query` / `database_schema`

### MCP context / extensibility
- Resources: system, services, network, projects and audit
- Prompts: diagnose, deploy, security audit and project inspection
- `plugin_list` / `plugin_install` / `plugin_remove`

## CLI (`ramcp`)

| Command | Subcommands / flags | Notes |
|---|---|---|
| `init` | `--paths a,b` | creates config + default token; re-run safe |
| `start` | `--tunnel --provider --tailscale-port --read-only --host --port` | foreground |
| `stop` | — | stops a foreground/detached gateway; refuses when managed service is active |
| `tunnel` | `--provider auto|localhostrun|cloudflare|pinggy|nport|tailscale|tailscale-serve` · `--stable` · `--tailscale-port` · `--direct` · `--debug` | gateway + URL; `--stable` = Tailscale Funnel; stable mappings reconcile in place; ephemeral providers self-check and auto-rotate |
| `url` | `[name]` | live tunnel URL wins, else public_host/local |
| `token` | `add --name --paths --deny --scopes --shell --read-only --rpm --expires --role --commands --approval` · `list [--json]` · `show [--full]` · `rotate` · `revoke <id-or-name>` | validates role/rpm/expiry/scopes/approval; revoke requires an explicit selector; last token can't be revoked |
| `approvals` | `list` · `approve ID` · `reject ID` | operator-side approval queue; bound to exact command/cwd/shell and single-use |
| `policy` | `allow <p…>` · `deny <p…>` · `shell on/off` · `scopes <groups|all>` (all `--token`) · `readonly on/off` (global) | multi-path, space-separated |
| `scopes` | — | group → tools map |
| `audit` | `--tool --since --limit --json` · `chain` | chain verifies hash chain, exit 2 on tamper |
| `doctor` | — | platform, config, tokens, gateway, service, tunnel, public, audit |
| `service` | `install [--domain] [--tunnel] [--stable|--provider P] [--tailscale-port P] [--dry-run]` · `uninstall` · `logs [-f]` · `status` | systemd / launchd / schtasks by OS; tunnel flags are passed into the unit/plist/task |
| `schedule` | `list [--json]` | |
| `update` / `upgrade` | `--dry-run` · `--force` | npm update with version comparison and 10s registry timeout; never downgrades unless forced; reports restart failures |
| `status` | — | incl. live runtime state |
| `version` / `--version` / `-v` | — | prints package version; used by installers |
| `config` | `show` · `export [--out]` · `import FILE [--merge]` | export default `~/ramcp-export.json`, mode 0600, contains live tokens; import validates structure and backs up; merge preserves local identity |
| `webhook` | `add --url --events` · `list` · `on/off URL` · `remove URL` | events: `tool.error`, `tool.success`, `*` |
| ~~`fleet`~~ | — | **removed in v3.0.0** — unknown command now |

### Config file shape (v3)

```jsonc
{
  "host": "127.0.0.1", "port": 8765, "public_host": "mcp.example.com",
  "mcp_path": "/mcp", "mcp_path_aliases": ["/sse"],
  "log_level": "info",
  "audit": { "enabled": true, "db_path": "…/audit.jsonl" },
  "read_only": false,
  "tunnel": { "provider": "cloudflare|tailscale|tailscale-serve|auto", "auto_start": false, "preferred_provider": "optional", "last_url": "optional" },
  "webhooks": [{ "url": "…", "events": ["tool.error"], "enabled": true }],
  "tokens": [{
    "id": "…", "name": "default", "token": "…", "created": "ISO",
    "expires": "ISO?", "scopes": [], "read_only": false,
    "max_requests_per_minute": 60?, "shell_enabled": true,
    "allowed_paths": ["…"], "denied_paths": []
  }]
}
```

Env overrides (tests, minimal deploys): `RAMCP_TOKEN RAMCP_HOST RAMCP_PORT
RAMCP_PUBLIC_HOST RAMCP_SHELL RAMCP_ALLOWED_PATHS RAMCP_DENIED_PATHS`
(legacy `DANA_*` still honored). `SSH_BIN` existed for fleet tests — gone.
`RAMCP_TAILSCALE_BIN` optionally overrides CLI discovery for `--stable`.


### Approvals

Shell approvals are persisted under the data directory, survive gateway restarts, are bound to the exact command, working directory and requested shell, record the approving token fingerprint, and are atomically consumed after one execution. An approval cannot be reused for another command or shell. The MCP `approval_decide` handler requires an admin/deployer token and checks the approval by ID without scoping it to the requester; operator CLI decisions use `cli-operator`. Background/parallel/scheduled execution is refused under approval-required mode, and scheduled runs re-check live owner policy.

### Plugins

Plugins are **not** in-process extensions (see ADR-018). Installation validates a manifest and file tree, rejects symlinks, fingerprints the plugin, and runs it in a separate Node child with filesystem permission constraints; Linux additionally uses a network namespace where available. Plugin `install`/`remove` require an admin-role token (as well as the plugins scope and non-read-only mode). Names are validated as a single path segment before any directory is touched, which prevents traversal names such as `..`. macOS/Windows plugin execution fails closed unless `RAMCP_PLUGIN_UNSANDBOXED=1` is explicitly set. Only an administrator should install local code, and unsandboxed mode is not a security boundary.
