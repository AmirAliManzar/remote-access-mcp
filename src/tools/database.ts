import { z } from 'zod';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from '../core/context.js';
import { assertToolPermitted } from '../core/policy.js';
import { which } from '../core/platform.js';

const exec = promisify(execFile);
const MAX_OUTPUT = 200_000;

/** Split a redis-cli command line into argv without invoking a shell. */
export function splitRedisCommand(query: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let started = false;
  for (const ch of query) {
    if (escaped) { current += ch; escaped = false; started = true; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; started = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started) { args.push(current); current = ''; started = false; }
      continue;
    }
    current += ch; started = true;
  }
  if (escaped) throw new Error('unterminated escape in redis command');
  if (quote) throw new Error('unterminated quote in redis command');
  if (started) args.push(current);
  if (!args.length) throw new Error('empty redis command');
  return args;
}

export function registerDatabaseTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool('database_query', {
    description: 'Run a database query using an installed mysql, psql, or redis-cli client. The named environment variable holds a password (for redis, REDISCLI_AUTH); it is never returned or placed in argv.',
    inputSchema: { engine: z.enum(['mysql', 'postgres', 'redis']), query: z.string().min(1), credential_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) },
  }, async ({ engine, query, credential_env }) => {
    assertToolPermitted({ tool: 'database_query', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
    const bin = engine === 'postgres' ? 'psql' : engine === 'mysql' ? 'mysql' : 'redis-cli';
    if (!which(bin)) return { content: [{ type: 'text', text: `${bin} is not installed.` }], isError: true };
    const secret = process.env[credential_env];
    if (!secret) return { content: [{ type: 'text', text: `Credential environment variable ${credential_env} is not set.` }], isError: true };
    try {
      if (engine === 'redis') {
        // redis-cli expects command and each argument as separate argv entries,
        // not one whitespace-delimited string. Authentication goes through the
        // child environment so the password never appears in the process list.
        const args = ['--no-auth-warning', ...splitRedisCommand(query)];
        const env = { ...process.env, REDISCLI_AUTH: secret };
        const r = await exec(bin, args, { env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
        return { content: [{ type: 'text', text: (r.stdout || r.stderr).slice(0, MAX_OUTPUT) }] };
      }
      // psql treats the first non-option argument as a database name; -c is
      // mandatory to execute SQL. mysql accepts -e/--execute.
      const args = engine === 'postgres' ? ['--csv', '-c', query] : ['--batch', '--raw', '-e', query];
      const env = { ...process.env, ...(engine === 'mysql' ? { MYSQL_PWD: secret } : { PGPASSWORD: secret }) };
      const r = await exec(bin, args, { env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
      return { content: [{ type: 'text', text: (r.stdout || r.stderr).slice(0, MAX_OUTPUT) }] };
    } catch (e: any) {
      return { content: [{ type: 'text', text: String(e.stdout || e.stderr || e.message).slice(0, MAX_OUTPUT) }], isError: true };
    }
  });

  server.registerTool('database_schema', {
    description: 'Inspect database schema using an installed mysql or psql client. Credentials stay in an environment variable.',
    inputSchema: { engine: z.enum(['mysql', 'postgres']), credential_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) },
  }, async ({ engine, credential_env }) => {
    assertToolPermitted({ tool: 'database_schema', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
    const bin = engine === 'postgres' ? 'psql' : 'mysql';
    if (!which(bin)) return { content: [{ type: 'text', text: `${bin} is not installed.` }], isError: true };
    const secret = process.env[credential_env];
    if (!secret) return { content: [{ type: 'text', text: `Credential environment variable ${credential_env} is not set.` }], isError: true };
    const query = engine === 'mysql'
      ? 'SHOW DATABASES;'
      : "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema');";
    try {
      const args = engine === 'postgres' ? ['--csv', '-c', query] : ['--batch', '--raw', '-e', query];
      const env = { ...process.env, ...(engine === 'mysql' ? { MYSQL_PWD: secret } : { PGPASSWORD: secret }) };
      const r = await exec(bin, args, { env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
      return { content: [{ type: 'text', text: (r.stdout || r.stderr).slice(0, MAX_OUTPUT) }] };
    } catch (e: any) {
      return { content: [{ type: 'text', text: String(e.stdout || e.stderr || e.message).slice(0, MAX_OUTPUT) }], isError: true };
    }
  });
}
