import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertToolPermitted, assertCommandPolicy } from '../core/policy.js';
import { AuditLog } from '../core/audit.js';
import { requestApproval, getApproval, decideApproval, consumeApproval } from '../core/approvals.js';
import { isWindows } from '../core/platform.js';
import { SHELL_NAMES, executeShell } from '../core/shell.js';
import type { ToolContext } from '../core/context.js';

const exec = promisify(execFile);
const MAX_OUTPUT = 60_000;

// Shell injection surface: we run a shell by design (the tool IS a shell).
// Guard rails: timeout, output cap, no TTY, cwd policy-checked.
export function registerShellTools(server: McpServer, ctx: ToolContext): void {
  const policy = () => ({
    allowed_paths: ctx.token.allowed_paths,
    denied_paths: ctx.token.denied_paths,
    shell_enabled: ctx.token.shell_enabled,
  });

  // ---- run_command -------------------------------------------------------
  server.registerTool('run_command',
    {
      description: 'Execute a command with a selected shell. shell:"auto" prefers bash/zsh/sh on POSIX and PowerShell/cmd on Windows; pass shell explicitly for fish, zsh, bash, pwsh, powershell, cmd, etc. Shell syntax is shell-specific. Requires shell enabled; 120s default timeout.',
      inputSchema: {
        command: z.string().describe('Command line to run'),
        cwd: z.string().optional().describe('Working directory (policy-checked when local)'),
        shell: z.enum(SHELL_NAMES).optional().default('auto').describe('Shell to execute with: auto, bash, zsh, fish, sh, dash, ksh, pwsh, powershell, cmd (availability depends on platform)'),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().default(120_000).describe('Timeout in ms (1000–600000)'),
        approval_id: z.string().optional().describe('Approval id previously approved by an authorized operator'),
      },
    },
    async ({ command, cwd, shell, timeout_ms, approval_id }) => {
      if (!ctx.token.shell_enabled) {
        return { content: [{ type: 'text', text: 'Shell execution is disabled for this token. Enable with `ramcp policy shell on`.' }], isError: true };
      }
      assertToolPermitted({ tool: 'run_command', scopes: ctx.token.scopes, readOnly: ctx.readOnly, policy: policy(), target: cwd });
      const tokenId = AuditLog.fingerprint(ctx.token.token);
      const approval = approval_id ? getApproval(approval_id, tokenId) : undefined;
      if (ctx.token.approval_mode === 'approval-required') {
        if (!approval || approval.status !== 'approved' || approval.command !== command || approval.cwd !== cwd || (approval.shell || 'auto') !== shell) {
          const pending = requestApproval(tokenId, command, cwd, shell);
          return { content: [{ type: 'text', text: `Approval required. Ask an authorized operator to approve approval_id=${pending.id}, then retry with approval_id.` }], isError: true };
        }
        if (!consumeApproval(approval.id, tokenId, command, cwd, shell)) {
          return { content: [{ type: 'text', text: 'Approval is invalid, already consumed, or does not match this exact command/cwd/shell.' }], isError: true };
        }
      }
      assertCommandPolicy({ command_allowlist: ctx.token.command_allowlist, approval_mode: 'auto' }, command, true);
      const timeout = Math.min(timeout_ms, 600_000);
      try {
        const result = await executeShell(command, {
          shell,
          cwd: cwd || undefined,
          timeoutMs: timeout,
          maxBuffer: 10 * 1024 * 1024,
        });
        const { stdout, stderr, exitCode, timedOut, signal, truncated } = result;
        let out = '';
        if (stdout) out += stdout;
        if (stderr) out += (out ? '\n--- stderr ---\n' : '') + stderr;
        let notice = '';
        if (timedOut) notice = `Command timed out after ${Math.round(timeout / 1000)}s using ${result.shell}.\n`;
        else if (exitCode !== 0) {
          notice = exitCode === null
            ? `Command terminated by signal ${signal || 'unknown'} using ${result.shell}.\n`
            : `Command exited with code ${exitCode} using ${result.shell}.\n`;
        }
        if (truncated) notice += 'Output exceeded the 10 MB safety cap and was cut off.\n';
        let text = notice + (out || (notice ? '' : '(no output)'));
        if (text.length > MAX_OUTPUT) {
          const omitted = text.length - MAX_OUTPUT;
          const marker = `\n… [output truncated; ${omitted} characters omitted]`;
          // Reserve room for the marker so a downstream context-budget pass
          // cannot leave a success-looking wall of output with no indication
          // that the tail was cut.
          text = text.slice(0, Math.max(0, MAX_OUTPUT - marker.length)) + marker;
        }
        if (exitCode !== 0) return { content: [{ type: 'text', text }], isError: true };
        return { content: [{ type: 'text', text }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e?.message || 'command failed' }], isError: true };
      }
    });

  server.registerTool('approval_decide', {
    description: 'Approve or reject a pending shell command approval request. Only admin/deployer tokens may decide; operators can also use `ramcp approvals approve <id>`.',
    inputSchema: { id: z.string(), approved: z.boolean() },
  }, async ({ id, approved }) => {
    assertToolPermitted({ tool: 'approval_decide', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
    const privileged = ctx.token.role === 'admin' || ctx.token.role === 'deployer';
    if (!privileged) {
      return { content: [{ type: 'text', text: 'Only tokens with the admin or deployer role can approve commands. Operators can run `ramcp approvals approve <id>` in a terminal.' }], isError: true };
    }
    const actorId = AuditLog.fingerprint(ctx.token.token);
    const a = getApproval(id);
    if (!a) return { content: [{ type: 'text', text: 'Approval not found.' }], isError: true };
    decideApproval(id, undefined, approved, actorId);
    return { content: [{ type: 'text', text: `Approval ${id}: ${approved ? 'approved' : 'rejected'}.` }] };
  });

  // ---- process_list ---------------------------------------------------------
  server.registerTool('process_list',
    {
      description: 'List running processes with CPU/memory. Uses ps on POSIX, Get-Process on Windows.',
      inputSchema: {},
    },
    async () => {
      assertToolPermitted({ tool: 'process_list', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
      try {
        if (isWindows()) {
          const { stdout } = await executeShell(
            'Get-Process | Sort-Object -Property CPU -Descending | Select-Object -First 40 Id,ProcessName,CPU,WS | Format-Table -AutoSize | Out-String -Width 200',
            { maxBuffer: 8 * 1024 * 1024 },
          );
          return { content: [{ type: 'text', text: stdout.slice(0, MAX_OUTPUT) }] };
        }
        const { stdout } = await exec('ps', ['axo', 'pid,ppid,user,%cpu,%mem,comm', '--sort=-%cpu']);
        return { content: [{ type: 'text', text: stdout.slice(0, MAX_OUTPUT) }] };
      } catch (e: any) {
        // BSD/macOS ps rejects --sort
        try {
          const { stdout } = await exec('ps', ['axo', 'pid,ppid,user,pcpu,pmem,comm']);
          return { content: [{ type: 'text', text: stdout.slice(0, MAX_OUTPUT) }] };
        } catch {
          return { content: [{ type: 'text', text: e.message }], isError: true };
        }
      }
    });

  // ---- kill_process ----------------------------------------------------------
  server.registerTool('kill_process',
    {
      description: 'Send a signal to a process (SIGTERM/SIGKILL; on Windows the process is terminated). Cannot kill the gateway itself.',
      inputSchema: {
        pid: z.number().describe('Process ID'),
        signal: z.string().optional().default('SIGTERM').describe('Signal name, e.g. SIGTERM, SIGKILL'),
      },
    },
    async ({ pid, signal }) => {
      if (!ctx.token.shell_enabled) {
        return { content: [{ type: 'text', text: 'Shell execution is disabled for this token.' }], isError: true };
      }
      assertToolPermitted({ tool: 'kill_process', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
      // Guardrail: the AI must not be able to kill the gateway or init.
      if (pid === process.pid || pid === process.ppid || (!isWindows() && pid === 1)) {
        return { content: [{ type: 'text', text: `Refusing to signal pid ${pid} (protected).` }], isError: true };
      }
      try {
        process.kill(pid, signal as any);
        return { content: [{ type: 'text', text: `Sent ${signal} to ${pid}` }] };
      } catch (e: any) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
    });
}
