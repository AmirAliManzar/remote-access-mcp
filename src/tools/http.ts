import net from 'node:net';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertToolPermitted } from '../core/policy.js';
import type { ToolContext } from '../core/context.js';
import { resolvePublicHost, safeHttpRequest, stripIpv6Brackets } from '../core/network-guard.js';

const MAX_BODY = 512 * 1024;

export function registerHttpTools(server: McpServer, ctx: ToolContext): void {
  // ---- http_request ----------------------------------------------------------
  server.registerTool('http_request',
    {
      description: 'Outbound HTTP request to a public target. SSRF-guarded on every redirect and pinned to the validated DNS address; private/metadata/reserved ranges refused. 20s timeout, bounded response body.',
      inputSchema: {
        url: z.string().url().describe('Full URL including scheme'),
        method: z.string().optional().default('GET').describe('HTTP method'),
        headers: z.record(z.string(), z.string()).optional().describe('Request headers'),
        body: z.string().optional().describe('Request body (raw text)'),
      },
    },
    async ({ url, method, headers, body }) => {
      assertToolPermitted({ tool: 'http_request', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
      try {
        const resp = await safeHttpRequest(url, { method, headers, body, timeoutMs: 20_000, maxBytes: MAX_BODY });
        const headerLines = Object.entries(resp.headers)
          .flatMap(([k, v]) => Array.isArray(v) ? v.map((item) => `${k}: ${item}`) : v !== undefined ? [`${k}: ${v}`] : [])
          .slice(0, 30);
        const out = [
          `status: ${resp.status} ${resp.statusText}`,
          ...(resp.redirects.length ? [`final-url: ${resp.url}`] : []),
          ...(resp.truncated ? ['truncated: true'] : []),
          ...headerLines,
          '',
          resp.body.toString('utf8'),
        ].join('\n');
        return { content: [{ type: 'text', text: out }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: `request failed: ${e.message}` }], isError: true };
      }
    });

  // ---- port_check --------------------------------------------------------------
  server.registerTool('port_check',
    {
      description: 'Check if a TCP port is reachable on a public external host. Refuses internal/private/reserved targets and connects to the exact validated DNS address. 5s default timeout.',
      inputSchema: {
        host: z.string().describe('Hostname or IP'),
        port: z.number().int().min(1).max(65535).describe('Port number'),
        timeout_ms: z.number().int().min(100).max(30_000).optional().default(5000).describe('Timeout in ms'),
      },
    },
    async ({ host, port, timeout_ms }) => {
      assertToolPermitted({ tool: 'port_check', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
      let pinned;
      try { pinned = await resolvePublicHost(host); }
      catch (e: any) { return { content: [{ type: 'text', text: e.message }], isError: true }; }
      const display = `${stripIpv6Brackets(pinned.host)}:${port}`;
      return await new Promise((resolve) => {
        const socket = new net.Socket();
        const done = (ok: boolean, extra?: string) => {
          socket.destroy();
          resolve({
            content: [{
              type: 'text',
              text: ok
                ? `${display} — open (${extra || 'connected'})`
                : `${display} — closed/unreachable${extra ? ` (${extra})` : ''}`,
            }],
            isError: !ok,
          });
        };
        socket.setTimeout(timeout_ms);
        socket.once('connect', () => done(true, pinned.address === pinned.host ? undefined : `via ${pinned.address}`));
        socket.once('timeout', () => done(false, 'timeout'));
        socket.once('error', (e) => done(false, e.message));
        // Connect by the already validated IP literal (never re-resolve).
        socket.connect({ port, host: pinned.address, family: pinned.family });
      });
    });
}
