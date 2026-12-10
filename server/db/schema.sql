PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  git_provider TEXT NOT NULL DEFAULT 'github' CHECK (git_provider IN ('github', 'gitlab')),
  test_command TEXT NOT NULL DEFAULT 'npm test',
  provider_routing_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN (
      'pending',
      'planning',
      'awaiting_spec',
      'developing',
      'qa',
      'reviewing',
      'awaiting_pr',
      'awaiting_manual',
      'done',
      'failed',
      'killed',
      'parked'
    )
  ),
  current_role TEXT CHECK (current_role IN ('planner', 'dev', 'qa', 'reviewer') OR current_role IS NULL),
  worktree_path TEXT,
  branch_name TEXT,
  port_slot INTEGER,
  fe_port INTEGER,
  be_port INTEGER,
  target_files_json TEXT NOT NULL DEFAULT '[]',
  provider_overrides_json TEXT NOT NULL DEFAULT '{}',
  qa_retries INTEGER NOT NULL DEFAULT 0,
  pr_url TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('planner', 'dev', 'qa', 'reviewer')),
  provider TEXT NOT NULL CHECK (provider IN ('claude-cli', 'antigravity')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (
    status IN ('running', 'awaiting_manual', 'completed', 'failed', 'killed')
  ),
  turns_used INTEGER NOT NULL DEFAULT 0,
  max_turns INTEGER NOT NULL DEFAULT 20,
  pid INTEGER,
  exit_code INTEGER,
  log_path TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  gate_type TEXT NOT NULL CHECK (gate_type IN ('spec_approval', 'pr_creation', 'manual_step')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected', 'changes_requested')
  ),
  artifact_path TEXT,
  feedback TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS token_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  role TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_port_slot ON tasks(port_slot);
CREATE INDEX IF NOT EXISTS idx_runs_task_id ON runs(task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_task_id ON approvals(task_id);
CREATE INDEX IF NOT EXISTS idx_token_ledger_recorded_at ON token_ledger(recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_token_ledger_task_id ON token_ledger(task_id);
CREATE INDEX IF NOT EXISTS idx_token_ledger_run_id ON token_ledger(run_id);
