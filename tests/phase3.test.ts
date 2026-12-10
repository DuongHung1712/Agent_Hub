import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../server/config.js';
import { GitProvider } from '../server/git-provider.js';
import { createHubApp } from '../server/index.js';
import { RunnerRegistry } from '../server/runners/registry.js';
import type { AgentRunner, RunContext, RunResult } from '../server/runners/types.js';

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-p3-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@agent-hub.local'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Agent Hub Test'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
  return dir;
}

class StubClaudeRunner implements AgentRunner {
  public readonly name = 'claude-cli' as const;
  kill(): boolean { return true; }

  async run(ctx: RunContext): Promise<RunResult> {
    const hubDir = path.join(ctx.worktreePath, '.hub');
    fs.mkdirSync(hubDir, { recursive: true });
    ctx.emit({ type: 'log', message: `Stub ${ctx.role} running` });

    if (ctx.role === 'planner') {
      fs.writeFileSync(
        path.join(hubDir, 'spec.md'),
        '# Spec\n\n## Target Files\n```json\n["src/app.ts"]\n```\n\n## Test Plan\n- Passes\n',
        'utf-8',
      );
    } else if (ctx.role === 'qa') {
      fs.writeFileSync(
        path.join(hubDir, 'qa-report.json'),
        JSON.stringify({ status: 'pass', summary: 'All green', cases: [], failures: [] }),
        'utf-8',
      );
    } else if (ctx.role === 'reviewer') {
      fs.writeFileSync(path.join(hubDir, 'review.md'), '# Review\n\nVERDICT: APPROVE\n', 'utf-8');
    }

    ctx.db.recordTokenUsage({
      run_id: ctx.runId,
      task_id: ctx.task.id,
      project_id: ctx.project.id,
      provider: 'claude-cli',
      role: ctx.role,
      model: 'claude-sonnet-4',
      input_tokens: 500,
      output_tokens: 200,
      cache_read_tokens: 100,
      cache_write_tokens: 50,
      cost_usd: 0.005,
    });
    ctx.emit({ type: 'complete', message: `Stub ${ctx.role} done` });
    return { status: 'completed', turnsUsed: 1, exitCode: 0 };
  }
}

describe('Phase 3: HTTP REST API, SSE Stream & Static Web Dashboard', () => {
  it('serves dashboard assets, REST endpoints, overlap detection, approvals, SSE, and token summary', async () => {
    const repoPath = createTempGitRepo();
    const config = loadConfig();
    config.providers.default_routing = {
      planner: 'claude-cli',
      dev: 'claude-cli',
      qa: 'claude-cli',
      reviewer: 'claude-cli',
    };
    const registry = new RunnerRegistry(config);
    registry.register(new StubClaudeRunner());
    const gitProvider = new GitProvider({
      execFileFn: async (file) => {
        if (file === 'gh') return { stdout: 'https://github.com/org/repo/pull/7\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });

    const bundle = createHubApp({ dbPath: ':memory:', config, registry, gitProvider });
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = bundle.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Static dashboard HTML + CSS + JS
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /Personal Agent Hub/);

      const cssRes = await fetch(`${base}/styles.css`);
      assert.equal(cssRes.status, 200);

      // 2. Create project
      const projRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Web Test Repo',
          repo_path: repoPath,
          git_provider: 'github',
        }),
      });
      assert.equal(projRes.status, 201);
      const { project } = (await projRes.json()) as { project: { id: string } };

      // 3. Create 2 tasks sharing target_files -> check /api/tasks/overlaps
      const t1Res = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: project.id,
          title: 'Task Alpha',
          description: 'Alpha work',
          target_files: ['src/app.ts'],
        }),
      });
      assert.equal(t1Res.status, 201);
      const { task: t1 } = (await t1Res.json()) as { task: { id: string } };

      const t2Res = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: project.id,
          title: 'Task Beta',
          description: 'Beta work',
          target_files: ['src/app.ts'],
        }),
      });
      assert.equal(t2Res.status, 201);

      const overlapRes = await fetch(`${base}/api/tasks/overlaps`);
      const { overlaps } = (await overlapRes.json()) as { overlaps: Array<{ file: string }> };
      assert.equal(overlaps.length, 1);
      assert.equal(overlaps[0]?.file, 'src/app.ts');

      // 4. Run pipeline via orchestrator & verify approvals + SSE + usage summary + create-pr
      await bundle.orchestrator.startTask(t1.id);

      const aprListRes = await fetch(`${base}/api/approvals?status=pending`);
      const { approvals } = (await aprListRes.json()) as {
        approvals: Array<{ id: string; gate_type: string; artifact_content: string }>;
      };
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0]?.gate_type, 'spec_approval');
      assert.match(approvals[0]?.artifact_content ?? '', /Target Files/);

      // Check SSE stream replays run history
      const runsRes = await fetch(`${base}/api/runs?task_id=${t1.id}`);
      const { runs } = (await runsRes.json()) as { runs: Array<{ id: string }> };
      assert.ok(runs.length >= 1);

      const ac = new AbortController();
      const sseRes = await fetch(`${base}/api/runs/${runs[0]!.id}/stream`, { signal: ac.signal });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
      const reader = sseRes.body!.getReader();
      const chunk = await reader.read();
      const sseText = new TextDecoder().decode(chunk.value);
      assert.match(sseText, /event: init/);
      ac.abort();

      // Approve spec -> Dev -> QA -> Reviewer -> awaiting_pr
      const decideRes = await fetch(`${base}/api/approvals/${approvals[0]!.id}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      assert.equal(decideRes.status, 200);

      // Create PR endpoint
      const prRes = await fetch(`${base}/api/tasks/${t1.id}/create-pr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skip_push: true }),
      });
      assert.equal(prRes.status, 200);
      const prData = (await prRes.json()) as { pr_url: string; task: { status: string } };
      assert.equal(prData.pr_url, 'https://github.com/org/repo/pull/7');
      assert.equal(prData.task.status, 'done');

      // Token usage summary
      const usageRes = await fetch(`${base}/api/usage/summary?provider=claude-cli`);
      const usage = (await usageRes.json()) as {
        weekly: { total_tokens: number; cost_usd: number };
        by_task: unknown[];
        by_session: unknown[];
      };
      assert.ok(usage.weekly.total_tokens >= 3400); // 4 roles * 850 tokens
      assert.equal(usage.by_task.length, 1);
      assert.equal(usage.by_session.length, 4);

      await bundle.worktrees.removeWorktree(
        bundle.db.getProject(project.id)!,
        bundle.db.getTask(t1.id)!,
        { deleteBranch: true },
      );
    } finally {
      server.close();
      bundle.db.close();
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });
});
