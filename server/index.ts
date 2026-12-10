import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import { loadConfig, type HubConfig } from './config.js';
import { HubDatabase, type ApprovalStatus, type GitProviderType, type ProviderRoutingMap } from './db/db.js';
import { GitProvider } from './git-provider.js';
import { Orchestrator } from './orchestrator.js';
import { RunnerRegistry } from './runners/registry.js';
import { WorktreeManager } from './worktree-manager.js';

export interface HubAppBundle {
  app: Express;
  db: HubDatabase;
  config: HubConfig;
  worktrees: WorktreeManager;
  registry: RunnerRegistry;
  gitProvider: GitProvider;
  orchestrator: Orchestrator;
}

export interface CreateAppOptions {
  dbPath?: string;
  config?: HubConfig;
  gitProvider?: GitProvider;
  registry?: RunnerRegistry;
}

function getStringParam(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

export function createHubApp(options: CreateAppOptions = {}): HubAppBundle {
  const config = options.config ?? loadConfig();
  const dbPath = options.dbPath ?? path.join(config.rootDir, 'data', 'agent-hub.sqlite');
  const db = new HubDatabase(dbPath);
  const worktrees = new WorktreeManager(db, config);
  const registry = options.registry ?? new RunnerRegistry(config);
  const gitProvider = options.gitProvider ?? new GitProvider();
  const orchestrator = new Orchestrator(db, config, worktrees, registry, gitProvider);

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // ── Health & Config ───────────────────────────────────────────────────────

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      limits: config.limits,
      default_routing: config.providers.default_routing,
    });
  });

  // ── Projects ──────────────────────────────────────────────────────────────

  app.get('/api/projects', (_req: Request, res: Response) => {
    res.json({ projects: db.listProjects() });
  });

  app.post('/api/projects', (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const name = getStringParam(body.name);
      const repoPath = getStringParam(body.repo_path);
      if (!name || !repoPath) {
        res.status(400).json({ error: 'Both "name" and "repo_path" are required.' });
        return;
      }
      const resolvedRepo = path.resolve(repoPath);
      if (!fs.existsSync(resolvedRepo)) {
        res.status(400).json({ error: `Repository path does not exist: ${resolvedRepo}` });
        return;
      }

      const gitProviderType: GitProviderType =
        body.git_provider === 'gitlab' ? 'gitlab' : 'github';
      const project = db.createProject({
        name,
        repo_path: resolvedRepo,
        default_branch: getStringParam(body.default_branch) ?? 'main',
        git_provider: gitProviderType,
        test_command: getStringParam(body.test_command) ?? 'npm test',
        provider_routing: (body.provider_routing as ProviderRoutingMap | undefined) ?? {},
      });
      res.status(201).json({ project });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.patch('/api/projects/:id', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const body = req.body as Record<string, unknown>;
    const updated = db.updateProject(id, {
      name: getStringParam(body.name),
      default_branch: getStringParam(body.default_branch),
      git_provider:
        body.git_provider === 'github' || body.git_provider === 'gitlab'
          ? body.git_provider
          : undefined,
      test_command: getStringParam(body.test_command),
      provider_routing: body.provider_routing as ProviderRoutingMap | undefined,
    });
    if (!updated) {
      res.status(404).json({ error: `Project ${id} not found` });
      return;
    }
    res.json({ project: updated });
  });

  // ── Tasks & File Overlaps ─────────────────────────────────────────────────

  app.get('/api/tasks/overlaps', (req: Request, res: Response) => {
    const projectId = getStringParam(req.query.project_id);
    const overlaps = worktrees.detectFileOverlaps(projectId);
    res.json({ overlaps });
  });

  app.get('/api/tasks', (req: Request, res: Response) => {
    const projectId = getStringParam(req.query.project_id);
    const tasks = db.listTasks({ project_id: projectId });
    const projectsById = new Map(db.listProjects().map((p) => [p.id, p]));
    const overlaps = worktrees.detectFileOverlaps(projectId);
    const overlappingTaskIds = new Set<string>();
    for (const ov of overlaps) {
      for (const t of ov.tasks) overlappingTaskIds.add(t.id);
    }

    const enriched = tasks.map((task) => {
      const project = projectsById.get(task.project_id);
      const runs = db.listRuns(task.id);
      const pendingApprovals = db.listApprovals({ task_id: task.id, status: 'pending' });
      const effectiveRouting = project
        ? {
            planner: registry.resolveProviderName(project, task, 'planner'),
            dev: registry.resolveProviderName(project, task, 'dev'),
            qa: registry.resolveProviderName(project, task, 'qa'),
            reviewer: registry.resolveProviderName(project, task, 'reviewer'),
          }
        : config.providers.default_routing;

      return {
        ...task,
        project_name: project?.name ?? 'Unknown',
        git_provider: project?.git_provider ?? 'github',
        has_overlap: overlappingTaskIds.has(task.id),
        effective_routing: effectiveRouting,
        latest_run: runs[0] ?? null,
        pending_approval: pendingApprovals[0] ?? null,
      };
    });

    res.json({ tasks: enriched, overlaps });
  });

  app.post('/api/tasks', (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown>;
      const projectId = getStringParam(body.project_id);
      const title = getStringParam(body.title);
      const description = getStringParam(body.description) ?? '';

      if (!projectId || !title) {
        res.status(400).json({ error: 'Both "project_id" and "title" are required.' });
        return;
      }
      if (!db.getProject(projectId)) {
        res.status(404).json({ error: `Project ${projectId} not found.` });
        return;
      }

      const task = db.createTask({
        project_id: projectId,
        title,
        description,
        provider_overrides: (body.provider_overrides as ProviderRoutingMap | undefined) ?? {},
        target_files: Array.isArray(body.target_files)
          ? (body.target_files as string[])
          : [],
      });

      if (body.auto_start === true) {
        void orchestrator.startTask(task.id).catch((err) => {
          db.updateTask(task.id, {
            status: 'failed',
            error_message: err instanceof Error ? err.message : String(err),
          });
        });
      }

      res.status(201).json({ task });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/tasks/:id', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const task = db.getTask(id);
    if (!task) {
      res.status(404).json({ error: `Task ${id} not found` });
      return;
    }
    const project = db.getProject(task.project_id);
    const runs = db.listRuns(task.id);
    const approvals = db.listApprovals({ task_id: task.id });
    const artifacts = orchestrator.readTaskArtifacts(task);
    res.json({ task, project, runs, approvals, artifacts });
  });

  app.post('/api/tasks/:id/start', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const task = db.getTask(id);
    if (!task) {
      res.status(404).json({ error: `Task ${id} not found` });
      return;
    }
    void orchestrator.startTask(task.id).catch((err) => {
      db.updateTask(task.id, {
        status: 'failed',
        error_message: err instanceof Error ? err.message : String(err),
      });
    });
    res.status(202).json({ ok: true, task_id: task.id, message: 'Pipeline started' });
  });

  app.post('/api/tasks/:id/kill', (req: Request, res: Response) => {
    const id = String(req.params.id);
    try {
      const task = orchestrator.killTask(id);
      res.json({ task });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/park', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const task = db.getTask(id);
    if (!task) {
      res.status(404).json({ error: `Task ${id} not found` });
      return;
    }
    const project = db.getProject(task.project_id);
    if (!project) {
      res.status(404).json({ error: `Project ${task.project_id} not found` });
      return;
    }
    try {
      const result = await worktrees.parkWorktree(project, task);
      res.json({ ok: true, ...result, task: db.getTask(id) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/create-pr', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = await orchestrator.createPrForTask(id, {
        draft: body.draft === true,
        skipPush: body.skip_push === true,
      });
      res.json({ ok: true, pr_url: result.prUrl, task: result.task });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/commit-local', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = await orchestrator.commitTaskLocally(id, {
        message: getStringParam(body.message),
        mergeToBase: body.merge_to_base === true,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Approvals (Spec Inbox & Human Gates) ──────────────────────────────────

  app.get('/api/approvals', (req: Request, res: Response) => {
    const statusParam = getStringParam(req.query.status) as ApprovalStatus | undefined;
    const approvals = db.listApprovals(statusParam ? { status: statusParam } : undefined);
    const tasksById = new Map(db.listTasks().map((t) => [t.id, t]));
    const projectsById = new Map(db.listProjects().map((p) => [p.id, p]));

    const enriched = approvals.map((apr) => {
      const task = tasksById.get(apr.task_id);
      const project = task ? projectsById.get(task.project_id) : undefined;
      let artifactContent: string | null = null;
      if (task?.worktree_path && apr.artifact_path) {
        const fullPath = path.join(task.worktree_path, apr.artifact_path);
        if (fs.existsSync(fullPath)) {
          artifactContent = fs.readFileSync(fullPath, 'utf-8');
        }
      }
      return {
        ...apr,
        task_title: task?.title ?? 'Unknown Task',
        task_status: task?.status ?? 'pending',
        current_role: task?.current_role ?? null,
        branch_name: task?.branch_name ?? null,
        fe_port: task?.fe_port ?? null,
        be_port: task?.be_port ?? null,
        target_files: task?.target_files ?? [],
        project_name: project?.name ?? 'Unknown Project',
        artifact_content: artifactContent,
      };
    });

    res.json({ approvals: enriched });
  });

  app.post('/api/approvals/:id/decide', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const decision = body.decision;
    if (decision !== 'approved' && decision !== 'rejected' && decision !== 'changes_requested') {
      res.status(400).json({
        error: 'Invalid "decision". Must be "approved", "rejected", or "changes_requested".',
      });
      return;
    }

    const feedback = typeof body.feedback === 'string' ? body.feedback : undefined;
    try {
      const result = await orchestrator.decideApproval(id, decision, feedback);
      res.json({ ok: true, approval: result.approval, task: result.task });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Runs & Live SSE Log Stream ────────────────────────────────────────────

  app.get('/api/runs', (req: Request, res: Response) => {
    const taskId = getStringParam(req.query.task_id);
    res.json({ runs: db.listRuns(taskId) });
  });

  app.get('/api/runs/:id/stream', (req: Request, res: Response) => {
    const runId = String(req.params.id);
    const run = db.getRun(runId);
    if (!run) {
      res.status(404).json({ error: `Run ${runId} not found` });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const sendEvent = (eventName: string, payload: unknown) => {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    sendEvent('init', { run });

    const history = orchestrator.getRunEvents(runId);
    for (const evt of history) {
      sendEvent('log', evt);
    }

    const unsubscribe = orchestrator.subscribeRun(runId, (evt) => {
      sendEvent('log', evt);
    });

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);
    keepAlive.unref();

    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
      res.end();
    });
  });

  // ── Token Usage Summary ───────────────────────────────────────────────────

  app.get('/api/usage/summary', (req: Request, res: Response) => {
    const provider = getStringParam(req.query.provider);
    const summary = db.getUsageSummary(provider ? { provider } : undefined);
    res.json({
      ...summary,
      budgets: config.limits.token_budgets,
    });
  });

  // ── Static Web Dashboard ──────────────────────────────────────────────────

  const webDir = path.join(config.rootDir, 'web');
  if (fs.existsSync(webDir)) {
    app.use(express.static(webDir));
    app.get('/', (_req: Request, res: Response) => {
      res.sendFile(path.join(webDir, 'index.html'));
    });
  }

  return { app, db, config, worktrees, registry, gitProvider, orchestrator };
}

export function startServer(port = Number(process.env.PORT ?? 4390)): {
  server: http.Server;
  bundle: HubAppBundle;
} {
  const bundle = createHubApp();
  const server = bundle.app.listen(port, '127.0.0.1', () => {
    console.log(`Personal Agent Hub listening on http://localhost:${port}`);
  });
  return { server, bundle };
}

// Run directly when executed as entrypoint
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  startServer();
}
