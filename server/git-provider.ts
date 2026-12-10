import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GitProviderType, ProjectRecord, TaskRecord } from './db/db.js';

const execFileAsync = promisify(execFile);

export interface CreatePrOptions {
  title: string;
  body: string;
  baseBranch: string;
  headBranch: string;
  draft?: boolean;
}

export interface PrCommandSpec {
  command: 'gh' | 'glab';
  args: string[];
}

export interface CreatePrResult {
  url: string;
  rawOutput: string;
  command: string;
}

export interface LocalCommitResult {
  committed: boolean;
  commitHash: string;
  message: string;
}

export function buildCreatePrCommand(
  provider: GitProviderType,
  opts: CreatePrOptions,
): PrCommandSpec {
  if (provider === 'gitlab') {
    const args = [
      'mr',
      'create',
      '--source-branch',
      opts.headBranch,
      '--target-branch',
      opts.baseBranch,
      '--title',
      opts.title,
      '--description',
      opts.body,
      '--yes',
    ];
    if (opts.draft) {
      args.push('--draft');
    }
    return { command: 'glab', args };
  }

  const args = [
    'pr',
    'create',
    '--base',
    opts.baseBranch,
    '--head',
    opts.headBranch,
    '--title',
    opts.title,
    '--body',
    opts.body,
  ];
  if (opts.draft) {
    args.push('--draft');
  }
  return { command: 'gh', args };
}

export function extractPrUrl(output: string): string {
  const match = output.match(/https?:\/\/[^\s"'<>]+/);
  return match ? match[0] : output.trim();
}

export interface GitProviderDeps {
  execFileFn?: (
    file: string,
    args: string[],
    options: { cwd: string; windowsHide: boolean; maxBuffer: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

export class GitProvider {
  private readonly execFileFn: NonNullable<GitProviderDeps['execFileFn']>;

  constructor(deps: GitProviderDeps = {}) {
    this.execFileFn =
      deps.execFileFn ??
      ((file, args, options) => execFileAsync(file, args, options));
  }

  async getDiff(worktreePath: string, baseBranch: string, maxChars = 24000): Promise<string> {
    try {
      const { stdout } = await this.execFileFn(
        'git',
        ['diff', baseBranch, '--', '.', ':!.hub', ':!.env.local'],
        {
          cwd: worktreePath,
          windowsHide: true,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      if (stdout.length <= maxChars) return stdout;
      return `${stdout.slice(0, maxChars)}\n\n... [diff truncated at ${maxChars} chars]`;
    } catch {
      return '';
    }
  }

  async commitLocal(worktreePath: string, message: string): Promise<LocalCommitResult> {
    const execOpts = {
      cwd: worktreePath,
      windowsHide: true,
      maxBuffer: 5 * 1024 * 1024,
    };

    await this.execFileFn('git', ['add', '--all', '--', '.', ':!.hub', ':!.env.local'], execOpts);
    const status = await this.execFileFn(
      'git',
      ['status', '--porcelain', '--', '.', ':!.hub', ':!.env.local'],
      execOpts,
    );

    let committed = false;
    if (status.stdout.trim().length > 0) {
      await this.execFileFn('git', ['commit', '-m', message], execOpts);
      committed = true;
    }

    const rev = await this.execFileFn('git', ['rev-parse', '--short', 'HEAD'], execOpts);
    return {
      committed,
      commitHash: rev.stdout.trim(),
      message,
    };
  }

  async mergeBranchIntoDefault(
    repoPath: string,
    defaultBranch: string,
    headBranch: string,
  ): Promise<void> {
    const execOpts = {
      cwd: repoPath,
      windowsHide: true,
      maxBuffer: 5 * 1024 * 1024,
    };
    await this.execFileFn('git', ['checkout', defaultBranch], execOpts);
    await this.execFileFn('git', ['merge', '--no-edit', headBranch], execOpts);
  }

  async pushBranch(worktreePath: string, branchName: string): Promise<void> {
    await this.execFileFn('git', ['push', '-u', 'origin', branchName], {
      cwd: worktreePath,
      windowsHide: true,
      maxBuffer: 5 * 1024 * 1024,
    });
  }

  async createPullRequest(
    project: ProjectRecord,
    task: TaskRecord,
    opts: { title?: string; body?: string; draft?: boolean; skipPush?: boolean } = {},
  ): Promise<CreatePrResult> {
    if (!task.worktree_path || !task.branch_name) {
      throw new Error(`Task ${task.id} has no active worktree or branch.`);
    }

    if (!opts.skipPush) {
      await this.pushBranch(task.worktree_path, task.branch_name);
    }

    const spec = buildCreatePrCommand(project.git_provider, {
      title: opts.title ?? task.title,
      body: opts.body ?? task.description,
      baseBranch: project.default_branch,
      headBranch: task.branch_name,
      draft: opts.draft,
    });

    const { stdout, stderr } = await this.execFileFn(spec.command, spec.args, {
      cwd: task.worktree_path,
      windowsHide: true,
      maxBuffer: 5 * 1024 * 1024,
    });

    const combined = `${stdout}\n${stderr}`.trim();
    return {
      url: extractPrUrl(combined),
      rawOutput: combined,
      command: `${spec.command} ${spec.args.join(' ')}`,
    };
  }
}
