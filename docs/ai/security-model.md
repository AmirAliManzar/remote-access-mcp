# Security Model

The gateway hands an AI the keys to a machine. Every design choice below
exists to make that survivable. Read this before touching anything in the
auth, policy, or audit paths.

## Threat model, plainly

The token holder is **trusted** (that's you). The threats are:
1. **Token leakage** → mitigate: no secrets in logs/audit (fingerprints only),
   tight file perms, rotate in one command.
2. **The AI itself** going somewhere you didn't intend → mitigate: path
   sandbox, scope groups, read-only mode, shell opt-in, protected
   services/packages/processes, SSRF walls.
3. **A hostile chat platform or MITM** → mitigate: TLS at the edge
   (Cloudflare/Let's Encrypt), loopback-only bind, timing-safe compares.
4. **Tampering with history** after an incident → the hash chain.

## Layer 1 — Network

- Binds `127.0.0.1` only. Nothing listens publicly but nginx/Cloudflare.
- Ephemeral `ramcp tunnel` providers publish a temporary HTTPS URL; the URL
  dies with the process, is tracked in pid-checked `runtime.json`, and is
  health-verified before it is reported. Failure never auto-enables direct
  HTTP.
- `ramcp tunnel --stable` uses Tailscale Funnel (public) or Serve (private).
  Only mappings created by ramcp are removed on clean exit; an identical
  pre-existing mapping is reused read-only, other handlers are never
  overwritten, and `tailscale funnel reset` is never called. The ownership
  marker lives in `dataDir()/tailscale/ownership.json`. A public URL remains
  bearer-token protected; treat the token-bearing connector URL as a secret.

## Layer 2 — Authentication

- Two equivalent forms: `Authorization: Bearer <token>` or the token in the
  URL path (`/<token>/mcp`) — the latter because ChatGPT connectors cannot
  set custom headers.
- Compare is **timing-safe** with a length pre-filter (`core/crypto.ts`).
- Token records: expiry (ISO date), per-token rate limit (token bucket,
  burst = rpm/4), revocation is config write + hot reload — a rotated token
  dies mid-conversation.
- Sessions (stateful dialect) are **bound to the token fingerprint** that
  opened them: presenting another token with a stolen session id → 403.

## Layer 3 — Authorization (per token)

`assertToolPermitted()` enforces, in order:

1. **scopes** — empty = every group; else the tool must belong to a listed
   group. Group map is static in `core/policy.ts` (TOOL_SCOPES).
2. **read-only** — per-token or global `ramcp policy readonly on` refuses
   every entry of `MUTATING_TOOLS`.
3. **path sandbox** — only if the tool passes a `target`:

```
resolveReal(path)               # lstat walks from the target upward; a dangling
                                # symlink's readlink target is resolved recursively,
                                # then missing components are re-attached
  → in denied_paths?  → refuse  # deny always wins, even inside an allowed root
  → in allowed_paths? → allow
  → else              → refuse  # empty allow-list denies everything
```

Path comparison is case-insensitive on Windows/macOS, separators normalized
(`core/platform.ts`).

**In-chat policy tools can only widen their own token's sandbox** — they
mutate the calling token's record, never another token's.

## Layer 4 — Tool-level guards

| Guard | Tool(s) | Behavior |
|---|---|---|
| Shell opt-in | run_command, kill_process, schedule | refuse unless token `shell_enabled` |
| Protected pids | kill_process | gateway pid, ppid, PID 1 |
| SSRF wall | http_request, web_fetch, port_check, optional browser | hostname and all DNS answers validated; socket pinned to public address; every redirect revalidated; HTTPS downgrade and cross-origin credentials refused; bracketed IPv6, IPv4-mapped/NAT64, reserved/private/link-local/CGNAT/documentation ranges refused; bounded decompressed body |
| Git safe subset | git | read verbs allowed without shell; local write verbs require shell and non-read-only; bisect-run/rebase/config/clone/worktree/archive/apply/external diff/textconv/output-path options rejected; hardened config env, no hooks/fsmonitor/pager/signing |
| SQL single-statement | sqlite_query | `prepare()` only (never `exec`); second statements rejected including after PRAGMA; ATTACH/DETACH/load_extension/VACUUM INTO refused; requires non-read-only token |
| Unit-name regex | service_*, journal | `[A-Za-z0-9@._-]+` only |
| Protected units | service_action | ssh/sshd/systemd/networkd/dbus/gateway itself/major Windows services |
| Protected packages | package_remove | nodejs/npm/nginx/openssh/systemd/remote-access-mcp |
| Secret masking | secret_scan | matches reported as file:line + type only — never the secret |
| Secret redaction | environment_inspect | sensitive names masked; URL userinfo and credential query parameters masked |
| Schedule floor | schedule_command | ≥60s recurrence; one-shot allowed |

## Layer 5 — Accounting

- **Audit log** (`audit.jsonl`): one line per tool invocation — ts, token
  **fingerprint** (sha256-16, never the secret), tool, redacted args,
  ok/is_error, duration. Each line's `hash = sha256(prev_hash + fields)` →
  deleting or editing any line breaks every hash after it.
  `ramcp audit chain` walks it; exit code 2 on tamper or when audit is disabled.
  Args are redacted recursively by sensitive key at any depth (nested headers,
  actions[].args, etc.), values capped at 300ch; arrays/objects/depth bounded.
- **Webhooks** mirror tool.error/tool.success out to URLs you own —
  fire-and-forget, 5s timeout, identical events deduped within 10s.

## Layer 6 — The audit wrapper itself

`buildServerFor()` monkey-patches `server.registerTool` so **every** handler
is wrapped: errors are caught and converted to `isError` results (a tool
crash must never 500 the transport), then audit + webhooks fire. This is
also the single choke point where a future change would accidentally bypass
accounting — keep it that way.

## Things we refuse to add (non-negotiable)

- No `require()` in `src/` (pure ESM; one slip crash-looped production).
- No native modules in the request path (better-sqlite3 SIGABRT'd the
  stateless loop — audit is plain JSONL now).
- No dynamic schema omission (the SDK silently drops unknown client args;
  that once executed a "remote" command locally — ADR-008).
- No second machine (fleet removed by owner decision — ADR-007).

## If you're adding a tool

Checklist: (1) pick/extend a scope group; (2) decide mutating or read-only
and add to MUTATING_TOOLS if mutating; (3) accept `path`-style targets →
pass them as `target:` to the gate; (4) think about injection (quotes,
metacharacters, second-order effects) and add a guard, not a regex hope;
(5) never log secrets; the audit wrapper redacts args but your *output* is
on you.


## Approval security

Approval records are durable and protected by a filesystem lock. A granted approval is cryptographically unrelated to the shell command, so the implementation binds the approval to the exact command, working directory and requested shell, then atomically marks it consumed before execution. This prevents approval replay, command substitution, and switching an approved `auto` command to another shell's syntax.

Shell commands run with the token's explicit shell choice or the documented
`auto` order. Missing/unsupported shells fail closed. PowerShell uses encoded
commands rather than interpolating into a host shell; cmd.exe receives a
private, per-command batch file path via argv without `shell:true`, and the
directory is removed after the child closes. Timeout/cancel terminates the
process tree so orphaned children cannot keep pipes or work alive.

Plugins are out-of-process children (ADR-018), not trusted in-process code. Installation/removal require an admin-role token, scopes and non-read-only mode; names must be one safe path segment and symlinks are rejected before any deletion/copy. Linux uses Node filesystem permissions and network namespace isolation where available; macOS/Windows execution fails closed unless `RAMCP_PLUGIN_UNSANDBOXED=1` is set explicitly. Manifest permission `process` permits a child process and therefore weakens the Node sandbox even on Linux; treat plugin installation as installing software.

## v5.0.0 hardening notes

- Git tool access is a safe repository-inspection subset unless shell is enabled; the former general verb list allowed `bisect run`, arbitrary config writes and `--output`/external driver escapes. Use `run_command` under explicit policy for those operations.
- Outbound HTTP uses a shared `core/network-guard.ts` client rather than `fetch(..., redirect:'follow')`. DNS is resolved and validated before connect and the socket goes to that pinned IP with original Host/SNI preserved. Tests cover IPv6 bracket forms, DNS-to-loopback, redirect-to-private and cross-origin authorization stripping.
- Approval-required mode rejects background/parallel/scheduled execution. `approval_decide` requires admin/deployer role; operator approvals via CLI are single-use records bound to command+cwd+shell.
- Policy changes end active stateful and legacy sessions. Live config is re-read before automation and scheduled actions. `--read-only` is applied directly to gateway state and preserved across reloads. Runtime tunnel persistence reloads fresh config instead of overwriting token changes with a startup snapshot.
- Read-only classification includes database queries, task mutation/resume/approval, plans, plugins, automation and recovery. Task autonomy uses the central mutating-tool set plus verify/rollback tools; resume resets stale running/failed actions and re-applies supervised approval.
- Recovery risk is derived from the action tool with a documented minimum; a caller-declared low risk cannot authorize shell or other critical actions automatically. Optional integration proxies enforce token scopes/read-only; MCP resources pass through their scope gate. Rate limits use an exact per-minute bucket rather than adding the cap to a global default.
- `download_file` and `job_output` bypass generic context truncation so structured base64 JSON and large job output stay intact. Binary upload/download still obey their own 32 MiB and transport limits.
