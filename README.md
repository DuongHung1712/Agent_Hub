# Personal Agent Hub

Local Control Plane (`localhost:4390`) for orchestrating multiple AI coding agents in parallel across isolated Git Worktrees with hard human gates, file-overlap detection, and local SQLite token budgeting.

## Features

- **Isolated Multi-Worktree Execution:** Spawns `.worktrees/<task-id>` on `agent/<task-id>` with automatic Port Pool allocation (`FE_PORT = 5170 + slot`, `BE_PORT = 3000 + slot`) written to `.env.local`, plus **Park** (auto-commit WIP & release port slot).
- **File-Overlap Detector:** Parses `## Target Files` from `.hub/spec.md` and highlights conflicts across active tasks on the Board.
- **4-Role Pipeline with Hard Human Gates:**
  `Planner` → 🔒 **Spec Gate** → `Dev` → `QA` (auto-retry max 2 on failure) → `Reviewer` → 🔒 **PR / Local Commit Gate** (`Create PR/MR`, `Commit Local Only`, or `Commit & Merge Local`).
- **Flexible Provider Adapter Pattern:** Supports `claude-cli` (`claude -p --output-format stream-json`) and `antigravity` (`agy -p --output-format stream-json` or semi-auto brief mode), configurable per project and overridable per task.
- **Local Token Ledger (SQLite `node:sqlite`):** Tracks `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, and `cost_usd` by **Weekly**, **Task**, and **Session**, with `max_turns` kill guard (`config/limits.json`) and dangerous command blocking (`config/gates.json`).
- **Minimal GitHub Light Mode Web Dashboard:** 4 tabs (`#board`, `#approvals`, `#qa` with live SSE logs, `#usage`).

## Requirements

- **Node.js >= 22.5** (built-in `node:sqlite`, tested on Node v24)
- **Git**
- At least one CLI agent installed: `claude` (Claude Code CLI) and/or `agy` (Antigravity CLI)
- Optional: `gh` (GitHub CLI) or `glab` (GitLab CLI) for automated PR/MR creation

## Quick Start

```bash
npm install
cp config/providers.example.json config/providers.json
npm run dev
```

Open `http://localhost:4390`.

## Scripts

```bash
npm run dev       # Run server in watch mode on http://localhost:4390
npm run start     # Run server once
npm run typecheck # TypeScript strict check (tsc --noEmit)
npm test          # Run Phase 1-3 test suites
```
