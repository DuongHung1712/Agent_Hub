// Personal Agent Hub — Vanilla ESM Frontend (GitHub Light Mode)

const state = {
  tab: 'board',
  projectId: '',
  statusFilter: 'all',
  approvalFilter: 'pending',
  selectedApprovalId: null,
  selectedQaTaskId: null,
  selectedRunId: null,
  usageProvider: '',
  projects: [],
  tasks: [],
  overlaps: [],
  approvals: [],
  usage: null,
  limits: { port_pool: { max_slots: 20 }, max_qa_retries: 2 },
  eventSource: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function fmtUsd(n) {
  return `$${Number(n || 0).toFixed(4)}`;
}

// Lightweight XSS-safe Markdown renderer
function renderMarkdown(md) {
  if (!md) return '<p class="muted">No content available yet.</p>';
  const codeBlocks = [];
  let text = esc(md).replace(/```(\w*)\n([\s\S]*?)```/g, (_m, _lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code>${code}</code></pre>`);
    return `@@CODEBLOCK_${idx}@@`;
  });

  const lines = text.split(/\r?\n/);
  const out = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (const line of lines) {
    if (/^@@CODEBLOCK_\d+@@$/.test(line.trim())) {
      closeList();
      out.push(line.trim());
      continue;
    }
    const h3 = line.match(/^###\s+(.+)/);
    if (h3) { closeList(); out.push(`<h3>${inlineMd(h3[1])}</h3>`); continue; }
    const h2 = line.match(/^##\s+(.+)/);
    if (h2) { closeList(); out.push(`<h2>${inlineMd(h2[1])}</h2>`); continue; }
    const h1 = line.match(/^#\s+(.+)/);
    if (h1) { closeList(); out.push(`<h1>${inlineMd(h1[1])}</h1>`); continue; }

    const li = line.match(/^\s*[-*]\s+(.+)/);
    if (li) {
      if (!inList) { out.push('<ul>'); inList = true; }
      const itemText = li[1]
        .replace(/^\[x\]\s*/i, '&#9745; ')
        .replace(/^\[ \]\s*/, '&#9744; ');
      out.push(`<li>${inlineMd(itemText)}</li>`);
      continue;
    }

    if (!line.trim()) {
      closeList();
      continue;
    }
    closeList();
    out.push(`<p>${inlineMd(line)}</p>`);
  }
  closeList();

  let html = out.join('\n');
  codeBlocks.forEach((block, idx) => {
    html = html.replace(`@@CODEBLOCK_${idx}@@`, block);
  });
  return html;
}

function inlineMd(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function showNotice(msg, type = 'success') {
  const el = $('#globalNotice');
  el.textContent = msg;
  el.className = `notice notice-${type}`;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), 5000);
}

function statusBadge(status) {
  const map = {
    pending: ['Pending', 'badge-neutral'],
    planning: ['Planning', 'badge-blue'],
    awaiting_spec: ['Awaiting Spec', 'badge-amber'],
    developing: ['Developing', 'badge-blue'],
    qa: ['QA Testing', 'badge-blue'],
    reviewing: ['Reviewing', 'badge-blue'],
    awaiting_pr: ['Ready for PR', 'badge-amber'],
    awaiting_manual: ['Antigravity Manual', 'badge-purple'],
    done: ['Done', 'badge-green'],
    failed: ['Failed', 'badge-red'],
    killed: ['Killed', 'badge-red'],
    parked: ['Parked', 'badge-neutral'],
  };
  const [label, cls] = map[status] || [status, 'badge-neutral'];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

// ── Navigation ───────────────────────────────────────────────────────────────

function switchTab(tabName) {
  const valid = ['board', 'approvals', 'qa', 'usage'];
  const next = valid.includes(tabName) ? tabName : 'board';
  state.tab = next;
  if (window.location.hash !== `#${next}`) {
    history.replaceState(null, '', `#${next}`);
  }
  $$('.tab-link').forEach((el) => {
    el.classList.toggle('active', el.dataset.tab === next);
  });
  $$('.tab-panel').forEach((el) => {
    el.classList.toggle('active', el.id === `tab-${next}`);
  });
  if (next === 'qa') {
    void loadSelectedQaTask();
  }
}

// ── Data Fetching ────────────────────────────────────────────────────────────

async function refreshAll() {
  try {
    const projQuery = state.projectId ? `?project_id=${encodeURIComponent(state.projectId)}` : '';
    const aprQuery = state.approvalFilter === 'pending' ? '?status=pending' : '';
    const usageQuery = state.usageProvider ? `?provider=${encodeURIComponent(state.usageProvider)}` : '';

    const [health, projRes, taskRes, aprRes, usageRes] = await Promise.all([
      api('/api/health'),
      api('/api/projects'),
      api(`/api/tasks${projQuery}`),
      api(`/api/approvals${aprQuery}`),
      api(`/api/usage/summary${usageQuery}`),
    ]);

    state.limits = health.limits || state.limits;
    state.projects = projRes.projects || [];
    state.tasks = taskRes.tasks || [];
    state.overlaps = taskRes.overlaps || [];
    state.approvals = aprRes.approvals || [];
    state.usage = usageRes;

    renderProjectSelectors();
    renderBadges();
    renderBoard();
    renderApprovals();
    renderQaSelectors();
    renderUsage();
  } catch (err) {
    showNotice(err.message, 'error');
  }
}

function renderProjectSelectors() {
  const filterSel = $('#projectFilter');
  const prevFilter = state.projectId;
  filterSel.innerHTML =
    '<option value="">All Projects</option>' +
    state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  filterSel.value = prevFilter;

  const taskProjSel = $('#taskProject');
  if (state.projects.length === 0) {
    taskProjSel.innerHTML = '<option value="">No projects registered yet</option>';
  } else {
    taskProjSel.innerHTML = state.projects
      .map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.git_provider)})</option>`)
      .join('');
    if (prevFilter) taskProjSel.value = prevFilter;
  }
}

function renderBadges() {
  const activeCount = state.tasks.filter(
    (t) => !['done', 'failed', 'killed', 'parked'].includes(t.status),
  ).length;
  $('#badgeBoard').textContent = String(activeCount);

  const pendingAprCount = state.approvals.filter((a) => a.status === 'pending').length;
  $('#badgeApprovals').textContent = String(pendingAprCount);

  const usedSlots = state.tasks.filter((t) => t.port_slot !== null).length;
  const maxSlots = state.limits?.port_pool?.max_slots ?? 20;
  $('#portPoolSummary').textContent = `Port slots: ${usedSlots} / ${maxSlots}`;

  const weeklyCost = state.usage?.weekly?.cost_usd ?? 0;
  $('#weeklyCostPill').textContent = `Week: ${fmtUsd(weeklyCost)}`;
}

// ── Tab 1: Board ─────────────────────────────────────────────────────────────

function getStepState(task, stepRole) {
  const order = ['planner', 'dev', 'qa', 'reviewer'];
  const idx = order.indexOf(stepRole);
  const currentIdx = task.current_role ? order.indexOf(task.current_role) : -1;

  if (task.status === 'done') return 'step-done';
  if (task.status === 'awaiting_pr') return 'step-done';
  if (task.status === 'awaiting_spec') {
    return stepRole === 'planner' ? 'step-gate' : '';
  }
  if (task.status === 'awaiting_manual') {
    if (idx < currentIdx) return 'step-done';
    if (idx === currentIdx) return 'step-gate';
    return '';
  }
  if (task.status === 'failed' || task.status === 'killed') {
    if (idx < currentIdx) return 'step-done';
    if (idx === currentIdx) return 'step-failed';
    return '';
  }
  if (['planning', 'developing', 'qa', 'reviewing'].includes(task.status)) {
    if (idx < currentIdx) return 'step-done';
    if (idx === currentIdx) return 'step-active';
  }
  return '';
}

function renderBoard() {
  const banner = $('#overlapBanner');
  if (state.overlaps.length > 0) {
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div class="overlap-banner-title">
        <span>&#9888; File-Overlap Conflict Detected (${state.overlaps.length} file${state.overlaps.length > 1 ? 's' : ''})</span>
      </div>
      <ul class="overlap-list">
        ${state.overlaps
          .map(
            (ov) =>
              `<li><code class="mono">${esc(ov.file)}</code> targeted by: ${ov.tasks
                .map((t) => `<strong>${esc(t.title)}</strong> (<span class="mono">${esc(t.id)}</span>)`)
                .join(', ')}</li>`,
          )
          .join('')}
      </ul>
    `;
  } else {
    banner.classList.add('hidden');
    banner.innerHTML = '';
  }

  const listEl = $('#boardList');
  const filtered = state.tasks.filter((t) => {
    if (state.statusFilter === 'active') return !['done', 'failed', 'killed', 'parked'].includes(t.status);
    if (state.statusFilter === 'done') return t.status === 'done';
    if (state.statusFilter === 'parked') return ['parked', 'failed', 'killed'].includes(t.status);
    return true;
  });

  if (state.projects.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <h3>No Git projects registered yet</h3>
        <p>Register a local Git repository to start running isolated multi-agent worktrees.</p>
        <button type="button" class="btn btn-primary" id="emptyAddProject">+ Register Project</button>
      </div>
    `;
    $('#emptyAddProject')?.addEventListener('click', () => openModal('projectModal'));
    return;
  }

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <h3>No tasks match this filter</h3>
        <p>Create a new task to spin up an isolated Git worktree, port slot, and 4-role pipeline.</p>
        <button type="button" class="btn btn-primary" id="emptyAddTask">+ New Task</button>
      </div>
    `;
    $('#emptyAddTask')?.addEventListener('click', () => openModal('taskModal'));
    return;
  }

  listEl.innerHTML = filtered
    .map((task) => {
      const routing = task.effective_routing || {};
      const roles = [
        ['planner', '1. Planner'],
        ['dev', '2. Dev'],
        ['qa', '3. QA'],
        ['reviewer', '4. Reviewer'],
      ];
      const isStoppable = !['done', 'killed', 'parked', 'failed'].includes(task.status);
      const canStart = ['pending', 'parked', 'failed', 'killed'].includes(task.status);
      const startLabel = task.status === 'failed' || task.status === 'killed' ? 'Retry' : 'Start';

      return `
        <article class="task-card ${task.has_overlap ? 'has-overlap' : ''}">
          <div class="task-card-top">
            <div>
              <div class="task-title-row">
                <h2 class="task-title">${esc(task.title)}</h2>
                ${statusBadge(task.status)}
                ${task.has_overlap ? '<span class="badge badge-red">File Overlap</span>' : ''}
                ${task.qa_retries > 0 ? `<span class="badge badge-amber">QA Retries: ${task.qa_retries}/${state.limits.max_qa_retries ?? 2}</span>` : ''}
              </div>
              <div class="task-meta">
                <span>${esc(task.project_name)}</span>
                <span class="mono">${esc(task.id)}</span>
                ${task.branch_name ? `<span class="mono">branch: ${esc(task.branch_name)}</span>` : ''}
                ${task.pr_url ? `<a href="${esc(task.pr_url)}" target="_blank" rel="noopener">View PR/MR</a>` : ''}
              </div>
            </div>
            <div class="task-actions">
              ${canStart ? `<button type="button" class="btn btn-primary btn-sm" data-action="start" data-id="${esc(task.id)}">${startLabel}</button>` : ''}
              ${task.pending_approval ? `<button type="button" class="btn btn-secondary btn-sm" data-action="open-approval" data-approval-id="${esc(task.pending_approval.id)}">Review Gate</button>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-action="inspect-qa" data-id="${esc(task.id)}">Logs &amp; QA</button>
              ${task.worktree_path && task.status !== 'parked' ? `<button type="button" class="btn btn-secondary btn-sm" data-action="park" data-id="${esc(task.id)}">Park</button>` : ''}
              ${isStoppable ? `<button type="button" class="btn btn-danger btn-sm" data-action="kill" data-id="${esc(task.id)}">Kill</button>` : ''}
            </div>
          </div>

          <div class="stepper">
            ${roles
              .map(([roleKey, label]) => {
                const cls = getStepState(task, roleKey);
                const prov = routing[roleKey] === 'antigravity' ? 'anti' : 'claude';
                return `
                  <div class="step-item ${cls}">
                    <span>${label}</span>
                    <span class="step-provider">${prov}</span>
                  </div>
                `;
              })
              .join('')}
          </div>

          <div class="task-card-bottom">
            <div class="port-group mono">
              ${
                task.port_slot !== null
                  ? `<span class="badge badge-neutral">Slot #${task.port_slot}</span>
                     <span class="badge badge-neutral">FE :${task.fe_port}</span>
                     <span class="badge badge-neutral">BE :${task.be_port}</span>`
                  : '<span class="muted">No active worktree slot</span>'
              }
            </div>
            <div class="muted mono">
              ${
                task.target_files?.length
                  ? `Targets (${task.target_files.length}): ${esc(task.target_files.slice(0, 3).join(', '))}${task.target_files.length > 3 ? '…' : ''}`
                  : 'Targets: pending Planner spec'
              }
            </div>
          </div>
          ${task.error_message ? `<div class="task-error">${esc(task.error_message)}</div>` : ''}
        </article>
      `;
    })
    .join('');
}

// ── Tab 2: Spec Inbox ────────────────────────────────────────────────────────

function gateLabel(gateType) {
  if (gateType === 'spec_approval') return ['Spec Gate', 'badge-amber'];
  if (gateType === 'manual_step') return ['Antigravity Brief', 'badge-purple'];
  if (gateType === 'pr_creation') return ['PR / MR Gate', 'badge-green'];
  return [gateType, 'badge-neutral'];
}

function renderApprovals() {
  const listEl = $('#approvalList');
  const detailEl = $('#approvalDetail');

  if (state.approvals.length === 0) {
    listEl.innerHTML = '<div style="padding: 20px;" class="muted">No items in inbox.</div>';
    detailEl.innerHTML = `
      <div class="empty-state" style="border: none;">
        <h3>All caught up</h3>
        <p>When Planner finishes a spec, Antigravity writes a brief, or Reviewer approves a diff, it will appear here for your decision.</p>
      </div>
    `;
    return;
  }

  if (!state.selectedApprovalId || !state.approvals.some((a) => a.id === state.selectedApprovalId)) {
    state.selectedApprovalId = state.approvals[0].id;
  }

  listEl.innerHTML = state.approvals
    .map((apr) => {
      const [label, cls] = gateLabel(apr.gate_type);
      const selected = apr.id === state.selectedApprovalId ? 'selected' : '';
      return `
        <button type="button" class="inbox-item ${selected}" data-select-approval="${esc(apr.id)}">
          <div class="inbox-item-title">${esc(apr.task_title)}</div>
          <div class="inbox-item-meta">
            <span class="badge ${cls}">${label}</span>
            <span>${esc(apr.status)}</span>
          </div>
          <div class="inbox-item-meta mono">
            <span>${esc(apr.project_name)}</span>
            <span>${esc(apr.artifact_path || '')}</span>
          </div>
        </button>
      `;
    })
    .join('');

  const current = state.approvals.find((a) => a.id === state.selectedApprovalId);
  if (!current) return;

  const [label, cls] = gateLabel(current.gate_type);
  const isPending = current.status === 'pending';

  let actionButtons = '';
  if (isPending) {
    if (current.gate_type === 'spec_approval') {
      actionButtons = `
        <button type="button" class="btn btn-primary" data-decide="approved" data-apr-id="${esc(current.id)}">Approve Spec &amp; Start Dev</button>
        <button type="button" class="btn btn-secondary" data-decide="changes_requested" data-apr-id="${esc(current.id)}">Request Changes</button>
        <button type="button" class="btn btn-danger" data-decide="rejected" data-apr-id="${esc(current.id)}">Reject</button>
      `;
    } else if (current.gate_type === 'manual_step') {
      actionButtons = `
        <button type="button" class="btn btn-purple" data-decide="approved" data-apr-id="${esc(current.id)}">Mark Anti Done</button>
        <button type="button" class="btn btn-danger" data-decide="rejected" data-apr-id="${esc(current.id)}">Cancel Step</button>
      `;
    } else if (current.gate_type === 'pr_creation') {
      actionButtons = `
        <button type="button" class="btn btn-primary" data-decide="approved" data-apr-id="${esc(current.id)}">Approve &amp; Create PR/MR</button>
        <button type="button" class="btn btn-secondary" data-commit-local="branch" data-task-id="${esc(current.task_id)}">Commit Local Only</button>
        <button type="button" class="btn btn-secondary" data-commit-local="merge" data-task-id="${esc(current.task_id)}">Commit &amp; Merge Local</button>
        <button type="button" class="btn btn-secondary" data-decide="changes_requested" data-apr-id="${esc(current.id)}">Send Back to Dev</button>
      `;
    }
  } else {
    actionButtons = `<span class="badge badge-neutral">Decided: ${esc(current.status)}</span>${current.feedback ? `<span class="muted">Feedback: ${esc(current.feedback)}</span>` : ''}`;
  }

  detailEl.innerHTML = `
    <div class="inbox-detail-header">
      <div>
        <strong>${esc(current.task_title)}</strong>
        <div class="muted mono" style="font-size: 12px;">
          ${esc(current.branch_name || '')} &middot; ${esc(current.artifact_path || '')}
        </div>
      </div>
      <span class="badge ${cls}">${label}</span>
    </div>
    <div class="inbox-detail-body markdown-body">
      ${renderMarkdown(current.artifact_content)}
    </div>
    <div class="inbox-detail-footer">
      ${
        isPending
          ? `<label for="approvalFeedback" style="font-size: 12px; font-weight: 600;">Feedback / Notes (optional)</label>
             <textarea id="approvalFeedback" rows="2" placeholder="Add review notes or requested spec adjustments..."></textarea>`
          : ''
      }
      <div class="inbox-action-row">${actionButtons}</div>
    </div>
  `;
}

// ── Tab 3: Quality & Live SSE Logs ───────────────────────────────────────────

function renderQaSelectors() {
  const taskSel = $('#qaTaskSelect');
  if (state.tasks.length === 0) {
    taskSel.innerHTML = '<option value="">No tasks</option>';
    $('#qaRunSelect').innerHTML = '<option value="">No runs</option>';
    return;
  }
  if (!state.selectedQaTaskId || !state.tasks.some((t) => t.id === state.selectedQaTaskId)) {
    state.selectedQaTaskId = state.tasks[0].id;
  }
  taskSel.innerHTML = state.tasks
    .map((t) => `<option value="${esc(t.id)}">${esc(t.title)} (${esc(t.status)})</option>`)
    .join('');
  taskSel.value = state.selectedQaTaskId;
}

async function loadSelectedQaTask() {
  if (!state.selectedQaTaskId) return;
  try {
    const data = await api(`/api/tasks/${encodeURIComponent(state.selectedQaTaskId)}`);
    const { task, runs, artifacts } = data;

    // Populate run selector
    const runSel = $('#qaRunSelect');
    if (runs.length === 0) {
      runSel.innerHTML = '<option value="">No runs yet</option>';
      disconnectSse();
    } else {
      runSel.innerHTML = runs
        .map(
          (r) =>
            `<option value="${esc(r.id)}">${esc(r.role.toUpperCase())} (${esc(r.provider)}) — ${esc(r.status)} [${r.turns_used}/${r.max_turns}]</option>`,
        )
        .join('');
      if (!state.selectedRunId || !runs.some((r) => r.id === state.selectedRunId)) {
        state.selectedRunId = runs[0].id;
      }
      runSel.value = state.selectedRunId;
      connectSse(state.selectedRunId);
    }

    // Create PR button visibility
    const prBtn = $('#btnCreatePrTop');
    if (task.status === 'awaiting_pr' || (artifacts.review && !task.pr_url)) {
      prBtn.classList.remove('hidden');
      prBtn.dataset.taskId = task.id;
    } else {
      prBtn.classList.add('hidden');
    }

    // PR badge in review header
    $('#prStatusSlot').innerHTML = task.pr_url
      ? `<a href="${esc(task.pr_url)}" target="_blank" rel="noopener" class="badge badge-green">PR/MR Created</a>`
      : '';

    // Render QA report
    const qaBadge = $('#qaStatusBadge');
    const qaBody = $('#qaReportBody');
    if (!artifacts.qaReport) {
      qaBadge.className = 'badge badge-neutral';
      qaBadge.textContent = 'No Report';
      qaBody.innerHTML = '<p class="muted">QA Agent has not produced <code>.hub/qa-report.json</code> yet.</p>';
    } else {
      const rep = artifacts.qaReport;
      const isPass = rep.status === 'pass';
      qaBadge.className = `badge ${isPass ? 'badge-green' : 'badge-red'}`;
      qaBadge.textContent = isPass ? 'PASS' : 'FAIL';

      qaBody.innerHTML = `
        <p style="margin-top: 0;"><strong>${esc(rep.summary)}</strong></p>
        ${rep.command ? `<p class="muted mono" style="font-size: 12px;">Command: ${esc(rep.command)}</p>` : ''}
        ${
          rep.cases?.length
            ? `<table class="data-table" style="margin-top: 8px;">
                <thead><tr><th>Test Case</th><th>Status</th><th>Details</th></tr></thead>
                <tbody>
                  ${rep.cases
                    .map(
                      (c) => `
                    <tr>
                      <td>${esc(c.name)}</td>
                      <td><span class="badge ${c.status === 'pass' ? 'badge-green' : 'badge-red'}">${esc(c.status.toUpperCase())}</span></td>
                      <td class="muted">${esc(c.details || '')}</td>
                    </tr>`,
                    )
                    .join('')}
                </tbody>
              </table>`
            : ''
        }
        ${
          rep.failures?.length
            ? `<div class="task-error mono" style="margin-top: 10px; white-space: pre-wrap;">${esc(rep.failures.join('\n'))}</div>`
            : ''
        }
      `;
    }

    // Render review.md
    $('#reviewBody').innerHTML = artifacts.review
      ? renderMarkdown(artifacts.review)
      : '<p class="muted">Reviewer Agent has not produced <code>.hub/review.md</code> yet.</p>';
  } catch (err) {
    showNotice(err.message, 'error');
  }
}

function disconnectSse() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  const st = $('#sseStatus');
  st.textContent = 'Idle';
  st.className = 'status-dot';
}

function connectSse(runId) {
  disconnectSse();
  const term = $('#liveLogStream');
  term.innerHTML = '';

  const st = $('#sseStatus');
  st.textContent = 'Connecting...';
  st.className = 'status-dot';

  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
  state.eventSource = es;

  es.addEventListener('init', (e) => {
    st.textContent = 'Live';
    st.className = 'status-dot status-live';
    const data = JSON.parse(e.data);
    appendLogLine({
      timestamp: new Date().toISOString(),
      type: 'start',
      message: `Attached to run ${data.run.id} (${data.run.role} / ${data.run.provider} / ${data.run.status})`,
    });
  });

  es.addEventListener('log', (e) => {
    const evt = JSON.parse(e.data);
    appendLogLine(evt);
  });

  es.onerror = () => {
    st.textContent = 'Reconnecting';
    st.className = 'status-dot';
  };
}

function appendLogLine(evt) {
  const term = $('#liveLogStream');
  const time = evt.timestamp ? new Date(evt.timestamp).toLocaleTimeString() : '';
  const row = document.createElement('div');
  row.className = `log-line log-type-${evt.type || 'log'}`;
  row.innerHTML = `
    <span class="log-time">${esc(time)}</span>
    <span class="log-tag">[${esc(evt.type || 'log')}]</span>
    <span>${esc(evt.message || '')}</span>
  `;
  term.appendChild(row);
  if ($('#chkAutoScroll').checked) {
    term.scrollTop = term.scrollHeight;
  }
}

// ── Tab 4: Token Usage ───────────────────────────────────────────────────────

function renderUsage() {
  if (!state.usage) return;
  const { weekly, by_task, by_session, budgets } = state.usage;
  const warnLimit = budgets?.weekly_usd_warning ?? 25;
  const isWarn = weekly.cost_usd >= warnLimit;

  $('#usageStats').innerHTML = `
    <div class="kpi-card ${isWarn ? 'kpi-warn' : ''}">
      <div class="kpi-label">Weekly Spend (Local Machine)</div>
      <div class="kpi-value mono">${fmtUsd(weekly.cost_usd)}</div>
      <div class="kpi-sub">Warning threshold: $${warnLimit.toFixed(2)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Weekly Total Tokens</div>
      <div class="kpi-value mono">${fmtNum(weekly.total_tokens)}</div>
      <div class="kpi-sub">${weekly.entries} ledger entries this week</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Input / Output Tokens</div>
      <div class="kpi-value mono">${fmtNum(weekly.input_tokens)} / ${fmtNum(weekly.output_tokens)}</div>
      <div class="kpi-sub">Direct prompt + completion</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Cache Read / Write</div>
      <div class="kpi-value mono">${fmtNum(weekly.cache_read_tokens)} / ${fmtNum(weekly.cache_write_tokens)}</div>
      <div class="kpi-sub">Prompt cache efficiency</div>
    </div>
  `;

  const taskBody = $('#usageByTaskBody');
  taskBody.innerHTML =
    by_task.length === 0
      ? '<tr><td colspan="8" class="muted" style="text-align:center; padding: 20px;">No token usage recorded yet.</td></tr>'
      : by_task
          .map(
            (r) => `
          <tr>
            <td><strong>${esc(r.task_title)}</strong> <span class="mono muted">${esc(r.task_id)}</span></td>
            <td>${statusBadge(r.status)}</td>
            <td class="num">${fmtNum(r.input_tokens)}</td>
            <td class="num">${fmtNum(r.output_tokens)}</td>
            <td class="num">${fmtNum(r.cache_read_tokens)}</td>
            <td class="num">${fmtNum(r.cache_write_tokens)}</td>
            <td class="num"><strong>${fmtNum(r.total_tokens)}</strong></td>
            <td class="num"><strong>${fmtUsd(r.cost_usd)}</strong></td>
          </tr>`,
          )
          .join('');

  const sessionBody = $('#usageBySessionBody');
  sessionBody.innerHTML =
    by_session.length === 0
      ? '<tr><td colspan="8" class="muted" style="text-align:center; padding: 20px;">No sessions recorded yet.</td></tr>'
      : by_session
          .map(
            (r) => `
          <tr>
            <td class="mono">${esc(r.run_id)}</td>
            <td>${esc(r.task_title)}</td>
            <td><span class="badge badge-neutral">${esc(r.role)}</span></td>
            <td class="mono">${esc(r.provider)}</td>
            <td><span class="badge badge-neutral">${esc(r.status)}</span></td>
            <td class="num">${fmtNum(r.total_tokens)}</td>
            <td class="num">${fmtUsd(r.cost_usd)}</td>
            <td class="muted mono">${esc(r.started_at)}</td>
          </tr>`,
          )
          .join('');
}

// ── Modals & Event Wiring ────────────────────────────────────────────────────

function openModal(id) {
  $(`#${id}`).classList.remove('hidden');
}

function closeModal(id) {
  $(`#${id}`).classList.add('hidden');
}

function wireEvents() {
  window.addEventListener('hashchange', () => {
    switchTab(window.location.hash.replace('#', '') || 'board');
  });

  $$('.tab-link').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      switchTab(link.dataset.tab);
    });
  });

  $('#projectFilter').addEventListener('change', (e) => {
    state.projectId = e.target.value;
    void refreshAll();
  });

  $('#btnRefresh').addEventListener('click', () => void refreshAll());
  $('#btnOpenProjectModal').addEventListener('click', () => openModal('projectModal'));
  $('#btnOpenTaskModal').addEventListener('click', () => openModal('taskModal'));

  $$('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  $$('[data-status-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.statusFilter;
      $$('[data-status-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderBoard();
    });
  });

  $$('[data-approval-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.approvalFilter = btn.dataset.approvalFilter;
      $$('[data-approval-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      void refreshAll();
    });
  });

  // Board delegated actions
  $('#boardList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;

    try {
      btn.disabled = true;
      if (action === 'start') {
        await api(`/api/tasks/${encodeURIComponent(id)}/start`, { method: 'POST' });
        showNotice(`Started pipeline for ${id}`);
      } else if (action === 'kill') {
        await api(`/api/tasks/${encodeURIComponent(id)}/kill`, { method: 'POST' });
        showNotice(`Killed task ${id}`);
      } else if (action === 'park') {
        await api(`/api/tasks/${encodeURIComponent(id)}/park`, { method: 'POST' });
        showNotice(`Parked worktree and released port slot for ${id}`);
      } else if (action === 'open-approval') {
        state.selectedApprovalId = btn.dataset.approvalId;
        switchTab('approvals');
        renderApprovals();
        return;
      } else if (action === 'inspect-qa') {
        state.selectedQaTaskId = id;
        state.selectedRunId = null;
        switchTab('qa');
        return;
      }
      await refreshAll();
    } catch (err) {
      showNotice(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Approval list selection
  $('#approvalList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-select-approval]');
    if (!btn) return;
    state.selectedApprovalId = btn.dataset.selectApproval;
    renderApprovals();
  });

  // Approval decision & local commit buttons
  $('#approvalDetail').addEventListener('click', async (e) => {
    const commitBtn = e.target.closest('button[data-commit-local]');
    if (commitBtn) {
      const mode = commitBtn.dataset.commitLocal;
      const taskId = commitBtn.dataset.taskId;
      const message = $('#approvalFeedback')?.value?.trim() || undefined;
      try {
        commitBtn.disabled = true;
        const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/commit-local`, {
          method: 'POST',
          body: JSON.stringify({ message, merge_to_base: mode === 'merge' }),
        });
        showNotice(
          res.merged
            ? `Committed (${res.commitHash}) and merged locally (not pushed).`
            : `Committed locally on branch (${res.commitHash}) — not pushed.`,
        );
        await refreshAll();
      } catch (err) {
        showNotice(err.message, 'error');
      } finally {
        commitBtn.disabled = false;
      }
      return;
    }

    const btn = e.target.closest('button[data-decide]');
    if (!btn) return;
    const decision = btn.dataset.decide;
    const aprId = btn.dataset.aprId;
    const feedback = $('#approvalFeedback')?.value?.trim() || undefined;
    try {
      btn.disabled = true;
      await api(`/api/approvals/${encodeURIComponent(aprId)}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, feedback }),
      });
      showNotice(`Decision "${decision}" applied.`);
      await refreshAll();
    } catch (err) {
      showNotice(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // QA selectors & Create PR
  $('#qaTaskSelect').addEventListener('change', (e) => {
    state.selectedQaTaskId = e.target.value;
    state.selectedRunId = null;
    void loadSelectedQaTask();
  });

  $('#qaRunSelect').addEventListener('change', (e) => {
    state.selectedRunId = e.target.value;
    if (state.selectedRunId) connectSse(state.selectedRunId);
  });

  $('#btnClearLogs').addEventListener('click', () => {
    $('#liveLogStream').innerHTML = '';
  });

  $('#btnCreatePrTop').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const taskId = btn.dataset.taskId;
    if (!taskId) return;
    try {
      btn.disabled = true;
      const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/create-pr`, { method: 'POST' });
      showNotice(`PR/MR created: ${res.pr_url}`);
      await refreshAll();
      await loadSelectedQaTask();
    } catch (err) {
      showNotice(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Usage filter
  $('#usageProviderFilter').addEventListener('change', (e) => {
    state.usageProvider = e.target.value;
    void refreshAll();
  });

  // New Project form
  $('#projectForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const errEl = $('#projectFormError');
    errEl.classList.add('hidden');
    const fd = new FormData(form);

    try {
      await api('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: fd.get('name'),
          repo_path: fd.get('repo_path'),
          default_branch: fd.get('default_branch'),
          git_provider: fd.get('git_provider'),
          test_command: fd.get('test_command'),
          provider_routing: {
            planner: fd.get('route_planner'),
            dev: fd.get('route_dev'),
            qa: fd.get('route_qa'),
            reviewer: fd.get('route_reviewer'),
          },
        }),
      });
      form.reset();
      closeModal('projectModal');
      showNotice('Project registered.');
      await refreshAll();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  // New Task form
  $('#taskForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const errEl = $('#taskFormError');
    errEl.classList.add('hidden');
    const fd = new FormData(form);

    const overrides = {};
    for (const role of ['planner', 'dev', 'qa', 'reviewer']) {
      const val = fd.get(`override_${role}`);
      if (val) overrides[role] = val;
    }

    try {
      await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          project_id: fd.get('project_id'),
          title: fd.get('title'),
          description: fd.get('description'),
          provider_overrides: overrides,
          auto_start: $('#taskAutoStart').checked,
        }),
      });
      form.reset();
      closeModal('taskModal');
      showNotice('Task created.');
      await refreshAll();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
}

// ── Boot ─────────────────────────────────────────────────────────────────────

wireEvents();
switchTab(window.location.hash.replace('#', '') || 'board');
void refreshAll();
setInterval(() => void refreshAll(), 6000);
