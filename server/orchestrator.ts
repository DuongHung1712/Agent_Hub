import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentRole, HubConfig } from './config.js';
import type { ApprovalRecord, HubDatabase, ProjectRecord, TaskRecord } from './db/db.js';
import { GitProvider } from './git-provider.js';
import { RunnerRegistry } from './runners/registry.js';
import type { RunnerEvent, RunResult } from './runners/types.js';
import { parseTargetFilesFromSpec, WorktreeManager } from './worktree-manager.js';

export interface QaCaseReport {
  name: string;
  status: 'pass' | 'fail';
  details?: string;
}

export interface QaReport {
  status: 'pass' | 'fail';
  summary: string;
  command?: string;
  cases: QaCaseReport[];
  failures: string[];
}

export interface TaskArtifacts {
  spec: string | null;
  qaReport: QaReport | null;
  qaReportRaw: string | null;
  review: string | null;
  currentBrief: string | null;
}

const MAX_EVENTS_PER_RUN = 500;

export class Orchestrator {
  private readonly emitter = new EventEmitter();
  private readonly runEventHistory = new Map<string, RunnerEvent[]>();

  constructor(
    public readonly db: HubDatabase,
    public readonly config: HubConfig,
    public readonly worktrees: WorktreeManager,
    public readonly registry: RunnerRegistry,
    public readonly gitProvider: GitProvider,
  ) {
    this.emitter.setMaxListeners(100);
  }

  // ── SSE Subscription & History ────────────────────────────────────────────

  subscribeRun(runId: string, listener: (event: RunnerEvent) => void): () => void {
    const channel = `run:${runId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  getRunEvents(runId: string): RunnerEvent[] {
    return this.runEventHistory.get(runId) ?? [];
  }

  private publishEvent(event: RunnerEvent): void {
    let list = this.runEventHistory.get(event.runId);
    if (!list) {
      list = [];
      this.runEventHistory.set(event.runId, list);
    }
    list.push(event);
    if (list.length > MAX_EVENTS_PER_RUN) {
      list.shift();
    }
    this.emitter.emit(`run:${event.runId}`, event);
    this.emitter.emit('global', event);
  }

  // ── Artifacts ─────────────────────────────────────────────────────────────

  readTaskArtifacts(task: TaskRecord): TaskArtifacts {
    if (!task.worktree_path) {
      return { spec: null, qaReport: null, qaReportRaw: null, review: null, currentBrief: null };
    }
    const readOpt = (rel: string): string | null => {
      const full = path.join(task.worktree_path!, rel);
      return fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : null;
    };

    const spec = readOpt('.hub/spec.md');
    const qaReportRaw = readOpt('.hub/qa-report.json');
    let qaReport: QaReport | null = null;
    if (qaReportRaw) {
      try {
        qaReport = JSON.parse(qaReportRaw) as QaReport;
      } catch {
        qaReport = null;
      }
    }
    const review = readOpt('.hub/review.md');
    const currentBrief = readOpt('.hub/current-brief.md');
    return { spec, qaReport, qaReportRaw, review, currentBrief };
  }

  // ── Pipeline Entry Points ─────────────────────────────────────────────────

  async startTask(taskId: string): Promise<TaskRecord> {
    const task = this.requireTask(taskId);
    const project = this.requireProject(task.project_id);

    const isRetry = task.status === 'failed' || task.status === 'killed';
    const hasWorktree = Boolean(task.worktree_path && fs.existsSync(task.worktree_path));
    const resumeRole: AgentRole =
      isRetry && hasWorktree && task.current_role ? task.current_role : 'planner';

    this.db.updateTask(task.id, { error_message: null, qa_retries: 0 });
    await this.worktrees.createWorktree(project, this.requireTask(taskId));
    const updatedTask = this.requireTask(taskId);
    await this.runRole(project, updatedTask, resumeRole);
    return this.requireTask(taskId);
  }

  async decideApproval(
    approvalId: string,
    decision: 'approved' | 'rejected' | 'changes_requested',
    feedback?: string,
  ): Promise<{ approval: ApprovalRecord; task: TaskRecord }> {
    const approval = this.db.getApproval(approvalId);
    if (!approval) {
      throw new Error(`Approval ${approvalId} not found`);
    }
    if (approval.status !== 'pending') {
      throw new Error(`Approval ${approvalId} already decided (${approval.status})`);
    }

    const decided = this.db.decideApproval(approvalId, decision, feedback)!;
    const task = this.requireTask(approval.task_id);
    const project = this.requireProject(task.project_id);

    if (approval.gate_type === 'manual_step') {
      if (decision === 'approved') {
        if (approval.run_id) {
          this.db.updateRun(approval.run_id, {
            status: 'completed',
            finished_at: new Date().toISOString(),
          });
        }
        const role = task.current_role ?? 'dev';
        await this.afterRoleCompleted(project, task, role, {
          status: 'completed',
          turnsUsed: 1,
          exitCode: 0,
        });
      } else {
        if (approval.run_id) {
          this.db.updateRun(approval.run_id, {
            status: 'killed',
            error_message: feedback ?? 'Manual step rejected',
            finished_at: new Date().toISOString(),
          });
        }
        this.db.updateTask(task.id, {
          status: 'killed',
          error_message: feedback ?? 'Manual step rejected',
        });
      }
      return { approval: decided, task: this.requireTask(task.id) };
    }

    if (approval.gate_type === 'spec_approval') {
      if (decision === 'approved') {
        await this.runRole(project, task, 'dev');
      } else if (decision === 'changes_requested') {
        await this.runRole(project, task, 'planner', feedback);
      } else {
        this.db.updateTask(task.id, {
          status: 'killed',
          error_message: feedback ?? 'Spec rejected by user',
        });
      }
      return { approval: decided, task: this.requireTask(task.id) };
    }

    if (approval.gate_type === 'pr_creation') {
      if (decision === 'approved') {
        await this.createPrForTask(task.id);
      } else if (decision === 'changes_requested') {
        await this.runRole(project, task, 'dev', feedback);
      } else {
        this.db.updateTask(task.id, {
          status: 'killed',
          error_message: feedback ?? 'PR rejected by user',
        });
      }
      return { approval: decided, task: this.requireTask(task.id) };
    }

    return { approval: decided, task: this.requireTask(task.id) };
  }

  async createPrForTask(
    taskId: string,
    options: { draft?: boolean; skipPush?: boolean } = {},
  ): Promise<{ prUrl: string; task: TaskRecord }> {
    const task = this.requireTask(taskId);
    const project = this.requireProject(task.project_id);
    const artifacts = this.readTaskArtifacts(task);

    const bodyParts = [
      `## Task: ${task.title}`,
      '',
      task.description,
      '',
      artifacts.review ? `---\n${artifacts.review}` : '',
    ].filter(Boolean);

    const result = await this.gitProvider.createPullRequest(project, task, {
      title: task.title,
      body: bodyParts.join('\n'),
      draft: options.draft,
      skipPush: options.skipPush,
    });

    // Resolve any pending pr_creation approval
    const pendingPrApprovals = this.db
      .listApprovals({ task_id: task.id, status: 'pending' })
      .filter((a) => a.gate_type === 'pr_creation');
    for (const apr of pendingPrApprovals) {
      this.db.decideApproval(apr.id, 'approved', `PR created: ${result.url}`);
    }

    const updated = this.db.updateTask(task.id, {
      status: 'done',
      current_role: null,
      pr_url: result.url,
      error_message: null,
    })!;

    return { prUrl: result.url, task: updated };
  }

  async commitTaskLocally(
    taskId: string,
    options: { message?: string; mergeToBase?: boolean } = {},
  ): Promise<{ committed: boolean; commitHash: string; merged: boolean; task: TaskRecord }> {
    const task = this.requireTask(taskId);
    const project = this.requireProject(task.project_id);
    if (!task.worktree_path || !task.branch_name) {
      throw new Error(`Task ${task.id} has no active worktree or branch.`);
    }

    const commitMsg = options.message?.trim() || `feat: ${task.title}`;
    const commitRes = await this.gitProvider.commitLocal(task.worktree_path, commitMsg);

    let merged = false;
    if (options.mergeToBase) {
      await this.gitProvider.mergeBranchIntoDefault(
        project.repo_path,
        project.default_branch,
        task.branch_name,
      );
      merged = true;
    }

    const note = merged
      ? `Committed locally (${commitRes.commitHash}) & merged into ${project.default_branch}`
      : `Committed locally on ${task.branch_name} (${commitRes.commitHash}) — not pushed`;

    const pendingPrApprovals = this.db
      .listApprovals({ task_id: task.id, status: 'pending' })
      .filter((a) => a.gate_type === 'pr_creation');
    for (const apr of pendingPrApprovals) {
      this.db.decideApproval(apr.id, 'approved', note);
    }

    const updated = this.db.updateTask(task.id, {
      status: 'done',
      current_role: null,
      error_message: null,
    })!;

    return {
      committed: commitRes.committed,
      commitHash: commitRes.commitHash,
      merged,
      task: updated,
    };
  }

  killTask(taskId: string): TaskRecord {
    const task = this.requireTask(taskId);
    const runs = this.db.listRuns(task.id);
    for (const run of runs) {
      if (run.status === 'running' || run.status === 'awaiting_manual') {
        this.registry.killRun(run.provider, run.id);
        this.db.updateRun(run.id, {
          status: 'killed',
          error_message: 'Killed by user',
          finished_at: new Date().toISOString(),
        });
      }
    }
    return this.db.updateTask(task.id, {
      status: 'killed',
      error_message: 'Killed by user',
    })!;
  }

  // ── Internal State Machine Transitions ────────────────────────────────────

  private async runRole(
    project: ProjectRecord,
    task: TaskRecord,
    role: AgentRole,
    extraFeedback?: string,
  ): Promise<void> {
    if (!task.worktree_path) {
      throw new Error(`Task ${task.id} has no worktree_path`);
    }

    const statusByRole: Record<AgentRole, TaskRecord['status']> = {
      planner: 'planning',
      dev: 'developing',
      qa: 'qa',
      reviewer: 'reviewing',
    };

    this.db.updateTask(task.id, {
      status: statusByRole[role],
      current_role: role,
      error_message: null,
    });

    const freshTask = this.requireTask(task.id);
    const provider = this.registry.resolveProviderName(project, freshTask, role);
    const runner = this.registry.getRunner(provider);
    const maxTurns = this.config.limits.max_turns[role];

    const runRecord = this.db.createRun({
      task_id: freshTask.id,
      role,
      provider,
      max_turns: maxTurns,
    });

    const prompt = await this.buildPromptForRole(project, freshTask, role, extraFeedback);

    const result = await runner.run({
      runId: runRecord.id,
      project,
      task: freshTask,
      role,
      worktreePath: freshTask.worktree_path!,
      prompt,
      maxTurns,
      timeoutMs: this.config.limits.run_timeout_ms,
      env: {
        FE_PORT: String(freshTask.fe_port ?? ''),
        BE_PORT: String(freshTask.be_port ?? ''),
        AGENT_HUB_TASK_ID: freshTask.id,
      },
      db: this.db,
      config: this.config,
      emit: (partial) => {
        this.publishEvent({
          ...partial,
          runId: runRecord.id,
          taskId: freshTask.id,
          role,
          provider,
          timestamp: new Date().toISOString(),
        });
      },
    });

    this.db.updateRun(runRecord.id, {
      status: result.status,
      turns_used: result.turnsUsed,
      exit_code: result.exitCode,
      error_message: result.errorMessage ?? null,
      finished_at: result.status === 'awaiting_manual' ? null : new Date().toISOString(),
    });

    if (result.status === 'awaiting_manual') {
      this.db.createApproval({
        task_id: freshTask.id,
        run_id: runRecord.id,
        gate_type: 'manual_step',
        artifact_path: '.hub/current-brief.md',
      });
      this.db.updateTask(freshTask.id, {
        status: 'awaiting_manual',
        current_role: role,
      });
      return;
    }

    if (result.status === 'failed' || result.status === 'killed') {
      this.db.updateTask(freshTask.id, {
        status: result.status,
        error_message: result.errorMessage ?? `Role ${role} ${result.status}`,
      });
      return;
    }

    await this.afterRoleCompleted(project, this.requireTask(freshTask.id), role, result, runRecord.id);
  }

  private async afterRoleCompleted(
    project: ProjectRecord,
    task: TaskRecord,
    role: AgentRole,
    result: RunResult,
    runId?: string,
  ): Promise<void> {
    const worktreePath = task.worktree_path!;
    const hubDir = path.join(worktreePath, '.hub');
    fs.mkdirSync(hubDir, { recursive: true });

    if (role === 'planner') {
      const specPath = path.join(hubDir, 'spec.md');
      if (!fs.existsSync(specPath) && result.outputText) {
        fs.writeFileSync(specPath, result.outputText, 'utf-8');
      }
      const specContent = fs.existsSync(specPath) ? fs.readFileSync(specPath, 'utf-8') : '';
      const targetFiles = parseTargetFilesFromSpec(specContent);

      this.db.updateTask(task.id, {
        status: 'awaiting_spec',
        current_role: 'planner',
        target_files: targetFiles,
      });
      this.db.createApproval({
        task_id: task.id,
        run_id: runId ?? null,
        gate_type: 'spec_approval',
        artifact_path: '.hub/spec.md',
      });
      return;
    }

    if (role === 'dev') {
      await this.runRole(project, task, 'qa');
      return;
    }

    if (role === 'qa') {
      const qaPath = path.join(hubDir, 'qa-report.json');
      if (!fs.existsSync(qaPath) && result.outputText) {
        // Fallback if runner printed JSON directly to stdout
        const trimmed = result.outputText.trim();
        if (trimmed.startsWith('{')) {
          fs.writeFileSync(qaPath, trimmed, 'utf-8');
        }
      }

      const report = this.readQaReport(qaPath);
      if (report && report.status === 'pass') {
        await this.runRole(project, task, 'reviewer');
        return;
      }

      const maxRetries = this.config.limits.max_qa_retries;
      if (task.qa_retries < maxRetries) {
        const nextRetry = task.qa_retries + 1;
        this.db.updateTask(task.id, { qa_retries: nextRetry });
        const failureSummary = report
          ? `QA failed (retry ${nextRetry}/${maxRetries}): ${report.summary}`
          : `QA failed (retry ${nextRetry}/${maxRetries}): missing or invalid .hub/qa-report.json`;
        await this.runRole(project, this.requireTask(task.id), 'dev', failureSummary);
        return;
      }

      this.db.updateTask(task.id, {
        status: 'failed',
        error_message: `QA failed after max retries (${maxRetries}): ${report?.summary ?? 'invalid qa-report.json'}`,
      });
      return;
    }

    if (role === 'reviewer') {
      const reviewPath = path.join(hubDir, 'review.md');
      if (!fs.existsSync(reviewPath) && result.outputText) {
        fs.writeFileSync(reviewPath, result.outputText, 'utf-8');
      }

      this.db.updateTask(task.id, {
        status: 'awaiting_pr',
        current_role: 'reviewer',
      });
      this.db.createApproval({
        task_id: task.id,
        run_id: runId ?? null,
        gate_type: 'pr_creation',
        artifact_path: '.hub/review.md',
      });
    }
  }

  private readQaReport(qaPath: string): QaReport | null {
    if (!fs.existsSync(qaPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(qaPath, 'utf-8')) as Partial<QaReport>;
      if (parsed.status !== 'pass' && parsed.status !== 'fail') return null;
      return {
        status: parsed.status,
        summary: parsed.summary ?? '',
        command: parsed.command,
        cases: Array.isArray(parsed.cases) ? parsed.cases : [],
        failures: Array.isArray(parsed.failures) ? parsed.failures : [],
      };
    } catch {
      return null;
    }
  }

  private loadSystemPrompt(role: AgentRole): string {
    const promptPath = path.join(this.config.rootDir, 'knowledge', 'prompts', `${role}.md`);
    return fs.existsSync(promptPath) ? fs.readFileSync(promptPath, 'utf-8') : '';
  }

  private async buildPromptForRole(
    project: ProjectRecord,
    task: TaskRecord,
    role: AgentRole,
    extraFeedback?: string,
  ): Promise<string> {
    const sysPrompt = this.loadSystemPrompt(role);
    const artifacts = this.readTaskArtifacts(task);
    const parts: string[] = [sysPrompt, '---'];

    if (role === 'planner') {
      parts.push(`# Task Request\nTitle: ${task.title}\n\n${task.description}`);
      if (extraFeedback) {
        parts.push(`# Human Feedback on Previous Spec\n${extraFeedback}`);
      }
      parts.push('Write the full specification to `.hub/spec.md`.');
    } else if (role === 'dev') {
      parts.push(`# Approved Specification (.hub/spec.md)\n${artifacts.spec ?? '(missing spec.md)'}`);
      if (artifacts.qaReportRaw && task.qa_retries > 0) {
        parts.push(`# QA Failure Report (.hub/qa-report.json)\n\`\`\`json\n${artifacts.qaReportRaw}\n\`\`\``);
      }
      if (extraFeedback) {
        parts.push(`# Additional Feedback\n${extraFeedback}`);
      }
    } else if (role === 'qa') {
      const diff = await this.gitProvider.getDiff(task.worktree_path!, project.default_branch);
      parts.push(`# Approved Specification (.hub/spec.md)\n${artifacts.spec ?? '(missing spec.md)'}`);
      parts.push(
        `# Worktree Environment\n- Test Command: \`${project.test_command}\`\n- FE_PORT: ${task.fe_port}\n- BE_PORT: ${task.be_port}`,
      );
      parts.push(`# Current Git Diff\n\`\`\`diff\n${diff || '(no diff yet)'}\n\`\`\``);
      parts.push('Write automated tests based on `## Test Plan`, run them, and write `.hub/qa-report.json`.');
    } else if (role === 'reviewer') {
      const diff = await this.gitProvider.getDiff(task.worktree_path!, project.default_branch);
      parts.push(`# Approved Specification (.hub/spec.md)\n${artifacts.spec ?? '(missing spec.md)'}`);
      parts.push(
        `# QA Report (.hub/qa-report.json)\n\`\`\`json\n${artifacts.qaReportRaw ?? '{}'}\n\`\`\``,
      );
      parts.push(`# Current Git Diff\n\`\`\`diff\n${diff || '(no diff yet)'}\n\`\`\``);
      parts.push('Write your structured code review to `.hub/review.md`.');
    }

    return parts.join('\n\n');
  }

  private requireTask(taskId: string): TaskRecord {
    const task = this.db.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    return task;
  }

  private requireProject(projectId: string): ProjectRecord {
    const project = this.db.getProject(projectId);
    if (!project) throw new Error(`Project ${projectId} not found`);
    return project;
  }
}
