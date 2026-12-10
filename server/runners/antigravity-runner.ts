import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { checkCommandAgainstGates } from '../config.js';
import type { AgentRunner, RunContext, RunResult, TokenUsageSnapshot } from './types.js';

export interface ParsedAgyEvent {
  kind: 'init' | 'step_turn' | 'text_delta' | 'tool_use' | 'result' | 'text' | 'unknown';
  text?: string;
  toolName?: string;
  toolCommand?: string;
  stepType?: string;
  state?: string;
  numTurns?: number;
  isError?: boolean;
  usage?: TokenUsageSnapshot;
}

function extractAgyUsage(raw: unknown): TokenUsageSnapshot | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const input = Number(u.input_tokens ?? 0);
  const output = Number(u.output_tokens ?? 0);
  const cacheRead = Number(u.cache_read_tokens ?? 0);
  const cacheWrite = Number(u.cache_write_tokens ?? 0);
  const cost = Number(u.cost_usd ?? 0);
  if (input === 0 && output === 0 && cacheRead === 0 && cost === 0) return undefined;
  return {
    model: typeof u.model === 'string' ? u.model : 'antigravity',
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    cost_usd: cost,
  };
}

export function parseAgyStreamLine(line: string): ParsedAgyEvent {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'unknown' };

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { kind: 'text', text: trimmed };
  }

  const event = typeof obj.event === 'string' ? obj.event : '';

  if (event === 'init') {
    const convId = typeof obj.conversation_id === 'string' ? obj.conversation_id : '';
    return { kind: 'init', text: convId ? `agy session ${convId}` : 'agy session initialized' };
  }

  if (event === 'result') {
    const res = (obj.result ?? {}) as Record<string, unknown>;
    const status = typeof res.status === 'string' ? res.status : '';
    return {
      kind: 'result',
      text: typeof res.response === 'string' ? res.response : undefined,
      numTurns: typeof res.num_turns === 'number' ? res.num_turns : undefined,
      isError: status.toUpperCase() !== 'SUCCESS' && status !== '',
      usage: extractAgyUsage(res.usage),
    };
  }

  if (event === 'step_update') {
    const step = (obj.step_update ?? {}) as Record<string, unknown>;
    const stepType = typeof step.step_type === 'string' ? step.step_type : '';
    const state = typeof step.state === 'string' ? step.state : '';
    const textDelta = typeof step.text_delta === 'string' ? step.text_delta : undefined;
    const toolName =
      typeof step.tool_name === 'string'
        ? step.tool_name
        : typeof step.name === 'string'
          ? step.name
          : undefined;
    const toolCommand =
      typeof step.command === 'string'
        ? step.command
        : typeof (step.args as Record<string, unknown> | undefined)?.CommandLine === 'string'
          ? String((step.args as Record<string, unknown>).CommandLine)
          : undefined;

    if (toolName || stepType.includes('command') || stepType.includes('tool')) {
      return {
        kind: 'tool_use',
        toolName: toolName ?? stepType,
        toolCommand,
        stepType,
        state,
        text: textDelta,
      };
    }

    if (stepType === 'agent_response' && state === 'DONE') {
      return {
        kind: 'step_turn',
        stepType,
        state,
        text: textDelta,
        usage: extractAgyUsage(step.usage),
      };
    }

    if (textDelta) {
      return { kind: 'text_delta', stepType, state, text: textDelta };
    }

    return { kind: 'unknown', stepType, state };
  }

  return { kind: 'unknown', text: trimmed };
}

export class AntigravityRunner implements AgentRunner {
  public readonly name = 'antigravity' as const;
  private readonly activeProcesses = new Map<string, ChildProcess>();

  kill(runId: string): boolean {
    const child = this.activeProcesses.get(runId);
    if (!child) return false;
    try {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) {
          child.kill('SIGKILL');
        }
      }, 3000).unref();
    } catch {
      // Ignore
    }
    this.activeProcesses.delete(runId);
    return true;
  }

  async run(ctx: RunContext): Promise<RunResult> {
    const providerCfg = ctx.config.providers.providers.antigravity;
    const briefRelPath = providerCfg.brief_filename || '.hub/current-brief.md';
    const briefPath = path.join(ctx.worktreePath, briefRelPath);
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });

    const briefContent = [
      `# Antigravity Task Brief — ${ctx.role.toUpperCase()}`,
      '',
      `- **Task ID:** \`${ctx.task.id}\``,
      `- **Run ID:** \`${ctx.runId}\``,
      `- **Title:** ${ctx.task.title}`,
      `- **Branch:** \`${ctx.task.branch_name ?? 'N/A'}\``,
      `- **Worktree:** \`${ctx.worktreePath}\``,
      `- **Ports:** FE=${ctx.task.fe_port ?? 'N/A'}, BE=${ctx.task.be_port ?? 'N/A'}`,
      '',
      '---',
      '',
      ctx.prompt,
      '',
      '---',
      '',
      '> When finished, return to Personal Agent Hub (`http://localhost:4390`) and click **Mark Anti Done**.',
      '',
    ].join('\n');

    fs.writeFileSync(briefPath, briefContent, 'utf-8');

    // Mode 1: Headless agy CLI execution
    if (providerCfg.mode === 'cli' && providerCfg.command.trim().length > 0) {
      return this.runCli(ctx, providerCfg.command, providerCfg.args, briefPath);
    }

    // Mode 2: Semi-auto handoff — pause and wait for "Mark Anti Done" on Web UI
    ctx.db.updateRun(ctx.runId, {
      status: 'awaiting_manual',
      log_path: briefPath,
    });

    ctx.emit({
      type: 'manual_wait',
      message: `Brief written to ${briefRelPath}. Open in Antigravity and click "Mark Anti Done" when complete.`,
      data: { briefPath },
    });

    return {
      status: 'awaiting_manual',
      turnsUsed: 0,
      exitCode: null,
      briefPath,
    };
  }

  private runCli(
    ctx: RunContext,
    command: string,
    configuredArgs: string[],
    briefPath: string,
  ): Promise<RunResult> {
    const args = ['-p', ctx.prompt, ...configuredArgs];
    const logDir = path.join(ctx.worktreePath, '.hub', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, `${ctx.runId}.jsonl`);
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });

    ctx.db.updateRun(ctx.runId, { log_path: logPath });
    ctx.emit({
      type: 'start',
      message: `Spawning ${command} for role=${ctx.role} (max_turns=${ctx.maxTurns})`,
      data: { command, maxTurns: ctx.maxTurns, briefPath },
    });

    return new Promise<RunResult>((resolve) => {
      let turnsUsed = 0;
      let killedReason: string | null = null;
      let streamedText = '';
      let finalOutput = '';
      let finalUsage: TokenUsageSnapshot | undefined;
      let stderrBuf = '';

      const child = spawn(command, args, {
        cwd: ctx.worktreePath,
        env: { ...process.env, ...ctx.env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      this.activeProcesses.set(ctx.runId, child);
      if (child.pid) {
        ctx.db.updateRun(ctx.runId, { pid: child.pid });
      }

      const timeoutHandle = setTimeout(() => {
        killedReason = `Run exceeded timeout of ${ctx.timeoutMs}ms`;
        ctx.emit({ type: 'error', message: killedReason });
        this.kill(ctx.runId);
      }, ctx.timeoutMs);
      timeoutHandle.unref();

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        logStream.write(line + '\n');
        const parsed = parseAgyStreamLine(line);

        if (parsed.kind === 'init' && parsed.text) {
          ctx.emit({ type: 'log', message: parsed.text });
        } else if (parsed.kind === 'text_delta' && parsed.text) {
          streamedText += parsed.text;
        } else if (parsed.kind === 'step_turn') {
          turnsUsed += 1;
          ctx.db.updateRun(ctx.runId, { turns_used: turnsUsed });
          ctx.emit({
            type: 'turn',
            message: `Turn ${turnsUsed}/${ctx.maxTurns}`,
            data: { turnsUsed, maxTurns: ctx.maxTurns },
          });
          if (streamedText.trim()) {
            finalOutput = streamedText.trim();
            ctx.emit({ type: 'log', message: finalOutput });
            streamedText = '';
          }
          if (turnsUsed > ctx.maxTurns) {
            killedReason = `Exceeded max_turns limit (${ctx.maxTurns})`;
            ctx.emit({ type: 'error', message: killedReason });
            this.kill(ctx.runId);
          }
        } else if (parsed.kind === 'tool_use') {
          if (parsed.toolCommand) {
            const gate = checkCommandAgainstGates(parsed.toolCommand, ctx.config.gates);
            if (!gate.allowed) {
              killedReason = `Gate violation on tool ${parsed.toolName}: ${gate.reason}`;
              ctx.emit({
                type: 'gate_blocked',
                message: killedReason,
                data: { command: parsed.toolCommand },
              });
              this.kill(ctx.runId);
              return;
            }
          }
          if (parsed.state === 'ACTIVE' || parsed.toolCommand) {
            ctx.emit({
              type: 'tool_use',
              message: `Tool: ${parsed.toolName}${parsed.toolCommand ? ` (${parsed.toolCommand})` : ''}`,
              data: { toolName: parsed.toolName, command: parsed.toolCommand },
            });
          }
        } else if (parsed.kind === 'result') {
          if (typeof parsed.numTurns === 'number') {
            turnsUsed = Math.max(turnsUsed, parsed.numTurns);
            ctx.db.updateRun(ctx.runId, { turns_used: turnsUsed });
          }
          if (parsed.text) {
            finalOutput = parsed.text.trim();
          }
          if (parsed.usage) {
            finalUsage = parsed.usage;
            ctx.emit({
              type: 'usage',
              message: `Tokens in=${parsed.usage.input_tokens} out=${parsed.usage.output_tokens} cache_read=${parsed.usage.cache_read_tokens}`,
              data: { ...parsed.usage },
            });
          }
        } else if (parsed.kind === 'text' && parsed.text) {
          ctx.emit({ type: 'log', message: parsed.text });
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        stderrBuf += text;
        logStream.write(`[stderr] ${text}`);
        if (text.trim()) {
          ctx.emit({ type: 'log', message: `[stderr] ${text.trim()}` });
        }
      });

      const finalize = (code: number | null, err?: Error) => {
        clearTimeout(timeoutHandle);
        rl.close();
        logStream.end();
        this.activeProcesses.delete(ctx.runId);

        if (finalUsage) {
          ctx.db.recordTokenUsage({
            run_id: ctx.runId,
            task_id: ctx.task.id,
            project_id: ctx.project.id,
            provider: this.name,
            role: ctx.role,
            model: finalUsage.model,
            input_tokens: finalUsage.input_tokens,
            output_tokens: finalUsage.output_tokens,
            cache_read_tokens: finalUsage.cache_read_tokens,
            cache_write_tokens: finalUsage.cache_write_tokens,
            cost_usd: finalUsage.cost_usd,
          });
        }

        if (killedReason) {
          resolve({
            status: 'killed',
            turnsUsed,
            exitCode: code,
            outputText: finalOutput,
            errorMessage: killedReason,
            usage: finalUsage,
            briefPath,
          });
          return;
        }

        if (err) {
          resolve({
            status: 'failed',
            turnsUsed,
            exitCode: code,
            errorMessage: err.message,
            usage: finalUsage,
            briefPath,
          });
          return;
        }

        if (code === 0) {
          ctx.emit({ type: 'complete', message: `Antigravity CLI completed (${turnsUsed} turns)` });
          resolve({
            status: 'completed',
            turnsUsed,
            exitCode: 0,
            outputText: finalOutput,
            usage: finalUsage,
            briefPath,
          });
        } else {
          const msg = stderrBuf.trim() || `Antigravity CLI exited with code ${code}`;
          ctx.emit({ type: 'error', message: msg });
          resolve({
            status: 'failed',
            turnsUsed,
            exitCode: code,
            outputText: finalOutput,
            errorMessage: msg,
            usage: finalUsage,
            briefPath,
          });
        }
      };

      child.on('error', (err) => finalize(null, err));
      child.on('close', (code) => finalize(code));
    });
  }
}
