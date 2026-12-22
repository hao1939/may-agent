// Human Task reads are shared with Console and Telegram.
// This adapter owns only one page and one detail, never a work lifecycle.
const TASK_SECTIONS = [
  { id: "attention", label: "Needs review" },
  { id: "running", label: "Working" },
  { id: "pending", label: "Queued" },
  { id: "waiting", label: "Waiting" },
  { id: "idle", label: "Idle" },
  { id: "done", label: "Done" },
  { id: "closed", label: "Closed" },
  { id: "cancelled", label: "Cancelled" },
];
const PROJECT_TASK_PAGE_SIZE = 30;
let projectTaskBoard = null;

function projectTaskFormatTime(value) {
  const parsed = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(parsed)) return "unknown";
  const minutes = Math.floor(Math.max(0, Date.now() - parsed) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

function projectTaskCard(task) {
  const search = [task.taskId, task.ref, task.outcome, task.summary].filter(Boolean).join(" ").toLowerCase();
  return `<button class="kanban-card" data-ref="${attrEsc(task.ref)}" data-task-search="${attrEsc(search)}" onclick="showTaskDetail(${jsStringAttr(task.taskId)})">
    <span class="task-id">${esc(task.ref)} · ${esc(task.taskId)}</span>
    <span class="task-goal">${esc(task.outcome)}</span>
    <span class="task-reason">${esc(task.summary || task.statusDetail || "No current observation")}</span>
    <span class="task-output">${esc(projectTaskFormatTime(task.updatedAt))} · ${task.humanAction ? "needs you" : "no human request"}</span>
  </button>`;
}

function projectTaskSetSelection(taskId) {
  const url = new URL(location.href);
  if (taskId) url.searchParams.set("task", taskId);
  else url.searchParams.delete("task");
  history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}

function projectTaskBoardIsCurrent(board) {
  return (
    currentTab === "projects" &&
    projectTaskBoard === board &&
    board.el.isConnected &&
    board.el.dataset.projectTab === "kanban" &&
    _projectDetailPath === board.path
  );
}

function scheduleBoardRefresh(appId) {
  const board = projectTaskBoard;
  if (!board || !projectTaskBoardIsCurrent(board) || (appId && appId !== board.appId) || board.timer) return;
  board.timer = setTimeout(async () => {
    board.timer = null;
    if (!projectTaskBoardIsCurrent(board)) return;
    const status = board.el.querySelector("#board-read-status");
    if (!status) return;
    const read = {};
    board.pageRead = read;
    try {
      const page = await projectTaskRead("/api/tasks", board.query);
      if (!projectTaskBoardIsCurrent(board) || board.pageRead !== read) return;
      if (!Array.isArray(page.items)) throw new Error("Invalid Task page");
      board.nextCursor = page.nextCursor;
      board.el.querySelector("#project-tasks-next").disabled = !page.nextCursor;
      const lanes = board.el.querySelector(".kanban-board");
      const focused = lanes.contains(document.activeElement) ? document.activeElement.dataset.ref : null;
      lanes.innerHTML = taskLanes(page.items);
      filterProjectTasks(board.el.querySelector("#project-task-filter").value);
      if (focused) lanes.querySelector(`[data-ref="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
      status.textContent = boardReadStatus(board, page.items.length);
      if (board.selected) await showTaskDetail(board.selected, false, true);
    } catch (error) {
      if (board.pageRead === read) status.textContent = `Showing previous page. Refresh failed: ${error.message}`;
    }
  }, 500);
}

function taskLanes(items) {
  return TASK_SECTIONS.map(s => {
    const tasks = items.filter(t => t.status === s.id);
    return tasks.length ? `<section class="kanban-lane"><header><span>${s.label}</span><b>${tasks.length}</b></header>
      <div class="kanban-lane-body">${tasks.map(projectTaskCard).join("")}</div></section>` : "";
  }).join("") || '<div class="empty-state">No Tasks in this page/filter.</div>';
}

function boardReadStatus(board, count) {
  return `Page ${board.page} · ${count} Tasks · newest changes first. Counts and text filtering apply to this page only. Read ${new Date().toLocaleTimeString()}`;
}

async function projectTaskRead(path, params) {
  const res = await fetch(`${path}?${new URLSearchParams(params)}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Task API returned HTTP ${res.status}`);
  return body;
}

async function renderProjectKanban(el, options = {}) {
  el.dataset.projectTab = "kanban";
  const board = {
    el,
    path: _projectDetailPath,
    appId: _currentProjectDetail?.app?.appId,
    status: options.status || "",
    includeDone: options.includeDone === true,
    page: options.page || 1,
    task: null,
    detailRead: null,
  };
  projectTaskBoard = board;
  if (!board.appId) {
    el.innerHTML = '<div class="empty-state">This project has no App Task identity.</div>';
    return;
  }
  el.innerHTML = '<div class="empty-state">Loading Tasks…</div>';
  try {
    board.query = {
      appId: board.appId,
      limit: String(PROJECT_TASK_PAGE_SIZE),
      includeDone: String(board.includeDone),
      ...(board.status ? { status: board.status } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
    };
    setRealtimeEnabled(true);
    const page = await projectTaskRead("/api/tasks", board.query);
    if (!projectTaskBoardIsCurrent(board)) return;
    if (!Array.isArray(page.items)) throw new Error("Invalid Task page");
    board.nextCursor = page.nextCursor;
    el.className = "";
    el.innerHTML = `<div class="kanban-shell">
      <div class="readout-panel readout-compact-panel task-board-controls">
        <h3>${esc(board.appId)} Tasks</h3>
        <p id="board-read-status">${esc(boardReadStatus(board, page.items.length))}</p>
        <p class="task-reason">Idle means no work is runnable; the owner retains a specific responsibility or closes the assignment. Open a Task for its full goal, Conditions, dependencies, and history.</p>
        <label>State <select id="project-task-status" onchange="reloadProjectTasks()">
          <option value="">All states</option>${TASK_SECTIONS.map((s) => `<option value="${s.id}"${s.id === board.status ? " selected" : ""}>${s.label}</option>`).join("")}
        </select></label>
        <label><input id="project-task-history" type="checkbox"${board.includeDone ? " checked" : ""} onchange="reloadProjectTasks()">Include Task history</label>
        <button onclick="reloadProjectTasks()">Refresh / newest page</button>
        <button id="project-tasks-next" onclick="nextProjectTasks()"${page.nextCursor ? "" : " disabled"}>Next page</button>
        <label for="project-task-filter">Filter this page</label>
        <input id="project-task-filter" type="search" placeholder="goal, Task ID, reference, summary" oninput="filterProjectTasks(this.value)">
      </div>
      <div class="kanban-board">${taskLanes(page.items)}</div>
      <section id="task-detail-drawer" class="task-detail-drawer hidden" tabindex="-1" aria-label="Task details"></section>
    </div>`;
    const selected = new URLSearchParams(location.search).get("task");
    if (selected) await showTaskDetail(selected, false);
  } catch (error) {
    if (projectTaskBoardIsCurrent(board))
      el.innerHTML = `<div class="empty-state">Task read unavailable: ${esc(error.message)} <button onclick="reloadProjectTasks()">Retry</button></div>`;
  }
}

function reloadProjectTasks() {
  const board = projectTaskBoard;
  if (!board || !projectTaskBoardIsCurrent(board)) return;
  return renderProjectKanban(board.el, {
    status: document.getElementById("project-task-status")?.value ?? board.status,
    includeDone: document.getElementById("project-task-history")?.checked ?? board.includeDone,
  });
}

function nextProjectTasks() {
  const board = projectTaskBoard;
  if (!board?.nextCursor || !projectTaskBoardIsCurrent(board)) return;
  return renderProjectKanban(board.el, { ...board, page: board.page + 1, cursor: board.nextCursor });
}

function projectTaskList(label, values) {
  return values?.length ? `<h4>${esc(label)}</h4><ul>${values.map((v) => `<li>${esc(v)}</li>`).join("")}</ul>` : "";
}

function projectTaskFactsHref(reference) {
  const [kind, ...rest] = String(reference || "").split(":");
  const target = rest.join(":");
  if (!target) return "";
  if (kind === "session") return `/sessions/${encodeURIComponent(target)}`;
  if (kind === "event" && /^\d+$/.test(target)) return `/events/${encodeURIComponent(target)}`;
  return "";
}

function projectTaskFactsList(values) {
  return values?.length
    ? `<h4>Facts</h4><ul>${values
        .map((v) => {
          const href = projectTaskFactsHref(v);
          return `<li>${href ? `<a href="${attrEsc(href)}">${esc(v)}</a>` : esc(v)}</li>`;
        })
        .join("")}</ul>`
    : "";
}

function projectTaskConditionHtml({ condition, id }) {
  if (!condition) return `<li><b>${esc(id)}</b> · missing Condition</li>`;
  return `<li><b>${esc(condition.spec.type)}</b> · ${esc(condition.spec.subject)} · ${esc(condition.status.state)}
    <div class="task-reason">expected ${esc(JSON.stringify(condition.spec.expected))} · observed ${esc(JSON.stringify(condition.status.observed) ?? "not observed")} · ${esc(projectTaskFormatTime(condition.status.observedAt))}</div>
    <pre>${esc(JSON.stringify(condition.spec, null, 2))}</pre></li>`;
}

function taskContinuity(task) {
  const obligations = task.currentObligations;
  const waits = obligations?.inputWaits;
  const stop = task.retryExhausted;
  const stopped = task.diagnostics?.attempts?.find(a => a.id === stop?.attemptId);
  const next = obligations?.reviewAt;
  return `${stop ? `<div class="task-signal"><b>Automatic execution stopped</b>
    <p>${esc(stopped?.failureReason || "Retry allowance exhausted")} · ${esc(healthTime(Date.parse(stop.exhaustedAt)))}</p>
    <small>Execution stopped without settling the outstanding work.</small></div>` : ""}
    ${next ? `<div class="task-signal"><b>Next review</b> · ${esc(healthTime(next))}</div>` : ""}
    ${task.recurrence?.nextRunAt ? `<p>Next scheduled run · ${esc(healthTime(Date.parse(task.recurrence.nextRunAt)))}</p>` : ""}
    ${obligations?.available === false ? '<p class="health-warning">Outstanding input evidence unavailable.</p>' : ""}
    ${waits?.items?.length ? `<details class="task-signal"><summary>Outstanding inputs · ${waits.items.length}${waits.truncated ? "+" : ""}</summary>
      <ul>${waits.items.map(wait => {
        const input = wait.correlation?.input;
        return `<li>${input?.available ? esc(input.kind) + " · " + esc(input.status) : "Input detail unavailable"}
          ${wait.pending ? " · pending" : ""}${wait.reviewAt ? ` · review ${esc(healthTime(wait.reviewAt))}` : ""}
          · ${esc(wait.conditionCount)} Conditions<small>${esc(wait.key)}</small></li>`;
      }).join("")}</ul></details>` : ""}`;
}

function projectTaskDetailHtml(task) {
  const d = task.diagnostics;
  const caller = task.requestedBy?.taskId ? task.requestedBy : task.creator;
  const field = (label, value) => `<div><b>${esc(label)}</b><span>${esc(value ?? "unknown")}</span></div>`;
  return `<div class="task-detail-head"><div><strong>${esc(task.appId)} · ${esc(task.ref)}</strong> · Owner: ${esc(task.agent || d?.owner || "not recorded")}
    <div class="task-detail-id">${esc(task.taskId)}</div></div><button onclick="closeTaskDetail()">Close</button></div>
    <div id="detail-read-status" role="status" class="health-note">Read ${esc(new Date().toLocaleTimeString())}</div>
    ${task.humanAction ? `<div class="task-signal needs-human"><b>Needs you</b><p>${esc(task.humanAction.requestedAction)}</p>
      ${task.humanAction.task ? `<a href="${attrEsc(taskBoardHref(task.humanAction.task.appId, task.humanAction.task.taskId))}">Open decision owner · ${esc(task.humanAction.task.ref)}</a>`
        : `<small>Use <code>/task ${esc(task.ref)}</code> in Console or the original Telegram card to respond. Task feedback is not approval.</small>`}</div>` : ""}
    <h4>Goal</h4><p>${esc(task.outcome)}</p>
    <h4>State</h4><p>${esc(task.status)} · ${esc(task.statusDetail)}</p>
    ${taskContinuity(task)}
    ${task.progress ? `<h4>Current progress</h4><p>${esc(task.progress.stage)} · ${esc(task.progress.message || "")} · ${esc(projectTaskFormatTime(task.progress.updatedAt))}</p>` : ""}
    ${task.summary ? `<h4>Current observation</h4><p>${esc(task.summary)}</p>` : ""}
    ${task.response ? `<h4>Result</h4><pre>${esc(task.response)}</pre>` : ""}
    ${projectTaskList("Expected result", task.acceptance)}
    ${!task.humanAction && !task.terminal ? "<p>No human decision requested.</p>" : ""}
    ${projectTaskList(
      "Waiting on",
      task.waitingOn?.map((w) =>
        w.kind === "condition"
          ? `${w.type}: ${w.subject}`
          : `${w.appId}${w.taskId ? ` / ${w.taskId}` : ""}: ${w.status}`,
      ),
    )}
    ${caller?.taskId ? `<h4>Requested by</h4>
      <a href="${attrEsc(taskBoardHref(caller.appId, caller.taskId))}">${esc(caller.appId)} / ${esc(caller.taskId)}</a>
      ${task.requestedBy?.outcome ? `<p>${esc(task.requestedBy.outcome)}</p>` : ""}` : ""}
    <div class="task-detail-grid">
      ${field("Generation", `${d?.observedGeneration ?? "—"} observed / ${task.generation} desired`)}
      ${field("Resource version", task.resourceVersion)}${field("Updated", projectTaskFormatTime(task.updatedAt))}
      ${d ? `${field("Parent", d.parentId)}${field("Owner override", d.owner || "not specified")}${field("Priority", d.priority || "P2")}${field("Category", d.category || "work")}${field("Mechanism", d.workflow ? `workflow ${d.workflow}` : d.executor || "agent")}${field("Ready to claim", d.ready ? "yes" : "no")}${field("Retained attempts", d.attemptCount)}` : ""}
    </div>
    ${projectTaskList("Outputs", d?.outputs)}${projectTaskFactsList(task.facts)}
    ${task.execution ? `<h4>Current attempt</h4><p>${esc(task.execution.attemptId)}${d?.attempt ? ` · ${esc(d.attempt.handler)} · ${esc(d.attempt.state)} · ${esc(d.attempt.reason)} · ${esc(projectTaskFormatTime(d.attempt.startedAt))}` : ""}</p>${projectTaskFactsList(task.execution.sessionId ? [`session:${task.execution.sessionId}`] : [])}` : ""}
    ${d?.attempt?.trigger ? `<details><summary>Attempt trigger</summary><pre>${esc(JSON.stringify(d.attempt.trigger, null, 2))}</pre></details>` : ""}
    ${d?.conditions.length ? `<h4>Conditions</h4><ul>${d.conditions.map(projectTaskConditionHtml).join("")}</ul>` : ""}
    ${d?.conditionsTruncated ? "<p>Only the first 100 Conditions are shown.</p>" : ""}
    ${d?.dependencies.length ? `<h4>Dependencies</h4><ul>${d.dependencies.map((dep) => `<li>${["missing", "group"].includes(dep.status) ? esc(dep.id) : `<button onclick="showTaskDetail(${jsStringAttr(dep.id)})">${esc(dep.id)}</button>`} · ${esc(dep.status)}</li>`).join("")}</ul>` : ""}
    ${d?.dependenciesTruncated ? "<p>Only the first 100 dependencies are shown.</p>" : ""}
    ${d?.attempts?.length ? `<details class="task-signal"><summary>Execution attempts · ${esc(d.attemptCount)}</summary>
      <ul>${d.attempts.map(a => `<li>${esc(healthTime(Date.parse(a.startedAt)))} · ${esc(a.state)}
        ${a.acceptedResultState ? ` · accepted result: ${esc(a.acceptedResultState)}` : ""}${a.failureReason ? ` · ${esc(a.failureReason)}` : ""}
        <small>${esc(a.summary)}</small></li>`).join("")}</ul>
      ${d.attemptsTruncated ? '<small>Newest retained attempts shown.</small>' : ''}</details>` : ""}
    <h4>Recent reconciliation history</h4><p class="task-reason">Historical facts, including older generations/attempts; not the current Task state.</p>
    ${task.historyError ? `<p>History unavailable: ${esc(task.historyError)}</p>` : projectTaskHistoryHtml(task.history)}
    ${task.historyTruncated ? "<p>Only the newest 20 records are shown.</p>" : ""}
    ${!task.terminal ? projectTaskSteeringHtml() : ""}`;
}

function projectTaskHistoryHtml(history) {
  return history?.length
    ? `<ul>${history.map((h) => `<li><a href="/events/${encodeURIComponent(h.eventId)}">${esc(h.eventType)}</a> · ${esc(projectTaskFormatTime(h.timestamp))}<div class="task-reason">${esc(h.summary || h.disposition || "No summary")} · generation ${esc(h.generation ?? "unknown")} · attempt ${esc(h.attemptId || "unknown")}${h.handler ? ` · ${esc(h.handler)}` : ""}</div></li>`).join("")}</ul>`
    : "<p>No task-linked records retained.</p>";
}

async function showTaskDetail(taskId, updateUrl = true, background = false) {
  const board = projectTaskBoard;
  const drawer = document.getElementById("task-detail-drawer");
  if (!board || !drawer || !taskId || !projectTaskBoardIsCurrent(board)) return;
  const read = {};
  board.detailRead = read;
  board.selected = taskId;
  if (!background) {
    syncRealtimeSubscriptions();
    board.task = null;
    drawer.classList.remove("hidden");
    drawer.setAttribute("aria-busy", "true");
    drawer.innerHTML = '<button onclick="closeTaskDetail()">Close</button><p>Loading Task…</p>';
  }
  if (updateUrl) projectTaskSetSelection(taskId);
  const current = () => projectTaskBoardIsCurrent(board) && board.detailRead === read && drawer.isConnected;
  try {
    const task = await projectTaskRead("/api/task", { appId: board.appId, taskId });
    if (!current()) return;
    if (task.appId !== board.appId || task.taskId !== taskId) throw new Error("Task identity mismatch");
    const previous = drawer.querySelector("#detail-read-status");
    if (background && previous) {
      if (JSON.stringify(board.task) === JSON.stringify(task)) {
        previous.textContent = `Read ${new Date().toLocaleTimeString()}`;
        return;
      }
      const draft = drawer.querySelector("textarea");
      if (draft?.value || draft?.disabled || drawer.querySelector(":focus") || drawer.querySelector("#kanban-steer-status")?.textContent) {
        previous.textContent = "New data available. Copy any unsent feedback before refreshing.";
        return;
      }
    }
    drawer.innerHTML = projectTaskDetailHtml(task);
    board.task = task;
  } catch (error) {
    if (current() && background && drawer.querySelector("#detail-read-status")) {
      drawer.querySelector("#detail-read-status").textContent = `Showing previous detail. Refresh failed: ${error.message}`;
    } else if (current())
      drawer.innerHTML = `<button onclick="closeTaskDetail()">Close</button><p>Task read unavailable: ${esc(error.message)}</p>`;
  }
  if (current() && drawer.hasAttribute("aria-busy")) {
    drawer.removeAttribute("aria-busy");
    drawer.scrollTop = 0;
    drawer.focus({ preventScroll: true });
    drawer.scrollIntoView({ block: "start" });
  }
}

function closeTaskDetail() {
  if (projectTaskBoard) {
    projectTaskBoard.detailRead = null;
    projectTaskBoard.task = null;
    projectTaskBoard.selected = null;
    syncRealtimeSubscriptions();
  }
  document.getElementById("task-detail-drawer")?.classList.add("hidden");
  projectTaskSetSelection("");
}

function filterProjectTasks(value) {
  const needle = String(value || "")
    .trim()
    .toLowerCase();
  for (const card of document.querySelectorAll(".kanban-card[data-task-search]")) {
    card.hidden = Boolean(needle) && !card.dataset.taskSearch.includes(needle);
  }
}

function projectTaskSteeringHtml() {
  return `<h4>Send feedback to this Task</h4><p>Generation-fenced feedback, not an exact question answer or approval. For those actions, open <code>/task &lt;ref&gt;</code> then <code>/reply &lt;ref&gt; &lt;text&gt;</code> in Console, or reply to the exact Telegram question/proposal card. Refresh stale cards; feedback does not complete work or amend its scope.</p><textarea id="kanban-steer-text" class="kanban-steer-text" placeholder="Send a message or guidance for this Task..." oninput="delete this.dataset.idempotencyKey"></textarea>
    <div class="kanban-steer-actions"><button onclick="sendProjectSteering()">Send message</button></div>
    <div id="kanban-steer-status" class="kanban-steer-status"></div>`;
}

function selectedTaskForSteering() {
  const board = projectTaskBoard;
  return board && projectTaskBoardIsCurrent(board) && !board.task?.terminal ? board.task : null;
}

async function sendProjectSteering() {
  const textarea = document.getElementById("kanban-steer-text");
  const status = document.getElementById("kanban-steer-status");
  const message = String(textarea?.value || "").trim();
  const task = selectedTaskForSteering();
  if (!message || !task || textarea?.disabled) {
    if (status && !textarea?.disabled) status.textContent = "Select a Task and enter a message first.";
    return;
  }
  textarea.disabled = true;
  if (status) status.textContent = "Submitting…";
  const idempotencyKey =
    textarea.dataset.idempotencyKey ||
    globalThis.crypto?.randomUUID?.() ||
    `steer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  textarea.dataset.idempotencyKey = idempotencyKey;
  try {
    const res = await fetch("/api/task/input", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        appId: task.appId,
        taskId: task.taskId,
        expectedGeneration: task.generation,
        message,
        idempotencyKey,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.accepted !== true) throw new Error(body.error || `HTTP ${res.status}`);
    textarea.value = "";
    delete textarea.dataset.idempotencyKey;
    if (status)
      status.textContent = body.eventId
        ? `Accepted as event ${body.eventId} for generation ${body.generation ?? task.generation}.`
        : "Accepted by Task inbox.";
  } catch (error) {
    if (status) status.textContent = `Failed: ${error.message}`;
  } finally {
    textarea.disabled = false;
  }
}
