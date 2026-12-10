import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../server/config.js';
import { HubDatabase } from '../server/db/db.js';
import { buildCreatePrCommand, extractPrUrl, GitProvider } from '../server/git-provider.js';
import { Orchestrator } from '../server/orchestrator.js';
import { RunnerRegistry } from '../server/runners/registry.js';
import type { AgentRunner, RunContext, RunResult } from '../server/runners/types.js';
import { WorktreeManager } from '../server/worktree-manager.js';

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-p2-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@agent-hub.local'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Agent Hub Test'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true;\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
  return dir;
}

class MockClaudeRunner implements AgentRunner {
  public readonly name = 'claude-cli' as const;
  public calls: Array<{ role: string; prompt: string }> = [];
  private qaAttempt = 0;

  constructor(private readonly failQaCount: number) {}

  kill(): boolean {
    return true;
  }

  async run(ctx: RunContext): Promise<RunResult> {
    this.calls.push({ role: ctx.role, prompt: ctx.prompt });
    const hubDir = path.join(ctx.worktreePath, '.hub');
    fs.mkdirSync(hubDir, { recursive: true });

    ctx.emit({ type: 'start', message: `Mock ${ctx.role} started` });

    if (ctx.role === 'planner') {
      const spec = `# Spec: ${ctx.task.title}

## Overview
Add feature cleanly.

## Target Files
\`\`\`json
["src/feature.ts", "tests/feature.test.ts"]
\`\`\`

## Test Plan
1. Feature returns expected result.
`;
      fs.writeFileSync(path.join(hubDir, 'spec.md'), spec, 'utf-8');
    } else if (ctx.role === 'dev') {
      fs.mkdirSync(path.join(ctx.worktreePath, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(ctx.worktreePath, 'src', 'feature.ts'),
        `export const version = ${this.qaAttempt + 1};\n`,
        'utf-8',
      );
    } else if (ctx.role === 'qa') {
      this.qaAttempt += 1;
      const passed = this.qaAttempt > this.failQaCount;
      const report = {
        status: passed ? 'pass' : 'fail',
        summary: passed ? 'All tests passed' : `Attempt ${this.qaAttempt} failed assertion`,
        command: ctx.project.test_command,
        cases: [
          {
            name: 'Feature returns expected result',
            status: passed ? 'pass' : 'fail',
            details: passed ? 'OK' : 'Expected 2, got 1',
          },
        ],
        failures: passed ? [] : ['AssertionError: Expected 2, got 1'],
      };
      fs.writeFileSync(path.join(hubDir, 'qa-report.json'), JSON.stringify(report, null, 2), 'utf-8');
    } else if (ctx.role === 'reviewer') {
      fs.writeFileSync(
        path.join(hubDir, 'review.md'),
        '# Code Review\n\nVERDICT: APPROVE\n\n## Summary\nClean implementation.\n',
        'utf-8',
      );
    }

    ctx.emit({ type: 'complete', message: `Mock ${ctx.role} done` });
    return { status: 'completed', turnsUsed: 2, exitCode: 0 };
  }
}

describe('Phase 2: Orchestrator State Machine, QA Retry Loop & Git Wrapper', () => {
  it('builds correct gh and glab PR/MR commands and extracts URLs', () => {
    const gh = buildCreatePrCommand('github', {
      title: 'Add health endpoint',
      body: 'Details',
      baseBranch: 'main',
      headBranch: 'agent/task-123',
      draft: true,
    });
    assert.equal(gh.command, 'gh');
    assert.ok(gh.args.includes('pr'));
    assert.ok(gh.args.includes('--draft'));

    const glab = buildCreatePrCommand('gitlab', {
      title: 'Add health endpoint',
      body: 'Details',
      baseBranch: 'main',
      headBranch: 'agent/task-123',
    });
    assert.equal(glab.command, 'glab');
    assert.ok(glab.args.includes('mr'));
    assert.ok(glab.args.includes('--source-branch'));

    assert.equal(
      extractPrUrl('Creating PR...\nhttps://github.com/org/repo/pull/42\nDone'),
      'https://github.com/org/repo/pull/42',
    );
  });

  it('runs full pipeline: Planner -> Spec Gate -> Dev -> QA (1 retry) -> Reviewer -> PR Gate -> Done', async () => {
    const repoPath = createTempGitRepo();
    const db = new HubDatabase(':memory:');
    const config = loadConfig();
    config.providers.default_routing = {
      planner: 'claude-cli',
      dev: 'claude-cli',
      qa: 'claude-cli',
      reviewer: 'claude-cli',
    };
    const wm = new WorktreeManager(db, config);
    const registry = new RunnerRegistry(config);
    const mockRunner = new MockClaudeRunner(1); // fail QA once, pass on retry
    registry.register(mockRunner);

    const gitProvider = new GitProvider({
      execFileFn: async (file, args) => {
        if (file === 'gh') {
          return { stdout: 'https://github.com/demo/repo/pull/99\n', stderr: '' };
        }
        return { stdout: `mocked ${file} ${args.join(' ')}`, stderr: '' };
      },
    });

    const orchestrator = new Orchestrator(db, config, wm, registry, gitProvider);

    try {
      const project = db.createProject({
        name: 'Orchestrator Repo',
        repo_path: repoPath,
        git_provider: 'github',
      });
      const task = db.createTask({
        project_id: project.id,
        title: 'Build feature X',
        description: 'Implement feature X with tests',
      });

      // 1. Start task -> Planner runs -> pauses at awaiting_spec
      const afterPlan = await orchestrator.startTask(task.id);
      assert.equal(afterPlan.status, 'awaiting_spec');
      assert.deepEqual(afterPlan.target_files, ['src/feature.ts', 'tests/feature.test.ts']);

      const specApprovals = db.listApprovals({ task_id: task.id, status: 'pending' });
      assert.equal(specApprovals.length, 1);
      assert.equal(specApprovals[0]?.gate_type, 'spec_approval');

      // 2. Approve spec -> Dev -> QA(fail) -> Dev(retry 1) -> QA(pass) -> Reviewer -> awaiting_pr
      const afterApprove = await orchestrator.decideApproval(specApprovals[0]!.id, 'approved');
      assert.equal(afterApprove.task.status, 'awaiting_pr');
      assert.equal(afterApprove.task.qa_retries, 1);

      const rolesExecuted = mockRunner.calls.map((c) => c.role);
      assert.deepEqual(rolesExecuted, ['planner', 'dev', 'qa', 'dev', 'qa', 'reviewer']);

      // Verify retry Dev prompt included qa-report.json
      const secondDevPrompt = mockRunner.calls[3]!.prompt;
      assert.match(secondDevPrompt, /QA Failure Report/);

      // 3. Approve PR Gate -> creates PR -> done
      const prApprovals = db.listApprovals({ task_id: task.id, status: 'pending' });
      assert.equal(prApprovals.length, 1);
      assert.equal(prApprovals[0]?.gate_type, 'pr_creation');

      const afterPr = await orchestrator.decideApproval(prApprovals[0]!.id, 'approved');
      assert.equal(afterPr.task.status, 'done');
      assert.equal(afterPr.task.pr_url, 'https://github.com/demo/repo/pull/99');

      await wm.removeWorktree(project, afterPr.task, { deleteBranch: true });
    } finally {
      db.close();
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it('halts and marks task failed when QA exceeds max_qa_retries (2)', async () => {
    const repoPath = createTempGitRepo();
    const db = new HubDatabase(':memory:');
    const config = loadConfig();
    config.providers.default_routing = {
      planner: 'claude-cli',
      dev: 'claude-cli',
      qa: 'claude-cli',
      reviewer: 'claude-cli',
    };
    const wm = new WorktreeManager(db, config);
    const registry = new RunnerRegistry(config);
    const mockRunner = new MockClaudeRunner(99); // always fail QA
    registry.register(mockRunner);
    const gitProvider = new GitProvider();
    const orchestrator = new Orchestrator(db, config, wm, registry, gitProvider);

    try {
      const project = db.createProject({ name: 'Retry Cap Repo', repo_path: repoPath });
      const task = db.createTask({
        project_id: project.id,
        title: 'Flaky feature',
        description: 'Should stop after 2 retries',
      });

      await orchestrator.startTask(task.id);
      const specApr = db.listApprovals({ task_id: task.id, status: 'pending' })[0]!;
      const res = await orchestrator.decideApproval(specApr.id, 'approved');

      assert.equal(res.task.status, 'failed');
      assert.equal(res.task.qa_retries, 2);
      assert.match(res.task.error_message ?? '', /max retries \(2\)/);

      // planner + (dev + qa) * 3 attempts total = 7 calls, no reviewer
      assert.deepEqual(
        mockRunner.calls.map((c) => c.role),
        ['planner', 'dev', 'qa', 'dev', 'qa', 'dev', 'qa'],
      );

      await wm.removeWorktree(project, res.task, { deleteBranch: true });
    } finally {
      db.close();
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });

  it('pauses on Antigravity semi-auto Dev step and resumes to QA on Mark Anti Done', async () => {
    const repoPath = createTempGitRepo();
    const db = new HubDatabase(':memory:');
    const config = loadConfig();
    config.providers.default_routing = {
      planner: 'claude-cli',
      dev: 'claude-cli',
      qa: 'claude-cli',
      reviewer: 'claude-cli',
    };
    const wm = new WorktreeManager(db, config);
    const registry = new RunnerRegistry(config);
    const mockClaude = new MockClaudeRunner(0);
    registry.register(mockClaude);
    const gitProvider = new GitProvider();
    const orchestrator = new Orchestrator(db, config, wm, registry, gitProvider);

    try {
      const project = db.createProject({
        name: 'Hybrid Routing Repo',
        repo_path: repoPath,
        provider_routing: { dev: 'antigravity' },
      });
      config.providers.providers.antigravity.mode = 'semi-auto';
      const task = db.createTask({
        project_id: project.id,
        title: 'Hybrid task',
        description: 'Dev via Antigravity, others via Claude',
      });

      await orchestrator.startTask(task.id);
      const specApr = db.listApprovals({ task_id: task.id, status: 'pending' })[0]!;

      // Approve spec -> Dev uses Antigravity semi-auto -> pauses at awaiting_manual
      const afterSpec = await orchestrator.decideApproval(specApr.id, 'approved');
      assert.equal(afterSpec.task.status, 'awaiting_manual');
      assert.equal(afterSpec.task.current_role, 'dev');

      const manualApr = db.listApprovals({ task_id: task.id, status: 'pending' })[0]!;
      assert.equal(manualApr.gate_type, 'manual_step');

      // Click "Mark Anti Done" -> resumes QA -> Reviewer -> awaiting_pr
      const afterManual = await orchestrator.decideApproval(manualApr.id, 'approved');
      assert.equal(afterManual.task.status, 'awaiting_pr');
      assert.deepEqual(
        mockClaude.calls.map((c) => c.role),
        ['planner', 'qa', 'reviewer'],
      );

      await wm.removeWorktree(project, afterManual.task, { deleteBranch: true });
    } finally {
      db.close();
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });
});
