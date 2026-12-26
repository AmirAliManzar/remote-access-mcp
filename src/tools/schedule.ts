import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertToolPermitted, assertCommandPolicy } from '../core/policy.js';
import { AuditLog } from '../core/audit.js';
import { dataDir } from '../core/platform.js';
import { SHELL_NAMES, resolveShell, type ShellName } from '../core/shell.js';
import type { ToolContext } from '../core/context.js';
import type { TokenRecord } from '../core/config.js';

// Scheduled tasks live in config dir as JSON; executed by a lightweight
// in-process ticker (checked every 30s). Survives restarts (file-backed),
// one-shot or recurring. Deliberately NOT cron/systemd — we keep everything
// inside the gateway's permission model and audit trail.

export interface ScheduledTask {
  id: string;
  command: string;
  run_at?: string;       // ISO — one-shot
  every_seconds?: number; // recurring
  last_run?: string;
  next_run?: string;
  enabled: boolean;
  created: string;
  shell?: ShellName;
  /** Fingerprint of the token that created this task. Legacy ownerless rows are not executed. */
  ownerFingerprint?: string;
}

/**
 * Live policy check shared by the server ticker and regression tests.
 * Returns null only when the owning token may execute this task now.
 */
export function scheduledTaskDenial(
  task: ScheduledTask,
  live: { read_only?: boolean; tokens: TokenRecord[] },
): string | null {
  const owner = task.ownerFingerprint
    ? live.tokens.find((t) => AuditLog.fingerprint(t.token) === task.ownerFingerprint)
    : undefined;
  if (!owner) return 'owner token no longer exists (or task predates ownership records)';
  try {
    assertToolPermitted({ tool: 'schedule_command', scopes: owner.scopes, readOnly: Boolean(live.read_only || owner.read_only) });
    if (!owner.shell_enabled) return 'shell is disabled for the owner token';
    assertCommandPolicy({ command_allowlist: owner.command_allowlist, approval_mode: owner.approval_mode || 'auto' }, task.command, false);
  } catch (e: any) {
    return e?.message || String(e);
  }
  return null;
}

function tasksPath(): string {
  return path.join(dataDir(), 'schedule.json');
}

function loadTasks(): ScheduledTask[] {
  try { return JSON.parse(fs.readFileSync(tasksPath(), 'utf8')); }
  catch { return []; }
}

function saveTasks(tasks: ScheduledTask[]): void {
  const target = tasksPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(tasks, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

/** Start the background ticker. Called once from the server entry. */
export function startScheduler(onRun: (t: ScheduledTask) => void | Promise<void>): NodeJS.Timeout {
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await runDueScheduledTasks(onRun); }
    catch (e: any) { console.error('[scheduler] tick failed:', e?.message || e); }
    finally { busy = false; }
  }, 30_000);
}

/** Run due tasks once. Exported for deterministic tests. */
export async function runDueScheduledTasks(
  onRun: (t: ScheduledTask) => void | Promise<void>,
  now = Date.now(),
): Promise<void> {
    const tasks = loadTasks().filter(t => t.enabled);
    let dirty = false;
    for (const t of tasks) {
      const next = t.next_run ? new Date(t.next_run).getTime() : (t.run_at ? new Date(t.run_at).getTime() : 0);
      if (Number.isFinite(next) && next > 0 && next <= now) {
        try {
          await onRun(t);
          t.last_run = new Date().toISOString();
        } finally {
          if (t.every_seconds) {
            t.next_run = new Date(now + t.every_seconds * 1000).toISOString();
          } else {
            t.next_run = undefined;
            t.enabled = false; // one-shot done
          }
          dirty = true;
        }
      }
    }
    if (dirty) saveTasks(tasks);
}

export function registerScheduleTools(server: McpServer, ctx: ToolContext): void {
  // ---- schedule_command -------------------------------------------------------
  server.registerTool('schedule_command',
    {
      description: 'Schedule a shell command for this token: one-shot at an ISO time or recurring every N seconds (min 60). Shell must be enabled; command allowlists apply; approval-required tokens must approve each command interactively instead. Scheduled runs are re-checked against the owner token policy at execution time and audited.',
      inputSchema: {
        command: z.string().describe('Shell command to run'),
        shell: z.enum(SHELL_NAMES).optional().default('auto').describe('Shell to execute with; defaults to auto'),
        run_at: z.string().optional().describe('ISO datetime for one-shot execution'),
        every_seconds: z.number().optional().describe('Recur every N seconds (min 60)'),
      },
    },
    async ({ command, run_at, every_seconds, shell }) => {
      assertToolPermitted({ tool: 'schedule_command', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
      if (!ctx.token.shell_enabled) {
        return { content: [{ type: 'text', text: 'Shell is disabled for this token — scheduling refused.' }], isError: true };
      }
      if (!run_at && !every_seconds) {
        return { content: [{ type: 'text', text: 'Provide run_at (one-shot) or every_seconds (recurring).' }], isError: true };
      }
      if (every_seconds && every_seconds < 60) {
        return { content: [{ type: 'text', text: 'Recurring tasks must be >= 60s apart.' }], isError: true };
      }
      if (every_seconds !== undefined && (!Number.isFinite(every_seconds) || every_seconds < 60)) {
        return { content: [{ type: 'text', text: 'every_seconds must be a finite number >= 60.' }], isError: true };
      }
      if ((ctx.token.approval_mode || 'auto') === 'approval-required') {
        return { content: [{ type: 'text', text: 'Scheduled commands cannot run under approval-required mode because each execution needs explicit operator approval. Use an explicit auto-mode token with a narrow command allowlist.' }], isError: true };
      }
      const when = run_at ? new Date(run_at) : new Date(Date.now() + (every_seconds || 60) * 1000);
      if (!Number.isFinite(when.getTime())) {
        return { content: [{ type: 'text', text: `Invalid run_at timestamp: ${run_at}` }], isError: true };
      }
      if (!every_seconds && when.getTime() < Date.now() - 5_000) {
        return { content: [{ type: 'text', text: 'run_at must be in the future for a one-shot task.' }], isError: true };
      }
      try { resolveShell(shell); }
      catch (e: any) { return { content: [{ type: 'text', text: e?.message || String(e) }], isError: true }; }
      try { assertCommandPolicy({ command_allowlist: ctx.token.command_allowlist, approval_mode: ctx.token.approval_mode || 'auto' }, command, false); }
      catch (e: any) { return { content: [{ type: 'text', text: e?.message || String(e) }], isError: true }; }
      const tasks = loadTasks();
      const nextRun = when.toISOString();
      const t: ScheduledTask = {
        id: Math.random().toString(36).slice(2, 10),
        command,
        run_at: nextRun,
        every_seconds,
        next_run: nextRun,
        enabled: true,
        created: new Date().toISOString(),
        shell,
        ownerFingerprint: AuditLog.fingerprint(ctx.token.token),
      };
      tasks.push(t);
      saveTasks(tasks);
      return { content: [{ type: 'text', text: `Scheduled task ${t.id}: ${command}` }] };
    });

  // ---- list_scheduled_tasks --------------------------------------------------------
  server.registerTool('list_scheduled_tasks',
    {
      description: 'List scheduled tasks owned by the current token.',
      inputSchema: {},
    },
    async () => {
      assertToolPermitted({ tool: 'list_scheduled_tasks', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
      const owner = AuditLog.fingerprint(ctx.token.token);
      const tasks = loadTasks().filter(t => t.ownerFingerprint === owner);
      if (!tasks.length) return { content: [{ type: 'text', text: '(no scheduled tasks)' }] };
      const out = tasks.map(t =>
        `${t.id} | ${t.enabled ? 'on' : 'off'} | ${t.command} | run_at: ${t.run_at || '-'} | every: ${t.every_seconds || '-'}s | next: ${t.next_run || '-'}`
      ).join('\n');
      return { content: [{ type: 'text', text: out }] };
    });

  // ---- cancel_scheduled_task -----------------------------------------------------------
  server.registerTool('cancel_scheduled_task',
    {
      description: 'Cancel a scheduled task by id.',
      inputSchema: { id: z.string().describe('Task id from list_scheduled_tasks') },
    },
    async ({ id }) => {
      assertToolPermitted({ tool: 'cancel_scheduled_task', scopes: ctx.token.scopes, readOnly: ctx.readOnly });
      const tasks = loadTasks();
      const owner = AuditLog.fingerprint(ctx.token.token);
      const idx = tasks.findIndex(t => t.id === id && t.ownerFingerprint === owner);
      if (idx === -1) return { content: [{ type: 'text', text: `Task ${id} not found.` }], isError: true };
      tasks.splice(idx, 1);
      saveTasks(tasks);
      return { content: [{ type: 'text', text: `Cancelled ${id}` }] };
    });
}
