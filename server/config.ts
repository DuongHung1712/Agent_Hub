import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type AgentRole = 'planner' | 'dev' | 'qa' | 'reviewer';
export type ProviderName = 'claude-cli' | 'antigravity';

export interface LimitsConfig {
  max_turns: Record<AgentRole, number>;
  max_qa_retries: number;
  run_timeout_ms: number;
  port_pool: {
    fe_base: number;
    be_base: number;
    max_slots: number;
  };
  token_budgets: {
    weekly_usd_warning: number;
    task_usd_warning: number;
  };
}

export interface GatesConfig {
  blocked_commands: string[];
  blocked_regex: string[];
  require_human_approval: string[];
}

export interface ClaudeProviderConfig {
  command: string;
  args: string[];
  permission_mode: string;
  allowed_tools?: string[];
  model: string;
}

export interface AntigravityProviderConfig {
  mode: 'semi-auto' | 'cli';
  command: string;
  args: string[];
  brief_filename: string;
}

export interface ProvidersConfig {
  default_routing: Record<AgentRole, ProviderName>;
  providers: {
    'claude-cli': ClaudeProviderConfig;
    antigravity: AntigravityProviderConfig;
  };
}

export interface HubConfig {
  rootDir: string;
  limits: LimitsConfig;
  gates: GatesConfig;
  providers: ProvidersConfig;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

function readJsonFile<T>(filePath: string): T {
  const raw = fs.readFileSync(filePath, 'utf-8');
  return JSON.parse(raw) as T;
}

export function loadConfig(rootDir: string = DEFAULT_ROOT_DIR): HubConfig {
  const configDir = path.join(rootDir, 'config');
  const limits = readJsonFile<LimitsConfig>(path.join(configDir, 'limits.json'));
  const gates = readJsonFile<GatesConfig>(path.join(configDir, 'gates.json'));

  const providersLocalPath = path.join(configDir, 'providers.json');
  const providersExamplePath = path.join(configDir, 'providers.example.json');
  const providersPath = fs.existsSync(providersLocalPath)
    ? providersLocalPath
    : providersExamplePath;
  const providers = readJsonFile<ProvidersConfig>(providersPath);

  return {
    rootDir,
    limits,
    gates,
    providers,
  };
}

export interface GateCheckResult {
  allowed: boolean;
  reason?: string;
}

export function checkCommandAgainstGates(command: string, gates: GatesConfig): GateCheckResult {
  const normalized = command.trim();
  if (!normalized) {
    return { allowed: true };
  }

  const lower = normalized.toLowerCase();
  for (const blocked of gates.blocked_commands) {
    if (lower.includes(blocked.toLowerCase())) {
      return {
        allowed: false,
        reason: `Blocked by gate rule (literal match): "${blocked}"`,
      };
    }
  }

  for (const pattern of gates.blocked_regex) {
    const regex = new RegExp(pattern, 'i');
    if (regex.test(normalized)) {
      return {
        allowed: false,
        reason: `Blocked by gate rule (regex match): /${pattern}/i`,
      };
    }
  }

  return { allowed: true };
}
