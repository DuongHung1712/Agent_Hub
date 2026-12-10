import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { AgentRole, ProviderName } from '../config.js';

export type GitProviderType = 'github' | 'gitlab';

export type TaskStatus =
  | 'pending'
  | 'planning'
  | 'awaiting_spec'
  | 'developing'
  | 'qa'
  | 'reviewing'
  | 'awaiting_pr'
  | 'awaiting_manual'
  | 'done'
  | 'failed'
  | 'killed'
  | 'parked';

export type RunStatus = 'running' | 'awaiting_manual' | 'completed' | 'failed' | 'killed';
export type ApprovalGateType = 'spec_approval' | 'pr_creation' | 'manual_step';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'changes_requested';

export type ProviderRoutingMap = Partial<Record<AgentRole, ProviderName>>;

export interface ProjectRecord {
  id: string;
  name: string;
  repo_path: string;
  default_branch: string;
  git_provider: GitProviderType;
  test_command: string;
  provider_routing: ProviderRoutingMap;
  created_at: string;
  updated_at: string;
}

export interface TaskRecord {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: TaskStatus;
  current_role: AgentRole | null;
  worktree_path: string | null;
  branch_name: string | null;
  port_slot: number | null;
  fe_port: number | null;
  be_port: number | null;
  target_files: string[];
  provider_overrides: ProviderRoutingMap;
  qa_retries: number;
  pr_url: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface RunRecord {
  id: string;
  task_id: string;
  role: AgentRole;
  provider: ProviderName;
  status: RunStatus;
  turns_used: number;
  max_turns: number;
  pid: number | null;
  exit_code: number | null;
  log_path: string | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface ApprovalRecord {
  id: string;
  task_id: string;
  run_id: string | null;
  gate_type: ApprovalGateType;
  status: ApprovalStatus;
  artifact_path: string | null;
  feedback: string | null;
  decided_at: string | null;
  created_at: string;
}

export interface TokenLedgerEntry {
  id: number;
  run_id: string;
  task_id: string;
  project_id: string;
  provider: string;
  role: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  recorded_at: string;
}

export interface TokenTotals {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cost_usd: number;
  entries: number;
}

export interface TaskTokenUsage extends TokenTotals {
  task_id: string;
  task_title: string;
  project_id: string;
  status: TaskStatus;
}

export interface SessionTokenUsage extends TokenTotals {
  run_id: string;
  task_id: string;
  task_title: string;
  role: AgentRole;
  provider: string;
  status: RunStatus;
  started_at: string;
}

export interface UsageSummary {
  weekly: TokenTotals;
  by_task: TaskTokenUsage[];
  by_session: SessionTokenUsage[];
}

export const ACTIVE_TASK_STATUSES: ReadonlyArray<TaskStatus> = [
  'pending',
  'planning',
  'awaiting_spec',
  'developing',
  'qa',
  'reviewing',
  'awaiting_pr',
  'awaiting_manual',
];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

export function generateId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapProject(row: Record<string, unknown>): ProjectRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    repo_path: String(row.repo_path),
    default_branch: String(row.default_branch),
    git_provider: row.git_provider as GitProviderType,
    test_command: String(row.test_command),
    provider_routing: safeParseJson<ProviderRoutingMap>(row.provider_routing_json, {}),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapTask(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    title: String(row.title),
    description: String(row.description),
    status: row.status as TaskStatus,
    current_role: (row.current_role as AgentRole | null) ?? null,
    worktree_path: (row.worktree_path as string | null) ?? null,
    branch_name: (row.branch_name as string | null) ?? null,
    port_slot: typeof row.port_slot === 'number' ? row.port_slot : null,
    fe_port: typeof row.fe_port === 'number' ? row.fe_port : null,
    be_port: typeof row.be_port === 'number' ? row.be_port : null,
    target_files: safeParseJson<string[]>(row.target_files_json, []),
    provider_overrides: safeParseJson<ProviderRoutingMap>(row.provider_overrides_json, {}),
    qa_retries: Number(row.qa_retries ?? 0),
    pr_url: (row.pr_url as string | null) ?? null,
    error_message: (row.error_message as string | null) ?? null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapRun(row: Record<string, unknown>): RunRecord {
  return {
    id: String(row.id),
    task_id: String(row.task_id),
    role: row.role as AgentRole,
    provider: row.provider as ProviderName,
    status: row.status as RunStatus,
    turns_used: Number(row.turns_used ?? 0),
    max_turns: Number(row.max_turns ?? 20),
    pid: typeof row.pid === 'number' ? row.pid : null,
    exit_code: typeof row.exit_code === 'number' ? row.exit_code : null,
    log_path: (row.log_path as string | null) ?? null,
    error_message: (row.error_message as string | null) ?? null,
    started_at: String(row.started_at),
    finished_at: (row.finished_at as string | null) ?? null,
  };
}

function mapApproval(row: Record<string, unknown>): ApprovalRecord {
  return {
    id: String(row.id),
    task_id: String(row.task_id),
    run_id: (row.run_id as string | null) ?? null,
    gate_type: row.gate_type as ApprovalGateType,
    status: row.status as ApprovalStatus,
    artifact_path: (row.artifact_path as string | null) ?? null,
    feedback: (row.feedback as string | null) ?? null,
    decided_at: (row.decided_at as string | null) ?? null,
    created_at: String(row.created_at),
  };
}

export class HubDatabase {
  public readonly sqlite: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.sqlite = new DatabaseSync(dbPath);
    const schema = fs.readFileSync(SCHEMA_PATH, 'utf-8');
    this.sqlite.exec(schema);
  }

  close(): void {
    this.sqlite.close();
  }

  // ── Projects ──────────────────────────────────────────────────────────────

  createProject(input: {
    id?: string;
    name: string;
    repo_path: string;
    default_branch?: string;
    git_provider?: GitProviderType;
    test_command?: string;
    provider_routing?: ProviderRoutingMap;
  }): ProjectRecord {
    const id = input.id ?? generateId('proj');
    const stmt = this.sqlite.prepare(`
      INSERT INTO projects (id, name, repo_path, default_branch, git_provider, test_command, provider_routing_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      id,
      input.name,
      path.resolve(input.repo_path),
      input.default_branch ?? 'main',
      input.git_provider ?? 'github',
      input.test_command ?? 'npm test',
      JSON.stringify(input.provider_routing ?? {}),
    );
    const created = this.getProject(id);
    if (!created) throw new Error(`Failed to load created project ${id}`);
    return created;
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapProject(row) : null;
  }

  listProjects(): ProjectRecord[] {
    const rows = this.sqlite
      .prepare('SELECT * FROM projects ORDER BY created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map(mapProject);
  }

  updateProject(
    id: string,
    patch: Partial<{
      name: string;
      default_branch: string;
      git_provider: GitProviderType;
      test_command: string;
      provider_routing: ProviderRoutingMap;
    }>,
  ): ProjectRecord | null {
    const fields: string[] = [];
    const values: SQLInputValue[] = [];
    if (patch.name !== undefined) {
      fields.push('name = ?');
      values.push(patch.name);
    }
    if (patch.default_branch !== undefined) {
      fields.push('default_branch = ?');
      values.push(patch.default_branch);
    }
    if (patch.git_provider !== undefined) {
      fields.push('git_provider = ?');
      values.push(patch.git_provider);
    }
    if (patch.test_command !== undefined) {
      fields.push('test_command = ?');
      values.push(patch.test_command);
    }
    if (patch.provider_routing !== undefined) {
      fields.push('provider_routing_json = ?');
      values.push(JSON.stringify(patch.provider_routing));
    }
    if (fields.length === 0) return this.getProject(id);
    fields.push("updated_at = datetime('now')");
    values.push(id);
    this.sqlite.prepare(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    return this.getProject(id);
  }

  // ── Tasks ─────────────────────────────────────────────────────────────────

  createTask(input: {
    id?: string;
    project_id: string;
    title: string;
    description: string;
    provider_overrides?: ProviderRoutingMap;
    target_files?: string[];
  }): TaskRecord {
    const id = input.id ?? generateId('task');
    this.sqlite
      .prepare(`
        INSERT INTO tasks (id, project_id, title, description, provider_overrides_json, target_files_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.project_id,
        input.title,
        input.description,
        JSON.stringify(input.provider_overrides ?? {}),
        JSON.stringify(input.target_files ?? []),
      );
    const created = this.getTask(id);
    if (!created) throw new Error(`Failed to load created task ${id}`);
    return created;
  }

  getTask(id: string): TaskRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapTask(row) : null;
  }

  listTasks(filter?: { project_id?: string; activeOnly?: boolean }): TaskRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.project_id) {
      clauses.push('project_id = ?');
      params.push(filter.project_id);
    }
    if (filter?.activeOnly) {
      const placeholders = ACTIVE_TASK_STATUSES.map(() => '?').join(', ');
      clauses.push(`status IN (${placeholders})`);
      params.push(...ACTIVE_TASK_STATUSES);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.sqlite
      .prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapTask);
  }

  updateTask(
    id: string,
    patch: Partial<{
      status: TaskStatus;
      current_role: AgentRole | null;
      worktree_path: string | null;
      branch_name: string | null;
      port_slot: number | null;
      fe_port: number | null;
      be_port: number | null;
      target_files: string[];
      provider_overrides: ProviderRoutingMap;
      qa_retries: number;
      pr_url: string | null;
      error_message: string | null;
    }>,
  ): TaskRecord | null {
    const fields: string[] = [];
    const values: SQLInputValue[] = [];

    const setField = (col: string, val: SQLInputValue) => {
      fields.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.status !== undefined) setField('status', patch.status);
    if (patch.current_role !== undefined) setField('current_role', patch.current_role);
    if (patch.worktree_path !== undefined) setField('worktree_path', patch.worktree_path);
    if (patch.branch_name !== undefined) setField('branch_name', patch.branch_name);
    if (patch.port_slot !== undefined) setField('port_slot', patch.port_slot);
    if (patch.fe_port !== undefined) setField('fe_port', patch.fe_port);
    if (patch.be_port !== undefined) setField('be_port', patch.be_port);
    if (patch.target_files !== undefined) setField('target_files_json', JSON.stringify(patch.target_files));
    if (patch.provider_overrides !== undefined) {
      setField('provider_overrides_json', JSON.stringify(patch.provider_overrides));
    }
    if (patch.qa_retries !== undefined) setField('qa_retries', patch.qa_retries);
    if (patch.pr_url !== undefined) setField('pr_url', patch.pr_url);
    if (patch.error_message !== undefined) setField('error_message', patch.error_message);

    if (fields.length === 0) return this.getTask(id);
    fields.push("updated_at = datetime('now')");
    values.push(id);
    this.sqlite.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    return this.getTask(id);
  }

  getUsedPortSlots(): number[] {
    const rows = this.sqlite
      .prepare('SELECT port_slot FROM tasks WHERE port_slot IS NOT NULL')
      .all() as Array<{ port_slot: number }>;
    return rows.map((r) => r.port_slot);
  }

  // ── Runs ──────────────────────────────────────────────────────────────────

  createRun(input: {
    id?: string;
    task_id: string;
    role: AgentRole;
    provider: ProviderName;
    max_turns: number;
    status?: RunStatus;
    log_path?: string | null;
  }): RunRecord {
    const id = input.id ?? generateId('run');
    this.sqlite
      .prepare(`
        INSERT INTO runs (id, task_id, role, provider, status, max_turns, log_path)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.task_id,
        input.role,
        input.provider,
        input.status ?? 'running',
        input.max_turns,
        input.log_path ?? null,
      );
    const created = this.getRun(id);
    if (!created) throw new Error(`Failed to load created run ${id}`);
    return created;
  }

  getRun(id: string): RunRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM runs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapRun(row) : null;
  }

  listRuns(taskId?: string): RunRecord[] {
    const rows = taskId
      ? (this.sqlite
          .prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC')
          .all(taskId) as Record<string, unknown>[])
      : (this.sqlite
          .prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT 100')
          .all() as Record<string, unknown>[]);
    return rows.map(mapRun);
  }

  updateRun(
    id: string,
    patch: Partial<{
      status: RunStatus;
      turns_used: number;
      pid: number | null;
      exit_code: number | null;
      log_path: string | null;
      error_message: string | null;
      finished_at: string | null;
    }>,
  ): RunRecord | null {
    const fields: string[] = [];
    const values: SQLInputValue[] = [];
    if (patch.status !== undefined) {
      fields.push('status = ?');
      values.push(patch.status);
    }
    if (patch.turns_used !== undefined) {
      fields.push('turns_used = ?');
      values.push(patch.turns_used);
    }
    if (patch.pid !== undefined) {
      fields.push('pid = ?');
      values.push(patch.pid);
    }
    if (patch.exit_code !== undefined) {
      fields.push('exit_code = ?');
      values.push(patch.exit_code);
    }
    if (patch.log_path !== undefined) {
      fields.push('log_path = ?');
      values.push(patch.log_path);
    }
    if (patch.error_message !== undefined) {
      fields.push('error_message = ?');
      values.push(patch.error_message);
    }
    if (patch.finished_at !== undefined) {
      fields.push('finished_at = ?');
      values.push(patch.finished_at);
    }
    if (fields.length === 0) return this.getRun(id);
    values.push(id);
    this.sqlite.prepare(`UPDATE runs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    return this.getRun(id);
  }

  // ── Approvals ─────────────────────────────────────────────────────────────

  createApproval(input: {
    id?: string;
    task_id: string;
    run_id?: string | null;
    gate_type: ApprovalGateType;
    artifact_path?: string | null;
  }): ApprovalRecord {
    const id = input.id ?? generateId('apr');
    this.sqlite
      .prepare(`
        INSERT INTO approvals (id, task_id, run_id, gate_type, artifact_path)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(id, input.task_id, input.run_id ?? null, input.gate_type, input.artifact_path ?? null);
    const created = this.getApproval(id);
    if (!created) throw new Error(`Failed to load created approval ${id}`);
    return created;
  }

  getApproval(id: string): ApprovalRecord | null {
    const row = this.sqlite
      .prepare('SELECT * FROM approvals WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapApproval(row) : null;
  }

  listApprovals(filter?: { status?: ApprovalStatus; task_id?: string }): ApprovalRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.task_id) {
      clauses.push('task_id = ?');
      params.push(filter.task_id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.sqlite
      .prepare(`SELECT * FROM approvals ${where} ORDER BY created_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapApproval);
  }

  decideApproval(
    id: string,
    status: Exclude<ApprovalStatus, 'pending'>,
    feedback?: string,
  ): ApprovalRecord | null {
    this.sqlite
      .prepare(`
        UPDATE approvals
        SET status = ?, feedback = ?, decided_at = datetime('now')
        WHERE id = ?
      `)
      .run(status, feedback ?? null, id);
    return this.getApproval(id);
  }

  // ── Token Ledger ──────────────────────────────────────────────────────────

  recordTokenUsage(input: {
    run_id: string;
    task_id: string;
    project_id: string;
    provider: string;
    role: string;
    model?: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    cost_usd?: number;
    recorded_at?: string;
  }): TokenLedgerEntry {
    const stmt = this.sqlite.prepare(`
      INSERT INTO token_ledger (
        run_id, task_id, project_id, provider, role, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, recorded_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
    `);
    const info = stmt.run(
      input.run_id,
      input.task_id,
      input.project_id,
      input.provider,
      input.role,
      input.model ?? '',
      input.input_tokens,
      input.output_tokens,
      input.cache_read_tokens ?? 0,
      input.cache_write_tokens ?? 0,
      input.cost_usd ?? 0,
      input.recorded_at ?? null,
    );
    const row = this.sqlite
      .prepare('SELECT * FROM token_ledger WHERE id = ?')
      .get(Number(info.lastInsertRowid)) as Record<string, unknown>;
    return {
      id: Number(row.id),
      run_id: String(row.run_id),
      task_id: String(row.task_id),
      project_id: String(row.project_id),
      provider: String(row.provider),
      role: String(row.role),
      model: String(row.model),
      input_tokens: Number(row.input_tokens),
      output_tokens: Number(row.output_tokens),
      cache_read_tokens: Number(row.cache_read_tokens),
      cache_write_tokens: Number(row.cache_write_tokens),
      cost_usd: Number(row.cost_usd),
      recorded_at: String(row.recorded_at),
    };
  }

  getUsageSummary(filter?: { provider?: string }): UsageSummary {
    const providerClause = filter?.provider ? 'AND tl.provider = ?' : '';
    const params: SQLInputValue[] = filter?.provider ? [filter.provider] : [];

    // Start of current ISO week (Monday 00:00:00 UTC)
    const weeklyRow = this.sqlite
      .prepare(`
        SELECT
          COALESCE(SUM(tl.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(tl.output_tokens), 0) AS output_tokens,
          COALESCE(SUM(tl.cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(tl.cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(tl.cost_usd), 0) AS cost_usd,
          COUNT(tl.id) AS entries
        FROM token_ledger tl
        WHERE tl.recorded_at >= datetime('now', 'weekday 1', '-7 days', 'start of day')
        ${providerClause}
      `)
      .get(...params) as Record<string, unknown>;

    const toTotals = (r: Record<string, unknown>): TokenTotals => {
      const input = Number(r.input_tokens ?? 0);
      const output = Number(r.output_tokens ?? 0);
      const cacheRead = Number(r.cache_read_tokens ?? 0);
      const cacheWrite = Number(r.cache_write_tokens ?? 0);
      return {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cacheRead,
        cache_write_tokens: cacheWrite,
        total_tokens: input + output + cacheRead + cacheWrite,
        cost_usd: Number(Number(r.cost_usd ?? 0).toFixed(6)),
        entries: Number(r.entries ?? 0),
      };
    };

    const taskRows = this.sqlite
      .prepare(`
        SELECT
          tl.task_id,
          t.title AS task_title,
          tl.project_id,
          t.status,
          COALESCE(SUM(tl.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(tl.output_tokens), 0) AS output_tokens,
          COALESCE(SUM(tl.cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(tl.cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(tl.cost_usd), 0) AS cost_usd,
          COUNT(tl.id) AS entries
        FROM token_ledger tl
        JOIN tasks t ON t.id = tl.task_id
        WHERE 1 = 1 ${providerClause}
        GROUP BY tl.task_id
        ORDER BY MAX(tl.recorded_at) DESC
      `)
      .all(...params) as Record<string, unknown>[];

    const sessionRows = this.sqlite
      .prepare(`
        SELECT
          tl.run_id,
          tl.task_id,
          t.title AS task_title,
          r.role,
          tl.provider,
          r.status,
          r.started_at,
          COALESCE(SUM(tl.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(tl.output_tokens), 0) AS output_tokens,
          COALESCE(SUM(tl.cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(tl.cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(tl.cost_usd), 0) AS cost_usd,
          COUNT(tl.id) AS entries
        FROM token_ledger tl
        JOIN runs r ON r.id = tl.run_id
        JOIN tasks t ON t.id = tl.task_id
        WHERE 1 = 1 ${providerClause}
        GROUP BY tl.run_id
        ORDER BY r.started_at DESC
        LIMIT 100
      `)
      .all(...params) as Record<string, unknown>[];

    return {
      weekly: toTotals(weeklyRow),
      by_task: taskRows.map((r) => ({
        task_id: String(r.task_id),
        task_title: String(r.task_title),
        project_id: String(r.project_id),
        status: r.status as TaskStatus,
        ...toTotals(r),
      })),
      by_session: sessionRows.map((r) => ({
        run_id: String(r.run_id),
        task_id: String(r.task_id),
        task_title: String(r.task_title),
        role: r.role as AgentRole,
        provider: String(r.provider),
        status: r.status as RunStatus,
        started_at: String(r.started_at),
        ...toTotals(r),
      })),
    };
  }
}
