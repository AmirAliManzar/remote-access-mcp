import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertToolPermitted } from '../core/policy.js';
import type { ToolContext } from '../core/context.js';

const exec = promisify(execFile);

/**
 * Git is a large CLI with many escape hatches outside the filesystem sandbox:
 * external diff drivers, hooks, filters, config writers, `bisect run` and
 * `--output`. The tool deliberately exposes repository inspection without a
 * shell, and local write verbs only to tokens that already opted into shell
 * execution. Arbitrary git work belongs in run_command where approval and
 * command-allowlist policy apply.
 */
const READ_VERBS = new Set([
  'status', 'log', 'diff', 'show', 'describe', 'grep', 'blame', 'shortlog',
  'rev-parse', 'ls-files', 'ls-tree', 'merge-base', 'reflog', 'rev-list',
  'name-rev', 'for-each-ref', 'show-ref', 'count-objects',
]);
const WRITE_VERBS = new Set([
  'add', 'commit', 'checkout', 'switch', 'restore', 'reset', 'revert',
  'cherry-pick', 'merge', 'stash', 'branch', 'tag', 'mv', 'rm', 'clean',
]);
const LIST_OPTIONS = new Set([
  '--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose',
  '--show-current', '--merged', '--no-merged', '--contains', '--no-contains',
  '--points-at', '--sort', '--format', '--column', '--no-column', '--color',
  '--no-color', '--omit-empty', '--ignore-case', '--no-contains',
]);
const BLOCKED_OPTION_PREFIXES = [
  '--upload-pack', '--receive-pack', '--exec=', '--exec-path', '--config-env',
  '--no-index', '--output', '--ext-diff', '--textconv', '--contents',
  '--open-files-in-pager', '--git-dir', '--work-tree', '--super-prefix',
  '--attr-source',
];

function isListingOnly(verb: 'branch' | 'tag', args: string[]): boolean {
  const rest = args.slice(1);
  if (!rest.length) return true;
  // Listing forms only; any positional argument would create/delete/move a ref.
  if (rest.some((arg) => !arg.startsWith('-'))) return false;
  return rest.every((arg) => LIST_OPTIONS.has(arg) || arg.startsWith('--format=') || arg.startsWith('--sort=') || arg.startsWith('--points-at=') || arg.startsWith('--contains=') || arg.startsWith('--no-contains=') || arg.startsWith('--merged=') || arg.startsWith('--no-merged='));
}

export function classifyGitArgs(args: string[]): { error?: string; mutates?: boolean } {
  if (!args.length) return { error: 'empty git args' };
  const [verb, ...rest] = args;
  if (verb.startsWith('-')) return { error: `option ${verb} not allowed as a git verb` };
  let mutates = false;
  if (READ_VERBS.has(verb)) {
    mutates = false;
  } else if (verb === 'branch' || verb === 'tag') {
    mutates = !isListingOnly(verb, args);
  } else if (verb === 'stash') {
    mutates = rest.length === 0 || !['list', 'show'].includes(rest[0]);
  } else if (verb === 'remote') {
    if (rest.length === 0 || rest[0] === '-v' || rest[0] === '--verbose') mutates = false;
    else return { error: 'git verb "remote" is limited to listing (-v); configure remotes through run_command policy' };
  } else if (WRITE_VERBS.has(verb)) {
    mutates = true;
  } else {
    return { error: `git verb "${verb}" is not exposed by this tool; run git through run_command when shell policy allows it` };
  }

  for (const arg of rest) {
    if (BLOCKED_OPTION_PREFIXES.some((prefix) => arg === prefix || arg.startsWith(prefix.startsWith('--') && !prefix.endsWith('=') ? `${prefix}=` : prefix))) {
      return { error: `option ${arg} not allowed` };
    }
    if (arg === '-O' || arg.startsWith('-O')) return { error: `option ${arg} not allowed` };
    if (/[\u0000-\u001f\u007f]/.test(arg)) return { error: 'control character in git argument' };
    if (/[;&|`$><]/.test(arg)) return { error: `metacharacter in "${arg}"` };
  }
  return { mutates };
}

/** Kept as a named export for callers/tests that only validate arguments. */
export function validateGitArgs(args: string[]): string | null {
  return classifyGitArgs(args).error ?? null;
}

export function gitExecEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    // Inherited GIT_* variables can inject config, tracing/output files or
    // external commands; start from a clean deterministic git environment.
    if (key.startsWith('GIT_')) delete env[key];
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    EDITOR: 'true',
    VISUAL: 'true',
    GIT_ASKPASS: 'true',
    SSH_ASKPASS: 'true',
  };
}

export function hardenedGitArgs(args: string[]): string[] {
  const noHooks = path.join(os.tmpdir(), `ramcp-no-hooks-${process.pid}`);
  return [
    '-c', `core.hooksPath=${noHooks}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'core.pager=cat',
    '-c', 'commit.gpgSign=false',
    '-c', 'tag.gpgSign=false',
    '-c', 'diff.external=false',
    '-c', 'merge.verifySignatures=false',
    '-c', 'credential.helper=',
    '-c', 'protocol.allow=never',
    ...args,
  ];
}

export function registerGitTools(server: McpServer, ctx: ToolContext): void {
  const policy = () => ({
    allowed_paths: ctx.token.allowed_paths,
    denied_paths: ctx.token.denied_paths,
    shell_enabled: ctx.token.shell_enabled,
  });

  // ---- git ------------------------------------------------------------------------
  server.registerTool('git',
    {
      description: 'Inspect a repository (status/log/diff/show/grep/blame/branch --list and similar). Local write verbs (add/commit/checkout/stash/…) require shell_enabled. Network, hook, config, rebase, bisect and arbitrary external-command features are intentionally not exposed; use run_command for those. Policy-checked.',
      inputSchema: {
        repo_path: z.string().describe('Path to the git repository'),
        args: z.array(z.string()).describe('Arguments to git, e.g. ["status", "--short"]'),
      },
    },
    async ({ repo_path, args }) => {
      assertToolPermitted({ tool: 'git', scopes: ctx.token.scopes, readOnly: ctx.readOnly, policy: policy(), target: repo_path });
      const verdict = classifyGitArgs(args);
      if (verdict.error) {
        return { content: [{ type: 'text', text: `git args rejected: ${verdict.error}` }], isError: true };
      }
      if (verdict.mutates && ctx.readOnly) {
        return { content: [{ type: 'text', text: `git args rejected: read-only mode blocks mutating git verbs` }], isError: true };
      }
      if (verdict.mutates && !ctx.token.shell_enabled) {
        return { content: [{ type: 'text', text: `git args rejected: local write verbs require shell_enabled on this token (they can trigger repository hooks and filters)` }], isError: true };
      }
      try {
        const { stdout, stderr } = await exec('git', hardenedGitArgs(args), {
          cwd: repo_path,
          timeout: 60_000,
          maxBuffer: 10 * 1024 * 1024,
          env: gitExecEnv(),
          windowsHide: true,
        });
        let out = stdout;
        if (stderr) out += (out ? '\n' : '') + stderr;
        return { content: [{ type: 'text', text: out || '(no output)' }] };
      } catch (e: any) {
        const msg = [e.message, e.stdout, e.stderr].filter(Boolean).join('\n');
        return { content: [{ type: 'text', text: msg || e.message }], isError: true };
      }
    });
}
