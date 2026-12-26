import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertToolPermitted } from '../core/policy.js';
import type { ToolContext } from '../core/context.js';
import { safeHttpRequest } from '../core/network-guard.js';

const MAX_BODY = 512 * 1024;

export function registerWebTools(server: McpServer, ctx: ToolContext): void {
  // ---- web_fetch ---------------------------------------------------------------
  server.registerTool('web_fetch',
    {
      description: 'Fetch a public HTTP(S) URL and return its status, content-type and text body. SSRF-guarded on every redirect and pinned to the validated DNS address; private, loopback, link-local, metadata and reserved ranges are refused.',
      inputSchema: {
        url: z.string().url().describe('Public URL to fetch'),
        max_bytes: z.number().int().min(1).max(MAX_BODY).optional().default(100_000).describe('Max body bytes'),
      },
    },
    async ({ url, max_bytes }) => {
      assertToolPermitted({ tool: 'web_fetch', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
      try {
        const resp = await safeHttpRequest(url, {
          headers: { 'User-Agent': 'remote-access-mcp (+https://github.com/AmirAliManzar/remote-access-mcp)' },
          timeoutMs: 20_000,
          maxBytes: Math.min(max_bytes, MAX_BODY),
        });
        const text = resp.body.toString('utf8');
        const head = `status: ${resp.status} ${resp.statusText}\ncontent-type: ${resp.headers['content-type'] || '?'}\n${resp.redirects.length ? `final-url: ${resp.url}\n` : ''}${resp.truncated ? 'truncated: true\n' : ''}\n`;
        return { content: [{ type: 'text', text: head + text }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: `fetch failed: ${e.message}` }], isError: true };
      }
    });
}
