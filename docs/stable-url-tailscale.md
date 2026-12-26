# Stable HTTPS URL with Tailscale

`ramcp tunnel --stable` returns a fixed HTTPS address of the form
`https://<machine>.<tailnet>.ts.net/<token>/mcp` using **Tailscale Funnel**.
The hostname belongs to your Tailscale tailnet; it is not regenerated every
time the gateway or tunnel process starts.

The address stays the same across process restarts, reconnects and temporary
Internet outages as long as:

- the machine keeps the same Tailscale node name and tailnet;
- the gateway is running and able to reach Tailscale;
- the Funnel mapping is still configured (ramcp installs it on start).

The URL is stable, **not a guarantee of availability**. If the machine cannot
reach Tailscale's control plane, DERP relays or the local gateway, requests
fail even though the name has not changed.

## 1. Prerequisites

1. Install Tailscale on the gateway machine and sign in.
   - Linux (Debian/Ubuntu and derivatives): install Tailscale's official package
     from <https://tailscale.com/download/linux>, then run `sudo tailscale up`.
   - macOS: install Tailscale from the Mac App Store or the standalone build,
     open it and sign in. The CLI may live at
     `/Applications/Tailscale.app/Contents/MacOS/Tailscale` instead of `PATH`;
     `ramcp` checks that location automatically.
   - Windows: install Tailscale from <https://tailscale.com/download/windows>,
     sign in, and make sure `tailscale.exe` is running. The default
     `C:\Program Files\Tailscale\tailscale.exe` path is detected automatically.
2. In the Tailscale admin console:
   - enable **MagicDNS** and **HTTPS certificates** for the tailnet (DNS page);
   - enable **Funnel** for this node (Access Controls → node attributes /
     Funnel). Tailscale may also show the relevant admin-console link the
     first time `tailscale funnel` is run.
3. Verify the CLI is connected:

   ```bash
   tailscale status --json
   ramcp doctor
   ```

   `ramcp doctor` should show a `tailscale` line with state `Running` and a
   `*.ts.net` DNS name.

Funnel is a Tailscale feature with its own requirements and limits: it is off
by default, only listens on HTTPS ports **443, 8443 and 10000**, and is subject
to Tailscale's bandwidth limits. See the official
[Tailscale Funnel documentation](https://tailscale.com/kb/1223/funnel).

## 2. Run the gateway

```bash
ramcp init
ramcp policy allow ~/Projects/my-app
ramcp policy shell on
ramcp tunnel --stable
```

`--stable` is an alias for `--provider tailscale`. The gateway prints:

```text
public URL: https://my-machine.tail1234.ts.net/mcp
connector:  https://my-machine.tail1234.ts.net/<token>/mcp
```

Use `ramcp url` at any time to print the connector URL for the running
gateway. Take the connector URL from this machine; tokens are intentionally
masked in other contexts.

Useful variants:

```bash
ramcp tunnel --provider tailscale --tailscale-port 8443  # non-default Funnel port
ramcp tunnel --provider tailscale-serve                 # private to the tailnet
ramcp tunnel --provider auto                            # existing ephemeral providers
```

### Funnel vs Serve

| Mode | Provider | Reachable from | Use when |
|---|---|---|---|
| Public Funnel | `tailscale` / `--stable` | Internet, with the gateway token | ChatGPT/Claude/Grok cloud connectors |
| Tailnet Serve | `tailscale-serve` | Devices signed in to your tailnet | Agents or people already on your tailnet; not public |

Serve does not make the endpoint public. A cloud connector that cannot reach
your tailnet needs Funnel.

## 3. What ramcp does (and does not do)

- It calls the installed `tailscale` CLI; it does not download Tailscale,
  require root by itself, or restart `tailscaled`.
- On first use it adds a **background** Serve/Funnel mapping for the gateway's
  local port, then verifies the public `/health` endpoint reports this gateway
  version before printing success.
- It never calls `tailscale funnel reset` or overwrites a different handler.
  If the hostname and HTTPS port already point to another service, startup
  fails with an explanatory error.
- A mapping created by ramcp is recorded in
  `<data dir>/tailscale/ownership.json` and removed on clean shutdown
  (`Ctrl+C`, `SIGTERM` or service stop). The hostname is not lost. If the
  process crashes, the next run recognizes and adopts its own mapping.
- A pre-existing mapping that points to the **same local gateway target** is
  reused read-only and left in place on exit.
- While running, health failures do not rotate to a random tunnel URL.
  Tailscale reconnects on its own; ramcp keeps the name and periodically
  reconciles the mapping without changing the address.

Set `RAMCP_TAILSCALE_BIN` only for an unusual installation path. On Linux, if
the CLI reports permission/operator errors, run
`sudo tailscale set --operator="$USER"` or run ramcp with sufficient
privileges.

## 4. Keep it running automatically

```bash
# Linux with systemd. Run init/policy as your normal user first; sudo reads that
# user's config. env PATH lets sudo find a per-user npm installation.
sudo env "PATH=$PATH" ramcp service install --tunnel --stable

# macOS: per-user launchd agent (logged-in user session)
ramcp service install --tunnel --stable

# Windows: Scheduled Task at logon for the current user
ramcp service install --tunnel --stable
```

Start Tailscale before the gateway service. If the gateway was started while
Tailscale was still logging in or offline, it stays healthy on localhost but
does not have a public URL; restart the gateway service after Tailscale is
connected (`sudo env "PATH=$PATH" ramcp service restart` on Linux, `ramcp service restart` on macOS/Windows). A future release can add automatic
startup retry for tunnels.

`tailscale-serve` can be installed persistently the same way with
`--provider tailscale-serve`.

## 5. Verify from outside

From a phone hotspot or another network (not only the gateway machine):

```bash
curl -fsS https://my-machine.tail1234.ts.net/health
```

Expected: JSON containing `"status":"ok"` and `"service":"remote-access-mcp"`.
Then test a real MCP initialize request with the connector URL. Finally,
temporarily disconnect the network: after reconnection the same connector URL
should work again without editing the AI client.

## 6. Iran and unstable Internet: what to expect

Tailscale is a pragmatic choice for a stable name, but no tunnel can make an
unstable or filtered outbound connection reliable.

- Funnel keeps working only while your machine maintains its Tailscale
  connection to Tailscale's control plane and relay infrastructure. UDP may be
  throttled or blocked on some Iranian ISPs; Tailscale can fall back to DERP
  over TCP/443, but that fallback can also be blocked, slow or congested.
- During a full outage or ISP-level block of Tailscale endpoints, the endpoint
  is unreachable even though its address has not changed. Once outbound
  connectivity and Tailscale return, the same address answers again; ramcp
  does not switch providers.
- Test reachability from **both** your ISP and an external network before
  relying on it. Latency, packet loss and TLS setup through relays can be much
  worse than a local direct connection.
- If Tailscale is unusable from your network, `ramcp tunnel` with the
  existing Cloudflare Quick Tunnel (already forced to HTTP/2 for restrictive
  networks) may connect more reliably, but free tunnel names change. A **named
  Cloudflare Tunnel on a domain you own** is the next stable-URL option; it is
  not automated by this release.
- Direct HTTP (`ramcp tunnel --direct`) is not a good fallback behind Iranian
  CGNAT: it needs inbound reachability and has no TLS. It is never enabled as
  an automatic fallback when a tunnel fails.

A stable address is not a security boundary. The public endpoint still
requires a gateway token, but the token is in the connector URL; treat that
URL as a secret, use the narrowest token permissions possible, and rotate a
leaked token with `ramcp token rotate <name>`. Prefer `tailscale-serve` when
only tailnet devices need access.

## 7. Automated and live test status

CI covers the Tailscale adapter with a fake CLI state machine: URL/name
parsing, Funnel/Serve installs, conflict refusal, read-only reuse, crash-marker
adoption, cleanup failure, health-check rollback and no random failover. Linux,
macOS and Windows tests do **not** sign in to a real Tailscale tailnet. A live
tailnet smoke test is listed in [ROADMAP.md](../ROADMAP.md) as an operator
verification step; run section 5 on your own tailnet before depending on it.
