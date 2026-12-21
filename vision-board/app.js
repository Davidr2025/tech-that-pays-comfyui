// ===== tiny API helper =====
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...options.headers }
  });
  if (res.status === 401) {
    window.location.href = "/login.html";
    throw new Error("Not signed in");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

// ===== state =====
let state = { projects: [], notes: [], activity: [], sessionsInbox: [], usage: null, tasks: [], companies: [], search: "" };

// ===== skill runs (client-only, Managed Agents pilot) =====
// receipts/research/start-production each need their own MCP server + vault
// credential (Google Drive, VidIQ, Airtable) before they can run this way --
// customer-engine-builder needs none of that, so it's the pilot.
const SKILLS = [
  {
    key: "customer-engine-builder",
    label: "Customer Engine Builder",
    icon: "🚀",
    description: "Build a complete offer + sales system (Million Dollar Message, Product Roadmap, SCRIPT, VSL) from a short description."
  }
];

const SKILL_RUNS_KEY = "vb-skill-runs";
function loadSkillRuns() {
  try {
    return JSON.parse(localStorage.getItem(SKILL_RUNS_KEY) || "{}");
  } catch {
    return {};
  }
}
function saveSkillRuns() {
  localStorage.setItem(SKILL_RUNS_KEY, JSON.stringify(skillRuns));
}
// key -> { sessionId, status, text, consoleUrl, error }. Persisted so a page
// refresh doesn't lose track of a run that's still going.
let skillRuns = loadSkillRuns();
const skillPollTimers = {};

// ===== formatting helpers =====
const money = (n) =>
  n || n === 0 ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n) : null;

function relTime(iso) {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day === 1) return "yesterday";
  if (day < 7) return `${day}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function statusMeta(status) {
  if (status === "On Hold") return { cls: "on-hold", label: "On Hold" };
  if (status === "Abandoned") return { cls: "abandoned", label: "Abandoned" };
  if (status === "Completed") return { cls: "completed", label: "Completed" };
  if (status === "New") return { cls: "new", label: "New" };
  return { cls: "active", label: "Active" };
}
const PROJECT_STATUSES = ["New", "Active", "On Hold", "Abandoned", "Completed"];

function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function nl2br(s) {
  return escapeHtml(s).replace(/\n/g, "<br>");
}

function matchesSearch(project) {
  if (!state.search) return true;
  const haystack = [project.name, project.winning, project.nextMove, project.blockers, project.notes]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(state.search);
}
function noteMatchesSearch(note) {
  if (!state.search) return true;
  return (note.note || "").toLowerCase().includes(state.search);
}

// ===== render =====
function render() {
  renderGlance();
  renderPriorities();
  renderInbox();
  renderPresent();
  renderFuture();
  renderCompleted();
  renderNotes();
  renderActivity();
  renderCeoViewsNav();
  renderSkills();
}

function renderInbox() {
  const list = document.getElementById("inboxList");
  const items = state.sessionsInbox;
  if (!items.length) {
    list.innerHTML = `<div class="empty">Nothing stuck right now — every session either shipped or is still actively running.</div>`;
    return;
  }
  list.innerHTML = items
    .map((s) => {
      const days = Math.max(0, Math.floor((Date.now() - new Date(s.lastActive).getTime()) / 86400000));
      return `
      <div class="frow">
        <div class="frow-main">
          <h4>${escapeHtml(s.title)} <span class="pill ${s.status === "Blocked" ? "blocked" : "watch"}"><span class="dot"></span>${escapeHtml(s.status)}</span></h4>
          <p>${escapeHtml(s.needsAction)}</p>
          <p style="color:var(--muted);font-size:11.5px;margin-top:4px">Waiting ${days} day${days === 1 ? "" : "s"}</p>
        </div>
      </div>`;
    })
    .join("");
}

function renderGlance() {
  const present = state.projects.filter((p) => p.section === "Present");
  const future = state.projects.filter((p) => p.section === "Future");
  const attention = present.filter((p) => p.status === "On Hold" || (p.blockers && p.blockers.trim() && p.blockers !== "None noted yet.")).length;

  document.getElementById("todayDate").textContent = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric"
  });

  document.getElementById("glance").innerHTML = `
    <div class="glance-chip"><span class="n">${present.length}</span><span class="l">present builds</span></div>
    <div class="glance-chip"><span class="n">${future.length}</span><span class="l">future ideas</span></div>
    <div class="glance-chip ${attention ? "alert" : ""}"><span class="n">${attention}</span><span class="l">need attention</span></div>
    ${usageChipHtml()}
  `;
}

function timeUntil(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "now";
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min}m`;
  return `${Math.round(min / 60)}h`;
}

// Best-effort: reads Claude Code session metadata as a proxy for account
// usage (see api/usage.js), not an official usage meter -- the tooltip
// says so plainly, but "approaching"/"blocked" still alert visually since
// that's the whole point of tracking this.
function usageChipHtml() {
  const u = state.usage;
  if (!u) return "";
  const label = u.status === "allowed" ? "Claude usage OK" : u.status === "approaching" ? "Claude usage: near limit" : "Claude usage: blocked";
  return `<div class="glance-chip ${u.status !== "allowed" ? "alert" : ""}" title="Best-effort proxy, checked ${relTime(u.checkedAt)} -- not an official usage meter">
    <span class="n" style="font-size:14px">${escapeHtml(label)}</span>
    <span class="l">resets in ${timeUntil(u.resetsAt)}</span>
  </div>`;
}

// Top 3 Priorities: any non-completed build from anywhere on the board can
// be pinned into one of 3 slots via Priority Rank on its own record. Only
// one build holds a given rank at a time -- the API clears the previous
// holder when a new one is picked.
function renderPriorities() {
  const grid = document.getElementById("prioritiesGrid");
  const pickable = state.projects.filter((p) => p.section !== "Completed").sort((a, b) => a.name.localeCompare(b.name));

  grid.innerHTML = [1, 2, 3]
    .map((rank) => {
      const current = state.projects.find((p) => p.priorityRank === rank);
      const options = pickable
        .map((p) => `<option value="${p.id}" ${current?.id === p.id ? "selected" : ""}>${escapeHtml(p.name)}</option>`)
        .join("");
      return `
      <div class="priority-slot">
        <div class="priority-rank">Priority ${rank}</div>
        <select data-action="setPriority" data-rank="${rank}">
          <option value="">— pick a build —</option>
          ${options}
        </select>
        ${
          current
            ? `<div class="priority-preview">
                ${current.nextMove ? `<div class="priority-next">${escapeHtml(current.nextMove)}</div>` : `<div class="priority-next" style="color:var(--muted)">No next move noted yet.</div>`}
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");
}

// Anything without a Parent Company falls into General rather than being
// left unlabeled. Group order (across all sections alike) and item order
// within a group are both fully David-controlled via the move up/down
// buttons -- see swapCompanySortOrder / swapProjectSortOrder.
const GENERAL_COMPANY = "General";

function companySortOrder(name) {
  const match = state.companies.find((c) => c.name === name);
  return match ? match.sortOrder : 500; // unseeded company names sort just ahead of General (9999)
}

function groupByCompany(items) {
  const groups = new Map();
  for (const p of items) {
    const company = (p.parentCompany || "").trim() || GENERAL_COMPANY;
    if (!groups.has(company)) groups.set(company, []);
    groups.get(company).push(p);
  }
  const labels = Array.from(groups.keys()).sort((a, b) => companySortOrder(a) - companySortOrder(b) || a.localeCompare(b));
  return labels.map((label) => ({
    label,
    items: [...groups.get(label)].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
  }));
}

async function swapProjectSortOrder(a, b) {
  await Promise.all([
    api("/api/projects", { method: "PATCH", body: JSON.stringify({ id: a.id, sortOrder: b.sortOrder ?? 0 }) }),
    api("/api/projects", { method: "PATCH", body: JSON.stringify({ id: b.id, sortOrder: a.sortOrder ?? 0 }) })
  ]);
}

async function swapCompanySortOrder(a, b) {
  await Promise.all([
    api("/api/companies", { method: "PATCH", body: JSON.stringify({ id: a.id, sortOrder: b.sortOrder }) }),
    api("/api/companies", { method: "PATCH", body: JSON.stringify({ id: b.id, sortOrder: a.sortOrder }) })
  ]);
}

// A company name typed into the project modal may not have a Companies
// record yet -- create one (appended just before General) the first time
// it's needed for a group-order swap.
async function ensureCompanyRecord(name) {
  const existing = state.companies.find((c) => c.name === name);
  if (existing) return existing;
  const record = await api("/api/companies", { method: "POST", body: JSON.stringify({ name }) });
  state.companies.push(record);
  return record;
}

const SECTION_LABEL = { present: "Present", future: "Future", completed: "Completed" };

// Recomputes the same grouped view renderPresent/Future/Completed just drew,
// so a move button always swaps with whichever neighbor is actually visible.
function currentGroups(sectionKey) {
  const items = state.projects.filter((p) => p.section === SECTION_LABEL[sectionKey] && matchesSearch(p));
  return groupByCompany(items);
}

function currentGroupItems(project) {
  const groups = currentGroups(Object.keys(SECTION_LABEL).find((k) => SECTION_LABEL[k] === project.section));
  const company = (project.parentCompany || "").trim() || GENERAL_COMPANY;
  const group = groups.find((g) => g.label === company);
  return group ? group.items : [];
}

// Collapsed company groups persist across reloads so "focus on one
// company" sticks instead of resetting every time the board loads.
const COLLAPSED_GROUPS_KEY = "vb-collapsed-groups";
function loadCollapsedGroups() {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_GROUPS_KEY) || "[]"));
  } catch {
    return new Set();
  }
}
function saveCollapsedGroups(set) {
  localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...set]));
}
const collapsedGroups = loadCollapsedGroups();

// Which scratchpad note (if any) is currently showing its edit textarea
// instead of static text. Purely a UI concern -- never persisted.
let editingNoteId = null;

function renderGroupedSection(groups, itemRenderer, { sectionKey, wrapperClass }) {
  return groups
    .map((group, gi) => {
      const groupKey = `${sectionKey}::${group.label}`;
      const collapsed = collapsedGroups.has(groupKey);
      const items = group.items.map((item, ii) => itemRenderer(item, ii === 0, ii === group.items.length - 1)).join("");
      return `
      <div class="group-header-row">
        <button type="button" class="group-header" data-toggle-group="${escapeHtml(groupKey)}" aria-expanded="${!collapsed}">
          <span class="group-chevron">${collapsed ? "▸" : "▾"}</span>
          <span class="group-label">${escapeHtml(group.label)}</span>
        </button>
        <div class="group-move-actions">
          <button type="button" class="icon-btn" data-action="moveGroupUp" data-section="${sectionKey}" data-company="${escapeHtml(group.label)}" title="Move company up" ${gi === 0 ? "disabled" : ""}>▲</button>
          <button type="button" class="icon-btn" data-action="moveGroupDown" data-section="${sectionKey}" data-company="${escapeHtml(group.label)}" title="Move company down" ${gi === groups.length - 1 ? "disabled" : ""}>▼</button>
        </div>
      </div>
      <div class="${wrapperClass}" style="margin-bottom:16px${collapsed ? ";display:none" : ""}">${items}</div>`;
    })
    .join("");
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-toggle-group]");
  if (!btn) return;
  const key = btn.dataset.toggleGroup;
  const body = btn.closest(".group-header-row").nextElementSibling;
  const nowCollapsed = body.style.display !== "none";
  body.style.display = nowCollapsed ? "none" : "";
  btn.setAttribute("aria-expanded", String(!nowCollapsed));
  btn.querySelector(".group-chevron").textContent = nowCollapsed ? "▸" : "▾";
  if (nowCollapsed) collapsedGroups.add(key);
  else collapsedGroups.delete(key);
  saveCollapsedGroups(collapsedGroups);
});

function taskListHtml(businessId) {
  const tasks = state.tasks.filter((t) => t.businessId === businessId);
  const rows = tasks
    .map(
      (t) => `
    <label class="task-row ${t.done ? "task-done" : ""}">
      <input type="checkbox" data-action="toggleTask" data-id="${t.id}" ${t.done ? "checked" : ""}>
      <span>${escapeHtml(t.task)}</span>
      <button type="button" class="task-delete" data-action="deleteTask" data-id="${t.id}" title="Delete task">✕</button>
    </label>`
    )
    .join("");
  return `
  <div class="task-list" data-business-id="${businessId}">
    ${rows}
    <div class="task-add-row">
      <input type="text" class="task-add-input" data-business-id="${businessId}" placeholder="+ Add task">
    </div>
  </div>`;
}

function moveButtonsHtml(id, isFirst, isLast) {
  return `
  <button type="button" class="icon-btn" data-action="moveItemUp" data-id="${id}" title="Move up" ${isFirst ? "disabled" : ""}>▲</button>
  <button type="button" class="icon-btn" data-action="moveItemDown" data-id="${id}" title="Move down" ${isLast ? "disabled" : ""}>▼</button>`;
}

// A financial dashboard (company-financials.html) is different from a
// generic CEO View (e.g. Tech That Pays' production pipeline) -- give it
// its own unmissable tile up front instead of a button buried on the
// business's regular card.
function financialDashboardTile(p) {
  if (!p.ceoViewUrl || !p.ceoViewUrl.startsWith("/company-financials.html")) return "";
  return `
  <a class="pcard fin-tile" href="${escapeHtml(p.ceoViewUrl)}" data-id="fin-${p.id}">
    <div class="pcard-top"><h3>💵 Financial Dashboard</h3></div>
    <div class="pcard-text">Income, expenses, MoM/YoY trends, and the log form for ${escapeHtml(p.name)}.</div>
    <div class="pcard-actions"><span class="btn btn-primary btn-sm">Open →</span></div>
  </a>`;
}

function presentCard(p, isFirst, isLast) {
  const s = statusMeta(p.status);
  const cur = money(p.currentRevenue);
  const tgt = money(p.targetRevenue);
  return `
  ${financialDashboardTile(p)}
  <div class="pcard status-${s.cls}" data-id="${p.id}">
    <div class="pcard-top">
      <h3>${escapeHtml(p.name)}</h3>
      <div class="pcard-top-actions">
        ${moveButtonsHtml(p.id, isFirst, isLast)}
        <span class="pill ${s.cls}"><span class="dot"></span>${s.label}</span>
      </div>
    </div>
    ${p.winning ? `<div class="pcard-row"><div class="pcard-label">Winning looks like</div><div class="pcard-text">${nl2br(p.winning)}</div></div>` : ""}
    ${p.nextMove ? `<div class="pcard-row"><div class="pcard-label">Next move</div><div class="pcard-text">${nl2br(p.nextMove)}</div></div>` : ""}
    ${p.blockers && p.blockers !== "None noted yet." ? `<div class="pcard-row"><div class="pcard-label">Blocking it</div><div class="pcard-text">${nl2br(p.blockers)}</div></div>` : ""}
    ${
      cur || tgt
        ? `<div class="pcard-financials">
            ${cur ? `<div class="fin-block"><div class="n">${cur}/mo</div><div class="l">current</div></div>` : ""}
            ${tgt ? `<div class="fin-block"><div class="n">${tgt}/mo</div><div class="l">target</div></div>` : ""}
          </div>`
        : ""
    }
    <div class="pcard-row"><div class="pcard-label">Tasks</div>${taskListHtml(p.id)}</div>
    <div class="pcard-actions">
      ${p.ceoViewUrl && !p.ceoViewUrl.startsWith("/company-financials.html") ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(p.ceoViewUrl)}">CEO View →</a>` : ""}
      <button class="btn btn-ghost btn-sm" data-action="edit" data-id="${p.id}">Edit</button>
      <button class="btn btn-ghost btn-sm" data-action="delete" data-id="${p.id}">Complete / Remove</button>
    </div>
  </div>`;
}

function renderPresent() {
  const grid = document.getElementById("presentGrid");
  const items = state.projects.filter((p) => p.section === "Present" && matchesSearch(p));

  if (!items.length) {
    grid.innerHTML = `<div class="empty">${
      state.search ? "Nothing in Present Builds matches that search." : "No present builds yet. Click “+ New present build” to add the first thing you're actually working on."
    }</div>`;
    return;
  }

  grid.innerHTML = renderGroupedSection(groupByCompany(items), presentCard, { sectionKey: "present", wrapperClass: "card-grid" });
}

function futureRow(p, isFirst, isLast) {
  const s = statusMeta(p.status);
  const isFinDashboard = p.ceoViewUrl && p.ceoViewUrl.startsWith("/company-financials.html");
  return `
  ${financialDashboardTile(p)}
  <div class="frow" data-id="${p.id}">
    <div class="frow-main">
      <h4>${escapeHtml(p.name)} <span class="pill ${s.cls}"><span class="dot"></span>${s.label}</span></h4>
      ${p.winning ? `<p>${escapeHtml(p.winning)}</p>` : ""}
      ${taskListHtml(p.id)}
    </div>
    <div class="frow-actions">
      ${moveButtonsHtml(p.id, isFirst, isLast)}
      ${p.ceoViewUrl && !isFinDashboard ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(p.ceoViewUrl)}">CEO View →</a>` : ""}
      <button class="btn btn-primary btn-sm" data-action="promote" data-id="${p.id}">Promote →</button>
      <button class="btn btn-ghost btn-sm" data-action="edit" data-id="${p.id}">Edit</button>
      <button class="btn btn-danger btn-sm" data-action="delete" data-id="${p.id}">Delete</button>
    </div>
  </div>`;
}

function renderFuture() {
  const list = document.getElementById("futureList");
  const items = state.projects.filter((p) => p.section === "Future" && matchesSearch(p));

  if (!items.length) {
    list.innerHTML = `<div class="empty">${
      state.search ? "Nothing in Future Builds matches that search." : "No future ideas yet. Click “+ New idea” to start carrying it here instead of just in your head."
    }</div>`;
    return;
  }

  list.innerHTML = renderGroupedSection(groupByCompany(items), futureRow, { sectionKey: "future", wrapperClass: "future-list" });
}

function completedRow(p, isFirst, isLast) {
  return `
  <div class="frow" data-id="${p.id}">
    <div class="frow-main">
      <h4>${escapeHtml(p.name)}</h4>
      ${p.winning ? `<p>${escapeHtml(p.winning)}</p>` : ""}
    </div>
    <div class="frow-actions">
      ${moveButtonsHtml(p.id, isFirst, isLast)}
      <button class="btn btn-primary btn-sm" data-action="reopen" data-id="${p.id}">Reopen →</button>
      <button class="btn btn-danger btn-sm" data-action="deleteCompleted" data-id="${p.id}">Delete</button>
    </div>
  </div>`;
}

function renderCompleted() {
  const list = document.getElementById("completedList");
  const items = state.projects.filter((p) => p.section === "Completed" && matchesSearch(p));

  if (!items.length) {
    list.innerHTML = `<div class="empty">${
      state.search ? "Nothing in Completed Builds matches that search." : "Nothing marked completed yet — finished present builds land here."
    }</div>`;
    return;
  }

  list.innerHTML = renderGroupedSection(groupByCompany(items), completedRow, { sectionKey: "completed", wrapperClass: "future-list" });
}

function renderNotes() {
  const list = document.getElementById("noteList");
  const items = state.notes.filter(noteMatchesSearch);

  if (!items.length) {
    list.innerHTML = `<div class="empty">${state.search ? "No scratchpad notes match that search." : "Nothing dumped here yet."}</div>`;
    return;
  }

  list.innerHTML = items
    .map((n) => {
      if (n.id === editingNoteId) {
        return `
        <div class="note editing" data-id="${n.id}">
          <div style="flex:1">
            <textarea class="note-edit-input" data-id="${n.id}">${escapeHtml(n.note)}</textarea>
          </div>
          <div class="note-actions">
            <button class="btn btn-primary btn-sm" data-action="saveNoteEdit" data-id="${n.id}">Save</button>
            <button class="btn btn-ghost btn-sm" data-action="cancelNoteEdit" data-id="${n.id}">Cancel</button>
          </div>
        </div>`;
      }
      return `
      <div class="note ${n.pinned ? "pinned" : ""}" data-id="${n.id}">
        <div style="flex:1">
          <div class="note-text">${nl2br(n.note)}</div>
          <div class="note-meta">${relTime(n.createdTime)}</div>
        </div>
        <div class="note-actions">
          <button class="icon-btn" data-action="editNote" data-id="${n.id}" title="Edit">✎</button>
          <button class="icon-btn" data-action="pin" data-id="${n.id}" title="${n.pinned ? "Unpin" : "Pin"}">${n.pinned ? "★" : "☆"}</button>
          <button class="icon-btn" data-action="deleteNote" data-id="${n.id}" title="Delete">✕</button>
        </div>
      </div>`;
    })
    .join("");

  if (editingNoteId) {
    const textarea = list.querySelector(`.note-edit-input[data-id="${editingNoteId}"]`);
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }
  }
}

function renderActivity() {
  const list = document.getElementById("activityList");
  if (!state.activity.length) {
    list.innerHTML = `<div class="empty">Nothing logged yet — every add, edit, promotion, and note will show up here automatically.</div>`;
    return;
  }
  list.innerHTML = state.activity
    .map(
      (a) => `
      <div class="arow">
        <div class="atype">${escapeHtml(a.type || "")}</div>
        <div class="amsg">${escapeHtml(a.message)}</div>
        <div class="awhen">${relTime(a.createdTime)}</div>
      </div>`
    )
    .join("");
}

const SKILL_STATUS_LABEL = { running: "Running…", done: "Done", failed: "Failed" };

function renderSkills() {
  const grid = document.getElementById("skillsGrid");
  grid.innerHTML = SKILLS.map((s) => {
    const run = skillRuns[s.key];
    const running = run && run.status === "running";
    let resultHtml = "";
    if (run) {
      resultHtml = `<div class="skill-status status-${run.status}">${SKILL_STATUS_LABEL[run.status] || run.status}${run.error ? `: ${escapeHtml(run.error)}` : ""}</div>`;
      if (run.text) resultHtml += `<div class="skill-result">${nl2br(run.text)}</div>`;
      if (run.consoleUrl) resultHtml += `<a class="skill-console-link" href="${escapeHtml(run.consoleUrl)}" target="_blank" rel="noopener">Watch live in Console →</a>`;
    }
    return `
    <div class="skill-card" data-skill="${s.key}">
      <div class="skill-icon">${s.icon}</div>
      <h3>${escapeHtml(s.label)}</h3>
      <div class="pcard-text">${escapeHtml(s.description)}</div>
      ${resultHtml}
      <div class="pcard-actions">
        <button type="button" class="btn btn-primary btn-sm" data-action="openSkillRun" data-key="${s.key}" ${running ? "disabled" : ""}>
          ${running ? "Running…" : "Run →"}
        </button>
      </div>
    </div>`;
  }).join("");
}

// ===== run skill modal =====
const skillRunModal = document.getElementById("skillRunModal");
const skillRunForm = document.getElementById("skillRunForm");

function openSkillRunModal(key) {
  const skill = SKILLS.find((s) => s.key === key);
  if (!skill) return;
  document.getElementById("skillRunTitle").textContent = `Run: ${skill.label}`;
  document.getElementById("skillRunKey").value = key;
  document.getElementById("skillRunInput").value = "";
  skillRunModal.classList.remove("hidden");
}
function closeSkillRunModal() {
  skillRunModal.classList.add("hidden");
}
document.getElementById("skillRunCancelBtn").addEventListener("click", closeSkillRunModal);

skillRunForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = document.getElementById("skillRunKey").value;
  const input = document.getElementById("skillRunInput").value.trim();
  if (!input) return;
  closeSkillRunModal();

  skillRuns[key] = { status: "running" };
  saveSkillRuns();
  renderSkills();

  try {
    const { sessionId, consoleUrl } = await api("/api/skills-run", { method: "POST", body: JSON.stringify({ skill: key, input }) });
    skillRuns[key] = { sessionId, status: "running", consoleUrl };
    saveSkillRuns();
    renderSkills();
    pollSkillRun(key, sessionId);
  } catch (err) {
    skillRuns[key] = { status: "failed", error: err.message };
    saveSkillRuns();
    renderSkills();
  }
});

function pollSkillRun(key, sessionId) {
  clearTimeout(skillPollTimers[key]);
  const poll = async () => {
    try {
      const data = await api(`/api/skills-status?sessionId=${encodeURIComponent(sessionId)}`);
      skillRuns[key] = { sessionId, status: data.status, text: data.text, consoleUrl: data.consoleUrl, error: data.error };
      saveSkillRuns();
      renderSkills();
      if (data.status === "running") skillPollTimers[key] = setTimeout(poll, 5000);
    } catch (err) {
      skillRuns[key] = { ...skillRuns[key], status: "failed", error: err.message };
      saveSkillRuns();
      renderSkills();
    }
  };
  poll();
}

// Resume polling any run that was still going when the page last closed.
for (const [key, run] of Object.entries(skillRuns)) {
  if (run.status === "running" && run.sessionId) pollSkillRun(key, run.sessionId);
}

// Builds the sidebar "CEO Views" tree from real project data: one
// collapsible entry per company, expanding to that company's projects.
// Only projects with a CEO View URL are clickable -- others show as plain
// text so it's clear no dashboard exists for them yet.
function renderCeoViewsNav() {
  const nav = document.getElementById("ceoViewsNav");
  const groups = groupByCompany(state.projects.filter((p) => p.section !== "Completed"));
  if (!groups.length) {
    nav.innerHTML = `<li style="padding:9px 10px;color:var(--muted);font-size:12.5px">No projects yet</li>`;
    return;
  }
  nav.innerHTML = groups
    .map((group) => {
      const rows = group.items
        .map((p) =>
          p.ceoViewUrl
            ? `<li><a href="${escapeHtml(p.ceoViewUrl)}">${escapeHtml(p.name)} <span class="ext">↗</span></a></li>`
            : `<li><span class="navlink-disabled">${escapeHtml(p.name)}</span></li>`
        )
        .join("");
      return `
      <li class="nav-company">
        <details>
          <summary>${escapeHtml(group.label)}</summary>
          <ul class="navlinks nav-sublist">${rows}</ul>
        </details>
      </li>`;
    })
    .join("");
}

// ===== Agent Hub card =====
// Loaded on its own, so the rest of the board still shows if the hub's database is unreachable.
// Reading this does not mark anything seen: only opening the Agent Hub page does.
async function loadHub() {
  const list = document.getElementById("hubList");
  const glance = document.getElementById("hubGlance");
  let s;
  try {
    s = await api("/api/hub?r=/summary");
  } catch (e) {
    glance.innerHTML = "";
    list.innerHTML = `<div class="empty">Agent Hub isn't reachable right now (${escapeHtml(e.message)}).</div>`;
    return;
  }
  const ago = (t) => {
    const m = Math.floor((Date.now() - new Date(t).getTime()) / 60000);
    return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
  };
  glance.innerHTML = `
    <div class="glance-chip ${s.approvals_waiting ? "alert" : ""}"><span class="n">${s.approvals_waiting}</span><span class="l">approval${s.approvals_waiting === 1 ? "" : "s"} waiting</span></div>
    <div class="glance-chip"><span class="n">${s.unread}</span><span class="l">new repl${s.unread === 1 ? "y" : "ies"}</span></div>
    <div class="glance-chip"><span class="n">${s.agents?.active_today ?? 0}/${s.agents?.total ?? 0}</span><span class="l">agents active today</span></div>`;
  if (!s.agents?.total) {
    list.innerHTML = `<div class="empty">No assistants connected yet. <a href="/agents.html#agents">Add Duet, Grok or Muse</a> and paste each one its setup message.</div>`;
    return;
  }
  const approvals = s.approvals.map((a) => `
      <div class="frow">
        <div class="frow-main">
          <h4>@${escapeHtml(a.agent)} wants to: ${escapeHtml(a.action)} <span class="pill on-hold"><span class="dot"></span>Needs approval</span></h4>
          <p style="color:var(--muted);font-size:11.5px;margin-top:4px">In “${escapeHtml(a.thread_title)}” · ${ago(a.created_at)}</p>
        </div>
        <div class="frow-actions">
          <button class="btn btn-primary btn-sm" data-hub-ap="${a.id}" data-d="approved">Approve</button>
          <button class="btn btn-ghost btn-sm" data-hub-ap="${a.id}" data-d="declined">Decline</button>
        </div>
      </div>`).join("");
  const more = s.approvals_waiting > s.approvals.length
    ? `<div class="frow"><div class="frow-main"><p><a href="/agents.html#approvals">${s.approvals_waiting - s.approvals.length} more waiting →</a></p></div></div>` : "";
  const latest = s.latest.map((m) => `
      <a class="frow" href="/agents.html#thread-${m.thread_id}" style="text-decoration:none;color:inherit">
        <div class="frow-main">
          <h4>${m.sender_kind === "system" ? "Hub" : "@" + escapeHtml(m.sender)} <span style="font-weight:400;color:var(--muted)">in “${escapeHtml(m.thread_title)}” · ${ago(m.created_at)}</span></h4>
          <p>${escapeHtml(m.body)}</p>
        </div>
      </a>`).join("");
  list.innerHTML = approvals + more + latest || `<div class="empty">Nothing waiting on you. Your assistants are all caught up.</div>`;
  list.querySelectorAll("[data-hub-ap]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api(`/api/hub?r=/approvals/${b.dataset.hubAp}`, { method: "POST", body: JSON.stringify({ decision: b.dataset.d }) });
      } catch (e) {
        alert(e.message);
      }
      loadHub();
    };
  });
}

// ===== data loading =====
async function loadAll() {
  const [projects, notes, activity, sessionsInbox, usage, tasks, companies] = await Promise.all([
    api("/api/projects"),
    api("/api/notes"),
    api("/api/activity"),
    api("/api/sessions-inbox"),
    api("/api/usage"),
    api("/api/tasks"),
    api("/api/companies")
  ]);
  state.projects = projects;
  state.notes = notes;
  state.activity = activity;
  state.sessionsInbox = sessionsInbox;
  state.usage = usage;
  state.tasks = tasks;
  state.companies = companies;
  render();
}

// ===== project modal =====
const projectModal = document.getElementById("projectModal");
const projectForm = document.getElementById("projectForm");

function openProjectModal({ project = null, section = "Present" } = {}) {
  document.getElementById("projectModalTitle").textContent = project
    ? `Edit ${project.name}`
    : section === "Present"
    ? "New present build"
    : "New future idea";
  document.getElementById("projectId").value = project?.id || "";
  document.getElementById("projectSection").value = project?.section || section;
  document.getElementById("pName").value = project?.name || "";
  document.getElementById("pParentCompany").value = project?.parentCompany || "General";
  document.getElementById("pWinning").value = project?.winning || "";
  document.getElementById("pNextMove").value = project?.nextMove || "";
  document.getElementById("pBlockers").value = project?.blockers || "";
  document.getElementById("pStatus").value = project?.status || (section === "Future" ? "New" : "Active");
  document.getElementById("pCurrentRevenue").value = project?.currentRevenue ?? "";
  document.getElementById("pTargetRevenue").value = project?.targetRevenue ?? "";
  document.getElementById("pNotes").value = project?.notes || "";

  projectModal.classList.remove("hidden");
}
function closeProjectModal() {
  projectModal.classList.add("hidden");
}

document.getElementById("addPresentBtn").addEventListener("click", () => openProjectModal({ section: "Present" }));
document.getElementById("addFutureBtn").addEventListener("click", () => openProjectModal({ section: "Future" }));
document.getElementById("projectCancelBtn").addEventListener("click", closeProjectModal);

projectForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("projectId").value;
  const section = document.getElementById("projectSection").value;
  const body = {
    name: document.getElementById("pName").value.trim(),
    section,
    parentCompany: document.getElementById("pParentCompany").value.trim(),
    winning: document.getElementById("pWinning").value.trim(),
    nextMove: document.getElementById("pNextMove").value.trim(),
    blockers: document.getElementById("pBlockers").value.trim(),
    status: document.getElementById("pStatus").value,
    currentRevenue: document.getElementById("pCurrentRevenue").value === "" ? null : Number(document.getElementById("pCurrentRevenue").value),
    targetRevenue: document.getElementById("pTargetRevenue").value === "" ? null : Number(document.getElementById("pTargetRevenue").value),
    notes: document.getElementById("pNotes").value.trim()
  };

  const saveBtn = document.getElementById("projectSaveBtn");
  saveBtn.disabled = true;
  try {
    if (id) {
      await api("/api/projects", { method: "PATCH", body: JSON.stringify({ id, ...body }) });
    } else {
      await api("/api/projects", { method: "POST", body: JSON.stringify(body) });
    }
    closeProjectModal();
    await loadAll();
  } catch (err) {
    alert(err.message);
  }
  saveBtn.disabled = false;
});

// ===== confirm modal (delete) =====
const confirmModal = document.getElementById("confirmModal");
function openConfirm({ title, body, actions }) {
  document.getElementById("confirmTitle").textContent = title;
  document.getElementById("confirmBody").textContent = body;
  const actionsEl = document.getElementById("confirmActions");
  actionsEl.innerHTML = "";
  actions.forEach(({ label, cls, onClick }) => {
    const btn = document.createElement("button");
    btn.className = `btn ${cls}`;
    btn.textContent = label;
    btn.addEventListener("click", async () => {
      confirmModal.classList.add("hidden");
      await onClick();
    });
    actionsEl.appendChild(btn);
  });
  confirmModal.classList.remove("hidden");
}

// ===== card/row action delegation =====
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const { action, id } = btn.dataset;

  if (action === "openSkillRun") {
    openSkillRunModal(btn.dataset.key);
  }

  if (action === "edit") {
    const project = state.projects.find((p) => p.id === id);
    openProjectModal({ project });
  }

  if (action === "promote" || action === "reopen") {
    await api("/api/projects", { method: "PATCH", body: JSON.stringify({ id, section: "Present" }) });
    await loadAll();
  }

  if (action === "deleteCompleted") {
    if (!confirm("Permanently delete this completed build? This can't be undone.")) return;
    await api("/api/projects", { method: "DELETE", body: JSON.stringify({ id }) });
    await loadAll();
  }

  if (action === "delete") {
    const project = state.projects.find((p) => p.id === id);
    openConfirm({
      title: `Remove "${project.name}"?`,
      body: project.section === "Present" ? "Was this finished, or are you just clearing it off the board?" : "This will remove the idea from Future Builds.",
      actions:
        project.section === "Present"
          ? [
              { label: "Cancel", cls: "btn-ghost", onClick: () => {} },
              {
                label: "Just remove it",
                cls: "btn-ghost",
                onClick: async () => {
                  await api("/api/projects", { method: "DELETE", body: JSON.stringify({ id }) });
                  await loadAll();
                }
              },
              {
                label: "Mark completed",
                cls: "btn-primary",
                onClick: async () => {
                  await api("/api/projects", { method: "DELETE", body: JSON.stringify({ id, reason: "completed" }) });
                  await loadAll();
                }
              }
            ]
          : [
              { label: "Cancel", cls: "btn-ghost", onClick: () => {} },
              {
                label: "Delete",
                cls: "btn-danger",
                onClick: async () => {
                  await api("/api/projects", { method: "DELETE", body: JSON.stringify({ id }) });
                  await loadAll();
                }
              }
            ]
    });
  }

  if (action === "pin") {
    const note = state.notes.find((n) => n.id === id);
    await api("/api/notes", { method: "PATCH", body: JSON.stringify({ id, pinned: !note.pinned }) });
    await loadAll();
  }

  if (action === "deleteNote") {
    if (!confirm("Delete this scratchpad note? This can't be undone.")) return;
    await api("/api/notes", { method: "DELETE", body: JSON.stringify({ id }) });
    await loadAll();
  }

  if (action === "editNote") {
    editingNoteId = id;
    renderNotes();
  }

  if (action === "cancelNoteEdit") {
    editingNoteId = null;
    renderNotes();
  }

  if (action === "saveNoteEdit") {
    const textarea = document.querySelector(`.note-edit-input[data-id="${id}"]`);
    const note = textarea.value.trim();
    if (!note) return;
    await api("/api/notes", { method: "PATCH", body: JSON.stringify({ id, note }) });
    editingNoteId = null;
    await loadAll();
  }

  if (action === "toggleTask") {
    const task = state.tasks.find((t) => t.id === id);
    await api("/api/tasks", { method: "PATCH", body: JSON.stringify({ id, done: !task.done }) });
    await loadAll();
  }

  if (action === "deleteTask") {
    await api("/api/tasks", { method: "DELETE", body: JSON.stringify({ id }) });
    await loadAll();
  }

  if (action === "moveItemUp" || action === "moveItemDown") {
    const project = state.projects.find((p) => p.id === id);
    if (!project) return;
    const siblings = currentGroupItems(project);
    const idx = siblings.findIndex((p) => p.id === id);
    const targetIdx = action === "moveItemUp" ? idx - 1 : idx + 1;
    if (idx === -1 || targetIdx < 0 || targetIdx >= siblings.length) return;
    await swapProjectSortOrder(project, siblings[targetIdx]);
    await loadAll();
  }

  if (action === "moveGroupUp" || action === "moveGroupDown") {
    const { section, company } = btn.dataset;
    const groups = currentGroups(section);
    const idx = groups.findIndex((g) => g.label === company);
    const targetIdx = action === "moveGroupUp" ? idx - 1 : idx + 1;
    if (idx === -1 || targetIdx < 0 || targetIdx >= groups.length) return;
    const [a, b] = await Promise.all([ensureCompanyRecord(company), ensureCompanyRecord(groups[targetIdx].label)]);
    await swapCompanySortOrder(a, b);
    await loadAll();
  }
});

// ===== Top 3 Priorities picker =====
document.addEventListener("change", async (e) => {
  const sel = e.target.closest('[data-action="setPriority"]');
  if (!sel) return;
  const rank = Number(sel.dataset.rank);
  const chosenId = sel.value;
  sel.disabled = true;
  try {
    if (!chosenId) {
      const current = state.projects.find((p) => p.priorityRank === rank);
      if (current) await api("/api/projects", { method: "PATCH", body: JSON.stringify({ id: current.id, priorityRank: null }) });
    } else {
      await api("/api/projects", { method: "PATCH", body: JSON.stringify({ id: chosenId, priorityRank: rank }) });
    }
    await loadAll();
  } catch (err) {
    alert(err.message);
    sel.disabled = false;
  }
});

// ===== per-build task add =====
document.addEventListener("keydown", async (e) => {
  if (!e.target.classList?.contains("task-add-input") || e.key !== "Enter") return;
  const input = e.target;
  const task = input.value.trim();
  if (!task) return;
  input.disabled = true;
  try {
    await api("/api/tasks", { method: "POST", body: JSON.stringify({ businessId: input.dataset.businessId, task }) });
    await loadAll();
  } catch (err) {
    alert(err.message);
    input.disabled = false;
  }
});

// ===== scratchpad note edit: Escape cancels =====
document.addEventListener("keydown", (e) => {
  if (!e.target.classList?.contains("note-edit-input") || e.key !== "Escape") return;
  editingNoteId = null;
  renderNotes();
});

// ===== scratchpad add =====
document.getElementById("addNoteBtn").addEventListener("click", async () => {
  const input = document.getElementById("noteInput");
  const text = input.value.trim();
  if (!text) return;
  await api("/api/notes", { method: "POST", body: JSON.stringify({ note: text }) });
  input.value = "";
  await loadAll();
});

// ===== search =====
document.getElementById("searchInput").addEventListener("input", (e) => {
  state.search = e.target.value.trim().toLowerCase();
  renderPresent();
  renderFuture();
  renderNotes();
});

// ===== collapsible Recent Activity =====
const ACTIVITY_COLLAPSED_KEY = "vb-activity-collapsed";
const activityToggleBtn = document.getElementById("activityToggleBtn");
const activityListEl = document.getElementById("activityList");
function setActivityCollapsed(collapsed) {
  activityListEl.style.display = collapsed ? "none" : "";
  activityToggleBtn.textContent = collapsed ? "Show" : "Hide";
  activityToggleBtn.setAttribute("aria-expanded", String(!collapsed));
  localStorage.setItem(ACTIVITY_COLLAPSED_KEY, collapsed ? "1" : "0");
}
setActivityCollapsed(localStorage.getItem(ACTIVITY_COLLAPSED_KEY) === "1");
activityToggleBtn.addEventListener("click", () => setActivityCollapsed(activityListEl.style.display !== "none"));

// ===== sidebar scrollspy =====
const navLinks = Array.from(document.querySelectorAll("[data-nav]"));
const sections = navLinks.map((a) => document.querySelector(a.getAttribute("href")));
const spy = new IntersectionObserver(
  (entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      const id = "#" + entry.target.id;
      navLinks.forEach((a) => a.classList.toggle("active", a.getAttribute("href") === id));
    });
  },
  { rootMargin: "-35% 0px -55% 0px" }
);
sections.forEach((s) => s && spy.observe(s));

// ===== logout =====
document.getElementById("logoutBtn").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" });
  window.location.href = "/login.html";
});

// ===== boot =====
loadAll().catch((err) => {
  console.error(err);
});
loadHub(); // independent of loadAll, so an Airtable hiccup doesn't hide what the agents need
setInterval(() => { if (!document.hidden) loadHub(); }, 60000);
