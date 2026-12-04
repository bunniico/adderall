/* Adderall front end.
 * One page, no navigation: the task list is the workspace, everything else
 * is a modal or the Taskmaster overlay. All state lives on the server; every
 * mutation round-trips immediately so nothing is ever lost on tab close. */

"use strict";

const $ = (id) => document.getElementById(id);

let state = { tasks: [], next_task_id: null, projects: [], active_project_id: null,
              all_tasks: false, overview: false, habits: false, store: false,
              alarm_tasks: [], xp: null };
let settings = null;

/* Is this module on? See app/modules.py. Everything counts as on until the
 * settings have loaded, which is also how the server defaults them. */
function mod(id) {
  return settings?.modules?.[id] !== false;
}
let detailTaskId = null;
// What the deadline box held when the dialog opened, so saving an untouched
// app-picked deadline does not turn it into one you set.
let detailDeadlineShown = "";
let detailLetAppPick = false;
let renamingProject = null;   // project whose tab is currently an input box
let renameFocusPending = false;
const thanklessQueue = [];
let thanklessShowing = null;
let subtaskDraftFor = null;   // task whose inline "add a subtask" box is open
let subtaskDraftText = "";
let handleFocusFor = null;    // drag handle to re-focus after a keyboard move
let tabFocusFor = null;       // project tab to re-focus after a keyboard move
let toggleFocusFor = null;    // collapse toggle to re-focus after a fold/unfold
let searchQuery = "";         // what the search box is narrowing the list to

/* ---------------- API ---------------- */

/* Which list this browser tab is on. Kept per tab (sessionStorage survives a
 * reload but is not shared with other tabs) and sent with every call, so two
 * tabs can sit on two different projects without switching each other. A
 * fresh tab has none yet and opens wherever you were last. */
const VIEW_KEY = "adderall.view";
let tabView = null;
try { tabView = JSON.parse(sessionStorage.getItem(VIEW_KEY) || "null"); } catch {}

function rememberView(s) {
  tabView = { project: s.active_project_id, all: !!s.all_tasks,
              overview: !!s.overview, habits: !!s.habits, store: !!s.store };
  try { sessionStorage.setItem(VIEW_KEY, JSON.stringify(tabView)); } catch {}
}

async function api(path, options = {}) {
  let res;
  const headers = { "Content-Type": "application/json" };
  if (tabView) headers["X-Adderall-View"] = JSON.stringify(tabView);
  try {
    res = await fetch("/api" + path, { headers, ...options });
  } catch {
    // fetch() itself rejected: the browser never got a response at all,
    // which means the connection to the server is down — as opposed to the
    // server answering with an error, handled below. Every caller already
    // catches and toasts e.message, so one clear message here is all it takes.
    throw new Error("Lost connection to the server. Check that it's still running, then try again.");
  }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch {}
    throw new Error(detail);
  }
  return res.json();
}

function applyState(newState) {
  // The server itself had no route to the internet when this action was
  // asked for, and queued it instead of failing outright — see queue.py.
  // It applies on its own once the connection comes back; nothing here
  // needs to retry it.
  if (newState.queued) toast(newState.queued.message);
  rememberView(newState);
  const prevQuads = {};
  for (const t of flatten(state.tasks)) prevQuads[t.id] = t.quadrant;
  state = newState;
  for (const t of flatten(state.tasks)) {
    if (t.quadrant === "thankless" && !t.ack_thankless &&
        (t.status === "todo" || t.status === "in_progress") &&
        prevQuads[t.id] !== "thankless" &&
        !thanklessQueue.includes(t.id) && thanklessShowing !== t.id) {
      thanklessQueue.push(t.id);
    }
  }
  renderTabs();
  render();
  renderXp();
  renderThrottle();
  maybeShowThankless();
  syncFocusWithState();
  // Which of the three panes is on screen can have just changed — switching
  // to or away from the Overview arrives as a state read like everything else.
  syncPanes();
  // Every mutation lands here, and every mutation can move something on the
  // calendar — including tasks in tabs this state doesn't even carry. The
  // Overview counts those same tabs, so it is refreshed on the same terms.
  refreshCalendar();
  refreshOverview();
  // Habits are the exception: nothing a task does can change a routine, so
  // arriving on the tab is the only thing that has to fetch anything.
  refreshHabits(false);
  // Coins come in with XP, so a finish is the only thing that moves the balance.
  if (newState.xp?.gained) sto.stale = true;
  refreshStore(false);
}

function flatten(tasks) {
  const out = [];
  const walk = (list) => list.forEach((t) => { out.push(t); walk(t.subtasks || []); });
  walk(tasks || []);
  return out;
}

/* What finishing these tasks would pay: every open step not yet paid for.
 * Containers carry no figure of their own and pay through their steps. */
function xpToEarn(tasks) {
  return flatten(tasks).reduce((sum, t) =>
    sum + ((t.status === "todo" || t.status === "in_progress") &&
           t.xp_awarded == null ? (t.xp_value || 0) : 0), 0);
}

function findTask(id, list = state.tasks) {
  for (const t of list) {
    if (t.id === id) return t;
    const found = findTask(id, t.subtasks || []);
    if (found) return found;
  }
  return null;
}

/* The calendar and the Overview both span every project, so a task opened
 * from either is often not in the list currently on screen. Their rows carry
 * the same fields the detail modal needs, so they stand in. */
function findAnyTask(id) {
  return findTask(id) || calendarTask(id) || overviewTask(id);
}

/* A repeat belongs to the top of a tree, never to a step inside it — so
 * whether a step's own "preserve for repeat" toggle means anything at all
 * depends on whether *that* ancestor repeats. */
function rootAncestor(task) {
  let cur = task;
  while (cur && cur.parent_id) {
    const parent = findAnyTask(cur.parent_id);
    if (!parent) break;
    cur = parent;
  }
  return cur;
}

/* ---------------- projects (tabs) ----------------
 * Each project is its own list of tasks, one open at a time. The server
 * remembers which tab you are on, so a reload — or the same app opened on
 * your phone — comes back to the project you were actually working in.
 * Everything else on the page (adding, braindumping, focusing, ordering)
 * acts on the open tab and nothing else.
 *
 * Except the three tabs at the head of the strip. **All** is every project's
 * tasks read as one list; **Overview** is what those lists add up to, in
 * numbers and charts; **Habits** is the work that never finishes, which lives
 * in no list at all. None of them is a project: there is nothing there to
 * rename, delete, drag or add a task to, and the project underneath stays the
 * one a new task lands in. */

const ALL_TASKS_ID = "all";
const OVERVIEW_ID = "overview";
const HABITS_ID = "habits";
const STORE_ID = "store";

function renderTabs() {
  const strip = $("tab-strip");
  strip.replaceChildren();
  const projects = state.projects || [];
  if (mod("overview")) strip.appendChild(overviewTab());
  if (mod("habits")) strip.appendChild(habitsTab());
  if (mod("economy")) strip.appendChild(storeTab());
  // A second list is what makes "all of them" a thing worth asking for.
  if (projects.length > 1) strip.appendChild(allTab(projects));
  for (const project of projects) {
    strip.appendChild(
      renamingProject === project.id ? renameTab(project) : projectTab(project));
  }
  // Only worth a strip once there is something to switch between; a single
  // project is just "the list", and a lone tab is noise.
  $("project-tabs").classList.toggle("solo", projects.length < 2);
  if (renameFocusPending) {
    renameFocusPending = false;
    const input = strip.querySelector(".tab-rename input");
    if (input) { input.focus(); input.select(); }
  }
  // A tab moved with the keyboard is redrawn somewhere else in the strip;
  // focus follows it, so the next Shift+arrow keeps moving the same tab.
  if (tabFocusFor) {
    const moved = strip.querySelector(
      `.tab[data-project-id="${cssEscape(tabFocusFor)}"] > .tab-btn`);
    tabFocusFor = null;
    if (moved) {
      moved.focus();
      moved.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
  }
  // On a narrow screen the strip scrolls: the tab you are on has to be the
  // one you can see, however far along the row it sits.
  strip.querySelector(".tab.active")
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/* A lens tab: the two at the head of the strip that read your lists instead
 * of being one. No id of its own in the strip's dataset, deliberately: that
 * is what marks a tab as somewhere another tab can be dropped, and nothing
 * can be dropped into a tab that holds nothing. */
function lensTab({ id, label, cls, title, active, count, countTitle }) {
  const tab = document.createElement("div");
  tab.className = `tab lens-tab ${cls}` + (active ? " active" : "");
  tab.setAttribute("role", "presentation");  // the button inside is the tab

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tab-btn";
  btn.setAttribute("role", "tab");
  btn.setAttribute("aria-selected", String(active));
  btn.title = title;
  const name = document.createElement("span");
  name.className = "tab-name";
  name.textContent = label;
  btn.appendChild(name);
  if (count) {
    const badge = document.createElement("span");
    badge.className = "tab-count";
    badge.textContent = count;
    badge.title = countTitle;
    btn.appendChild(badge);
  }
  btn.addEventListener("click", () => {
    if (tabClickSuppressed) return;
    if (!active) switchProject(id);
  });
  // The strip's own ← / → walk, from the tabs that have no project to walk
  // from. Shift+arrow is left out: there is no position to move.
  btn.addEventListener("keydown", (e) => {
    const dir = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!dir || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const buttons = [...$("tab-strip").querySelectorAll(".tab-btn")];
    focusTabAt(buttons.indexOf(btn) + dir);
  });
  tab.appendChild(btn);
  return tab;
}

/* The Overview. Always there, where the All tab needs a second list to be
 * worth anything: "how much is left, and what next" is a fair question to ask
 * of one list too. No count on it — the number of open tasks is the first
 * thing it says once it is open, and a badge that repeats it is noise. */
function overviewTab() {
  return lensTab({
    id: OVERVIEW_ID, label: "Overview", cls: "overview-tab",
    title: "What every list adds up to — totals, what to do next, and what " +
           "you have been getting through",
    active: !!state.overview,
  });
}

/* Habits. The one tab in the strip that holds something of its own rather
 * than reading the lists — routines belong to no project — but it behaves
 * like the lenses beside it for the same reason they do: there is nothing in
 * it to rename, drag or add a task to, and the list you were on is still the
 * list you come back to. */
function habitsTab() {
  return lensTab({
    id: HABITS_ID, label: "Habits", cls: "habits-tab",
    title: "The routines you keep — life, health, exercise and mentality — " +
           "and a year of squares saying how it is going",
    active: !!state.habits,
  });
}

/* The Store. Like Habits, a lens over the lists: rewards are not in any list,
 * so opening it leaves the list you were on where it was. */
function storeTab() {
  return lensTab({
    id: STORE_ID, label: "Store", cls: "store-tab",
    title: "Rewards you buy with the coins your finished work pays",
    active: !!state.store,
  });
}

/* The compiled tab. Not the lit one while the Overview is up: the list
 * underneath is still the compiled one, but it is not where you are. */
function allTab(projects) {
  const open = projects.reduce((n, p) => n + (p.open_tasks || 0), 0);
  return lensTab({
    id: ALL_TASKS_ID, label: "All", cls: "all-tab",
    title: "Every project's tasks, compiled into one list",
    active: !!state.all_tasks && !state.overview && !state.habits && !state.store,
    count: open,
    countTitle: `${open} unfinished task${open === 1 ? "" : "s"} in total`,
  });
}

function projectTab(project) {
  // While the compiled list, the Overview or Habits is up, no project tab is
  // the one you are on — the list underneath is still remembered, but you are
  // not on it.
  const active = !state.all_tasks && !state.overview && !state.habits &&
    !state.store && project.id === state.active_project_id;
  // A lone tab has nothing to be reordered against, so it stays a plain tab.
  const reorderable = (state.projects || []).length > 1;
  const tab = document.createElement("div");
  tab.className = "tab" + (active ? " active" : "");
  tab.setAttribute("role", "presentation");  // the button inside is the tab
  tab.dataset.projectId = project.id;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tab-btn";
  btn.setAttribute("role", "tab");
  btn.setAttribute("aria-selected", String(active));
  btn.title = (active ? "Click to rename" : `Switch to ${project.name}`) +
    (reorderable ? " — drag to reorder, or Shift+← / Shift+→" : "");
  const name = document.createElement("span");
  name.className = "tab-name";
  name.textContent = project.name;
  btn.appendChild(name);
  if (project.open_tasks) {
    const count = document.createElement("span");
    count.className = "tab-count";
    count.textContent = project.open_tasks;
    count.title = `${project.open_tasks} unfinished task` +
      (project.open_tasks === 1 ? "" : "s");
    btn.appendChild(count);
  }
  btn.addEventListener("click", () => {
    // A drag that ended on this tab is not also a click on it.
    if (tabClickSuppressed) return;
    if (active) startRename(project.id);
    else switchProject(project.id);
  });
  btn.addEventListener("dblclick", () => startRename(project.id));
  btn.addEventListener("keydown", (e) => wireTabKeys(e, project));
  tab.appendChild(btn);

  if (active) {
    const del = document.createElement("button");
    del.type = "button";
    del.className = "tab-close";
    del.textContent = "✕";
    del.title = `Delete ${project.name} and everything in it`;
    del.setAttribute("aria-label", "Delete project " + project.name);
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteProject(project.id);
    });
    tab.appendChild(del);
  }
  if (reorderable) wireTabDrag(tab, project);
  return tab;
}

/* Renaming happens in place, in the tab itself — no modal for something this
 * small. Enter or clicking away keeps it, Escape puts the old name back. */
function renameTab(project) {
  const form = document.createElement("form");
  form.className = "tab tab-rename active";
  form.setAttribute("role", "presentation");
  form.autocomplete = "off";

  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = 80;
  input.value = project.name;
  input.setAttribute("aria-label", "Project name");

  let settled = false;
  const commit = () => {
    if (settled) return;
    settled = true;
    const name = input.value.trim();
    renamingProject = null;
    if (name && name !== project.name) renameProject(project.id, name);
    else renderTabs();
  };
  const cancel = () => {
    if (settled) return;
    settled = true;
    renamingProject = null;
    renderTabs();
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); cancel(); }
  });
  input.addEventListener("blur", commit);
  form.addEventListener("submit", (e) => { e.preventDefault(); commit(); });
  form.appendChild(input);
  return form;
}

function startRename(projectId) {
  renamingProject = projectId;
  renameFocusPending = true;
  renderTabs();
}

async function switchProject(projectId) {
  // A different list is a different set of things; letting it cascade in is
  // what makes switching tabs feel like moving rather than like a repaint.
  drawn.clear();
  renamingProject = null;
  subtaskDraftFor = null;
  try {
    applyState(await api(`/projects/${projectId}/activate`, { method: "POST" }));
  } catch (e) { toast(e.message, true); }
}

async function addProject() {
  try {
    applyState(await api("/projects", {
      method: "POST", body: JSON.stringify({ name: "New project" }),
    }));
  } catch (e) { toast(e.message, true); return; }
  // Lands you on the new tab with its name selected: name it and start typing
  // tasks, rather than hunting for a rename control afterwards.
  startRename(state.active_project_id);
}

async function renameProject(projectId, name) {
  try {
    applyState(await api(`/projects/${projectId}`, {
      method: "PATCH", body: JSON.stringify({ name }),
    }));
  } catch (e) { toast(e.message, true); }
}

async function deleteProject(projectId) {
  const project = (state.projects || []).find((p) => p.id === projectId);
  if (!project) return;
  if ((state.projects || []).length < 2) {
    toast("This is your only project — rename it instead of deleting it.");
    return;
  }
  const n = project.open_tasks;
  const what = n ? ` and its ${n} unfinished task${n === 1 ? "" : "s"}` : "";
  if (!confirm(`Delete “${project.name}”${what}? Everything in it goes too, ` +
               `and this can't be undone.`)) return;
  try {
    applyState(await api(`/projects/${projectId}`, { method: "DELETE" }));
    toast(`Deleted “${project.name}”.`);
  } catch (e) { toast(e.message, true); }
}

function switchToProjectAt(index) {
  const project = (state.projects || [])[index];
  // From a lens tab, Alt+N goes to that project even when it is the one
  // remembered underneath: there is somewhere to go either way.
  if (project && (state.all_tasks || state.overview || state.store ||
                  project.id !== state.active_project_id))
    switchProject(project.id);
}

/* ---------------- tab order ----------------
 * The strip is yours to arrange: drag a tab along it and drop it where you
 * want it, hold and slide on a phone, or Shift+← / Shift+→ it once it has
 * focus — because drag-and-drop is unusable for plenty of the people this
 * app is for. Plain ← / → walk the strip without moving anything.
 *
 * Like a task move, the server is told "before/after that tab" rather than
 * an index, so a drop means what it looked like on screen. Reordering never
 * switches tabs: rearranging the row is not the same as going somewhere. */

let dragProjectId = null;    // tab being dragged
let pendingTabDrop = null;   // move body for where it would land right now
let tabClickSuppressed = false;

async function moveProject(projectId, body) {
  try {
    applyState(await api(`/projects/${projectId}/move`, {
      method: "POST", body: JSON.stringify(body),
    }));
  } catch (e) { toast(e.message, true); }
}

function wireTabKeys(e, project) {
  const dir = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!dir || e.altKey || e.ctrlKey || e.metaKey) return;
  e.preventDefault();
  const projects = state.projects || [];
  const i = projects.findIndex((p) => p.id === project.id);
  if (i < 0) return;
  if (e.shiftKey) nudgeProject(project, dir);
  // The lens tabs lead the row, so ← off the first project lands on them
  // rather than going nowhere.
  else focusTabAt(i + dir + $("tab-strip").querySelectorAll(".lens-tab").length);
}

function nudgeProject(project, dir) {
  const projects = state.projects || [];
  const i = projects.findIndex((p) => p.id === project.id);
  const neighbour = projects[i + dir];
  if (!neighbour) return;  // already at that end of the strip
  tabFocusFor = project.id;
  moveProject(project.id,
    { target_id: neighbour.id, mode: dir < 0 ? "before" : "after" });
}

function focusTabAt(index) {
  const tabs = $("tab-strip").querySelectorAll(".tab-btn");
  const btn = tabs[Math.max(0, Math.min(index, tabs.length - 1))];
  if (btn) { btn.focus(); btn.scrollIntoView({ block: "nearest", inline: "nearest" }); }
}

/* Where a tab held at this point would land: next to whichever tab the
 * pointer is over — its own half of that tab decides which side — or at the
 * end of the row when the pointer is past the last tab. */
function tabDropAt(x, y) {
  const strip = $("tab-strip");
  const under = document.elementFromPoint(x, y);
  const target = under && under.closest(".tab");
  if (target && strip.contains(target) && target.dataset.projectId &&
      target.dataset.projectId !== dragProjectId) {
    const r = target.getBoundingClientRect();
    return { el: target,
             body: { target_id: target.dataset.projectId,
                     mode: x < r.left + r.width / 2 ? "before" : "after" } };
  }
  // Past the last tab — the bare row, or the strip's own edge.
  if (under === strip || under === $("project-tabs"))
    return { el: strip, body: { position: null } };
  return null;
}

function markTabDrop(x, y) {
  clearTabDropMarks();
  const drop = tabDropAt(x, y);
  pendingTabDrop = drop && drop.body;
  if (!drop) return;
  drop.el.classList.add(
    drop.body.target_id ? "drop-" + drop.body.mode : "drop-end");
}

function clearTabDropMarks() {
  document.querySelectorAll(
    "#tab-strip .drop-before, #tab-strip .drop-after, #tab-strip.drop-end")
    .forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-end"));
}

function endTabDrag(tab) {
  tab.classList.remove("dragging");
  dragProjectId = null;
  pendingTabDrop = null;
  clearTabDropMarks();
}

function wireTabDrag(tab, project) {
  tab.draggable = true;
  tab.addEventListener("dragstart", (e) => {
    // Renaming owns the tab while it is an input box; nothing to drag.
    if (renamingProject) { e.preventDefault(); return; }
    dragProjectId = project.id;
    pendingTabDrop = null;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", project.name);
    tab.classList.add("dragging");
  });
  tab.addEventListener("dragover", (e) => {
    if (!dragProjectId || dragProjectId === project.id) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    markTabDrop(e.clientX, e.clientY);
  });
  tab.addEventListener("drop", (e) => {
    if (!dragProjectId || !pendingTabDrop) return;
    e.preventDefault();
    e.stopPropagation();
    const id = dragProjectId, body = pendingTabDrop;
    endTabDrag(tab);
    moveProject(id, body);
  });
  tab.addEventListener("dragend", () => endTabDrag(tab));
  wireTabTouchDrag(tab, project);
}

/* Phones don't get HTML5 drag-and-drop, and the strip itself scrolls
 * sideways, so a swipe has to stay a swipe: a tab only comes loose once you
 * have held it still for a moment. */
function wireTabTouchDrag(tab, project) {
  let timer = null;
  let start = null;
  let moved = false;

  const cancelHold = () => {
    if (timer) { clearTimeout(timer); timer = null; }
  };

  tab.addEventListener("touchstart", (e) => {
    // A second finger means a pinch or a two-handed scroll, not a drag.
    if (renamingProject || e.touches.length > 1) { cancelHold(); return; }
    start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    moved = false;
    cancelHold();
    timer = setTimeout(() => {
      timer = null;
      dragProjectId = project.id;
      pendingTabDrop = null;
      tab.classList.add("dragging");
      navigator.vibrate?.(10);
    }, 300);
  }, { passive: true });

  tab.addEventListener("touchmove", (e) => {
    const touch = e.touches[0];
    if (timer) {
      // Still deciding: a finger that travels is scrolling the strip.
      if (Math.abs(touch.clientX - start.x) > 8 ||
          Math.abs(touch.clientY - start.y) > 8) cancelHold();
      return;
    }
    if (dragProjectId !== project.id) return;
    e.preventDefault();  // the finger is carrying a tab, not scrolling
    moved = true;
    markTabDrop(touch.clientX, touch.clientY);
  }, { passive: false });

  const finish = () => {
    cancelHold();
    if (dragProjectId !== project.id) return;
    const id = dragProjectId, body = pendingTabDrop;
    endTabDrag(tab);
    if (!moved) return;   // held and let go without going anywhere
    // A drag ends where the finger left it, not on a tap: the click the
    // browser may still fire has to be ignored.
    tabClickSuppressed = true;
    setTimeout(() => { tabClickSuppressed = false; }, 400);
    if (body) moveProject(id, body);
  };
  tab.addEventListener("touchend", finish);
  tab.addEventListener("touchcancel", finish);
}

/* The empty stretch of row past the last tab means "put it at the end" —
 * the strip itself is only as wide as its tabs, so the row is where there is
 * actually somewhere to let go. */
function wireTabStripDropTarget() {
  const row = $("project-tabs");
  const strip = $("tab-strip");
  // Only the bare row counts: a drop that bubbled up from a tab has already
  // been dealt with, and the ＋ button is not a place to put a tab.
  const onBackground = (e) => dragProjectId && (e.target === row || e.target === strip);
  row.addEventListener("dragover", (e) => {
    if (!onBackground(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    clearTabDropMarks();
    pendingTabDrop = { position: null };
    strip.classList.add("drop-end");
  });
  row.addEventListener("dragleave", (e) => {
    if (onBackground(e)) strip.classList.remove("drop-end");
  });
  row.addEventListener("drop", (e) => {
    if (!onBackground(e) || !pendingTabDrop) return;
    e.preventDefault();
    const id = dragProjectId, body = pendingTabDrop;
    dragProjectId = null;
    pendingTabDrop = null;
    clearTabDropMarks();
    moveProject(id, body);
  });
}

/* ---------------- rendering ---------------- */

function fmtMinutes(min) {
  if (min == null) return "?";
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

/* Four steps of deadline pressure, and none of them red.
 *
 * The one that matters is the last. A date that has gone by is not new
 * information — you already know, and you already feel bad about it — so
 * shouting "OVERDUE" in high-contrast red buys nothing and costs the whole
 * list: a page that makes you flinch is a page you stop opening, and a task
 * app you have stopped opening has failed at the only thing it does. So a
 * missed deadline states the fact quietly, in lavender, and the loudest thing
 * on the badge is the offer to fix it. */
function fmtDeadline(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  const now = new Date();
  const diffMin = (d - now) / 60000;
  const opts = { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
  const label = d.toLocaleString(undefined, opts);
  if (diffMin < 0)
    return { label: `was due ${label}`, cls: "gentle", overdue: true };
  if (diffMin < 180) return { label: `due ${label}`, cls: "urgent" };
  if (diffMin < 60 * 24) return { label: `due ${label}`, cls: "soon" };
  return { label: `due ${label}`, cls: "" };
}

const QUAD_LABEL = {
  quick_win: "⚡ quick win",
  major_project: "🏔 major project",
  fill_in: "· fill-in",
  thankless: "😮‍💨 thankless",
};

/* ---------------- sorting ----------------
 * The sorter is a lens, not a plan: it decides the order the top-level tasks
 * are read in and nothing else. Steps nested inside a task stay in the order
 * the breakdown put them in — a plan whose steps rearrange themselves by score
 * is not a plan — and ▶ Focus still picks by urgency (or by your manual order),
 * so glancing at the list by deadline never quietly changes what you are about
 * to work on.
 *
 * The server does the actual comparing: every task arrives with a
 * `list_sort_key` computed from the stored setting, so the page only has to
 * put the keys in order and draw the control that chose them. */

const SORT_FIELDS = ["smart", "manual", "score", "deadline", "subtasks", "created"];
const DEFAULT_SORT_DIR = {
  smart: "desc", manual: "asc", score: "desc",
  deadline: "asc", subtasks: "desc", created: "desc",
};
/* What each direction actually means, in the words of the field — "descending
 * subtasks" is a sentence nobody thinks in. */
const SORT_DIR_LABEL = {
  score: { desc: "↓ highest first", asc: "↑ lowest first" },
  deadline: { asc: "↑ soonest first", desc: "↓ furthest off first" },
  subtasks: { desc: "↓ most steps first", asc: "↑ fewest steps first" },
  created: { desc: "↓ newest first", asc: "↑ oldest first" },
};

/* Mirrors logic.sort_mode on the server: the old manual-order flag still means
 * a hand-arranged list, so a list arranged before the sorter existed keeps the
 * shape it was left in. */
function sortMode() {
  let field = settings?.sort_field || "smart";
  if (!SORT_FIELDS.includes(field)) field = "smart";
  if (field === "smart" && settings?.manual_order) field = "manual";
  // Mirrors _list_settings on the server: where you dragged a task in one tab
  // says nothing about where it sits among another tab's, so the compiled list
  // is read by urgency however the open tab was last arranged.
  if (field === "manual" && state.all_tasks) field = "smart";
  let dir = settings?.sort_dir;
  if (dir !== "asc" && dir !== "desc") dir = DEFAULT_SORT_DIR[field];
  return { field, dir };
}

function renderSortBar() {
  if (!settings) return;
  const { field, dir } = sortMode();
  // Nothing on the compiled list was arranged by hand, so the option that
  // says it was steps aside rather than lying about what you are looking at.
  const manual = $("sort-field").querySelector('option[value="manual"]');
  manual.hidden = manual.disabled = !!state.all_tasks;
  $("sort-field").value = field;
  const btn = $("sort-dir");
  const labels = SORT_DIR_LABEL[field];
  // Smart and manual carry their own direction — "urgency, ascending" would
  // just be the same list upside down — so the flip button steps aside.
  btn.hidden = !labels;
  if (!labels) return;
  btn.textContent = labels[dir];
  btn.title = `Sorting ${labels[dir].slice(2)} — click to flip`;
  btn.setAttribute("aria-label", "Reverse the sort order");
}

async function setSort(field, dir) {
  try {
    settings = await api("/settings", {
      method: "PUT",
      body: JSON.stringify({ sort_field: field, sort_dir: dir }),
    });
    applyState(await api("/state"));  // the keys are computed server-side
  } catch (e) { toast(e.message, true); }
  renderSortBar();
}

/* Which rows the search box lets through, or null when nothing is typed.
 * A task that matches comes with all of its steps ("hit"); one that only
 * holds a match comes with just the branches leading to it ("path"), drawn
 * unfolded so the match is on screen and still read in context. Only the
 * drawing consults this: totals, badges and delete warnings keep reading the
 * whole task. */
let searchShown = null;

function searchRows(tasks, query) {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const shown = new Map();
  const hit = (t) => (t.title || "").toLowerCase().includes(q) ||
    (t.description || "").toLowerCase().includes(q);
  const walk = (list) => {
    let any = false;
    for (const t of list) {
      if (hit(t)) {
        for (const d of flatten([t])) shown.set(d.id, "hit");
        any = true;
      } else if (walk(t.subtasks || [])) {
        shown.set(t.id, "path");
        any = true;
      }
    }
    return any;
  };
  walk(tasks);
  return shown;
}

function sortActive(tasks) {
  const key = (t) => t.list_sort_key || t.sort_key;
  return [...tasks].sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] < kb[i]) return -1;
      if (ka[i] > kb[i]) return 1;
    }
    return 0;
  });
}

/* Progress, in time rather than in item counts: how much of a task's
 * buffered subtree estimate is already finished, and how much is still
 * ahead. Shown under any task that contains subtasks. */
function progressBar(task) {
  const total = task.rollup_estimate || 0;
  const done = Math.min(task.rollup_done || 0, total);
  const left = Math.max(0, total - done);
  const pct = total ? Math.round((done / total) * 100) : 0;

  const wrap = document.createElement("div");
  wrap.className = "progress-wrap";
  wrap.title = `${fmtMinutes(done)} of ${fmtMinutes(total)} of subtask time done`;

  const bar = document.createElement("div");
  bar.className = "progress";
  const fill = document.createElement("div");
  fill.className = "progress-fill";
  fill.style.width = pct + "%";
  if (pct >= 100) fill.classList.add("complete");
  bar.appendChild(fill);

  const legend = document.createElement("div");
  legend.className = "progress-legend";
  const left_ = document.createElement("span");
  left_.textContent = `${fmtMinutes(done)} done`;
  const right_ = document.createElement("span");
  right_.textContent = `${fmtMinutes(left)} left · ${pct}%`;
  legend.append(left_, right_);

  wrap.append(bar, legend);
  return wrap;
}

/* ---------------- folding ----------------
 * A task with a long tail of subtasks is exactly the task you most need to
 * stop staring at. Folding one hides its steps and leaves the container —
 * its rolled-up time, deadline and progress bar — sitting there as one line.
 * The fold is stored on the task, so the shape you left the list in is the
 * shape it comes back in, on this device and any other. */

/* The one task whose steps have just been unfolded, so that render() animates
 * that nest and leaves every other one alone. */
let unfoldedNode = null;

function twisty(task, count, collapsed) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "twisty" + (collapsed ? " folded" : "");
  // One glyph that rotates, rather than two that swap: the turn says which
  // direction the state went, which a substitution cannot.
  btn.textContent = "▾";
  const label = `${count} subtask${count === 1 ? "" : "s"}`;
  btn.title = collapsed ? `Show ${label}` : `Hide ${label}`;
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.setAttribute("aria-label",
    (collapsed ? "Show " : "Hide ") + label + " of " + task.title);
  btn.addEventListener("click", () => toggleCollapsed(task.id));
  return btn;
}

/* Stands in for the drag handle where there is nothing to drag, so a list you
 * cannot rearrange sits in the same columns as one you can. */
function handleSpacer() {
  const span = document.createElement("span");
  span.className = "drag-spacer";
  span.setAttribute("aria-hidden", "true");
  return span;
}

/* Keeps the checkboxes of leaves and containers in one column. */
function spacer() {
  const span = document.createElement("span");
  span.className = "twisty-spacer";
  span.setAttribute("aria-hidden", "true");
  return span;
}

function holdsNextTask(task) {
  return !!state.next_task_id &&
    flatten(task.subtasks || []).some((t) => t.id === state.next_task_id);
}

/* Optimistic on purpose: folding is a view change, and waiting on a round
 * trip to see a list close is the kind of lag that loses you the thought. */
async function toggleCollapsed(id) {
  const task = findTask(id);
  if (!task) return;
  const collapsed = !task.collapsed;
  task.collapsed = collapsed;
  toggleFocusFor = id;
  if (!collapsed) unfoldedNode = id;
  render();
  // The reply rebuilds the list a second time, throwing away the nodes the
  // first render just animated — so both cues are armed twice, for the same
  // reason and in the same place.
  toggleFocusFor = id;
  if (!collapsed) unfoldedNode = id;
  await patchTask(id, { collapsed });
}

function taskNode(task, isSub) {
  const el = document.createElement("div");
  const active = task.status === "todo" || task.status === "in_progress";
  const subs = (task.subtasks || []).filter(
    (s) => s.status === "todo" || s.status === "in_progress");
  const composing = active && subtaskDraftFor === task.id;
  // Folding is only ever about subtasks you can actually see: a stale flag on
  // a task whose subtasks are all finished must not hide anything.
  // A search match inside a folded task is unfolded to, never hidden by it.
  const collapsed = !!task.collapsed && subs.length > 0 &&
    searchShown?.get(task.id) !== "path";
  el.className = "task" + (active ? "" : " done-task") +
    (task.id === state.next_task_id ? " next" : "") +
    // Drawn as a container rather than a row: it gets the lid, the heavier
    // check-off, and the nest underneath.
    (subs.length && !collapsed ? " has-kids" : "");
  el.dataset.id = task.id;

  const row = document.createElement("div");
  row.className = "task-row";

  // Dragging is off on the compiled list: where a task sits is a fact about
  // its own project's list, and there is no single list here to rearrange.
  // The handle's column stays behind, so the rows still line up.
  if (active && !state.all_tasks) {
    row.appendChild(dragHandle(task, el));
    wireDropTarget(el, task);
  } else if (active) {
    row.appendChild(handleSpacer());
  }

  // The fold sits in its own column so that parents and leaves line up: a
  // task with nothing under it gets the empty space instead of the arrow.
  row.appendChild(subs.length ? twisty(task, subs.length, collapsed)
                             : spacer());

  const check = document.createElement("input");
  check.type = "checkbox";
  check.checked = task.status === "done";
  check.title = "Mark done";
  check.addEventListener("change", () => {
    // Only finishing something is worth celebrating. Un-ticking is a
    // correction, and a correction that threw confetti would be insufferable.
    if (check.checked) Motion.checkOff(el, () => completeTask(task.id, null));
    else completeTask(task.id, null);
  });
  row.appendChild(check);

  const title = document.createElement("span");
  title.className = "task-title";
  title.textContent = task.title;
  title.addEventListener("click", () => openDetail(task.id));
  row.appendChild(title);

  // Which list it came from — the one thing a compiled list would otherwise
  // lose. Top-level tasks only: a step is in the same project its parent is,
  // and repeating that on every row underneath would be noise.
  if (state.all_tasks && !isSub && task.project_name) {
    const chip = document.createElement("span");
    chip.className = "project-chip";
    chip.textContent = task.project_name;
    chip.title = `In ${task.project_name}`;
    row.appendChild(chip);
  }

  if (active) {
    const addSub = document.createElement("button");
    addSub.className = "task-btn ghost";
    addSub.textContent = "+";
    addSub.title = "Add a subtask yourself";
    addSub.setAttribute("aria-label", "Add a subtask to " + task.title);
    addSub.addEventListener("click", () => openSubtaskComposer(task.id));
    row.appendChild(addSub);

    if (mod("magic_todo")) {
      const bd = document.createElement("button");
      bd.className = "task-btn ghost";
      bd.textContent = "⚡";
      bd.title = "Break down into subtasks";
      bd.addEventListener("click", () => breakdown(task.id, bd));
      row.appendChild(bd);
    }

    if (mod("focus")) {
      const focus = document.createElement("button");
      focus.className = "task-btn ghost";
      focus.textContent = "▶";
      focus.title = "Focus on this now";
      focus.addEventListener("click", () => startFocus(task.id));
      row.appendChild(focus);
    }
  }

  // Last in the row, past everything you press all day: the one control here
  // that destroys work rather than doing it. Finished tasks get it too —
  // clearing out the done list is most of what it is for.
  row.appendChild(taskMenuBtn(task));
  row.appendChild(deleteBtn(task));
  el.appendChild(row);

  if (active) {
    const badges = document.createElement("div");
    badges.className = "task-badges";
    const add = (text, cls = "") => {
      const b = document.createElement("span");
      b.className = "badge " + cls;
      b.textContent = text;
      badges.appendChild(b);
      return b;
    };
    if (task.id === state.next_task_id) add("next up", "next-badge");
    // Folded away, but the thing you were told to do next is in there:
    // hiding that without a word is how a good list quietly stops working.
    if (collapsed && holdsNextTask(task)) add("next up inside", "next-badge");
    // The score, out in the open. It is the number the calendar sorts by and
    // the number "next up" is picked with, so it belongs on the task itself
    // rather than buried in a dialog.
    if (task.score != null) {
      add(`★ ${Math.round(task.score)}`, "score-badge").title = scoreTitle(task);
    }
    // And beside it, what finishing it pays: the score ranks, XP rewards, and
    // the two are different numbers.
    const xpAhead = mod("xp") ? xpToEarn([task]) : 0;
    if (xpAhead) {
      add(`${xpAhead} XP`, "score-badge xp-ahead").title = task.has_subtasks
        ? `Finishing the steps still open inside it pays ${xpAhead} XP.`
        : `Finishing it pays ${xpAhead} XP: ${task.xp_rate} XP a minute for ` +
          `its padded estimate, up to 20% more if you time it and come in under.`;
    }
    // A task that contains subtasks is worth what it holds: the estimate is
    // the sum of everything underneath. The deadline is the container's own,
    // because a step no longer carries one to roll up.
    const est = task.has_subtasks ? task.rollup_estimate : task.buffered_estimate;
    const dlIso = task.has_subtasks ? task.rollup_deadline : task.deadline;
    const dlSrc = task.has_subtasks ? task.rollup_deadline_source : task.deadline_source;
    if (est != null) {
      const b = add(`~${fmtMinutes(est)}`, "");
      if (task.has_subtasks) b.title = "Total of all subtasks";
    }
    // When it is due to begin, when that is still ahead of you. A deadline
    // says when it must be finished; on a list of things you have not started,
    // "starts 18:00" is usually the more useful half.
    const startBadge = fmtStart(task.start_at);
    if (startBadge) add(startBadge.label, "start-badge").title = startBadge.title;
    const dl = fmtDeadline(dlIso);
    // A deadline that has gone by is the one badge worth making clickable:
    // the thing you want the second you read it is to move it, and the
    // calendar is a detour for that. Same dialog, same "keeps its length"
    // promise — just reachable from where the task actually lives.
    if (dl && dl.overdue) badges.appendChild(nudgeBadge(task, dl, dlSrc));
    else if (dl) add(dl.label + (dlSrc === "auto" ? " (auto)" : ""), dl.cls);
    if (task.quadrant) add(QUAD_LABEL[task.quadrant], "quad-" + task.quadrant);
    // A task you will see again next week reads differently from a one-off
    // with the same date on it, so the rhythm is on the task, in words.
    if (task.recurrence) {
      const missed = task.recurrence.missed;
      const rb = add("🔁 " + task.recurrence.summary +
                     (missed ? ` · ${missed} missed` : ""),
                     task.recurrence.active ? "repeat-badge" : "repeat-badge over");
      rb.title = task.recurrence.active
        ? `Repeats ${task.recurrence.summary}. Only one copy is on your list ` +
          `at a time — finish this one and the next turns up when it's due.` +
          (missed ? ` ${missed} beat${missed === 1 ? " has" : "s have"} gone ` +
                    `by without being done; nothing is owed for them.` : "")
        : `This was the last one — the repeat has run its course.`;
    }
    if (collapsed)
      add(`${subs.length} subtask${subs.length === 1 ? "" : "s"} hidden`, "folded");
    if (badges.children.length) el.appendChild(badges);
    // The progress bar stays out in the open when a task is folded: a rolled
    // up "40m left · 60%" is the whole point of hiding the steps.
    if (task.has_subtasks) el.appendChild(progressBar(task));
  } else if ((task.xp_awarded && mod("xp")) || task.recurrence) {
    // What it paid, kept next to it. The Done list is the only place the
    // XP total can be traced back to the work that earned it — and the one
    // place you can see a repeating job's history as a run of finished copies.
    const badges = document.createElement("div");
    badges.className = "task-badges";
    if (task.xp_awarded && mod("xp")) {
      const b = document.createElement("span");
      b.className = "badge xp-badge";
      b.textContent = `+${task.xp_awarded} XP`;
      b.title = "What finishing this one paid out: its XP rate for every " +
        "minute of its padded estimate, plus any speed bonus.";
      badges.appendChild(b);
    }
    if (task.recurrence) {
      const b = document.createElement("span");
      b.className = "badge repeat-badge";
      b.textContent = "🔁";
      b.title = `One of a repeating job — ${task.recurrence.summary}.`;
      badges.appendChild(b);
    }
    el.appendChild(badges);
  }

  const waiting = pendingFor(task.id);
  if (!collapsed && (subs.length || composing || waiting.length)) {
    const wrap = document.createElement("div");
    wrap.className = "subtasks";
    for (const sub of subs) {
      if (!searchShown || searchShown.has(sub.id)) wrap.appendChild(taskNode(sub, true));
    }
    for (const p of waiting) wrap.append(...shimmerRows(p));
    if (composing) wrap.appendChild(subtaskComposer(task.id));
    el.appendChild(wrap);
  }
  return el;
}

/* The "starts …" badge, or nothing.
 *
 * Only ever shown while the start time is still ahead: once it has gone by,
 * the task is simply something you should be doing, which the urgency and the
 * deadline badge already say more usefully than a stale timestamp would. */
function fmtStart(iso) {
  if (!iso) return null;
  const when = new Date(iso);
  const mins = Math.round((when - Date.now()) / 60000);
  if (mins <= 0) return null;
  const today = new Date().toDateString() === when.toDateString();
  const clock = when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return {
    label: mins < 60 ? `⏳ starts in ${fmtMinutes(mins)}`
         : today ? `⏳ starts ${clock}`
         : `⏳ starts ${when.toLocaleDateString([], { month: "short", day: "numeric" })}`,
    title: `Meant to begin ${when.toLocaleString()} — the scheduler places it ` +
           `from there, and it stays out of the way until then.`,
  };
}

/* What the score means, in the one place both the list badge and the detail
 * modal read it from. */
function scoreTitle(task) {
  const score = Math.round(task.score);
  const how = task.has_subtasks
    ? `Score ${score}/100, rolled up from the steps still left inside it`
    : `Score ${score}/100 — deadline pressure, impact, and how cheap it is ` +
      `in both effort and time, in one number`;
  if (!mod("xp")) return how + ".";
  return how + (task.has_subtasks || task.xp_value == null
    ? ". Each of those steps pays its own XP when you finish it."
    : `. Finishing it earns ${task.xp_value} XP: ${task.xp_rate} XP a minute ` +
      `for its padded estimate, up to 20% more if you time it and come in under.`);
}

/* The overdue badge, as a button. Clicking it opens the nudge dialog on this
 * one task; the calendar's rail is where you move the whole pile at once.
 *
 * The label carries the invitation rather than the verdict — "reschedule when
 * ready" is the same click as "OVERDUE" would have been, minus the implication
 * that you have done something wrong by not having done it yet. */
function nudgeBadge(task, dl, dlSrc) {
  const btn = document.createElement("button");
  btn.className = "badge gentle nudge-badge";
  btn.type = "button";
  btn.textContent = dl.label + (dlSrc === "auto" ? " (auto)" : "") +
    " · reschedule when ready";
  btn.title = `Move “${task.title}” to a new deadline — it keeps its ` +
    `length (${fmtMinutes(task.length_min)} of buffered work)` +
    (task.has_subtasks ? ", and its subtasks slide with it" : "");
  btn.setAttribute("aria-label", "Reschedule " + task.title);
  btn.addEventListener("click", () => openNudge([task]));
  return btn;
}

/* ---------------- deleting ----------------
 * The only thing in the list with nothing behind it. Completing a task keeps
 * it, discarding a task keeps it; deleting takes the row out of the database,
 * and the schema cascades, so everything nested underneath goes with it.
 *
 * That cascade is the part worth stopping for, because what you lose is
 * rarely the line you clicked on: a container is one line by design — folded
 * away, or just read past — and the eleven steps it holds are the actual
 * cost. So a task with subtasks is counted, listed and confirmed against by
 * name, and a leaf is asked about once and no more than once. Deleting is
 * meant to stay usable; the warning is for when it isn't what it looks like. */

const DELETE_PREVIEW = 5;  // subtasks named in the warning before "…and N more"

function deleteBtn(task) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "task-btn ghost danger";
  btn.textContent = "✕";
  const n = flatten(task.subtasks || []).length;
  btn.title = n
    ? `Delete this task and the ${n} subtask${n === 1 ? "" : "s"} under it`
    : "Delete this task";
  btn.setAttribute("aria-label", "Delete " + task.title);
  btn.addEventListener("click", () => deleteTask(task.id));
  return btn;
}

async function deleteTask(id) {
  const task = findTask(id);
  if (!task) return;
  // Everything under it, at every depth and whatever its status: the cascade
  // makes no distinction, so neither does the count you are shown.
  const doomed = flatten(task.subtasks || []);
  const n = doomed.length;
  let message = `Delete “${task.title}”?`;
  if (n) {
    const lines = doomed.slice(0, DELETE_PREVIEW).map((t) => `  • ${t.title}`);
    if (n > lines.length) lines.push(`  • …and ${n - lines.length} more`);
    message =
      `“${task.title}” has ${n} subtask${n === 1 ? "" : "s"} nested under it, ` +
      `and ${n === 1 ? "it goes" : "they all go"} too:\n\n` +
      lines.join("\n") + `\n\nDelete all ${n + 1} of them?`;
  }
  if (task.recurrence && task.recurrence.active) {
    // Deleting one copy of a repeating job deletes that copy. Saying so is
    // the difference between clearing today's chore and quietly discovering
    // next week that you cancelled it.
    message += `\n\n“${task.title}” repeats ${task.recurrence.summary}. ` +
      `Deleting this copy skips this one — the next still comes. ` +
      `Use Repeat → Doesn't repeat in the task to stop it for good.`;
  }
  if (!confirm(message + "\n\nThis can't be undone.")) return;
  // The row has to still exist to be animated out of the list, so this is the
  // one place the motion genuinely gates the work rather than riding alongside
  // it. ~260ms, and the request goes out the moment it lands.
  const node = document.querySelector(`.task[data-id="${cssEscape(id)}"]`);
  if (node) await new Promise((done) => Motion.leave(node, done));
  // An "add a subtask" box open on a task that is about to stop existing has
  // nowhere left to put what you type.
  if (subtaskDraftFor === id || doomed.some((t) => t.id === subtaskDraftFor))
    subtaskDraftFor = null;
  try {
    applyState(await api(`/tasks/${id}`, { method: "DELETE" }));
    toast(n ? `Deleted “${task.title}” and ${n} subtask${n === 1 ? "" : "s"}.`
            : `Deleted “${task.title}”.`);
  } catch (e) { toast(e.message, true); }
}

/* ---------------- menus & templates ----------------
 * One small pop-up menu, shared by a task's ☰ and the 📋 Templates button.
 * A template is a saved copy of a task and its steps; using one adds a fresh
 * copy to the open project. */

let openMenu = null;  // {el, anchor} while a menu is showing

function closeMenu(refocus = false) {
  if (!openMenu) return;
  const { el, anchor } = openMenu;
  openMenu = null;
  el.remove();
  anchor.setAttribute("aria-expanded", "false");
  if (refocus) anchor.focus();
}

/* `rows` is a list of {label, onClick, onDelete?, deleteLabel?}; an empty
 * list shows `empty` instead. */
function showMenu(anchor, rows, empty = "") {
  const wasOpen = openMenu && openMenu.anchor === anchor;
  closeMenu();
  if (wasOpen) return;  // a second click on the same button closes it
  const el = document.createElement("div");
  el.className = "popmenu";
  el.setAttribute("role", "menu");
  for (const r of rows) {
    const line = document.createElement("div");
    line.className = "popmenu-row";
    const item = document.createElement("button");
    item.type = "button";
    item.className = "popmenu-item";
    item.setAttribute("role", "menuitem");
    item.textContent = r.label;
    item.title = r.label;
    item.addEventListener("click", () => { closeMenu(); r.onClick(); });
    line.appendChild(item);
    if (r.onDelete) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "task-btn ghost danger";
      del.textContent = "✕";
      del.title = r.deleteLabel;
      del.setAttribute("aria-label", r.deleteLabel);
      del.addEventListener("click", () => { closeMenu(); r.onDelete(); });
      line.appendChild(del);
    }
    el.appendChild(line);
  }
  if (!rows.length) {
    const p = document.createElement("div");
    p.className = "popmenu-empty";
    p.textContent = empty;
    el.appendChild(p);
  }
  document.body.appendChild(el);
  // Under the button, right edges lined up, kept on screen.
  const a = anchor.getBoundingClientRect();
  const left = Math.max(16, Math.min(a.right - el.offsetWidth,
                                     window.innerWidth - el.offsetWidth - 16));
  const below = a.bottom + 4;
  el.style.left = left + "px";
  el.style.top = (below + el.offsetHeight > window.innerHeight - 8
    ? Math.max(8, a.top - el.offsetHeight - 4) : below) + "px";
  anchor.setAttribute("aria-expanded", "true");
  openMenu = { el, anchor };
  const first = el.querySelector("button");
  if (first) first.focus();
}

function taskMenuBtn(task) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "task-btn ghost";
  btn.textContent = "☰";
  btn.title = "More";
  btn.setAttribute("aria-label", "More actions for " + task.title);
  btn.setAttribute("aria-haspopup", "menu");
  btn.addEventListener("click", () => showMenu(btn, [
    { label: "Save as template", onClick: () => saveTemplate(task) },
  ]));
  return btn;
}

async function saveTemplate(task) {
  const name = (prompt("Save as a template named:", task.title) || "").trim();
  if (!name) return;
  try {
    await api(`/tasks/${task.id}/template`, {
      method: "POST", body: JSON.stringify({ name }) });
    toast(`Saved “${name}” as a template.`);
  } catch (e) { toast(e.message, true); }
}

async function openTemplates() {
  const btn = $("templates-btn");
  if (openMenu && openMenu.anchor === btn) { closeMenu(); return; }
  let templates;
  try { ({ templates } = await api("/templates")); }
  catch (e) { toast(e.message, true); return; }
  showMenu(btn, templates.map((t) => ({
    label: t.name,
    onClick: () => useTemplate(t),
    onDelete: () => deleteTemplate(t),
    deleteLabel: `Delete the “${t.name}” template`,
  })), "No templates yet. Use a task's ☰ → Save as template.");
}

async function useTemplate(t) {
  try {
    applyState(await api(`/templates/${t.id}/use`, { method: "POST" }));
    toast(`Added “${t.name}” from a template.`);
  } catch (e) { toast(e.message, true); }
}

async function deleteTemplate(t) {
  if (!confirm(`Delete the “${t.name}” template? Tasks already made from it stay.`))
    return;
  try {
    await api(`/templates/${t.id}`, { method: "DELETE" });
    toast(`Deleted the “${t.name}” template.`);
  } catch (e) { toast(e.message, true); }
}

/* Which task ids the list has already drawn. The list is rebuilt wholesale on
 * every state change, so without this every row would re-animate every time
 * anything at all happened. Cleared when the open project changes, because
 * arriving at a different list should read as arriving. */
const drawn = new Set();

function render() {
  // A task's ☰ menu has no row left to belong to once the list is rebuilt.
  if (openMenu && openMenu.anchor.closest(".task")) closeMenu();
  const list = $("task-list");
  list.replaceChildren();
  const active = state.tasks.filter(
    (t) => t.status === "todo" || t.status === "in_progress");
  searchShown = searchRows(state.tasks, searchQuery);
  const searching = !!searchShown;
  const shown = searching ? active.filter((t) => searchShown.has(t.id)) : active;
  // New top-level tasks on their way: a placeholder where the eye already is,
  // at the head of the list under the box they were typed into.
  for (const p of pendingFor(null)) list.append(...shimmerRows(p));
  for (const t of sortActive(shown)) list.appendChild(taskNode(t, false));
  // The compiled list has nowhere to put a new task and no order of its own
  // to drag one into, so the box and the hint about dragging both stand down
  // and say why.
  const all = !!state.all_tasks;
  $("add-form").hidden = all;
  $("all-hint").hidden = !all;
  $("empty-hint").hidden = all || active.length > 0 || pendingFor(null).length > 0;
  $("list-hint").hidden = all || active.length === 0;
  // Nothing to sort is nothing to decide about: the bar arrives with the list.
  // It stays while a search is typed in, so the search can be cleared.
  $("list-toolbar").hidden = active.length === 0 && !searching;
  $("search-empty").hidden = !searching || shown.length > 0 || active.length === 0;
  $("search-empty").textContent = `No open tasks match “${searchQuery.trim()}”.`;
  renderSortBar();
  const project = (state.projects || []).find(
    (p) => p.id === state.active_project_id);
  $("empty-project").textContent = project && (state.projects || []).length > 1
    ? `“${project.name}” is empty. ` : "Nothing here yet. ";

  // Done, dropped, and gone by. A missed beat belongs here rather than in the
  // list: it is not a thing to do any more, and it is not a thing you did.
  // Archived ones are put away, not gone: they still count in every number.
  const finished = state.tasks.filter(
    (t) => ["done", "discarded", "missed"].includes(t.status) && !t.archived &&
      (!searchShown || searchShown.has(t.id)));
  $("done-section").hidden = finished.length === 0;
  const doneList = $("done-list");
  doneList.replaceChildren();
  for (const t of finished) doneList.appendChild(taskNode(t, false));

  Motion.enterNew(list, drawn);
  // Steps that have just been unfolded get their own little cascade out from
  // under the container's lid.
  if (unfoldedNode) {
    const wrap = list.querySelector(
      `.task[data-id="${cssEscape(unfoldedNode)}"] > .subtasks`);
    unfoldedNode = null;
    if (wrap) Motion.unfold(wrap);
  }
  renderRail();
  restoreListFocus();
}

/* The rail. Two bars, both of them counting something the app already knows —
 * there is no streak table and no weekly rollup on the server, and a number
 * invented on the page to fill a card is worse than an empty card. */
function renderRail() {
  const mine = state.tasks || [];
  const done = mine.filter((t) => t.status === "done").length;
  // Dropped work is off the plan, and so is a beat that went by: neither is
  // something still to do, and counting them would make the bar read worse
  // the longer a rhythm goes unmet, which helps nobody.
  const total = mine.filter(
    (t) => !["discarded", "missed"].includes(t.status)).length;
  $("rail-streak").textContent = total ? `${done} / ${total}` : "nothing yet";
  $("rail-streak-fill").style.width = (total ? (done / total) * 100 : 0) + "%";

  const xp = state.xp;
  const on = !!(xp && mod("xp"));
  $("rail-goal-label").textContent = on ? `Level ${xp.level}` : "Level";
  $("rail-goal").textContent = on ? `${xp.into_level} / ${xp.level_span}` : "off";
  $("rail-goal-fill").style.width = (on ? xp.progress * 100 : 0) + "%";
  $("rail-xp").textContent = on ? `level ${xp.level} · ${xp.total} XP earned` : "";
  railAverage("rail-minute-xp", on ? xp.per_minute : null, 2);
  // Pace rather than rate: what the last month has paid out per day, quiet
  // days included. The window is only in the tooltip because the row is a
  // label and a number wide, and an unlabelled 30 would read as the value.
  railAverage("rail-daily-xp", on ? xp.daily : null, 0, 1);
  $("rail-daily-xp-label").title =
    on ? `XP a day over the last ${xp.daily_days} days, quiet days included` : "";

  // Open, top-level tasks only: what is actually still ahead of you in this
  // list, not what has already been finished or discarded.
  const open = mine.filter((t) => t.status === "todo" || t.status === "in_progress");
  const timeLeft = open.reduce((sum, t) =>
    sum + (t.has_subtasks ? (t.rollup_remaining || 0) : (t.buffered_estimate || 0)), 0);
  const xpLeft = xpToEarn(open);
  $("rail-time-total").textContent = open.length ? fmtMinutes(timeLeft) : "—";
  $("rail-xp-left").textContent = !on ? "off" : open.length ? xpLeft : "—";
}

/* The two averages under the level, drawn so a change is seen: the number
 * counts from where it was to where it is, and the difference floats up off
 * it ("+0.4"). Nothing moves on the first draw or when the value is gone, and
 * reduced motion gets the new number straight away, float and all. */
const railShown = {};   // id -> the value currently on screen
const RAIL_COUNT_MS = 900;

function railAverage(id, value, digits, floatDigits = digits) {
  const el = $(id);
  const prev = railShown[id];
  railShown[id] = value;
  if (value == null) { el.textContent = "—"; return; }
  const fmt = (v) => v.toFixed(digits);
  if (prev == null || fmt(prev) === fmt(value)) {
    if (el.dataset.counting !== "1") el.textContent = fmt(value);
    return;
  }
  const delta = value - prev;
  railFloat(el, `${delta > 0 ? "+" : "−"}${Math.abs(delta).toFixed(floatDigits || 1)}`,
            delta < 0);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    el.textContent = fmt(value);
    return;
  }
  const started = performance.now();
  el.dataset.counting = "1";
  const step = (now) => {
    if (railShown[id] !== value) return;  // a newer value took over
    const t = Math.min(1, (now - started) / RAIL_COUNT_MS);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = fmt(prev + delta * eased);
    if (t < 1) requestAnimationFrame(step);
    else delete el.dataset.counting;
  };
  requestAnimationFrame(step);
}

function railFloat(el, text, down) {
  const float = document.createElement("span");
  float.className = "rail-float" + (down ? " down" : "");
  float.textContent = text;
  float.setAttribute("aria-hidden", "true");
  el.parentElement.appendChild(float);
  float.addEventListener("animationend", () => float.remove());
  setTimeout(() => float.remove(), 2000);  // in case the animation never runs
}

/* The list is rebuilt wholesale on every state change, so anything the user
 * was typing in or steering with the keyboard has to be handed its focus
 * back afterwards. */
function restoreListFocus() {
  if (subtaskDraftFor) {
    const input = document.querySelector(
      `.task[data-id="${cssEscape(subtaskDraftFor)}"] .subtask-composer input`);
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return;
    }
    subtaskDraftFor = null;  // parent vanished (completed, deleted, discarded)
  }
  if (handleFocusFor) {
    const handle = document.querySelector(
      `.task[data-id="${cssEscape(handleFocusFor)}"] > .task-row > .drag-handle`);
    handleFocusFor = null;
    if (handle) handle.focus();
  }
  if (toggleFocusFor) {
    const twist = document.querySelector(
      `.task[data-id="${cssEscape(toggleFocusFor)}"] > .task-row > .twisty`);
    toggleFocusFor = null;
    if (twist) twist.focus();
  }
}

function cssEscape(value) {
  return window.CSS && CSS.escape ? CSS.escape(value) : value;
}

/* ---------------- manual subtasks ---------------- */

function openSubtaskComposer(parentId) {
  subtaskDraftFor = parentId;
  subtaskDraftText = "";
  // Typing into a box you cannot see is no use: opening the composer on a
  // folded task unfolds it, here and on the server.
  const task = findTask(parentId);
  if (task && task.collapsed) {
    task.collapsed = false;
    patchTask(parentId, { collapsed: false });
  }
  render();
}

function closeSubtaskComposer() {
  subtaskDraftFor = null;
  subtaskDraftText = "";
  render();
}

/* Stays open after each add: subtasks come out of your head in bursts, and
 * re-opening the box for every one of them is exactly the kind of friction
 * this app exists to remove. */
function subtaskComposer(parentId) {
  const form = document.createElement("form");
  form.className = "subtask-composer";
  form.autocomplete = "off";

  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = 500;
  input.placeholder = "New subtask… (Enter adds, Esc closes)";
  input.value = subtaskDraftText;
  input.addEventListener("input", () => { subtaskDraftText = input.value; });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); closeSubtaskComposer(); }
  });

  const add = document.createElement("button");
  add.type = "submit";
  add.className = "accent task-btn";
  add.textContent = "Add";

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "ghost task-btn";
  cancel.textContent = "✕";
  cancel.title = "Done adding subtasks";
  cancel.addEventListener("click", closeSubtaskComposer);

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const title = input.value.trim();
    if (!title) { closeSubtaskComposer(); return; }
    subtaskDraftText = "";
    input.value = "";
    addTask(title, parentId);
  });

  form.append(input, add, cancel);
  return form;
}

/* ---------------- toasts & celebration ---------------- */

let toastTimer = null;
/* `undo` is a {label, run} pair: a button in the toast, for the handful of
 * things that change a lot of rows at once. Everything else in the app changes
 * one thing at a time and can be put back by hand. */
function toast(msg, isError = false, undo = null) {
  const el = $("toast");
  el.replaceChildren(document.createTextNode(msg));
  el.className = "toast" + (isError ? " error" : "");
  if (undo) {
    const btn = document.createElement("button");
    btn.className = "toast-undo";
    btn.textContent = undo.label || "Undo";
    btn.addEventListener("click", () => { el.hidden = true; undo.run(); });
    el.appendChild(btn);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, undo ? 10000 : 4000);
}

/* Proactive half of connection-loss handling: the reactive half is api()
 * throwing a clear error on a failed fetch, above. This catches the case
 * where nothing is even in flight — the network itself drops while the tab
 * sits idle, which the browser reports directly rather than the app having
 * to notice a request failing. */
function wireConnectionBanner() {
  const banner = $("connection-banner");
  const show = () => { banner.hidden = false; };
  const hide = () => {
    if (banner.hidden) return;
    banner.hidden = true;
    toast("Back online.");
  };
  window.addEventListener("offline", show);
  window.addEventListener("online", hide);
  if (!navigator.onLine) show();
}

/* ---------------- keeping up with other devices ----------------
 * Every change here round-trips at once, but a change made on your phone
 * only reaches this tab when it next asks. So it asks: once a minute while
 * it is on screen, and straight away when you come back to it. Never while
 * you are in the middle of something a redraw would knock over: an open
 * dialog or menu, a drag, a rename, or typing into the list. */
const REFRESH_MS = 60_000;
const REFRESH_MIN_GAP_MS = 2_000;  // focus and visibility often fire together
let lastRefresh = 0;
let refreshing = false;

function busyForRefresh() {
  if (document.hidden || refreshing) return true;
  if (document.querySelector("dialog[open]") || openMenu) return true;
  if (dragId || dragProjectId || renamingProject) return true;
  const el = document.activeElement;
  return !!el?.closest?.("#task-list, #done-list, #tab-strip, #add-form") &&
    !!el.closest("input, textarea, select");
}

async function backgroundRefresh() {
  if (busyForRefresh() || Date.now() - lastRefresh < REFRESH_MIN_GAP_MS) return;
  refreshing = true;
  lastRefresh = Date.now();
  try {
    applyState(await api("/state"));
    // Habits are only re-read when asked; a tick from another device counts.
    refreshHabits(true);
  } catch {
    // Quiet on purpose: the connection banner already speaks for a dead
    // server, and a toast every minute would only nag about it.
  } finally {
    refreshing = false;
  }
}

function wireAutoRefresh() {
  setInterval(backgroundRefresh, REFRESH_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) backgroundRefresh();
  });
  window.addEventListener("focus", backgroundRefresh);
}

/* Clear the Done list without losing anything: the tasks are flagged, not
 * deleted, and keep counting towards XP and every average. */
async function archiveFinished() {
  const ids = state.tasks.filter(
    (t) => ["done", "discarded", "missed"].includes(t.status) && !t.archived)
    .map((t) => t.id);
  if (!ids.length) return;
  const move = (archived) => api("/tasks/archive", {
    method: "POST", body: JSON.stringify({ task_ids: ids, archived }),
  });
  try {
    applyState(await move(true));
    toast(`Archived ${ids.length} finished task${ids.length === 1 ? "" : "s"}.`, false, {
      run: async () => {
        try { applyState(await move(false)); } catch (e) { toast(e.message, true); }
      },
    });
  } catch (e) { toast(e.message, true); }
}

/* ---------------- 💬 Ask ----------------
 * A conversation with the app itself. Kept in the page, and sent whole on
 * each message; the server stores none of it. When a reply changed something,
 * the fresh state comes back with it and the list redraws. */
const chatHistory = [];
let chatBusy = false;

function chatBubble(role, text, actions = []) {
  const el = document.createElement("div");
  el.className = `chat-msg ${role}`;
  el.textContent = text;  // plain text: a model's reply is never HTML here
  if (actions.length) {
    const row = document.createElement("div");
    row.className = "chat-actions";
    for (const a of actions) {
      const chip = document.createElement("span");
      chip.className = "chat-action" + (a.ok ? "" : " failed");
      chip.textContent = (a.ok ? "🔧 " : "⚠ ") + a.tool.replaceAll("_", " ");
      chip.title = a.ok ? "Ran" : "This one failed";
      row.appendChild(chip);
    }
    el.appendChild(row);
  }
  const log = $("chat-log");
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}

async function sendChat() {
  const input = $("chat-input");
  const text = input.value.trim();
  if (!text || chatBusy) return;
  chatBusy = true;
  $("chat-send").disabled = true;
  input.value = "";
  chatHistory.push({ role: "user", content: text });
  chatBubble("user", text);
  const pending = chatBubble("assistant pending", "Thinking…");
  try {
    const res = await api("/chat", {
      method: "POST", body: JSON.stringify({ messages: chatHistory.slice(-60) }),
    });
    pending.remove();
    chatHistory.push({ role: "assistant", content: res.reply });
    chatBubble("assistant", res.reply, res.actions || []);
    if (res.state) applyState(res.state);
  } catch (e) {
    pending.remove();
    chatHistory.pop();  // not answered, so not part of the conversation
    chatBubble("assistant error", e.message);
    input.value = text;
  }
  chatBusy = false;
  $("chat-send").disabled = false;
  input.focus();
}

function wireChat() {
  $("btn-chat").addEventListener("click", () => {
    $("modal-chat").showModal();
    $("chat-input").focus();
  });
  $("chat-form").addEventListener("submit", (e) => { e.preventDefault(); sendChat(); });
  $("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendChat();
    }
  });
  $("chat-clear").addEventListener("click", () => {
    chatHistory.length = 0;
    for (const el of $("chat-log").querySelectorAll(".chat-msg")) el.remove();
    $("chat-input").focus();
  });
}

function celebrate() {
  if (!mod("xp")) return;
  const box = $("celebration");
  box.hidden = false;
  // The theme's own colours, so the celebration belongs to the app rather
  // than arriving from a party-supplies shop.
  const colors = ["#67d8ea", "#8f7ce6", "#e8c46a", "#7fe0b0", "#eaf4ff"];
  for (let i = 0; i < 36; i++) {
    const c = document.createElement("div");
    c.className = "confetti";
    c.style.left = Math.random() * 100 + "vw";
    c.style.background = colors[i % colors.length];
    c.style.animationDelay = Math.random() * 0.4 + "s";
    // Every piece gets its own sideways drift and its own spin. Identical
    // arcs read as a machine firing; a spread of them reads as a handful of
    // paper thrown in the air, which is the whole idea.
    c.style.setProperty("--drift", (Math.random() * 240 - 120).toFixed(0) + "px");
    c.style.setProperty("--spin", (360 + Math.random() * 720).toFixed(0) + "deg");
    // Each piece cleans up after its own fall, so a burst from finishing one
    // task never wipes out a still-falling burst from another.
    c.addEventListener("animationend", () => {
      c.remove();
      if (!box.childElementCount) box.hidden = true;
    });
    box.appendChild(c);
  }
}

/* ---------------- daily budget ----------------
 * Nothing to see until the budget starts biting, and then one badge saying
 * so. The server has already decided which tier answers which call; this only
 * reports it, so the badge and the routing can never disagree. */

function money(usd) {
  return `$${Number(usd || 0).toFixed(2)}`;
}

function renderThrottle() {
  const badge = $("throttle-badge");
  const spend = state.spend;
  if (!spend || !spend.stage) { badge.hidden = true; return; }
  badge.hidden = false;
  badge.textContent = `⚡ ${money(spend.today)} / ${money(spend.budget)}`;
  badge.title = `Running cheap: ${spend.note}. Braindumps use the ` +
    `${spend.tiers.deep} model, breakdowns the ${spend.tiers.balanced} one. ` +
    `Resets at midnight.`;
}

/* ---------------- XP & levels ----------------
 * The bar in the corner is the same score you can read on every task, added
 * up: finish something worth 62 and the bar moves 62. It only ever animates
 * on a gain — every other state read redraws it exactly where it already was,
 * because a bar that slides about on its own is noise, not feedback. */

let xpDrawn = null;      // what the meter is currently showing
let xpGainTimer = null;
const XP_FILL_MS = 600;      // fallback fill duration; see xpFillDuration for real gains
const XP_FILL_MS_MIN = 260;  // a sliver of a gain still gets a real, audible roll
const XP_FILL_MS_MAX = 720;  // past this a big gain would feel sluggish, not epic

/* How long a fill (and its tick roll) takes: longer for a bigger bite out of
 * the bar, so the sound and the motion both say "that was a big one" instead
 * of firing the same blip no matter what just got finished. */
function xpFillDuration(fraction) {
  const f = Math.max(0, Math.min(1, fraction));
  return Math.round(XP_FILL_MS_MIN + f * (XP_FILL_MS_MAX - XP_FILL_MS_MIN));
}

function renderXp() {
  const meter = $("xp-meter");
  const xp = state.xp;
  if (!xp || !mod("xp")) {
    meter.hidden = true;
    // Remembered even while hidden, so turning the setting back on shows the
    // bar where it belongs instead of replaying an animation you missed.
    xpDrawn = xp ? { level: xp.level, progress: xp.progress } : null;
    return;
  }
  const wasHidden = meter.hidden;
  meter.hidden = false;
  $("xp-level").textContent = xp.level;
  $("xp-count").textContent = `${xp.into_level} / ${xp.level_span}`;
  meter.title = `Level ${xp.level} — ${xp.total} XP earned, ${xp.to_next} to ` +
    `level ${xp.level + 1}. Finishing a task pays its XP rate for every minute of it.`;
  meter.setAttribute("aria-label",
    `Level ${xp.level}, ${xp.into_level} of ${xp.level_span} XP`);

  const gained = xp.gained || 0;
  const previous = xpDrawn;
  xpDrawn = { level: xp.level, progress: xp.progress };
  if (!gained || wasHidden || !previous) { xpFill(xp.progress, false); return; }

  xpFloat(gained);
  // The focus overlay covers the header, so a bar sliding about underneath it
  // is a reward nobody sees. Finishing a task from inside a session says it in
  // the one thing that does show through.
  if (focus.open) toast(`+${gained} XP`);
  if (xp.level > previous.level) {
    // Run the old level out to the end before starting the new one: a bar
    // that jumps from nearly-full to nearly-empty with no fanfare reads as
    // losing your progress rather than as passing a milestone.
    const upMs = xpFillDuration(1 - previous.progress);
    xpFill(1, false, upMs);
    Motion.play("xpgain", { durationMs: upMs, progress: 1 });
    setTimeout(() => {
      xpFill(0, true);          // back to empty with no animation at all
      const downMs = xpFillDuration(xp.progress);
      xpFill(xp.progress, false, downMs);
      meter.classList.remove("levelup");
      void meter.offsetWidth;   // restart the flash if two levels land at once
      meter.classList.add("levelup");
      Motion.play("levelup");
      Motion.play("xpgain", { durationMs: downMs, progress: xp.progress });
      toast(`Level ${xp.level}! ${xp.to_next} XP to the next one.`);
    }, upMs + 40);
  } else {
    const ms = xpFillDuration(xp.progress - previous.progress);
    xpFill(xp.progress, false, ms);
    Motion.play("xpgain", { durationMs: ms, progress: xp.progress });
  }
}

/* `snap` fills without animating — the one moment that needs it is the reset
 * to an empty bar on a level-up, which must not be seen sliding backwards. */
function xpFill(progress, snap, durationMs) {
  const fill = $("xp-fill");
  const width = Math.max(0, Math.min(1, progress)) * 100 + "%";
  if (!snap) {
    fill.style.transitionDuration = (durationMs || XP_FILL_MS) + "ms";
    fill.style.width = width;
    return;
  }
  fill.style.transition = "none";
  fill.style.width = width;
  void fill.offsetWidth;  // force the reflow, so the next width does animate
  fill.style.transition = "";
  fill.style.transitionDuration = "";
}

/* The "+62 XP" that rises off the bar. */
function xpFloat(amount) {
  const el = $("xp-gain");
  el.textContent = `+${amount} XP`;
  el.hidden = false;
  el.classList.remove("rise");
  void el.offsetWidth;
  el.classList.add("rise");
  clearTimeout(xpGainTimer);
  xpGainTimer = setTimeout(() => {
    el.hidden = true;
    el.classList.remove("rise");
  }, 1600);
}

/* ---------------- task actions ---------------- */

/* ---- placeholders for tasks still being made ----
 * Creating a task waits on the server, and on the AI more often than not, so
 * for a second or ten there is nothing to show. A shimmering row where the
 * new one will land says "it's coming" instead of leaving you wondering if
 * the click took. Each entry is {parentId, count, label}; null parentId is
 * the top of the list. */
const pendingRows = new Map();
let pendingSeq = 0;

function pendingFor(parentId) {
  return [...pendingRows.values()].filter((p) => p.parentId === parentId);
}

function startPending(parentId, count, label) {
  const id = ++pendingSeq;
  pendingRows.set(id, { parentId, count, label });
  render();
  return id;
}

/* Taken off without a redraw when the reply is about to redraw anyway. */
function endPending(id, redraw = true) {
  if (pendingRows.delete(id) && redraw) render();
}

function shimmerRows({ count, label }) {
  return Array.from({ length: count }, (_, i) => {
    const el = document.createElement("div");
    el.className = "task shimmer-row";
    el.setAttribute("role", "status");
    el.setAttribute("aria-label", label);
    if (i) el.setAttribute("aria-hidden", "true");
    const row = document.createElement("div");
    row.className = "task-row";
    const box = document.createElement("span");
    box.className = "shimmer shimmer-box";
    const line = document.createElement("span");
    line.className = "shimmer shimmer-line";
    // Lines of a few lengths, so a stack of them reads as tasks, not stripes.
    line.style.width = [62, 44, 54, 38][i % 4] + "%";
    row.append(box, line);
    el.appendChild(row);
    return el;
  });
}

async function addTask(title, parentId = null) {
  // The box kicks as it lets go, so the eye is already travelling down to the
  // list by the time the new row arrives there. Staging, in one line.
  if (!parentId) Motion.kick($("add-form"), "sent");
  const pending = startPending(parentId, 1, `Adding “${title}”…`);
  try {
    const next = await api("/tasks", {
      method: "POST",
      body: JSON.stringify({ title, parent_id: parentId }),
    });
    endPending(pending, false);
    applyState(next);
  } catch (e) { endPending(pending); toast(e.message, true); }
}

async function breakdown(id, btn) {
  if (btn) { btn.disabled = true; btn.textContent = "…"; }
  const pending = startPending(id, 3, "Breaking this task down…");
  try {
    const next = await api(`/tasks/${id}/breakdown`, {
      method: "POST",
      body: JSON.stringify({ granularity: Number($("add-granularity").value) || null }),
    });
    endPending(pending, false);
    applyState(next);
  } catch (e) { endPending(pending); toast(e.message, true); }
  if (btn) { btn.disabled = false; btn.textContent = "⚡"; }
}

async function completeTask(id, actualMinutes) {
  // Read the rhythm before the task is finished: what comes back after this
  // one is the question ticking off a repeating task always raises, and by
  // the time the reply lands this copy is on the Done list.
  const repeat = findAnyTask(id)?.recurrence;
  try {
    applyState(await api(`/tasks/${id}/complete`, {
      method: "POST",
      body: JSON.stringify({ actual_time: actualMinutes }),
    }));
    celebrate();
    if (repeat?.active) announceNextOccurrence(repeat.series_id, id);
  } catch (e) { toast(e.message, true); }
}

/* Ticking off a copy of a repeating job and seeing nothing take its place
 * reads as a feature that has quietly stopped working — and most of the time
 * nothing is wrong at all: the next one simply is not due yet, and "not yet"
 * is invisible. So the app says which of the three it was. */
function announceNextOccurrence(seriesId, doneId) {
  const fresh = (state.tasks || []).find(
    (t) => t.id !== doneId && t.recurrence?.series_id === seriesId &&
           (t.status === "todo" || t.status === "in_progress"));
  if (fresh) {
    toast(`🔁 The next one is on your list${fresh.deadline
      ? `, due ${new Date(fresh.deadline).toLocaleString()}` : ""}.`);
    return;
  }
  const after = findTask(doneId)?.recurrence;
  if (after && !after.active) {
    toast("🔁 That was the last one — this repeat has run its course.");
  } else if (after?.next_at) {
    toast(`🔁 The next one is due ${new Date(after.next_at).toLocaleString()}` +
          ` — it joins your list nearer the time, and it is already on the calendar.`);
  }
}

async function patchTask(id, fields) {
  try {
    applyState(await api(`/tasks/${id}`, {
      method: "PATCH", body: JSON.stringify(fields),
    }));
  } catch (e) { toast(e.message, true); }
}

/* ---------------- manual ordering & nesting ----------------
 * Drag a task by its ⠿ handle: dropping on the top or bottom edge of another
 * task places it above or below as a sibling, dropping on the middle nests it
 * inside, and dropping on empty list space pulls it back out to the top level.
 * The same moves are on the keyboard once the handle is focused, because
 * drag-and-drop is unusable for plenty of the people this app is for.
 *
 * Nesting is the one that leaves the sorter alone: which task something
 * belongs inside is true however the list is being read, so the server places
 * it among its new steps by whatever sort is in force rather than switching
 * the list to manual order.
 *
 * The server is told "before/after/inside that task" rather than an index, so
 * a drop always means what it looked like on screen — the visible order and
 * the stored order aren't the same thing until manual ordering kicks in. */

let dragId = null;      // task being dragged
let pendingDrop = null; // {targetId, mode} under the pointer right now

async function moveTask(id, body) {
  const wasAuto =
    settings && body.mode !== "into" && sortMode().field !== "manual";
  try {
    applyState(await api(`/tasks/${id}/move`, {
      method: "POST", body: JSON.stringify(body),
    }));
  } catch (e) { toast(e.message, true); return; }
  // The first hand-placement takes the list off whatever it was sorted by; say
  // so once, then stop. The sorter itself has already flipped to Manual on the
  // server.
  if (wasAuto) {
    try { settings = await api("/settings"); } catch {}
    renderSortBar();
    if (sortMode().field === "manual")
      toast("Manual order on — the list stays exactly as you arrange it. " +
            "Pick another Sort above to go back.");
  }
}

function dragHandle(task, el) {
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = "drag-handle";
  handle.textContent = "⠿";
  handle.title = "Drag to reorder or nest — or use the arrow keys";
  handle.setAttribute("aria-label", "Reorder " + task.title);
  // The task itself carries the drag, but only once you grab the handle:
  // otherwise selecting text or hitting a button turns into a drag.
  handle.addEventListener("mousedown", () => { el.draggable = true; });
  handle.addEventListener("mouseup", () => { el.draggable = false; });
  handle.addEventListener("keydown", (e) => {
    const dir = { ArrowUp: "up", ArrowDown: "down",
                  ArrowLeft: "out", ArrowRight: "in" }[e.key];
    if (!dir) return;
    e.preventDefault();
    nudgeTask(task, dir);
  });

  el.addEventListener("dragstart", (e) => {
    e.stopPropagation();
    dragId = task.id;
    pendingDrop = null;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", task.id);
    el.classList.add("dragging");
  });
  el.addEventListener("dragend", () => {
    el.draggable = false;
    el.classList.remove("dragging");
    dragId = null;
    pendingDrop = null;
    clearDropMarks();
  });

  wireTouchDrag(handle, task, el);
  return handle;
}

/* Phones don't get HTML5 drag-and-drop at all, and this app is meant to be
 * open on one. Same gesture, driven off the touch stream: hold the handle,
 * slide over the task you want to be next to or inside, let go. */
function wireTouchDrag(handle, task, el) {
  let moving = false;

  handle.addEventListener("touchstart", (e) => {
    e.preventDefault();  // the finger is dragging a task, not scrolling
    moving = true;
    dragId = task.id;
    pendingDrop = null;
    el.classList.add("dragging");
  }, { passive: false });

  handle.addEventListener("touchmove", (e) => {
    if (!moving) return;
    e.preventDefault();
    const touch = e.touches[0];
    const under = document.elementFromPoint(touch.clientX, touch.clientY);
    const targetEl = under && under.closest(".task");
    clearDropMarks();
    pendingDrop = null;
    // Only active tasks carry a handle, and only they can be dropped onto.
    if (targetEl && targetEl.dataset.id !== dragId &&
        targetEl.querySelector(":scope > .task-row > .drag-handle") &&
        !inSubtree(dragId, targetEl.dataset.id)) {
      const mode = dropMode(targetEl, touch.clientY);
      pendingDrop = { targetId: targetEl.dataset.id, mode };
      targetEl.classList.add("drop-" + mode);
    } else if (under === $("task-list")) {
      $("task-list").classList.add("drop-root");
    }
  }, { passive: false });

  const finish = () => {
    if (!moving) return;
    moving = false;
    el.classList.remove("dragging");
    const id = dragId, drop = pendingDrop;
    const toRoot = $("task-list").classList.contains("drop-root");
    dragId = null;
    pendingDrop = null;
    clearDropMarks();
    if (!id) return;
    if (drop) moveTask(id, { target_id: drop.targetId, mode: drop.mode });
    else if (toRoot) moveTask(id, { parent_id: null, position: null });
  };
  handle.addEventListener("touchend", finish);
  handle.addEventListener("touchcancel", finish);
}

function wireDropTarget(el, task) {
  el.addEventListener("dragover", (e) => {
    if (!dragId || dragId === task.id || inSubtree(dragId, task.id)) return;
    e.preventDefault();
    e.stopPropagation();  // the innermost task under the pointer wins
    e.dataTransfer.dropEffect = "move";
    const mode = dropMode(el, e.clientY);
    pendingDrop = { targetId: task.id, mode };
    clearDropMarks();
    el.classList.add("drop-" + mode);
  });
  el.addEventListener("drop", (e) => {
    if (!pendingDrop) return;
    e.preventDefault();
    e.stopPropagation();
    const id = dragId, drop = pendingDrop;
    clearDropMarks();
    if (id) moveTask(id, { target_id: drop.targetId, mode: drop.mode });
  });
}

/* Edges of the title row mean "next to this one"; anywhere else on the card —
 * middle, badges, the gap its subtasks live in — means "inside this one". */
function dropMode(el, y) {
  const row = el.querySelector(":scope > .task-row");
  if (!row) return "into";
  const r = row.getBoundingClientRect();
  const edge = Math.max(6, r.height * 0.35);
  if (y < r.top + edge) return "before";
  if (y <= r.bottom && y > r.bottom - edge) return "after";
  return "into";
}

function clearDropMarks() {
  document.querySelectorAll(".drop-before, .drop-after, .drop-into, .drop-root")
    .forEach((el) => el.classList.remove(
      "drop-before", "drop-after", "drop-into", "drop-root"));
}

function inSubtree(rootId, id) {
  const root = findTask(rootId);
  return !!root && flatten([root]).some((t) => t.id === id);
}

/* Siblings as they are actually drawn: top-level tasks go through the sort,
 * subtasks are already in their stored order, and finished ones aren't on
 * screen to move around. */
function renderedSiblings(task) {
  const parent = task.parent_id ? findTask(task.parent_id) : null;
  const list = parent ? (parent.subtasks || []) : state.tasks;
  const active = list.filter(
    (t) => t.status === "todo" || t.status === "in_progress");
  return parent ? active : sortActive(active);
}

function nudgeTask(task, dir) {
  const sibs = renderedSiblings(task);
  const i = sibs.findIndex((t) => t.id === task.id);
  if (i < 0) return;
  const prev = sibs[i - 1], next = sibs[i + 1];
  handleFocusFor = task.id;
  if (dir === "up" && prev) moveTask(task.id, { target_id: prev.id, mode: "before" });
  else if (dir === "down" && next) moveTask(task.id, { target_id: next.id, mode: "after" });
  else if (dir === "in" && prev) moveTask(task.id, { target_id: prev.id, mode: "into" });
  else if (dir === "out" && task.parent_id)
    moveTask(task.id, { target_id: task.parent_id, mode: "after" });
  else handleFocusFor = null;  // already as far that way as it goes
}

/* Empty space in the list is the way back out to the top level. */
function wireListDropTarget() {
  const list = $("task-list");
  // Only the bare list counts. Events that bubble up from a task the drag
  // can't legally land on (its own subtree) must stay refused, not quietly
  // turn into "yank it out to the top level".
  const onBackground = (e) => dragId && e.target === list;
  list.addEventListener("dragover", (e) => {
    if (!onBackground(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    pendingDrop = null;
    clearDropMarks();
    list.classList.add("drop-root");
  });
  list.addEventListener("dragleave", (e) => {
    if (e.target === list) list.classList.remove("drop-root");
  });
  list.addEventListener("drop", (e) => {
    if (!onBackground(e)) return;
    e.preventDefault();
    const id = dragId;
    clearDropMarks();
    if (id) moveTask(id, { parent_id: null, position: null });
  });
}

/* ---------------- detail modal ---------------- */

function isoToLocalInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openDetail(id) {
  const task = findAnyTask(id);
  if (!task) return;
  detailTaskId = id;
  $("d-title").value = task.title;
  $("d-description").value = task.description || "";
  $("d-deadline").value = detailDeadlineShown = isoToLocalInput(task.deadline);
  detailLetAppPick = false;
  $("d-deadline-source").textContent =
    task.deadline_source === "auto" ? "picked by the app" :
    task.deadline_source === "user" ? "set by you" : "none";
  $("d-deadline-auto").hidden = !settings?.auto_deadlines || task.deadline_source === "auto";
  $("d-start").value = isoToLocalInput(task.start_at);
  renderStartPresets();
  updateStartNote();
  updateSlotNote(task);
  $("d-estimate").value = task.estimated_time ?? "";
  $("d-impact").value = task.impact ?? 5;
  $("d-effort").value = task.effort ?? 5;
  $("d-give").value = task.flexibility ?? 3;
  $("d-workday").checked = task.workday_only !== false;
  // Moving between tabs only means anything once there is more than one.
  const projects = state.projects || [];
  const select = $("d-project");
  select.replaceChildren();
  for (const p of projects) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    select.appendChild(opt);
  }
  select.value = task.project_id || state.active_project_id;
  $("d-project-row").hidden = projects.length < 2;
  // Only a top-level task is scheduled: a tree gets one block, and its steps
  // are the checklist inside it rather than six appointments of their own.
  const isStep = !!task.parent_id;
  $("d-when-block").hidden = isStep;
  $("d-start-presets").hidden = isStep;
  $("d-start-note").hidden = isStep;
  $("d-give-row").hidden = isStep;
  const root = isStep ? rootAncestor(task) : null;
  const whenNote = $("d-when-note");
  whenNote.hidden = !isStep;
  whenNote.textContent = root && root.id !== task.id
    ? `Scheduled as part of “${root.title}”, in the slot that task was given. ` +
      `Set the dates there.`
    : "Scheduled as part of the task above it.";
  // Only a top-level task repeats: a step that came back on its own schedule
  // while the thing containing it did not would be a plan nobody could read.
  $("d-repeat-block").hidden = isStep || !mod("recurring");
  loadRepeat(task);
  // Preserve-for-repeat only means anything for a step under a task whose
  // tree actually repeats.
  const carryRow = $("d-repeat-carry-row");
  carryRow.hidden = !(task.parent_id && rootAncestor(task)?.recurrence);
  $("d-repeat-carry").checked = task.repeat_carry !== false;
  updateDetailDerived();
  $("modal-detail").showModal();
}

/* ---------------- start times ----------------
 * When you would like to *begin* a task, which is a different question from
 * when it has to be finished by — and for most things the easier one to
 * answer. Dinner is a six o'clock thing; a game you will get round to
 * eventually is a next-month thing. The server schedules from it: a task with
 * a start time is placed at that hour, ahead of whatever wanted the same slot
 * and matters less, and one set weeks out stops competing for today.
 *
 * The presets exist because a datetime picker is exactly the friction this
 * app is built to remove — "tonight" is one click, not six.
 */

const START_PRESETS = [
  { label: "Now", hint: "right away", at: () => new Date() },
  { label: "In an hour", hint: "an hour from now", at: () => new Date(Date.now() + 3600e3) },
  {
    label: "This evening",
    hint: "6pm today, or tomorrow evening if that has gone",
    at: () => {
      const d = new Date();
      d.setHours(18, 0, 0, 0);
      return d > new Date() ? d : (d.setDate(d.getDate() + 1), d);
    },
  },
  {
    label: "Tomorrow morning",
    hint: "9am tomorrow",
    at: () => {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
      return d;
    },
  },
  {
    label: "Next week",
    hint: "a week out, same time of day",
    at: () => new Date(Date.now() + 7 * 24 * 3600e3),
  },
  {
    // The "it genuinely does not matter when" end of the scale, and the whole
    // reason the field is worth having: something parked a month out stops
    // taking the good hours away from work that needed them.
    label: "Some day",
    hint: "a month out — parked, and out of the way until then",
    at: () => {
      const d = new Date();
      d.setMonth(d.getMonth() + 1);
      return d;
    },
  },
];

function renderStartPresets() {
  const row = $("d-start-presets");
  row.replaceChildren();
  for (const preset of START_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ghost";
    btn.textContent = preset.label;
    btn.title = `Start ${preset.hint}`;
    btn.addEventListener("click", () => {
      $("d-start").value = isoToLocalInput(preset.at().toISOString());
      updateStartNote();
    });
    row.appendChild(btn);
  }
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "ghost";
  clear.textContent = "No start time";
  clear.title = "Let the app pick a day from the task's quadrant, as it did before";
  clear.addEventListener("click", () => { $("d-start").value = ""; updateStartNote(); });
  row.appendChild(clear);
}

/* What setting this actually does, in the dialog, while you set it. The two
 * cases read very differently and both are worth saying out loud. */
function updateStartNote() {
  const raw = $("d-start").value;
  const task = findAnyTask(detailTaskId);
  const tag = $("d-start-source");
  const note = $("d-start-note");
  if (!raw) {
    tag.textContent = "none";
    note.textContent =
      "No preferred start — the app picks a day from the task's quadrant.";
    return;
  }
  const when = new Date(raw);
  const hours = (when - Date.now()) / 3600e3;
  tag.textContent = task?.start_at &&
    Math.abs(new Date(task.start_at) - when) < 60000 ? "set" : "unsaved";
  if (hours <= 0) {
    note.textContent = "That has already gone by — the task reads as ready to " +
      "start now, and will keep saying so until you do it or move it.";
  } else if (hours <= 6) {
    note.textContent = `Starts in ${fmtMinutes(Math.round(hours * 60))} — the ` +
      `scheduler puts it in the first slot that fits from then, ahead of ` +
      `anything wanting the same hours that matters less.`;
  } else {
    note.textContent = `Starts ${when.toLocaleString()} — parked until then, ` +
      `and out of the running for today's hours.`;
  }
}

/* The hours the scheduler has actually booked, said out loud.
 *
 * "Start at" and "Deadline" are the two questions you answer: not before
 * this, and finished by that. Neither of them is *when the work happens* —
 * that is the planner's answer to them, and it was only ever drawn on the
 * calendar, which left the dialog looking as though the plan had no opinion
 * about it. It is read-only because it is derived: a start time is how you
 * move it, and that field is right above this line. */
function updateSlotNote(task) {
  const note = $("d-slot");
  const blocks = task.blocks || [];
  // A step has no slot of its own — its root's block is the whole family's,
  // and `d-when-note` already says so.
  const live = task.status === "todo" || task.status === "in_progress";
  note.hidden = !!task.parent_id || !live || !blocks.length;
  if (note.hidden) return;
  const first = new Date(blocks[0][0]);
  const last = new Date(blocks.at(-1)[1]);
  const day = { weekday: "short", month: "short", day: "numeric" };
  const clock = { hour: "numeric", minute: "2-digit" };
  const when = blocks.length === 1
    ? `${first.toLocaleDateString(undefined, day)}, ` +
      `${first.toLocaleTimeString([], clock)}–${last.toLocaleTimeString([], clock)}`
    : `across ${blocks.length} blocks, ` +
      `${first.toLocaleString(undefined, { ...day, ...clock })} to ` +
      `${last.toLocaleString(undefined, { ...day, ...clock })}`;
  note.textContent = task.deadline_source === "user"
    ? `🗓 Booked ${when} — laid back from the deadline you set.`
    : `🗓 Booked ${when} — the app picked the slot. A start time moves it.`;
}

/* What each rung of the flexibility slider means, in the words the planner
 * actually treats them as. */
const GIVE_LABEL = {
  1: "can't move", 2: "same day only", 3: "normal",
  4: "move it if you must", 5: "any time at all",
};

function updateDetailDerived() {
  const impact = Number($("d-impact").value);
  const effort = Number($("d-effort").value);
  $("d-impact-val").textContent = impact;
  $("d-effort-val").textContent = effort;
  $("d-give-val").textContent = GIVE_LABEL[Number($("d-give").value)] || "normal";
  const th = settings?.matrix_threshold ?? 5;
  const quad = impact >= th
    ? (effort >= th ? "major_project" : "quick_win")
    : (effort >= th ? "thankless" : "fill_in");
  const badge = $("d-quadrant");
  badge.textContent = QUAD_LABEL[quad];
  badge.style.color = `var(--${quad})`;
  const est = Number($("d-estimate").value);
  const task = findAnyTask(detailTaskId);
  // The score as the server last worked it out. Impact and effort feed it, so
  // dragging those sliders changes it — but only once saved, since urgency
  // and the rolled-up length are the server's to know.
  const scoreEl = $("d-score");
  const hasScore = task && task.score != null;
  scoreEl.textContent = hasScore ? `★ ${Math.round(task.score)}` : "–";
  scoreEl.title = hasScore ? scoreTitle(task) : "";
  $("d-score-note").textContent = hasScore
    ? scoreTitle(task) + " Saving new impact, effort or estimate values re-scores it."
    : "";
  const buf = task?.buffer_applied ?? (settings ? settings.buffer : 0.3);
  $("d-buffer-note").textContent = est
    ? `Buffered: ${est}m + ${Math.round(buf * 100)}% time tax = ${fmtMinutes(Math.max(1, Math.ceil(est * (1 + buf) - 1e-9)))} — the timer uses this.`
    : "No estimate yet — hit 🎲 Re-estimate or type one.";
}

async function saveDetail() {
  const task0 = findAnyTask(detailTaskId);
  const hadRule = task0?.recurrence?.active ? task0.recurrence.rule : null;
  const repeats = !$("d-repeat-block").hidden;
  const fields = {
    title: $("d-title").value.trim() || undefined,
    description: $("d-description").value,
    impact: Number($("d-impact").value),
    effort: Number($("d-effort").value),
  };
  if (!$("d-give-row").hidden) {
    fields.flexibility = Number($("d-give").value);
    fields.workday_only = $("d-workday").checked;
  }
  const est = $("d-estimate").value;
  if (est) fields.estimated_time = Number(est);
  // Only when the fields are on screen: a step is scheduled by its root, and
  // saving one must not wipe a date left on its row from before that was so.
  if (!$("d-when-block").hidden) {
    const dl = $("d-deadline").value;
    if (detailLetAppPick && !dl) {
      fields.clear_deadline = true;
      fields.no_deadline = false;
    } else if (!dl) {
      fields.clear_deadline = true;
      // Emptying a deadline that was there means "no deadline", so the app
      // stops picking one. An already empty box changes nothing.
      if (detailDeadlineShown) fields.no_deadline = true;
    } else if (dl !== detailDeadlineShown) {
      fields.deadline = new Date(dl).toISOString();
      fields.no_deadline = false;
    }
    const start = $("d-start").value;
    if (start) fields.start_at = new Date(start).toISOString();
    else fields.clear_start_at = true;
  }
  if (!$("d-repeat-carry-row").hidden) {
    fields.repeat_carry = $("d-repeat-carry").checked;
  }
  const task = findAnyTask(detailTaskId);
  const targetProject = $("d-project").value;
  const moving = !$("d-project-row").hidden && task &&
                 targetProject && targetProject !== task.project_id;
  const id = detailTaskId;
  $("modal-detail").close();
  await patchTask(id, fields);
  if (repeats) {
    // After the field save, so the rhythm is timed off the deadline you just
    // set rather than the one you were replacing.
    try {
      const state = await saveRepeat(id, hadRule);
      if (state) applyState(state);
    } catch (e) { toast(e.message, true); }
  }
  if (moving) {
    const name = (state.projects || []).find((p) => p.id === targetProject)?.name;
    try {
      applyState(await api(`/tasks/${id}/project`, {
        method: "POST", body: JSON.stringify({ project_id: targetProject }),
      }));
      toast(`Moved to “${name}” — it's waiting in that tab.`);
    } catch (e) { toast(e.message, true); }
  }
}

/* ---------------- repeat ----------------
 * Four shapes cover what people actually repeat — daily, weekly, monthly,
 * yearly — so those are the presets, and "Custom…" is those same four with
 * their knobs turned up (every 3 weeks on Mon & Thu; the last Friday of every
 * second month). One rule format underneath, four ways in.
 *
 * There is deliberately no date arithmetic here. The dates under the controls
 * come from `/api/recurring/preview`, the badge's wording comes down with the
 * task, and both are the same server-side describer — so the dialog, the list
 * and the schedule can never end up telling three different stories about one
 * rule. */

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const REPEAT_UNITS = { daily: "days", weekly: "weeks", monthly: "months",
                       yearly: "years" };
const NTH_LABELS = [[1, "1st"], [2, "2nd"], [3, "3rd"], [4, "4th"], [5, "5th"],
                    [-1, "last"]];
let repeatPreviewTimer = null;
let repeatPickedDays = [];   // weekday chips, kept while the panel is hidden

/* One-time fill of the selects that never change. */
function fillRepeatOptions() {
  const monthday = $("d-repeat-monthday");
  if (monthday.options.length) return;
  for (let day = 1; day <= 31; day++) {
    const opt = document.createElement("option");
    opt.value = String(day);
    opt.textContent = String(day);
    monthday.appendChild(opt);
  }
  // The last day, whatever length the month turns out to be — which is what
  // "the end of the month" means for a bill, February included.
  const last = document.createElement("option");
  last.value = "-1";
  last.textContent = "last day";
  monthday.appendChild(last);

  const nth = $("d-repeat-nth");
  for (const [value, label] of NTH_LABELS) {
    const opt = document.createElement("option");
    opt.value = String(value);
    opt.textContent = label;
    nth.appendChild(opt);
  }
  const weekday = $("d-repeat-weekday");
  WEEKDAY_LABELS.forEach((name, i) => {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = name;
    weekday.appendChild(opt);
  });

  const chips = $("d-repeat-weekdays");
  WEEKDAY_LABELS.forEach((name, i) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "weekday-chip";
    chip.dataset.day = String(i);
    chip.textContent = name;
    chip.setAttribute("aria-pressed", "false");
    chip.addEventListener("click", () => {
      chip.classList.toggle("on");
      chip.setAttribute("aria-pressed", chip.classList.contains("on") ? "true" : "false");
      onRepeatChanged();
    });
    chips.appendChild(chip);
  });
}

function repeatChipDays() {
  return [...$("d-repeat-weekdays").querySelectorAll(".weekday-chip.on")]
    .map((c) => Number(c.dataset.day));
}

function setRepeatChipDays(days) {
  for (const chip of $("d-repeat-weekdays").querySelectorAll(".weekday-chip")) {
    const on = days.includes(Number(chip.dataset.day));
    chip.classList.toggle("on", on);
    chip.setAttribute("aria-pressed", on ? "true" : "false");
  }
}

/* Which frequency the controls currently describe. "Custom…" defers to the
 * unit dropdown; every other choice is the frequency itself. */
function repeatFreq() {
  const picked = $("d-repeat-freq").value;
  if (!picked) return "";
  return picked === "custom" ? $("d-repeat-unit").value : picked;
}

/* The rule the controls are currently describing, in the shape the API takes.
 * Null when the task doesn't repeat. */
function repeatRule() {
  const freq = repeatFreq();
  if (!freq) return null;
  const custom = $("d-repeat-freq").value === "custom";
  const rule = {
    freq,
    interval: custom ? Math.max(1, Number($("d-repeat-interval").value) || 1) : 1,
    weekdays: freq === "weekly" ? repeatChipDays() : [],
    monthly_mode: document.querySelector("input[name=d-monthly-mode]:checked")?.value
                  || "day_of_month",
    month_day: null,
    nth: null,
    weekday: null,
    time: $("d-repeat-time").value || null,
    count: null,
    until: null,
    from_completion: $("d-repeat-from-completion").checked,
  };
  if (freq === "monthly" || freq === "yearly") {
    if (rule.monthly_mode === "nth_weekday") {
      rule.nth = Number($("d-repeat-nth").value);
      rule.weekday = Number($("d-repeat-weekday").value);
    } else {
      rule.month_day = Number($("d-repeat-monthday").value);
    }
  }
  const ends = $("d-repeat-end").value;
  if (ends === "count") rule.count = Math.max(1, Number($("d-repeat-count").value) || 1);
  if (ends === "until") rule.until = $("d-repeat-until").value || null;
  return rule;
}

/* Show only the controls this frequency has anything to say about. */
function syncRepeatControls() {
  const picked = $("d-repeat-freq").value;
  const freq = repeatFreq();
  $("d-repeat-detail").hidden = !freq;
  $("d-repeat-every-row").hidden = picked !== "custom";
  $("d-repeat-unit").value = freq || "daily";
  $("d-repeat-weekdays").hidden = freq !== "weekly";
  $("d-repeat-monthly").hidden = !(freq === "monthly" || freq === "yearly");
  const ends = $("d-repeat-end").value;
  $("d-repeat-count-row").hidden = ends !== "count";
  $("d-repeat-until-row").hidden = ends !== "until";
  if (freq === "weekly" && !repeatChipDays().length) {
    // Weekly with nothing ticked repeats the day the task already falls on,
    // which is what the server would do anyway — so show it rather than
    // leaving the row looking unanswered.
    setRepeatChipDays(repeatPickedDays.length ? repeatPickedDays : [defaultRepeatDay()]);
  }
}

/* What day a fresh rule should default to: the task's own deadline if it has
 * one, otherwise today. The first occurrence of a rule set on a dated task is
 * that date, so seeding from anywhere else would put "every month on the 31st"
 * on a task due on the 1st and make the dialog contradict itself. */
function repeatSeedDate() {
  const task = findAnyTask(detailTaskId);
  const iso = task?.deadline_source === "user" ? task.deadline : null;
  return new Date(iso || Date.now());
}

function defaultRepeatDay() {
  return repeatSeedDate().getDay();
}

function onRepeatChanged() {
  syncRepeatControls();
  const days = repeatChipDays();
  if (days.length) repeatPickedDays = days;
  clearTimeout(repeatPreviewTimer);
  const rule = repeatRule();
  if (!rule) {
    $("d-repeat-preview").textContent = "";
    return;
  }
  // Debounced: typing "12" in the interval box is two keystrokes, not two
  // schedules worth asking about.
  repeatPreviewTimer = setTimeout(() => previewRepeat(rule), 250);
}

async function previewRepeat(rule) {
  const forTask = detailTaskId;
  try {
    const body = await api("/recurring/preview", {
      method: "POST", body: JSON.stringify({ ...rule, task_id: forTask }),
    });
    if (detailTaskId !== forTask) return;   // the dialog moved on
    const dates = (body.occurrences || []).map((iso) =>
      new Date(iso).toLocaleString(undefined,
        { weekday: "short", month: "short", day: "numeric",
          hour: "2-digit", minute: "2-digit" }));
    $("d-repeat-preview").textContent = dates.length
      ? `${body.summary} — next: ${dates.join(" · ")}`
      : body.summary;
  } catch (e) {
    $("d-repeat-preview").textContent = e.message;
  }
}

/* Put a task's saved rule (if any) back into the controls. */
function loadRepeat(task) {
  fillRepeatOptions();
  const rule = task?.recurrence?.active ? task.recurrence.rule : null;
  repeatPickedDays = [];
  if (!rule) {
    $("d-repeat-freq").value = "";
    $("d-repeat-interval").value = 1;
    $("d-repeat-time").value = "";
    $("d-repeat-end").value = "";
    $("d-repeat-count").value = 10;
    $("d-repeat-until").value = "";
    $("d-repeat-from-completion").checked = false;
    const seed = repeatSeedDate();
    $("d-repeat-monthday").value = String(seed.getDate());
    $("d-repeat-nth").value = String(Math.floor((seed.getDate() - 1) / 7) + 1);
    $("d-repeat-weekday").value = String(seed.getDay());
    document.querySelector("input[name=d-monthly-mode][value=day_of_month]").checked = true;
    setRepeatChipDays([]);
    $("d-repeat-preview").textContent = "";
    syncRepeatControls();
    return;
  }
  // Anything with a knob turned up is shown as Custom, so the dialog never
  // presents a rule it couldn't reproduce: "Weekly" with an interval of 3
  // would be a lie about what is stored.
  const plain = rule.interval === 1;
  $("d-repeat-freq").value = plain ? rule.freq : "custom";
  $("d-repeat-unit").value = rule.freq;
  $("d-repeat-interval").value = rule.interval;
  setRepeatChipDays(rule.weekdays || []);
  repeatPickedDays = rule.weekdays || [];
  document.querySelector(
    `input[name=d-monthly-mode][value=${rule.monthly_mode || "day_of_month"}]`
  ).checked = true;
  $("d-repeat-monthday").value = String(rule.month_day ?? repeatSeedDate().getDate());
  $("d-repeat-nth").value = String(rule.nth ?? 1);
  $("d-repeat-weekday").value = String(rule.weekday ?? defaultRepeatDay());
  $("d-repeat-time").value = rule.time || "";
  $("d-repeat-end").value = rule.count ? "count" : (rule.until ? "until" : "");
  $("d-repeat-count").value = rule.count || 10;
  $("d-repeat-until").value = rule.until || "";
  $("d-repeat-from-completion").checked = !!rule.from_completion;
  syncRepeatControls();
  $("d-repeat-preview").textContent = task.recurrence.summary;
  onRepeatChanged();
}

/* Save whatever the repeat controls now say, if it differs from what the task
 * already had. Returns the state the server sent back, or null for "nothing to
 * do" — `saveDetail` needs to know which, because it applies whichever reply
 * came last. */
async function saveRepeat(taskId, hadRule) {
  const rule = repeatRule();
  if (!rule && !hadRule) return null;
  if (!rule) {
    const state = await api(`/tasks/${taskId}/repeat`, { method: "DELETE" });
    toast("This no longer repeats — the task itself is untouched.");
    return state;
  }
  if (hadRule && JSON.stringify(normalizedForCompare(hadRule)) ===
                 JSON.stringify(normalizedForCompare(rule))) {
    return null;   // the controls say exactly what is already stored
  }
  const state = await api(`/tasks/${taskId}/repeat`, {
    method: "PUT", body: JSON.stringify(rule),
  });
  return state;
}

/* Rules come back from the server carrying every field, including the ones
 * this frequency ignores; the controls only fill in the ones that matter. Line
 * them up before comparing so re-saving a dialog you only opened doesn't count
 * as a change and quietly re-time the series. */
function normalizedForCompare(rule) {
  const freq = rule.freq;
  const monthly = freq === "monthly" || freq === "yearly";
  const nth = monthly && rule.monthly_mode === "nth_weekday";
  return {
    freq,
    interval: rule.interval || 1,
    weekdays: freq === "weekly" ? [...(rule.weekdays || [])].sort() : [],
    monthly_mode: monthly ? (rule.monthly_mode || "day_of_month") : "day_of_month",
    month_day: monthly && !nth ? (rule.month_day ?? null) : null,
    nth: nth ? (rule.nth ?? null) : null,
    weekday: nth ? (rule.weekday ?? null) : null,
    time: rule.time || null,
    count: rule.count || null,
    until: rule.until || null,
    from_completion: !!rule.from_completion,
  };
}

/* ---------------- thankless modal ---------------- */

function maybeShowThankless() {
  if (thanklessShowing || !thanklessQueue.length) return;
  const id = thanklessQueue.shift();
  const task = findTask(id);
  if (!task || task.quadrant !== "thankless" || task.ack_thankless) {
    maybeShowThankless();
    return;
  }
  thanklessShowing = id;
  $("t-title").textContent = task.title;
  $("t-scores").textContent = `impact ${task.impact}/10, effort ${task.effort}/10`;
  $("modal-thankless").showModal();
}

/* ---------------- braindump ---------------- */

/* The dialog steps aside straight away and the list shows where the tasks
 * will land while the deep model thinks. The text stays in the box until the
 * tasks exist, so a failure reopens it with nothing lost. */
async function compileBraindump() {
  const text = $("b-text").value.trim();
  if (!text) return;
  const btn = $("b-compile");
  btn.disabled = true;
  Motion.closeDialog($("modal-braindump"));
  const pending = startPending(null, 3, "Compiling your braindump into tasks…");
  try {
    const res = await api("/compile", { method: "POST", body: JSON.stringify({ text }) });
    endPending(pending, false);
    applyState(res);
    $("b-text").value = "";
    if (!res.queued) toast("Braindump compiled into tasks ✓");
  } catch (e) {
    endPending(pending);
    toast(e.message, true);
    $("modal-braindump").showModal();
  }
  btn.disabled = false;
  $("b-status").textContent = "";
}

/* ---------------- settings ---------------- */

/* The hours of the day, as options for both ends of it. Built rather than
 * written out so they read in the reader's own locale — 9 AM or 09:00,
 * whichever their clock uses. */
/* The week, as seven boxes. Monday first because that is how a working week
 * reads, but the values are the app's own Sunday-is-0 numbering, which is what
 * the repeat rules and the calendar already speak. */
const WORKING_DAY_NAMES = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"],
                           [5, "Fri"], [6, "Sat"], [0, "Sun"]];

function fillWorkingDays() {
  const box = $("s-working-days");
  if (box.children.length) return;
  for (const [value, name] of WORKING_DAY_NAMES) {
    const label = document.createElement("label");
    const tick = document.createElement("input");
    tick.type = "checkbox";
    tick.dataset.day = String(value);
    label.append(tick, document.createTextNode(name));
    box.appendChild(label);
  }
}

function readWorkingDays() {
  return [...$("s-working-days").querySelectorAll("input")]
    .filter((t) => t.checked)
    .map((t) => Number(t.dataset.day));
}

function fillDayStarts() {
  for (const id of ["s-day-start", "s-day-end"]) {
    const select = $(id);
    if (select.options.length) continue;
    for (let h = 0; h < 24; h++) {
      const opt = document.createElement("option");
      opt.value = String(h);
      opt.textContent = new Date(2000, 0, 1, h)
        .toLocaleTimeString(undefined, { hour: "numeric" });
      select.appendChild(opt);
    }
  }
}

/* Says out loud that an end hour before the start hour is a night shift,
 * not a mistake, and which day the hours after midnight belong to. */
function updateOvernightNote() {
  const start = Number($("s-day-start").value);
  const end = Number($("s-day-end").value);
  const note = $("s-day-overnight");
  note.hidden = !(end < start);
  if (note.hidden) return;
  const hour = (h) => new Date(2000, 0, 1, h)
    .toLocaleTimeString(undefined, { hour: "numeric" });
  note.textContent = `🌙 Overnight: your day runs from ${hour(start)} to ` +
    `${hour(end)} the next morning, and the hours after midnight count as ` +
    `part of the day the shift started on.`;
}

/* What the cap has actually learned to be, in a sentence. A setting that
 * quietly overrides itself is worse than no setting, so the dialog says what
 * the number has moved to and on what evidence. */
function capacityLearned() {
  const c = settings.capacity;
  if (!c || !c.adaptive) return "";
  if (c.days < 5) {
    return `Nothing learned yet — ${c.days} day${c.days === 1 ? "" : "s"} of ` +
      `finished work so far, and it wants five before it says anything.`;
  }
  const pct = Math.round((c.hit_rate ?? 0) * 100);
  if (!c.learned) {
    return `You reach ${fmtMinutes(c.base)} on ${pct}% of the ${c.days} days ` +
      `you finished anything on, which is often enough for it to mean ` +
      `something. Leaving it where you put it.`;
  }
  return `You reach ${fmtMinutes(c.base)} on ${pct}% of the ${c.days} days ` +
    `you finished anything on (a typical one is ${fmtMinutes(c.typical)}), so ` +
    `the app is working to ${fmtMinutes(c.minutes)} instead.`;
}

/* The server stores instants and has no timezone of its own, but "which day is
 * this due on" and "eight hours of one" are both local questions. The page is
 * the only side that knows the answer, so it says so once — and only when
 * nothing is stored, so a zone set by hand is never overwritten. */
async function reportTimezone() {
  try {
    if (settings.timezone) return;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone) return;
    settings = await api("/settings",
      { method: "PUT", body: JSON.stringify({ timezone: zone }) });
  } catch { /* a plan an hour out of place beats no plan at all */ }
}

/* ---- settings tabs ---- */
const SETTINGS_TAB_KEY = "adderall.settingsTab";

function settingsTabs() {
  return [...$("modal-settings").querySelectorAll(".s-tab")];
}

/* Show one section. A tab whose module is off is skipped, so a remembered
 * ClickUp tab falls back to the first one once ClickUp is switched off. */
function showSettingsTab(id, focusTab = false) {
  const visible = settingsTabs().filter((t) => !t.hidden);
  const tab = visible.find((t) => t.dataset.tab === id) || visible[0];
  for (const t of settingsTabs()) {
    const on = t === tab;
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
  }
  for (const panel of $("modal-settings").querySelectorAll(".s-panel"))
    panel.classList.toggle("active", panel.dataset.tab === tab.dataset.tab);
  if (focusTab) tab.focus();
  try { localStorage.setItem(SETTINGS_TAB_KEY, tab.dataset.tab); } catch {}
}

function wireSettingsTabs() {
  for (const tab of settingsTabs()) {
    tab.addEventListener("click", () => showSettingsTab(tab.dataset.tab));
    tab.addEventListener("keydown", (e) => {
      const visible = settingsTabs().filter((t) => !t.hidden);
      const i = visible.indexOf(tab);
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0,
                     End: visible.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      const target = visible[(next + visible.length) % visible.length];
      showSettingsTab(target.dataset.tab, true);
    });
  }
}

function openSettings() {
  renderModuleSwitches();
  let remembered = null;
  try { remembered = localStorage.getItem(SETTINGS_TAB_KEY); } catch {}
  showSettingsTab(remembered);
  $("s-auto-deadlines").checked = settings.auto_deadlines;
  $("s-buffer").value = Math.round(settings.buffer * 100);
  $("s-buffer-val").textContent = Math.round(settings.buffer * 100) + "%";
  $("s-adaptive").checked = settings.adaptive_buffer;
  fillDayStarts();
  $("s-capacity").value = (settings.day_capacity ?? 480) / 60;
  $("s-capacity-val").textContent = fmtMinutes(settings.day_capacity ?? 480);
  $("s-adaptive-capacity").checked = settings.adaptive_capacity !== false;
  fillWorkingDays();
  const working = new Set(settings.working_days ?? [1, 2, 3, 4, 5]);
  for (const tick of $("s-working-days").querySelectorAll("input")) {
    tick.checked = working.has(Number(tick.dataset.day));
  }
  $("s-day-start").value = String(settings.day_start ?? 9);
  $("s-day-end").value = String(settings.day_end ?? 22);
  updateOvernightNote();
  $("s-spread").checked = settings.spread_tasks !== false;
  $("s-capacity-note").textContent = capacityLearned();
  $("s-threshold").value = settings.matrix_threshold;
  $("s-threshold-val").textContent = settings.matrix_threshold;
  $("s-ai-scoring").checked = settings.ai_scoring;
  $("s-ai-start-times").checked = settings.ai_start_times;
  $("s-title-parsing").checked = settings.title_parsing !== false;
  $("s-title-parsing-ai").checked = settings.title_parsing_ai !== false;
  $("s-coin-ratio").value = settings.coin_ratio ?? 1;
  $("s-stop-lead").value = settings.alarms.stop_lead;
  $("s-ready-lead").value = settings.alarms.ready_lead;
  $("s-go-lead").value = settings.alarms.go_lead;
  $("s-webhooks").value = (settings.webhooks || []).join("\n");
  $("s-clickup-webhooks").value = (settings.clickup_webhooks || []).join("\n");
  $("s-timer-style").value = settings.timer_style;
  $("s-week-start").value = String(settings.week_start ?? 0);
  $("s-granularity").value = settings.granularity;
  $("s-granularity-val").textContent = settings.granularity;
  $("s-sound").checked = soundOn;
  $("s-volume").value = Math.round(soundVolume * 100);
  $("s-volume-val").textContent = Math.round(soundVolume * 100) + "%";
  renderSoundSlots();
  $("s-manual-order").checked = sortMode().field === "manual";
  $("s-budget").value = settings.daily_budget_usd || "";
  const spend = settings.spend;
  $("s-spend-status").textContent = spend.budget
    ? `${money(spend.today)} of ${money(spend.budget)} today`
    : `${money(spend.today)} today`;
  $("s-api-key").value = "";
  $("s-key-status").textContent = settings.has_api_key ? "configured ✓" : "not set";
  // Not a secret, unlike the key — safe to show so it can be edited/cleared.
  $("s-workspace-id").value = settings.workspace_id || "";
  $("s-clickup-token").value = "";
  $("s-clickup-status").textContent = settings.has_clickup_token ? "configured ✓" : "not set";
  $("s-clickup-last-sync").textContent = settings.clickup_last_sync_at
    ? `Last synced ${new Date(settings.clickup_last_sync_at).toLocaleString()}`
    : "Never synced yet.";
  $("modal-settings").showModal();
}

async function saveSettings() {
  const body = {
    auto_deadlines: $("s-auto-deadlines").checked,
    buffer: Number($("s-buffer").value) / 100,
    adaptive_buffer: $("s-adaptive").checked,
    day_capacity: Math.round(Number($("s-capacity").value) * 60),
    adaptive_capacity: $("s-adaptive-capacity").checked,
    working_days: readWorkingDays(),
    day_start: Number($("s-day-start").value),
    day_end: Number($("s-day-end").value),
    spread_tasks: $("s-spread").checked,
    matrix_threshold: Number($("s-threshold").value),
    ai_scoring: $("s-ai-scoring").checked,
    ai_start_times: $("s-ai-start-times").checked,
    title_parsing: $("s-title-parsing").checked,
    title_parsing_ai: $("s-title-parsing-ai").checked,
    modules: readModuleSwitches(),
    alarms: {
      stop_lead: Number($("s-stop-lead").value),
      ready_lead: Number($("s-ready-lead").value),
      go_lead: Number($("s-go-lead").value),
    },
    webhooks: $("s-webhooks").value.split("\n").map((u) => u.trim()).filter(Boolean),
    clickup_webhooks: $("s-clickup-webhooks").value.split("\n").map((u) => u.trim()).filter(Boolean),
    timer_style: $("s-timer-style").value,
    week_start: Number($("s-week-start").value),
    granularity: Number($("s-granularity").value),
    coin_ratio: Number.isNaN(parseFloat($("s-coin-ratio").value))
      ? settings.coin_ratio : Math.max(0, parseFloat($("s-coin-ratio").value)),
    manual_order: $("s-manual-order").checked,
    daily_budget_usd: Math.max(0, Number($("s-budget").value) || 0),
    workspace_id: $("s-workspace-id").value.trim(),
  };
  // Sound is device-local, so it is saved here and now rather than riding
  // along with the request — it must stick even if the server call fails.
  soundOn = $("s-sound").checked;
  soundVolume = Number($("s-volume").value) / 100;
  saveSoundPrefs();

  const key = $("s-api-key").value.trim();
  if (key) body.api_key = key;
  const clickupToken = $("s-clickup-token").value.trim();
  if (clickupToken) body.clickup_api_token = clickupToken;
  try {
    settings = await api("/settings", { method: "PUT", body: JSON.stringify(body) });
    $("modal-settings").close();
    $("add-granularity").value = settings.granularity;
    applyModules();
    applyState(await api("/state"));
    toast("Settings saved ✓");
  } catch (e) { toast(e.message, true); }
}

/* Settings → Modules: one switch per module, under its group, in the order
 * the server lists them (see modules.py). Ticking one shows or hides its own
 * settings in this dialog straight away, so turning a module on is also how
 * you get to set it up. */
function renderModuleSwitches() {
  // Back to what is saved, in case the dialog was last closed unsaved.
  for (const el of $("modal-settings").querySelectorAll("[data-module]"))
    el.hidden = !mod(el.dataset.module);
  const box = $("s-modules");
  box.replaceChildren();
  const groups = new Map();
  for (const m of settings.module_catalog || []) {
    if (!groups.has(m.group)) {
      const group = document.createElement("div");
      group.className = "module-group";
      const name = document.createElement("p");
      name.className = "muted module-group-name";
      name.textContent = m.group;
      group.appendChild(name);
      box.appendChild(group);
      groups.set(m.group, group);
    }
    const label = document.createElement("label");
    label.className = "row";
    const tick = document.createElement("input");
    tick.type = "checkbox";
    tick.dataset.moduleId = m.id;
    tick.checked = mod(m.id);
    tick.addEventListener("change", () => {
      for (const el of $("modal-settings").querySelectorAll(`[data-module="${m.id}"]`))
        el.hidden = !tick.checked;
    });
    const desc = document.createElement("span");
    desc.className = "muted";
    desc.textContent = "— " + m.description;
    label.append(tick, m.name + " ", desc);
    groups.get(m.group).appendChild(label);
  }
}

function readModuleSwitches() {
  const out = {};
  for (const tick of $("s-modules").querySelectorAll("input[data-module-id]"))
    out[tick.dataset.moduleId] = tick.checked;
  return out;
}

/* Show or hide everything that belongs to a module, and put away whatever a
 * module that has just been turned off was in the middle of. */
function applyModules() {
  for (const el of document.querySelectorAll("[data-module]"))
    el.hidden = !mod(el.dataset.module);
  if (!mod("calendar") && cal.mode) setCalendarMode(false);
  if (!mod("help") && help.open) setHelpMode(false);
  if (!mod("focus") && focus.active) endFocus();
  applySoundPrefs();
  listenForAlarms();
}

/* One-way import of tasks assigned to you in ClickUp — see clickup.py. */
async function syncClickUp() {
  const btn = $("s-clickup-sync");
  btn.disabled = true;
  try {
    const res = await api("/clickup/sync", { method: "POST" });
    settings = await api("/settings");
    applyState(res);
    $("s-clickup-last-sync").textContent = settings.clickup_last_sync_at
      ? `Last synced ${new Date(settings.clickup_last_sync_at).toLocaleString()}`
      : "Never synced yet.";
    if (!res.queued) {
      const { created, updated, fetched } = res.clickup || {};
      toast(`ClickUp: ${fetched ?? 0} assigned, ${created?.length ?? 0} new, ` +
            `${updated?.length ?? 0} updated ✓`);
    }
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
}

/* ---------------- sounds ----------------
 *
 * Whether sound is on, how loud it is, and which files stand in for the
 * built-in set all live in this browser rather than on the server. That is a
 * deliberate split from every other setting in the app: the audio files
 * themselves are held in IndexedDB because uploading a few hundred KB of
 * personal taste would mean an endpoint, a quota and a migration for something
 * nobody would want synced anyway — and once the files are per-device, having
 * the volume follow you to a machine that has none of them would be worse than
 * not syncing at all. So the whole sound config travels together, or not at all.
 */

const SOUND_KEY = "adderall.sound";

let soundOn = true;
let soundVolume = 0.55;

function loadSoundPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(SOUND_KEY) || "{}");
    if (typeof saved.on === "boolean") soundOn = saved.on;
    if (typeof saved.volume === "number") soundVolume = saved.volume;
  } catch { /* first run, or storage the browser will not give us */ }
  applySoundPrefs();
}

function applySoundPrefs() {
  Motion.setEnabled(soundOn && mod("sounds"));
  Motion.setVolume(soundVolume);
}

function saveSoundPrefs() {
  applySoundPrefs();
  try {
    localStorage.setItem(SOUND_KEY, JSON.stringify({ on: soundOn, volume: soundVolume }));
  } catch {}
}

/* One row per sound: what it is for, what is loaded, and the controls that
 * change it. Rebuilt rather than patched, because picking a file, clearing one
 * and failing to decode one all change the same three things. */
function renderSoundSlots() {
  const box = $("sound-slots");
  box.replaceChildren();
  for (const slot of Motion.SLOTS) {
    const row = document.createElement("div");
    row.className = "sound-slot";

    const name = document.createElement("div");
    name.className = "sound-slot-name";
    name.innerHTML = "";
    name.append(slot.label, Object.assign(document.createElement("small"),
                                          { textContent: slot.hint }));

    const own = Motion.customName(slot.id);
    const file = document.createElement("span");
    file.className = "sound-slot-file" + (own ? "" : " default");
    file.textContent = own || "built-in";
    file.title = own || "The synthesized default";

    // A hidden input behind a real button: the native file control cannot be
    // styled and reads as a foreign object dropped into the panel.
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = "audio/*";
    picker.addEventListener("change", async () => {
      const chosen = picker.files?.[0];
      if (!chosen) return;
      try {
        await Motion.setCustom(slot.id, chosen);
        Motion.play(slot.id);
        renderSoundSlots();
      } catch (err) {
        toast(`Couldn't use that file: ${err.message || "this browser can't play it."}`, true);
      }
    });

    const choose = document.createElement("button");
    choose.type = "button";
    choose.className = "ghost";
    choose.textContent = own ? "Change…" : "Choose…";
    choose.addEventListener("click", () => picker.click());

    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "ghost no-click";   // it plays the slot, not the click
    preview.textContent = "▶";
    preview.title = "Hear it";
    preview.addEventListener("click", () => Motion.play(slot.id));

    row.append(name, file, picker, choose, preview);
    if (own) {
      const reset = document.createElement("button");
      reset.type = "button";
      reset.className = "ghost";
      reset.textContent = "✕";
      reset.title = "Back to the built-in sound";
      reset.addEventListener("click", async () => {
        await Motion.clearCustom(slot.id);
        renderSoundSlots();
      });
      row.appendChild(reset);
    }
    box.appendChild(row);
  }
}

let audioCtx = null;
function beepPattern(freqs, dur = 0.18, gap = 0.12) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    let t = audioCtx.currentTime;
    for (const f of freqs) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t); osc.stop(t + dur + 0.02);
      t += dur + gap;
    }
  } catch {}
}
/* The three transition cues stay distinct from each other — the whole point
 * of "stop / ready / go" is that you can tell which one fired without looking
 * — so a custom alarm file replaces all three rather than one of them. One
 * chosen sound that means "a deadline moved" beats three that are the same
 * sound and therefore mean nothing. */
const alarmCue = (pattern) => () => {
  if (!soundOn || !mod("sounds")) return;
  if (Motion.customName("alarm")) Motion.play("alarm");
  else pattern();
};
const SOUNDS = {
  stop:  alarmCue(() => beepPattern([440, 440])),               // gentle double
  ready: alarmCue(() => beepPattern([554, 659, 554])),          // rising triple
  go:    alarmCue(() => beepPattern([880, 880, 880, 880], 0.3, 0.15)), // insistent
  wrap:  alarmCue(() => beepPattern([494, 392])),               // falling pair
};

/* ---------------- deadline transition alarms ----------------
 * Staged cues for tasks with deadlines: stop current activity → get ready →
 * go. The server decides when each one fires (see app/events.py) so that
 * webhooks and other listeners hear the same cue; the page just listens.
 * EventSource reconnects on its own after the server restarts. */

function onAlarm(e) {
  const alarm = JSON.parse(e.data);
  // Deadlines come from every project, not just the open tab: a cue you
  // miss because its task is one tab over is the whole failure mode this
  // app is built to avoid. The banner says which project when it isn't
  // the one on screen.
  const t = alarm.task;
  const where = t.project_id && t.project_id !== state.active_project_id
    ? ` · in ${t.project_name}` : "";
  SOUNDS[alarm.stage]();
  showAlarmBanner(alarm.text + where);
  notify(alarm.text + where);
}

function showAlarmBanner(text) {
  const banner = $("alarm-banner");
  banner.replaceChildren();
  const span = document.createElement("span");
  span.textContent = text;
  const btn = document.createElement("button");
  btn.textContent = "OK";
  btn.addEventListener("click", () => { banner.hidden = true; });
  banner.append(span, btn);
  banner.hidden = false;
}

function notify(text) {
  if (!("Notification" in window)) return;
  if (Notification.permission === "granted") new Notification("adderall", { body: text });
}

/* The stream is the alarms module's own route, so it is open only while the
 * module is on. */
let alarmStream = null;

function listenForAlarms() {
  if (mod("alarms") && !alarmStream) {
    alarmStream = new EventSource("/api/events");
    alarmStream.addEventListener("alarm", onAlarm);
  } else if (!mod("alarms") && alarmStream) {
    alarmStream.close();
    alarmStream = null;
  }
}

/* ---------------- Taskmaster focus mode ----------------
 * A focus session outlives the overlay. Closing the overlay only minimizes
 * it: the timer keeps running in the background, so you can duck out to add
 * a task and come back to the same countdown — or reset it deliberately.
 * The session is mirrored into localStorage, so a reload or a crash resumes
 * it too. Remaining time is derived from wall-clock stamps rather than a
 * decrementing counter, so a throttled background tab cannot lose minutes.
 *
 * Within a session the task tree is walked depth-first (see
 * logic.focus_queue): the subtasks of a task come before the task itself,
 * so a session drills down to the smallest first step and surfaces back up.
 */

const FOCUS_KEY = "adderall.focus.v1";
// Auto mode is a preference rather than part of one session, so it outlives
// the session it was switched on in.
const FOCUS_AUTO_KEY = "adderall.focus.auto";
const FOCUS_PERSIST = [
  "active", "projectId", "rootId", "rootTitle", "taskId", "taskTitle",
  "taskDescription", "path", "stepsLeft",
  "estimateMin", "totalSec", "startedAt", "pausedAccum", "pauseStart", "paused",
  "skipped", "cuesFired",
];

const focus = {
  active: false,      // a session exists — running even while the overlay is closed
  open: false,        // overlay visible
  advancing: false,   // guards against re-entrant queue walks
  projectId: null,    // the tab this session belongs to
  rootId: null,
  rootTitle: "",
  taskId: null,
  taskTitle: "",
  taskDescription: "",
  path: [],
  stepsLeft: 0,
  nextTitle: "",
  estimateMin: null,
  totalSec: 0,
  startedAt: 0,       // epoch ms this task's timer started
  pausedAccum: 0,     // ms spent paused
  pauseStart: 0,
  paused: false,
  skipped: [],
  cuesFired: [],
  timer: null,
  auto: false,        // move on by itself when the timer runs out
};

function loadFocusAuto() {
  try { focus.auto = localStorage.getItem(FOCUS_AUTO_KEY) === "1"; } catch {}
  renderFocusAuto();
}

function setFocusAuto(on) {
  focus.auto = on;
  try { localStorage.setItem(FOCUS_AUTO_KEY, on ? "1" : "0"); } catch {}
  renderFocusAuto();
  toast(on ? "Auto on: when time runs out, Focus moves to the next task by itself."
           : "Auto off: Focus waits for you when time runs out.");
}

function renderFocusAuto() {
  const btn = $("f-auto");
  btn.textContent = focus.auto ? "⏭ Auto: on" : "⏭ Auto: off";
  btn.setAttribute("aria-pressed", String(focus.auto));
  btn.classList.toggle("on", focus.auto);
}

/* Time is up and Auto is on: leave this task open, as Next task would, and
 * move on without waiting for a click. Said out loud (toast + notification),
 * because a screen that changed by itself while you looked away is exactly
 * the "wait, what happened" moment this app is meant to prevent. */
let focusAutoMoving = false;  // one move per time-up, however slow the server

async function autoAdvanceFocus() {
  const was = focus.taskTitle;
  const id = focus.taskId;
  if (!id || focusAutoMoving) return;
  focusAutoMoving = true;
  try {
    focus.skipped.push(id);
    await patchTask(id, { status: "todo" });
    if (await advanceFocus()) {
      const msg = `⏭ Time's up on “${was}”. Now: “${focus.taskTitle}”`;
      toast(msg);
      notify(msg);
    }
  } finally {
    focusAutoMoving = false;
  }
}

function saveFocus() {
  try {
    if (!focus.active) localStorage.removeItem(FOCUS_KEY);
    else localStorage.setItem(FOCUS_KEY, JSON.stringify(
      Object.fromEntries(FOCUS_PERSIST.map((k) => [k, focus[k]]))));
  } catch {}
}

function restoreFocus() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(FOCUS_KEY) || "null"); } catch {}
  if (!saved || !saved.active || !saved.taskId) return;
  Object.assign(focus, saved);
  focus.open = false;
  focus.advancing = false;
  ensureFocusTimer();
  renderFocusTask();
  renderFocusPill();
}

/* Elapsed/remaining come from timestamps, never from a tick counter, so the
 * clock stays honest across minimized overlays, hidden tabs and reloads. */
function focusElapsedSec() {
  if (!focus.startedAt) return 0;
  let paused = focus.pausedAccum;
  if (focus.paused && focus.pauseStart) paused += Date.now() - focus.pauseStart;
  return Math.max(0, (Date.now() - focus.startedAt - paused) / 1000);
}

function focusRemainingSec() {
  return focus.totalSec - focusElapsedSec();
}

function ensureFocusTimer() {
  if (!focus.timer) focus.timer = setInterval(focusTick, 1000);
}

/* ---- session lifecycle ---- */

async function startFocus(taskId) {
  let data;
  try {
    data = await api("/focus" + (taskId ? `?root=${encodeURIComponent(taskId)}` : ""));
  } catch (e) { toast(e.message, true); return; }
  if (!data.queue.length) { toast("Nothing to focus on — add a task first."); return; }
  focus.active = true;
  focus.projectId = data.project_id || state.active_project_id;
  focus.rootId = data.root_id;
  focus.rootTitle = data.root_title || "";
  focus.skipped = [];
  focusOn(data.queue[0], data, true);
  openFocusOverlay();
}

/* Move to the next step of the walk. The queue is re-fetched every time, so
 * subtasks added mid-session slot straight into the traversal. */
async function advanceFocus() {
  if (focus.advancing) return false;
  focus.advancing = true;
  try {
    let data = focus.rootId
      ? await api(`/focus?root=${encodeURIComponent(focus.rootId)}`).catch(() => null)
      : null;
    let item = pickFromQueue(data);
    if (!item) {
      // This tree is finished (or entirely skipped) — roll into the next one.
      data = await api("/focus").catch(() => null);
      if (data && data.root_id && data.root_id !== focus.rootId) {
        focus.rootId = data.root_id;
        focus.rootTitle = data.root_title || "";
        focus.projectId = data.project_id || focus.projectId;
        focus.skipped = [];
      }
      item = pickFromQueue(data);
    }
    if (!item) {
      const wasOpen = focus.open;
      endFocus();
      if (wasOpen) toast("Nothing left to focus on — that's the lot ✓");
      return false;
    }
    focusOn(item, data, true);
    return true;
  } finally {
    focus.advancing = false;
  }
}

function pickFromQueue(data) {
  if (!data || !data.queue || !data.queue.length) return null;
  return data.queue.find((t) => !focus.skipped.includes(t.id)) || null;
}

function focusOn(item, data, resetTimer) {
  const queue = (data && data.queue) || [];
  const idx = queue.findIndex((t) => t.id === item.id);
  focus.taskId = item.id;
  focus.taskTitle = item.title;
  focus.taskDescription = item.description || "";
  focus.projectId = (data && data.project_id) || item.project_id || focus.projectId;
  focus.path = item.path || [];
  focus.stepsLeft = queue.length - (idx < 0 ? 0 : idx);
  focus.nextTitle = idx >= 0 && queue[idx + 1] ? queue[idx + 1].title : "";
  focus.estimateMin = item.buffered_estimate ?? null;
  if (resetTimer) resetFocusTimer();
  renderFocusTask();
  ensureFocusTimer();
  saveFocus();
  api(`/tasks/${item.id}/start`, { method: "POST" }).then(applyState).catch(() => {});
}

function resetFocusTimer() {
  focus.totalSec = Math.max(60, (focus.estimateMin ?? 25) * 60);
  focus.startedAt = Date.now();
  focus.pausedAccum = 0;
  focus.pauseStart = 0;
  focus.paused = false;
  focus.cuesFired = [];
  $("f-pause").textContent = "⏸ Pause";
  $("f-stage").textContent = "";
  drawFocusTimers();
  renderFocusPill();
  saveFocus();
}

function openFocusOverlay() {
  if (!focus.active) return;
  focus.open = true;
  const style = settings?.timer_style || "both";
  $("f-dial").style.display = style === "block" ? "none" : "";
  $("f-block").parentElement.style.display = style === "analog" ? "none" : "";
  $("f-pause").textContent = focus.paused ? "▶ Resume" : "⏸ Pause";
  $("focus-overlay").hidden = false;
  renderFocusTask();
  drawFocusTimers();
  renderFocusPill();
}

/* Close the overlay, keep the session: the whole point is that stepping out
 * to jot down a task doesn't cost you the timer. */
function minimizeFocus() {
  if (!focus.active) return;
  focus.open = false;
  $("focus-overlay").hidden = true;
  renderFocusPill();
  saveFocus();
  toast("Still running in the background — tap the ▶ pill to come back.");
}

function endFocus() {
  clearInterval(focus.timer);
  focus.timer = null;
  focus.active = false;
  focus.open = false;
  focus.taskId = null;
  focus.rootId = null;
  focus.projectId = null;
  focus.skipped = [];
  $("focus-overlay").hidden = true;
  renderFocusPill();
  saveFocus();
}

/* If the current task gets completed or deleted from the list while the
 * overlay is closed, the session walks on by itself. */
function syncFocusWithState() {
  if (!focus.active || focus.advancing) return;
  // A session running in another tab is not missing, it is simply off
  // screen — the list we just rendered says nothing about it either way.
  if (focus.projectId && state.active_project_id &&
      focus.projectId !== state.active_project_id) {
    renderFocusPill();
    return;
  }
  const task = focus.taskId ? findTask(focus.taskId) : null;
  if (!task || !(task.status === "todo" || task.status === "in_progress")) {
    advanceFocus();
    return;
  }
  if (task.title !== focus.taskTitle) {
    focus.taskTitle = task.title;
    renderFocusTask();
  }
  renderFocusPill();
}

/* ---- rendering ---- */

function renderFocusTask() {
  const task = focus.taskId ? findTask(focus.taskId) : null;
  $("f-title").textContent = focus.taskTitle || "";
  $("f-description").textContent = task?.description || focus.taskDescription || "";
  $("f-path").textContent = focus.path.length ? focus.path.join(" › ") : "";
  const scope = focus.rootTitle && focus.path.length ? ` in “${focus.rootTitle}”` : "";
  $("f-progress").textContent = focus.stepsLeft > 1
    ? `${focus.stepsLeft} steps left${scope}`
    : focus.stepsLeft === 1 ? `last step${scope}` : "";
  $("f-next-hint").textContent = focus.nextTitle ? `after this: ${focus.nextTitle}` : "";
}

function renderFocusPill() {
  const pill = $("focus-pill");
  if (!pill) return;
  if (!focus.active || focus.open) { pill.hidden = true; return; }
  const rem = focusRemainingSec();
  $("focus-pill-time").textContent = focus.paused
    ? "paused"
    : rem < 0 ? "+" + fmtMinutes(Math.ceil(-rem / 60)) + " over"
              : fmtMinutes(Math.ceil(rem / 60)) + " left";
  $("focus-pill-title").textContent = focus.taskTitle || "";
  pill.classList.toggle("over", rem < 0 && !focus.paused);
  pill.hidden = false;
}

function focusTick() {
  if (!focus.active) return;
  if (!focus.paused) fireFocusCues();
  if (focus.auto && !focus.paused && !focus.advancing && focusRemainingSec() <= 0) {
    autoAdvanceFocus();
    return;
  }
  if (focus.open) drawFocusTimers();
  else renderFocusPill();
}

function drawFocusTimers() {
  const total = focus.totalSec || 1;
  const remainingSec = focusRemainingSec();
  const remaining = Math.max(0, remainingSec);
  const elapsed = Math.min(total, focusElapsedSec());
  const frac = Math.max(0, Math.min(1, remaining / total));

  // Depleting color block
  const fill = $("f-block-fill");
  fill.style.width = (frac * 100).toFixed(2) + "%";
  fill.style.background = frac > 0.4 ? "var(--good)" : frac > 0.15 ? "var(--warn)" : "var(--bad)";

  $("f-elapsed").textContent = fmtMinutes(Math.floor(elapsed / 60));
  $("f-remaining").textContent = remainingSec < 0
    ? "-" + fmtMinutes(Math.ceil(-remainingSec / 60))
    : fmtMinutes(Math.ceil(remaining / 60));

  drawDial(frac, remaining, remainingSec < 0);
  renderFocusPill();
}

/* Analog dial: outer Time-Timer-style depleting wedge + a real analog clock
 * with moving hands in the center, so time reads as position and distance. */
function drawDial(frac, remainingSec, overTime) {
  const canvas = $("f-dial");
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  const cx = W / 2, cy = H / 2;
  const R = W / 2 - 6;
  ctx.clearRect(0, 0, W, H);

  const css = getComputedStyle(document.documentElement);
  const col = (name) => css.getPropertyValue(name).trim();

  // dial background
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = col("--panel");
  ctx.fill();
  ctx.strokeStyle = col("--border");
  ctx.lineWidth = 2;
  ctx.stroke();

  // depleting wedge (from 12 o'clock, clockwise), color shifts as it shrinks
  if (frac > 0) {
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    const start = -Math.PI / 2;
    ctx.arc(cx, cy, R - 4, start, start + Math.PI * 2 * frac, false);
    ctx.closePath();
    ctx.fillStyle = frac > 0.4 ? col("--good") : frac > 0.15 ? col("--warn") : col("--bad");
    ctx.globalAlpha = 0.75;
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // minute ticks
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2 - Math.PI / 2;
    const len = i % 5 === 0 ? 10 : 4;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * (R - len), cy + Math.sin(a) * (R - len));
    ctx.lineTo(cx + Math.cos(a) * (R - 1), cy + Math.sin(a) * (R - 1));
    ctx.strokeStyle = col("--muted");
    ctx.lineWidth = i % 5 === 0 ? 2 : 1;
    ctx.stroke();
  }

  // real analog clock in the middle
  const now = new Date();
  const rInner = R * 0.45;
  ctx.beginPath();
  ctx.arc(cx, cy, rInner, 0, Math.PI * 2);
  ctx.fillStyle = col("--bg");
  ctx.fill();
  ctx.strokeStyle = col("--border");
  ctx.stroke();
  const hourA = ((now.getHours() % 12) + now.getMinutes() / 60) / 12 * Math.PI * 2 - Math.PI / 2;
  const minA = (now.getMinutes() + now.getSeconds() / 60) / 60 * Math.PI * 2 - Math.PI / 2;
  const hand = (angle, len, width, color) => {
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(angle) * len, cy + Math.sin(angle) * len);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = "round";
    ctx.stroke();
  };
  hand(hourA, rInner * 0.55, 4, col("--text"));
  hand(minA, rInner * 0.85, 2.5, col("--accent"));
  ctx.beginPath();
  ctx.arc(cx, cy, 3, 0, Math.PI * 2);
  ctx.fillStyle = col("--text");
  ctx.fill();

  // remaining time, big, under the inner clock
  ctx.fillStyle = col("--text");
  ctx.font = "600 15px system-ui";
  ctx.textAlign = "center";
  const mins = Math.ceil(Math.max(0, remainingSec) / 60);
  ctx.fillText(overTime ? "over time" : `${mins} min left`, cx, cy + R * 0.72);
}

/* Staged cues inside a focus session: wrap-up near the end, then time-up. */
function fireFocusCues() {
  if (!mod("alarms")) return;
  const alarms = settings?.alarms || {};
  const remainingMin = focusRemainingSec() / 60;
  const cues = [
    { key: "wrap", at: Math.min(alarms.stop_lead ?? 30, focus.totalSec / 60 * 0.2),
      label: "🌗 Start wrapping up", sound: SOUNDS.wrap },
    { key: "ready", at: Math.min(alarms.ready_lead ?? 10, focus.totalSec / 60 * 0.08),
      label: "🌘 Almost there — find a stopping point", sound: SOUNDS.ready },
    { key: "go", at: 0, label: "⏰ Time — transition now", sound: SOUNDS.go },
  ];
  for (const cue of cues) {
    if (remainingMin <= cue.at && !focus.cuesFired.includes(cue.key)) {
      focus.cuesFired.push(cue.key);
      saveFocus();
      cue.sound();
      $("f-stage").textContent = cue.label;
      notify(cue.label + " — " + focus.taskTitle);
    }
  }
}

async function finishFocus() {
  const id = focus.taskId;
  if (!id) return;
  const actual = Math.max(1, Math.round(focusElapsedSec() / 60));
  focus.advancing = true;          // completing re-renders state; don't double-walk
  try { await completeTask(id, actual); } finally { focus.advancing = false; }
  // Roll straight into the next step of the walk — keep the momentum.
  await advanceFocus();
}

async function skipFocus() {
  const skipped = focus.taskId;
  if (skipped) {
    focus.skipped.push(skipped);
    await patchTask(skipped, { status: "todo" });
  }
  if (!(await advanceFocus()) && skipped) toast("That was the only task left.");
}

/* ---------------- wiring ---------------- */

function wire() {
  $("add-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const title = $("add-title").value.trim();
    if (!title) return;
    $("add-title").value = "";
    addTask(title);
  });

  $("templates-btn").addEventListener("click", openTemplates);
  $("btn-archive-done").addEventListener("click", archiveFinished);

  // Search: narrows as you type. Escape clears it; "/" jumps to it from
  // anywhere that isn't already a text field.
  $("task-search").addEventListener("input", () => {
    searchQuery = $("task-search").value;
    render();
  });
  $("task-search").addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !$("task-search").value) return;
    e.preventDefault();
    e.stopPropagation();
    $("task-search").value = searchQuery = "";
    render();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target?.closest?.("input, textarea, select, [contenteditable]")) return;
    if (document.querySelector("dialog[open]") || $("list-toolbar").hidden) return;
    e.preventDefault();
    $("task-search").focus();
  });
  // A pop-up menu closes on a click anywhere else, on Escape, and when the
  // page moves under it.
  document.addEventListener("pointerdown", (e) => {
    if (openMenu && !openMenu.el.contains(e.target) &&
        !openMenu.anchor.contains(e.target)) closeMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openMenu) { e.preventDefault(); closeMenu(true); }
  });
  window.addEventListener("resize", () => closeMenu());
  window.addEventListener("scroll", (e) => {
    if (openMenu && !openMenu.el.contains(e.target)) closeMenu();
  }, true);

  wireListDropTarget();
  wireTabStripDropTarget();
  wireCalendar();

  $("btn-add-project").addEventListener("click", addProject);

  // The sorter. Switching field takes that field's natural direction with it —
  // picking "Deadline" and being shown the furthest-off task first would be an
  // answer to a question nobody asked — and the button flips it from there.
  $("sort-field").addEventListener("change", () => {
    const field = $("sort-field").value;
    setSort(field, DEFAULT_SORT_DIR[field] || "desc");
  });
  $("sort-dir").addEventListener("click", () => {
    const { field, dir } = sortMode();
    setSort(field, dir === "asc" ? "desc" : "asc");
  });

  // Alt+1…9 jumps straight to a tab. Ctrl/Cmd+number belongs to the browser's
  // own tabs, so it stays out of the way. Read off the physical key, because
  // Alt+1 types a symbol rather than a digit on several layouts — and for
  // that same reason it is left alone while you are typing in a field.
  document.addEventListener("keydown", (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.target?.closest?.("input, textarea, select")) return;
    const digit = /^Digit([1-9])$/.exec(e.code || "");
    const n = digit ? Number(digit[1]) : Number(e.key);
    if (!Number.isInteger(n) || n < 1 || n > 9) return;
    if (!(state.projects || [])[n - 1]) return;
    e.preventDefault();
    switchToProjectAt(n - 1);
  });

  $("btn-braindump").addEventListener("click", () => $("modal-braindump").showModal());
  $("b-compile").addEventListener("click", compileBraindump);

  $("btn-focus").addEventListener("click", () => startFocus(null));
  $("btn-settings").addEventListener("click", openSettings);
  $("s-save").addEventListener("click", saveSettings);
  wireSettingsTabs();
  $("s-day-start").addEventListener("change", updateOvernightNote);
  $("s-day-end").addEventListener("change", updateOvernightNote);
  $("s-clickup-sync").addEventListener("click", syncClickUp);
  $("s-buffer").addEventListener("input", () =>
    $("s-buffer-val").textContent = $("s-buffer").value + "%");
  $("d-give").addEventListener("input", updateDetailDerived);
  $("s-capacity").addEventListener("input", () =>
    $("s-capacity-val").textContent =
      fmtMinutes(Math.round(Number($("s-capacity").value) * 60)));
  $("s-threshold").addEventListener("input", () =>
    $("s-threshold-val").textContent = $("s-threshold").value);
  $("s-granularity").addEventListener("input", () =>
    $("s-granularity-val").textContent = $("s-granularity").value);

  // detail modal
  fillRepeatOptions();
  for (const id of ["d-repeat-freq", "d-repeat-unit", "d-repeat-interval",
                    "d-repeat-time", "d-repeat-end", "d-repeat-count",
                    "d-repeat-until", "d-repeat-monthday", "d-repeat-nth",
                    "d-repeat-weekday", "d-repeat-from-completion"]) {
    // `input` covers all of them — selects, checkboxes and text alike — so
    // one listener per control rather than a change/input pair that would
    // fire the same preview twice.
    $(id).addEventListener("input", onRepeatChanged);
  }
  for (const radio of document.querySelectorAll("input[name=d-monthly-mode]"))
    radio.addEventListener("change", onRepeatChanged);

  $("d-impact").addEventListener("input", updateDetailDerived);
  $("d-effort").addEventListener("input", updateDetailDerived);
  $("d-estimate").addEventListener("input", updateDetailDerived);
  $("d-start").addEventListener("input", updateStartNote);
  $("d-deadline-auto").addEventListener("click", () => {
    $("d-deadline").value = "";
    detailLetAppPick = true;
    $("d-deadline-source").textContent = "the app picks one when you save";
  });
  $("d-save").addEventListener("click", saveDetail);
  $("d-breakdown").addEventListener("click", async () => {
    $("modal-detail").close();
    await breakdown(detailTaskId, null);
  });
  $("d-annotate").addEventListener("click", async () => {
    const btn = $("d-annotate");
    btn.disabled = true;
    try {
      applyState(await api(`/tasks/${detailTaskId}/annotate`, { method: "POST" }));
      openDetail(detailTaskId);
    } catch (e) { toast(e.message, true); }
    btn.disabled = false;
  });
  $("d-focus").addEventListener("click", () => {
    $("modal-detail").close();
    startFocus(detailTaskId);
  });
  $("d-done").addEventListener("click", () => {
    $("modal-detail").close();
    completeTask(detailTaskId, null);
  });
  $("d-discard").addEventListener("click", () => {
    $("modal-detail").close();
    patchTask(detailTaskId, { status: "discarded" });
  });

  // thankless modal
  const closeThankless = () => { $("modal-thankless").close(); thanklessShowing = null; maybeShowThankless(); };
  $("t-discard").addEventListener("click", () => {
    patchTask(thanklessShowing, { status: "discarded", ack_thankless: true });
    closeThankless();
  });
  $("t-keep").addEventListener("click", () => {
    patchTask(thanklessShowing, { ack_thankless: true });
    closeThankless();
  });
  $("t-rescore").addEventListener("click", () => {
    const id = thanklessShowing;
    patchTask(id, { ack_thankless: true });
    closeThankless();
    openDetail(id);
  });

  // focus overlay — ✕ only minimizes; the session keeps running
  $("f-min").addEventListener("click", minimizeFocus);
  $("f-close").addEventListener("click", minimizeFocus);
  $("f-end").addEventListener("click", () => {
    endFocus();
    toast("Focus session ended.");
  });
  $("f-done").addEventListener("click", finishFocus);
  $("f-skip").addEventListener("click", skipFocus);
  $("f-auto").addEventListener("click", () => setFocusAuto(!focus.auto));
  $("f-pause").addEventListener("click", () => {
    focus.paused = !focus.paused;
    $("f-pause").textContent = focus.paused ? "▶ Resume" : "⏸ Pause";
    if (focus.paused) focus.pauseStart = Date.now();
    else { focus.pausedAccum += Date.now() - focus.pauseStart; focus.pauseStart = 0; }
    drawFocusTimers();
    saveFocus();
  });
  $("f-reset").addEventListener("click", () => {
    resetFocusTimer();
    toast("Timer reset to the full estimate.");
  });
  $("f-extend").addEventListener("click", () => {
    focus.totalSec += 300;
    focus.cuesFired = focus.cuesFired.filter((k) => k !== "go" && k !== "ready");
    $("f-stage").textContent = "";
    drawFocusTimers();
    saveFocus();
  });

  // minimized session pill
  $("focus-pill").addEventListener("click", openFocusOverlay);
  $("focus-pill-end").addEventListener("click", (e) => {
    e.stopPropagation();
    endFocus();
    toast("Focus session ended.");
  });

  // Escape out of the overlay leaves the timer running, like ✕ does.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && focus.open) { e.preventDefault(); minimizeFocus(); }
  });

  document.querySelectorAll("[data-close]").forEach((btn) =>
    btn.addEventListener("click", () => Motion.closeDialog(btn.closest("dialog"))));

  // Live, because a volume slider you cannot hear while dragging is a volume
  // slider you set by trial and error.
  $("s-volume").addEventListener("input", () => {
    const v = Number($("s-volume").value);
    $("s-volume-val").textContent = v + "%";
    Motion.setVolume(v / 100);
  });
  $("s-volume").addEventListener("change", () => Motion.play("click"));
  $("s-sound").addEventListener("change", () => {
    Motion.setEnabled($("s-sound").checked);
    if ($("s-sound").checked) Motion.play("complete");
  });

  wireOverview();
  wireHabits();
  wireStore();
  wireHelp();
  wireChat();

  // Ask for notification permission on first interaction (needed for alarms).
  document.body.addEventListener("click", () => {
    if ("Notification" in window && Notification.permission === "default")
      Notification.requestPermission();
  }, { once: true });
}

async function boot() {
  wireConnectionBanner();
  loadSoundPrefs();
  Motion.wireClicks();
  Motion.wireHover();
  // Decoding needs an AudioContext, which browsers withhold until the user has
  // done something. Not awaited: the built-in set covers every sound until the
  // custom ones are ready, so nothing is silent and nothing is blocked.
  Motion.loadCustom();
  wire();
  loadFocusAuto();
  restoreFocus();  // a session survives reloads — pick it back up
  try {
    settings = await api("/settings");
    // Before the first state read: which day a deadline lands on, and how full
    // that day is, are worked out in this zone.
    await reportTimezone();
    $("add-granularity").value = settings.granularity;
    applyState(await api("/state"));
    lastRefresh = Date.now();
    // wireCalendar() has already read back which view you were last in.
    if (cal.mode && mod("calendar")) setCalendarMode(true);
    const aiOn = ["magic_todo", "braindump", "ai_estimates", "ai_chat"].some(mod);
    if (!settings.has_api_key && aiOn)
      toast("No Anthropic API key set — AI features are off. Add one in ⚙ Settings.");
  } catch (e) {
    toast("Could not load tasks: " + e.message, true);
  }
  // Outside the try: with no settings every module counts as on, which is
  // what keeps the alarm stream listening while the server is down.
  applyModules();
  wireAutoRefresh();
}

boot();
