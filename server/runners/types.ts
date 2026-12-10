import type { AgentRole, HubConfig, ProviderName } from '../config.js';
import type { HubDatabase, ProjectRecord, TaskRecord } from '../db/db.js';

export interface TokenUsageSnapshot {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
}

export type RunnerEventType =
  | 'start'
  | 'log'
  | 'turn'
  | 'tool_use'
  | 'usage'
  | 'manual_wait'
  | 'gate_blocked'
  | 'error'
  | 'complete';

export interface RunnerEvent {
  runId: string;
  taskId: string;
  role: AgentRole;
  provider: ProviderName;
  type: RunnerEventType;
  message: string;
  timestamp: string;
  data?: Record<string, unknown>;
}

export interface RunContext {
  runId: string;
  project: ProjectRecord;
  task: TaskRecord;
  role: AgentRole;
  worktreePath: string;
  prompt: string;
  maxTurns: number;
  timeoutMs: number;
  env: Record<string, string>;
  db: HubDatabase;
  config: HubConfig;
  emit: (event: Omit<RunnerEvent, 'runId' | 'taskId' | 'role' | 'provider' | 'timestamp'>) => void;
}

export interface RunResult {
  status: 'completed' | 'awaiting_manual' | 'failed' | 'killed';
  turnsUsed: number;
  exitCode: number | null;
  outputText?: string;
  errorMessage?: string;
  usage?: TokenUsageSnapshot;
  briefPath?: string;
}

export interface AgentRunner {
  readonly name: ProviderName;
  run(ctx: RunContext): Promise<RunResult>;
  kill(runId: string): boolean;
}
