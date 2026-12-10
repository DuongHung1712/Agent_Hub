import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { HubConfig } from './config.js';
import type { HubDatabase, ProjectRecord, TaskRecord, TaskStatus } from './db/db.js';

const execFileAsync = promisify(execFile);

export interface AllocatedWorktree {
  worktreePath: string;
  branchName: string;
  portSlot: number;
  fePort: number;
  bePort: number;
  envFilePath: string;
}

export interface FileOverlapEntry {
  file: string;
  project_id: string;
  tasks: Array<{
    id: string;
    title: string;
    status: TaskStatus;
    branch_name: string | null;
    port_slot: number | null;
  }>;
}

async function runGit(repoPath: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd: repoPath,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

export function normalizeRepoFilePath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

export function parseTargetFilesFromSpec(specMarkdown: string): string[] {
  const headingMatch = specMarkdown.match(/^##\s+Target Files\s*$([\s\S]*?)(?=^##\s+|\Z)/im);
  const section = headingMatch?.[1];
  if (!section) return [];

  // Prefer fenced JSON block if present
  const fencedMatch = section.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch?.[1] ?? section;

  const arrayMatch = candidate.match(/\[[\s\S]*?\]/);
  if (arrayMatch) {
    try {
      const parsed = JSON.parse(arrayMatch[0]) as unknown;
      if (Array.isArray(parsed)) {
        return Array.from(
          new Set(
            parsed
              .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
              .map(normalizeRepoFilePath),
          ),
        );
      }
    } catch {
      // Fall through to bullet parsing
    }
  }

  // Fallback: parse markdown bullet list items
  const files: string[] = [];
  for (const line of section.split(/\r?\n/)) {
    const bullet = line.match(/^\s*[-*]\s+`?([^`\s]+)`?/);
    if (bullet?.[1]) {
      files.push(normalizeRepoFilePath(bullet[1]));
    }
  }
  return Array.from(new Set(files));
}

export class WorktreeManager {
  constructor(
    private readonly db: HubDatabase,
    private readonly config: HubConfig,
  ) {}

  allocatePortSlot(): { portSlot: number; fePort: number; bePort: number } {
    const { fe_base, be_base, max_slots } = this.config.limits.port_pool;
    const used = new Set(this.db.getUsedPortSlots());

    for (let slot = 1; slot <= max_slots; slot++) {
      if (!used.has(slot)) {
        return {
          portSlot: slot,
          fePort: fe_base + slot,
          bePort: be_base + slot,
        };
      }
    }
    throw new Error(`Port pool exhausted: all ${max_slots} slots are currently allocated.`);
  }

  writeEnvLocal(
    worktreePath: string,
    vars: { fePort: number; bePort: number; taskId: string; portSlot: number },
  ): string {
    const envPath = path.join(worktreePath, '.env.local');
    const managedKeys = new Map<string, string>([
      ['FE_PORT', String(vars.fePort)],
      ['BE_PORT', String(vars.bePort)],
      ['PORT', String(vars.bePort)],
      ['VITE_PORT', String(vars.fePort)],
      ['AGENT_HUB_TASK_ID', vars.taskId],
      ['AGENT_HUB_PORT_SLOT', String(vars.portSlot)],
    ]);

    const existingLines = fs.existsSync(envPath)
      ? fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)
      : [];

    const preserved: string[] = [];
    for (const line of existingLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx).trim();
        if (managedKeys.has(key)) continue;
      }
      preserved.push(line);
    }

    const managedBlock = [
      '# Managed by Personal Agent Hub',
      ...Array.from(managedKeys.entries()).map(([k, v]) => `${k}=${v}`),
    ];

    const finalContent = [...preserved, ...managedBlock].join('\n') + '\n';
    fs.writeFileSync(envPath, finalContent, 'utf-8');
    return envPath;
  }

  async createWorktree(project: ProjectRecord, task: TaskRecord): Promise<AllocatedWorktree> {
    const worktreesRoot = path.join(project.repo_path, '.worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });

    const worktreePath = path.join(worktreesRoot, task.id);
    const branchName = `agent/${task.id}`;

    // Reuse existing slot if already assigned, otherwise allocate a fresh one
    const slotInfo =
      task.port_slot !== null && task.fe_port !== null && task.be_port !== null
        ? { portSlot: task.port_slot, fePort: task.fe_port, bePort: task.be_port }
        : this.allocatePortSlot();

    if (!fs.existsSync(worktreePath)) {
      const branchExists = await this.branchExists(project.repo_path, branchName);
      if (branchExists) {
        await runGit(project.repo_path, ['worktree', 'add', worktreePath, branchName]);
      } else {
        await runGit(project.repo_path, [
          'worktree',
          'add',
          '-b',
          branchName,
          worktreePath,
          project.default_branch,
        ]);
      }
    }

    fs.mkdirSync(path.join(worktreePath, '.hub'), { recursive: true });
    const envFilePath = this.writeEnvLocal(worktreePath, {
      fePort: slotInfo.fePort,
      bePort: slotInfo.bePort,
      taskId: task.id,
      portSlot: slotInfo.portSlot,
    });

    this.db.updateTask(task.id, {
      worktree_path: worktreePath,
      branch_name: branchName,
      port_slot: slotInfo.portSlot,
      fe_port: slotInfo.fePort,
      be_port: slotInfo.bePort,
    });

    return {
      worktreePath,
      branchName,
      portSlot: slotInfo.portSlot,
      fePort: slotInfo.fePort,
      bePort: slotInfo.bePort,
      envFilePath,
    };
  }

  async removeWorktree(
    project: ProjectRecord,
    task: TaskRecord,
    options: { deleteBranch?: boolean } = {},
  ): Promise<void> {
    if (task.worktree_path && fs.existsSync(task.worktree_path)) {
      try {
        await runGit(project.repo_path, ['worktree', 'remove', '--force', task.worktree_path]);
      } catch {
        fs.rmSync(task.worktree_path, { recursive: true, force: true });
      }
    }
    try {
      await runGit(project.repo_path, ['worktree', 'prune']);
    } catch {
      // Non-fatal
    }

    if (options.deleteBranch && task.branch_name) {
      try {
        await runGit(project.repo_path, ['branch', '-D', task.branch_name]);
      } catch {
        // Non-fatal if branch already removed
      }
    }

    this.db.updateTask(task.id, {
      worktree_path: null,
      port_slot: null,
      fe_port: null,
      be_port: null,
    });
  }

  async parkWorktree(project: ProjectRecord, task: TaskRecord): Promise<{ committedWip: boolean }> {
    let committedWip = false;
    if (task.worktree_path && fs.existsSync(task.worktree_path)) {
      const status = await runGit(task.worktree_path, ['status', '--porcelain']);
      if (status.stdout.length > 0) {
        await runGit(task.worktree_path, ['add', '-A']);
        await runGit(task.worktree_path, [
          'commit',
          '-m',
          `chore(agent-hub): park WIP for ${task.id}`,
        ]);
        committedWip = true;
      }
    }

    await this.removeWorktree(project, task, { deleteBranch: false });
    this.db.updateTask(task.id, { status: 'parked', current_role: null });
    return { committedWip };
  }

  detectFileOverlaps(projectId?: string): FileOverlapEntry[] {
    const activeTasks = this.db.listTasks({ project_id: projectId, activeOnly: true });
    // Group by (project_id, normalized_file)
    const map = new Map<
      string,
      {
        file: string;
        project_id: string;
        tasks: FileOverlapEntry['tasks'];
      }
    >();

    for (const task of activeTasks) {
      for (const rawFile of task.target_files) {
        const file = normalizeRepoFilePath(rawFile);
        if (!file) continue;
        const key = `${task.project_id}::${file.toLowerCase()}`;
        let entry = map.get(key);
        if (!entry) {
          entry = { file, project_id: task.project_id, tasks: [] };
          map.set(key, entry);
        }
        entry.tasks.push({
          id: task.id,
          title: task.title,
          status: task.status,
          branch_name: task.branch_name,
          port_slot: task.port_slot,
        });
      }
    }

    const overlaps: FileOverlapEntry[] = [];
    for (const entry of map.values()) {
      if (entry.tasks.length > 1) {
        overlaps.push(entry);
      }
    }
    return overlaps.sort((a, b) => a.file.localeCompare(b.file));
  }

  private async branchExists(repoPath: string, branchName: string): Promise<boolean> {
    try {
      await runGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
      return true;
    } catch {
      return false;
    }
  }
}
