# Architecture

How the gateway is put together, for AI agents (and humans) who need to
reason about it before changing it.

## Module map

```
src/
├── core/                    # framework-free building blocks
│   ├── config.ts            # RamcpConfig + tokens; loads/migrates config.json
│   ├── policy.ts            # path sandbox, scope groups, tool permission gate
│   ├── audit.ts             # JSONL hash-chain audit log + redaction
│   ├── crypto.ts            # timing-safe token compare
│   ├── rate-limit.ts        # token-bucket per token
│   ├── platform.ts          # OS detection, which(), dataDir, runtime state
│   ├── shell.ts             # explicit shell selection/argv, UTF-8, process-tree cleanup
│   ├── tunnel.ts            # cloudflared quick-tunnel lifecycle
│   ├── tunnel-types.ts      # ephemeral vs stable provider names/policy
│   ├── tailscale.ts         # Funnel/Serve exposure, ownership marker, safe cleanup
│   ├── webhooks.ts          # fire-and-forget event notifications
│   └── context.ts           # ConfigWatcher (hot-reload) + ToolContext
├── server/
│   ├── app.ts               # express app: auth, routes, sessions, MCP wiring
│   ├── run.ts                # boot: listen, tunnel, runtime state, shutdown
│   ├── sessions.ts           # stateful MCP session store (Claude dialect)
│   └── legacy-sse.ts         # 2024-11-05 SSE transport + keepalive
├── tools/                   # one file per suite, registered per request
│   ├── filesystem.ts shell.ts system.ts http.ts git.ts sqlite.ts
│   ├── logs.ts services.ts packages.ts schedule.ts security.ts
│   ├── project.ts web.ts planning.ts ops.ts policy.ts index.ts
└── cli/main.ts              # ramcp — all commands
```

## Request lifecycle (the part that matters most)

One MCP POST travels this path:

```
nginx ─→ express
        │  app.all('/<token>/sse') or ('/sse' + Bearer header)
        ├─ authenticate(presented)                     [core/crypto + config]
        │    reloads config if mtime changed  (hot-reload)
        │    timing-safe compare against all tokens
        ├─ rateLimited(token)?  → 429
        ├─ normalizeAccept(req)                       [compat: never 406]
        ├─ session routing:
        │    Mcp-Session-Id present?
        │      ├─ known session → its StreamableHTTP transport
        │      └─ unknown → 404 (client restarts cleanly)
        │    no session id:
        │      ├─ initialize → new stateful session (id in response header)
        │      └─ anything else → stateless throwaway transport
        ├─ buildServerFor(token)                      [per request!]
        │    McpServer + registerAllTools(server, ctx)
        │    every tool handler wrapped: try/catch → audit → webhooks
        └─ transport.handleRequest → tool executes → response
```

**Tools are re-registered for every request.** That is what makes policy
edits (CLI or in-chat `allow_path`) apply on the next request with zero
restarts. Do not "optimize" this by caching servers across requests — it
would break hot-reload and per-token isolation.

`ctx: ToolContext` carries `{ cfg, token, readOnly, persist, audit }`.
The token record is looked up fresh per request, so a revoked token dies
mid-conversation.

## The three dialects (why server code looks redundant)

| Client | Dialect | First request | Follow-ups |
|---|---|---|---|
| ChatGPT, Grok | Streamable, stateless | POST initialize (200 JSON/SSE) | fresh POST per call, ignores session id |
| Claude (new SDK) | Streamable, stateful | POST initialize → **Mcp-Session-Id header back** | same id on every request; GET opens notification stream |
| Claude (auto for `/sse` URLs) | Legacy SSE 2024-11-05 | **GET** stream → `event: endpoint` frame | POST to `/<token>/sse/messages?sessionId=…`, replies ride the stream |

GET disambiguation: a GET **with** `Mcp-Session-Id` is a stateful client
opening its notification stream; **without** it, it's a legacy client
starting the handshake. Mixing these up sends `event: endpoint` to a
stateful client, which aborts with `Unknown SSE event: endpoint` — that
exact bug killed Claude connectors for a full day. Tests pin it
(`tests/get-dispatch.test.ts`).

## Data & state

| File | Lives in | Written by | Lifetime |
|---|---|---|---|
| `config.json` | dataDir per OS | CLI, policy tools | persistent; 0600 |
| `audit.jsonl` | dataDir | audit wrapper | append-only, hash-chained |
| `runtime.json` | dataDir | gateway boot | ephemeral — pid-checked, cleared on exit |
| `schedule.json`, `plans.json`, `snapshots.json`, `snapshots/` | dataDir | tools | persistent |

The tunnel URL **only** ever goes to `runtime.json`. Writing it to config
would clobber a server's real `public_host` the moment someone ran
`ramcp tunnel` on it (that happened; ADR-003).

## Cross-platform layer

`core/platform.ts` normalizes OS predicates, executable lookup (`which`),
data locations, path comparison (case-insensitive on Win/mac), and service
manager detection. `core/shell.ts` owns command execution for `run_command`,
background jobs, and scheduled jobs:

- `resolveShell()` maps `auto` to `bash → zsh → sh → dash → ksh → fish` on
  POSIX and `pwsh → powershell → cmd` on Windows. Explicit choices never
  silently fall back.
- `buildShellInvocation()` uses native flags (`-lc` for bash/zsh/fish, `-c` for
  sh/dash/ksh), PowerShell UTF-16LE `-EncodedCommand` with UTF-8 output and
  exit-code preservation, and cmd.exe via a private UTF-8 batch file that
  switches to code page 65001 and is cleaned up after the child closes.
- `isMainModule()` in `core/platform.ts` compares real filesystem paths, not
  `import.meta.url` strings, so direct `dist/server/run.js` launches work on
  Windows and in paths containing spaces.
- `executeShell()` runs without Node `shell:true`, collects bounded byte
  buffers, reports real exit status, and owns a process group on POSIX;
  Windows uses `taskkill /T /F`. This prevents grandchildren holding pipes
  open after timeout/cancel.
- Approvals bind command + cwd + requested shell (`core/approvals.ts`).

Platform integration tests live in `tests/shell-runtime.test.ts` (real shells)
and `tests/shell-tool.test.ts` (MCP end-to-end). They skip shells not installed
on the current host; CI installs/runs them on Linux, macOS, and Windows.

## Stable tunnel lifecycle (Tailscale)

`tailscale`/`--stable` uses public Funnel; `tailscale-serve` is private to the
tailnet. `core/tailscale.ts` locates the CLI (including macOS app bundle and
Windows Program Files), parses `status --json` and Serve status, then either
installs a background mapping, reuses an identical operator-managed mapping
read-only, or refuses a conflict. It never calls `reset`.

For a mapping it creates, it writes `dataDir()/tailscale/ownership.json` and
removes only that mapping with `funnel|serve --https=<port> off` on clean stop.
`TunnelHandle.child` is nullable for daemon-backed providers and `stable:true`
tells `server/run.ts` to reconcile in place; ephemeral auto-recovery still
rotates among Cloudflare/Pinggy/localhost.run/NPort. See
[`stable-url-tailscale.md`](../stable-url-tailscale.md) for operator steps and
the live-tailnet verification checklist.

## Service installers

`ramcp service install` writes a systemd unit (Linux), a launchd plist
(macOS, per-user, no sudo), or a schtasks entry (Windows, logon trigger).
The unit/plist/task points at `dist/server/run.js` under the global npm install
path. `service install --tunnel --stable [--provider P] [--tailscale-port P]`
passes the same runtime flags used in the foreground. Paths are quoted for
systemd and XML-escaped for launchd. `ramcp upgrade` restarts the right manager.


## v5.0.0 security and operator changes

- `core/network-guard.ts` centralizes SSRF validation, DNS pinning and manual redirect handling for HTTP tools; browser routes are validated asynchronously.
- Gateway config reload closes existing stateful/legacy sessions so changed policy is not hidden behind a cached tool server. `runServer` uses live gateway state for read-only and tunnel persistence instead of saving a stale startup snapshot.
- `tools/schedule.ts` tasks carry an owner fingerprint; due execution revalidates live owner policy and writes `scheduled_execution` audit entries. Background/parallel execution is refused for approval-required tokens.
- Git tool exposes read-only inspection without shell and local write verbs only with shell enabled; approvals are decided by operator CLI or admin/deployer roles.
- TUI launches gateway/tunnel processes detached and reports readiness/log tail; service detection is cross-platform and reads the user's config when invoked through sudo on systemd.
- Runtime floor is Node >=22.12 (better-sqlite3 12.11 with prebuilt binary install, Vitest 5, refreshed MCP SDK/Express/Zod). `npm audit` including dev reports zero advisories at release.
