import type { AgentRole, HubConfig, ProviderName } from '../config.js';
import type { ProjectRecord, TaskRecord } from '../db/db.js';
import { AntigravityRunner } from './antigravity-runner.js';
import { ClaudeCliRunner } from './claude-runner.js';
import type { AgentRunner } from './types.js';

export class RunnerRegistry {
  private readonly runners = new Map<ProviderName, AgentRunner>();

  constructor(private readonly config: HubConfig) {
    this.register(new ClaudeCliRunner());
    this.register(new AntigravityRunner());
  }

  register(runner: AgentRunner): void {
    this.runners.set(runner.name, runner);
  }

  resolveProviderName(
    project: ProjectRecord,
    task: TaskRecord,
    role: AgentRole,
  ): ProviderName {
    return (
      task.provider_overrides[role] ??
      project.provider_routing[role] ??
      this.config.providers.default_routing[role]
    );
  }

  getRunner(name: ProviderName): AgentRunner {
    const runner = this.runners.get(name);
    if (!runner) {
      throw new Error(`No runner registered for provider "${name}"`);
    }
    return runner;
  }

  killRun(provider: ProviderName, runId: string): boolean {
    const runner = this.runners.get(provider);
    return runner ? runner.kill(runId) : false;
  }
}
