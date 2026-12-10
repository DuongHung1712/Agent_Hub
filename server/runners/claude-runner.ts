import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { checkCommandAgainstGates } from '../config.js';
import type { AgentRunner, RunContext, RunResult, TokenUsageSnapshot } from './types.js';

export interface ParsedClaudeEvent {
  kind: 'assistant_turn' | 'tool_use' | 'result' | 'system' | 'text' | 'unknown';
  text?: string;
  toolName?: string;
  toolCommand?: string;
  numTurns?: number;
  usage?: TokenUsageSnapshot;
  isError?: boolean;
}

function extractUsageFromObject(
  obj: Record<string, unknown>,
  fallbackModel = '',
): TokenUsageSnapshot | undefined {
  const usageRaw = (obj.usage ?? (obj.message as Record<string, unknown> | undefined)?.usage) as
    | Record<string, unknown>
    | undefined;
  const totalCost =
    typeof obj.total_cost_usd === 'number'
      ? obj.total_cost_usd
      : typeof obj.cost_usd === 'number'
        ? obj.cost_usd
        : 0;

  if (!usageRaw && totalCost === 0) return undefined;

  const model =
    typeof obj.model === 'string'
      ? obj.model
      : typeof (obj.message as Record<string, unknown> | undefined)?.model === 'string'
        ? String((obj.message as Record<string, unknown>).model)
        : fallbackModel;

  return {
    model,
    input_tokens: Number(usageRaw?.input_tokens ?? 0),
    output_tokens: Number(usageRaw?.output_tokens ?? 0),
    cache_read_tokens: Number(usageRaw?.cache_read_input_tokens ?? usageRaw?.cache_read_tokens ?? 0),
    cache_write_tokens: Number(
      usageRaw?.cache_creation_input_tokens ?? usageRaw?.cache_write_tokens ?? 0,
    ),
    cost_usd: totalCost,
  };
}

export function parseClaudeStreamLine(line: string): ParsedClaudeEvent {
  const trimmed = line.trim();
  if (!trimmed) return { kind: 'unknown' };

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { kind: 'text', text: trimmed };
  }

  const type = typeof obj.type === 'string' ? obj.type : '';

  if (type === 'result') {
    const usage = extractUsageFromObject(obj);
    return {
      kind: 'result',
      text: typeof obj.result === 'string' ? obj.result : undefined,
      numTurns: typeof obj.num_turns === 'number' ? obj.num_turns : undefined,
      usage,
      isError: Boolean(obj.is_error),
    };
  }

  if (type === 'assistant') {
    const message = obj.message as Record<string, unknown> | undefined;
    const content = Array.isArray(message?.content)
      ? (message.content as Array<Record<string, unknown>>)
      : [];

    const textParts: string[] = [];
    let toolName: string | undefined;
    let toolCommand: string | undefined;

    for (const block of content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
      } else if (block.type === 'tool_use') {
        toolName = typeof block.name === 'string' ? block.name : 'tool';
        const input = block.input as Record<string, unknown> | undefined;
        if (input && typeof input.command === 'string') {
          toolCommand = input.command;
        }
      }
    }

    return {
      kind: toolName ? 'tool_use' : 'assistant_turn',
      text: textParts.join('\n').trim() || undefined,
      toolName,
      toolCommand,
      usage: extractUsageFromObject(obj),
    };
  }

  if (type === 'system') {
    return {
      kind: 'system',
      text: typeof obj.subtype === 'string' ? `system:${obj.subtype}` : 'system',
    };
  }

  return { kind: 'unknown', text: trimmed };
}

export class ClaudeCliRunner implements AgentRunner {
  public readonly name = 'claude-cli' as const;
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
      // Ignore already exited process
    }
    this.activeProcesses.delete(runId);
    return true;
  }

  async run(ctx: RunContext): Promise<RunResult> {
    const providerCfg = ctx.config.providers.providers['claude-cli'];
    const command = providerCfg.command || 'claude';
    const args: string[] = ['-p', ctx.prompt, ...providerCfg.args];

    if (providerCfg.permission_mode) {
      args.push('--permission-mode', providerCfg.permission_mode);
    }
    if (Array.isArray(providerCfg.allowed_tools) && providerCfg.allowed_tools.length > 0) {
      args.push('--allowedTools', providerCfg.allowed_tools.join(','));
    }
    if (providerCfg.model) {
      args.push('--model', providerCfg.model);
    }
    args.push('--max-turns', String(ctx.maxTurns));

    const logDir = path.join(ctx.worktreePath, '.hub', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, `${ctx.runId}.jsonl`);
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });

    ctx.db.updateRun(ctx.runId, { log_path: logPath });
    ctx.emit({
      type: 'start',
      message: `Spawning ${command} for role=${ctx.role} (max_turns=${ctx.maxTurns})`,
      data: { command, maxTurns: ctx.maxTurns },
    });

    return new Promise<RunResult>((resolve) => {
      let turnsUsed = 0;
      let killedReason: string | null = null;
      let finalOutput = '';
      let finalUsage: TokenUsageSnapshot | undefined;
      let accumulatedUsage: TokenUsageSnapshot = {
        model: providerCfg.model || '',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0,
      };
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
        const parsed = parseClaudeStreamLine(line);

        if (parsed.kind === 'assistant_turn' || parsed.kind === 'tool_use') {
          turnsUsed += 1;
          ctx.db.updateRun(ctx.runId, { turns_used: turnsUsed });
          ctx.emit({
            type: 'turn',
            message: `Turn ${turnsUsed}/${ctx.maxTurns}`,
            data: { turnsUsed, maxTurns: ctx.maxTurns },
          });

          if (parsed.usage) {
            accumulatedUsage = {
              model: parsed.usage.model || accumulatedUsage.model,
              input_tokens: accumulatedUsage.input_tokens + parsed.usage.input_tokens,
              output_tokens: accumulatedUsage.output_tokens + parsed.usage.output_tokens,
              cache_read_tokens:
                accumulatedUsage.cache_read_tokens + parsed.usage.cache_read_tokens,
              cache_write_tokens:
                accumulatedUsage.cache_write_tokens + parsed.usage.cache_write_tokens,
              cost_usd: accumulatedUsage.cost_usd + parsed.usage.cost_usd,
            };
          }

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

          if (parsed.toolName) {
            ctx.emit({
              type: 'tool_use',
              message: `Tool: ${parsed.toolName}${parsed.toolCommand ? ` (${parsed.toolCommand})` : ''}`,
              data: { toolName: parsed.toolName, command: parsed.toolCommand },
            });
          }

          if (parsed.text) {
            finalOutput = parsed.text;
            ctx.emit({ type: 'log', message: parsed.text });
          }

          if (turnsUsed > ctx.maxTurns) {
            killedReason = `Exceeded max_turns limit (${ctx.maxTurns})`;
            ctx.emit({ type: 'error', message: killedReason });
            this.kill(ctx.runId);
            return;
          }
        } else if (parsed.kind === 'result') {
          if (typeof parsed.numTurns === 'number') {
            turnsUsed = Math.max(turnsUsed, parsed.numTurns);
            ctx.db.updateRun(ctx.runId, { turns_used: turnsUsed });
          }
          if (parsed.text) {
            finalOutput = parsed.text;
          }
          if (parsed.usage) {
            finalUsage = parsed.usage;
            ctx.emit({
              type: 'usage',
              message: `Tokens in=${parsed.usage.input_tokens} out=${parsed.usage.output_tokens} cost=$${parsed.usage.cost_usd.toFixed(4)}`,
              data: { ...parsed.usage },
            });
          }
        } else if (parsed.text) {
          ctx.emit({ type: 'log', message: parsed.text });
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        stderrBuf += text;
        logStream.write(`[stderr] ${text}`);
        ctx.emit({ type: 'log', message: `[stderr] ${text.trim()}` });
      });

      const finalize = (code: number | null, err?: Error) => {
        clearTimeout(timeoutHandle);
        rl.close();
        logStream.end();
        this.activeProcesses.delete(ctx.runId);

        const usageToRecord = finalUsage ?? (accumulatedUsage.input_tokens > 0 || accumulatedUsage.output_tokens > 0 ? accumulatedUsage : undefined);
        if (usageToRecord) {
          ctx.db.recordTokenUsage({
            run_id: ctx.runId,
            task_id: ctx.task.id,
            project_id: ctx.project.id,
            provider: this.name,
            role: ctx.role,
            model: usageToRecord.model,
            input_tokens: usageToRecord.input_tokens,
            output_tokens: usageToRecord.output_tokens,
            cache_read_tokens: usageToRecord.cache_read_tokens,
            cache_write_tokens: usageToRecord.cache_write_tokens,
            cost_usd: usageToRecord.cost_usd,
          });
        }

        if (killedReason) {
          resolve({
            status: 'killed',
            turnsUsed,
            exitCode: code,
            outputText: finalOutput,
            errorMessage: killedReason,
            usage: usageToRecord,
          });
          return;
        }

        if (err) {
          resolve({
            status: 'failed',
            turnsUsed,
            exitCode: code,
            errorMessage: err.message,
            usage: usageToRecord,
          });
          return;
        }

        if (code === 0) {
          ctx.emit({ type: 'complete', message: `Claude CLI completed (${turnsUsed} turns)` });
          resolve({
            status: 'completed',
            turnsUsed,
            exitCode: 0,
            outputText: finalOutput,
            usage: usageToRecord,
          });
        } else {
          const msg = stderrBuf.trim() || `Claude CLI exited with code ${code}`;
          ctx.emit({ type: 'error', message: msg });
          resolve({
            status: 'failed',
            turnsUsed,
            exitCode: code,
            outputText: finalOutput,
            errorMessage: msg,
            usage: usageToRecord,
          });
        }
      };

      child.on('error', (err) => finalize(null, err));
      child.on('close', (code) => finalize(code));
    });
  }
}
