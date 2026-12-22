// Read projections only. A Task needing attention is not necessarily asking the human.
const workFilters = {
  Active: ['running', 'pending', 'attention', 'waiting'],
  Attention: ['attention'],
  Running: ['running'],
  Queued: ['pending'],
  Waiting: ['waiting'],
  Closed: ['closed'],
};
let workFilter = 'Active';
let workCursor = '';
let decisionsCursor = '';
let operationsRead = 0;
let operationsTimer;
let loadedAppIds;
const stackedOverview = matchMedia('(max-width: 940px)');
stackedOverview.addEventListener('change', () => {
  if (currentTab === 'live') scheduleOperationsRefresh();
});

function labelAlertScopes() {
  for (const alert of document.querySelectorAll('#liveness-panel [data-alert-app]')) {
    const id = alert.dataset.alertApp;
    alert.classList.toggle('ops-unloaded', !!id && !!loadedAppIds && !loadedAppIds.has(id));
  }
}

function scheduleOperationsRefresh() {
  if (operationsTimer) return;
  operationsTimer = setTimeout(() => {
    operationsTimer = null;
    if (currentTab === 'live') loadOperations();
  }, 500);
}

function refreshOverview() {
  loadOperations();
  loadLiveness();
  loadWorkflowOverview();
  loadTopDownOverview();
}

function taskBoardHref(appId, taskId) {
  const params = new URLSearchParams({ appId });
  if (taskId) params.set('task', taskId);
  return `/projects/${encodeURIComponent(appId + '.app')}/tasks?${params}`;
}

function operatorTaskRow(task, decision) {
  const target = decision && task.humanAction?.task || task;
  const text = decision ? task.humanAction?.requestedAction : task.outcome;
  const stamp = decision ? task.humanAction?.since : task.updatedAt;
  const label = decision ? 'Requested' : 'Updated';
  return `<a class="ops-row${decision ? ' ops-question' : ''}" href="${attrEsc(taskBoardHref(target.appId, target.taskId))}" title="${attrEsc(text || task.outcome)}">
    <span class="ops-identity"><strong>${esc(target.appId)}</strong><code>${esc(target.ref)}</code></span>
    ${decision ? '' : `<span class="ops-state" data-state="${attrEsc(task.status)}">${esc(task.status)}</span>`}
    <span class="ops-copy"><strong>${esc(text || task.outcome)}</strong>
      ${!decision && task.summary ? `<span>${esc(task.summary)}</span>` : ''}
    </span>
    <span class="ops-age" title="${label}: ${attrEsc(healthTime(stamp))}">${esc(timeAgo(stamp))}</span>
    <span class="ops-chevron" aria-hidden="true">›</span>
  </a>`;
}

function appActivity(apps) {
  const states = [['runningTasks', 'Running'], ['queuedTasks', 'Queued'], ['waitingTasks', 'Waiting'], ['attentionTasks', 'Attention']];
  const totals = states.map(([key]) => apps.every(app => Number.isInteger(app[key]))
    ? apps.reduce((sum, app) => sum + app[key], 0) : null);
  const distribution = apps.length && !totals.includes(null) ? `<div class="ops-distribution">
    <div class="ops-totals">${states.map(([key, label], i) => `<span class="${key}"><b>${totals[i]}</b>${label}</span>`).join('')}</div>
    <div class="ops-bar" aria-hidden="true">${states.map(([key], i) => totals[i] ? `<span class="${key}" style="flex:${totals[i]}"></span>` : '').join('')}</div>
  </div>` : '';
  return `<div class="ops-head"><h3>Loaded Apps <span class="ops-count">${apps.length}</span></h3><a href="/projects">Projects →</a></div>
    ${distribution}
    ${apps.length ? `<button type="button" id="app-breakdown" aria-controls="ops-matrix" aria-expanded="false">Work by App</button>
    <table class="ops-matrix" id="ops-matrix"><thead><tr><th>App / owner</th>${states.map(([, label]) => `<th>${label}</th>`).join('')}</tr></thead>
    <tbody>${apps.map(app => `<tr><th scope="row"><a href="${attrEsc(taskBoardHref(app.id))}">${esc(app.id)}</a>
      ${app.owner && app.owner !== app.id ? `<small>${esc(app.owner)}</small>` : ''}</th>${states.map(([key]) =>
        `<td class="${app[key] > 0 ? key : ''}">${esc(app[key] ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody></table>`
      : '<p class="health-note">No Apps loaded.</p>'}
    <div class="ops-foot">Excludes idle and closed Tasks · <a href="/events">Event delivery →</a></div>`;
}

function taskPage(result, loaded, decision) {
  const cursor = decision ? decisionsCursor : workCursor;
  const page = result.value;
  const valid = result.status === 'fulfilled' && Array.isArray(page?.items) &&
    page.items.every(task => task?.appId && task.taskId && (!decision || task.humanAction?.requestedAction));
  const head = decision
    ? `<h3>Needs you ${valid && Number.isInteger(page.total) ? `<span class="ops-count">${page.total}</span>` : ''}</h3>`
    : `<h3>Task activity</h3><div class="ops-filters" role="group" aria-label="Task state">${Object.keys(workFilters).map(name =>
      `<button type="button" aria-pressed="${name === workFilter}" data-filter="${name}">${name}</button>`).join('')}</div>`;
  const title = `<div class="ops-head">${head}</div>`;
  if (!valid) return `${title}<p role="alert" class="health-warning">Task read unavailable: ${esc(result.reason?.message || 'Invalid page')}</p>
    ${cursor ? '<button type="button" data-cursor="">Newest</button>' : ''}`;
  const current = [], unloaded = [];
  for (const task of page.items) {
    const rows = loaded && !loaded.has(task.appId) ? unloaded : current;
    rows.push(operatorTaskRow(task, decision));
  }
  const more = decision ? current.splice(stackedOverview.matches ? 1 : 3) : [];
  const other = (more.length ? `<details class="ops-away" id="more-decisions"><summary>${more.length} more ${more.length === 1 ? 'decision' : 'decisions'}</summary>${more.join('')}</details>` : '') +
    (unloaded.length ? `<details class="ops-away" id="${decision ? 'inactive-decisions' : 'inactive-work'}"><summary>Apps not loaded · ${unloaded.length} on this page</summary>
    ${unloaded.join('')}</details>` : '');
  const empty = decision ? 'No human decisions requested.' : 'No Tasks in this view.';
  const note = decision ? 'Human requests only' : workFilter === 'Closed' ? 'Closure is not proof of fulfillment' : 'Newest changes first';
  return `${title}${current.join('')}${other}${page.items.length ? '' : `<p class="health-note">${empty}</p>`}
    <div class="ops-foot health-note">${note} · ${loaded ? 'All Apps' : 'App status unavailable'} · Read ${esc(new Date().toLocaleTimeString())}
      ${cursor ? '<button type="button" data-cursor="">Newest</button>' : ''}
      ${page.nextCursor ? `<button type="button" data-cursor="${attrEsc(page.nextCursor)}">Next →</button>` : ''}
    </div>`;
}

async function loadOperations() {
  clearTimeout(operationsTimer);
  operationsTimer = null;
  const read = ++operationsRead;
  const tasks = new URLSearchParams({ allApps: 'true', limit: '20' });
  for (const status of workFilters[workFilter]) tasks.append('status', status);
  if (workFilter === 'Closed') tasks.set('includeDone', 'true');
  if (workCursor) tasks.set('cursor', workCursor);
  const decisions = new URLSearchParams({ allApps: 'true', humanActionOnly: 'true', limit: '10' });
  if (decisionsCursor) decisions.set('cursor', decisionsCursor);
  const [ready, catalog, actions, work] = await Promise.allSettled([
    readHealthJson('/api/readiness'), readHealthJson('/api/apps'),
    readHealthJson('/api/tasks?' + decisions), readHealthJson('/api/tasks?' + tasks),
  ]);
  if (currentTab !== 'live' || read !== operationsRead) return;
  const host = document.getElementById('ops-readiness');
  host.dataset.ok = String(ready.value?.ready === true);
  host.textContent = ready.value?.ready === true ? 'API ready' : ready.value?.ready === false ? 'API not ready' : 'Readiness unavailable';
  const apps = Array.isArray(catalog.value) && catalog.value.every(app => app?.id) ? catalog.value : null;
  loadedAppIds = apps && new Set(apps.map(a => a.id));
  labelAlertScopes();
  const appPanel = document.getElementById('ops-apps');
  const breakdown = document.getElementById('app-breakdown')?.getAttribute('aria-expanded');
  appPanel.innerHTML = apps ? appActivity(apps) : '<p role="alert" class="health-warning">Loaded Apps unavailable</p>';
  if (breakdown === 'true') document.getElementById('app-breakdown')?.setAttribute('aria-expanded', 'true');
  for (const [id, result, decision] of [['ops-decisions', actions, true], ['overview-tasks', work, false]]) {
    const panel = document.getElementById(id);
    const expanded = [...panel.querySelectorAll('details[open]')].map(node => node.id);
    const focused = panel.contains(document.activeElement) ? document.activeElement : null;
    panel.innerHTML = taskPage(result, loadedAppIds, decision);
    for (const details of panel.querySelectorAll('details')) details.open = expanded.includes(details.id);
    if (focused) {
      const next = [...panel.querySelectorAll('a,button,summary')].find(el =>
        el.tagName === focused.tagName && el.href === focused.href && el.dataset.filter === focused.dataset.filter &&
        el.dataset.cursor === focused.dataset.cursor && el.closest('details')?.id === focused.closest('details')?.id);
      next?.focus({ preventScroll: true });
    }
  }
}

document.getElementById('dashboard').addEventListener('click', event => {
  if (event.target.id === 'app-breakdown') {
    const button = event.target;
    button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
    return;
  }
  const button = event.target.closest('button[data-filter],button[data-cursor]');
  if (!button) return;
  if (button.dataset.filter) workFilter = button.dataset.filter;
  if (button.closest('#ops-decisions')) decisionsCursor = button.dataset.cursor;
  else workCursor = button.dataset.cursor || '';
  loadOperations();
});
