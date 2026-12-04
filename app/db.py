"""SQLite persistence layer.

Reliability first: one local database file, WAL journaling, synchronous=FULL,
every write committed immediately. There is exactly one user and one writer,
so the whole class of sync/merge bugs cannot occur.
"""

from __future__ import annotations

import contextvars
import json
import os
import secrets
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

from . import modules

DB_PATH = os.environ.get("ADDERALL_DB", os.path.join("data", "adderall.db"))

DEFAULT_SETTINGS = {
    "auto_deadlines": True,
    "buffer": 0.30,            # time-tax buffer, fraction of raw estimate
    "adaptive_buffer": False,  # learn from actual-vs-estimated history
    "matrix_threshold": 5,     # 0-10 split between low/high impact & effort
    "day_capacity": 480,       # minutes of work a day should hold — the 8h cap
    "adaptive_capacity": True, # let that cap learn from the days you actually
                               # finish, so the warning means something
    "missed_grace_hours": 12,  # how long an occurrence stays on the list after
                               # its beat has been overtaken by the next one
    # Which days are yours to work. The hours of a day were always a setting;
    # which days there are was not, so the planner treated your Saturday as
    # just another Tuesday. 0 is Sunday, the same numbering the repeat rules
    # and the calendar use.
    "working_days": [1, 2, 3, 4, 5],
    "day_start": 9,            # local hour your day opens...
    "day_end": 22,             # ...and the hour it closes. How long the day is
                               # and how much work fits in it are two different
                               # questions; `day_capacity` answers the second
    "spread_tasks": True,      # place auto-deadlines in days that have room,
                               # instead of stacking them all on one
    "timezone": "",            # IANA name; the page reports its own on first
                               # load. Days — and the day cap — are local ideas
    "ai_scoring": True,        # let the AI seed impact/effort scores
    "ai_start_times": True,    # let the AI say when a task wants to begin —
                               # dinner tonight, that game some time next month
    "title_parsing": True,     # read a deadline/repeat straight off a new
                               # task's title, and tidy the trigger words out
    "title_parsing_ai": True,  # when the title's phrasing is too loose for
                               # the built-in parser, let the AI take a pass
    "alarms": {
        "stop_lead": 30,       # minutes before deadline: "stop current activity"
        "ready_lead": 10,      # minutes before deadline: "get ready"
        "go_lead": 0,          # minutes before deadline: "time to start/leave"
    },
    "webhooks": [],            # URLs each transition alarm is POSTed to
                               # (a Discord webhook gets a Discord message)
    "timer_style": "both",     # analog | block | both
    "week_start": 0,           # calendar week starts on 0=Sunday, 1=Monday
    "granularity": 3,          # default breakdown spiciness 1-5
    "manual_order": False,     # you arrange the list yourself (set by dragging)
    "sort_field": "smart",     # how the list is read: smart | manual | score |
                               # deadline | subtasks | created
    "sort_dir": "desc",        # asc | desc, for the one-field sorts
    "active_project": "",      # id of the project tab currently open
    "all_tasks_view": False,   # the All tab: every project's tasks read as one
                               # list. A lens over the tabs rather than a tab —
                               # `active_project` stays the list adding,
                               # braindumping and focusing still act on
    "habits_view": False,      # the Habits tab: the routines you keep, and the
                               # year of squares that says how it is going. Like
                               # the two lenses below it, it sits over whichever
                               # list you were on rather than replacing it —
                               # routines are not tasks and live in no project
    "store_view": False,       # the Store tab: rewards you buy with coins. A lens
                               # like the two above it, so it never replaces one
    "coin_ratio": 1.0,         # coins paid per XP a finished task earns. 1.0 is
                               # one for one; the Economy settings change it
    "overview_view": False,    # the Overview tab: what every list adds up to,
                               # read as numbers rather than as tasks. Another
                               # lens, and it does not disturb the one above
                               # it: going back to the list comes back to
                               # whichever of All or a project you left
    "daily_budget_usd": 0.0,   # approximate dollars of Claude API spend a day
                               # is allowed to cost before the app starts
                               # answering with cheaper models. 0 = no budget,
                               # no throttling
    "api_key": "",             # optional; falls back to ANTHROPIC_API_KEY env
    "workspace_id": "",        # required for identity-linked keys; falls back
                               # to ANTHROPIC_WORKSPACE_ID env
    "clickup_api_token": "",   # optional; falls back to CLICKUP_API_TOKEN env
    "clickup_last_sync_at": "", # ISO instant of the last successful sync
    "clickup_webhooks": [],    # URLs a new ClickUp assignment is POSTed to,
                               # Discord-style: {"content": "..."}
    "modules": dict(modules.DEFAULTS),  # which modules are on; see modules.py
    "models": {
        "fast": "claude-haiku-4-5",    # estimates, impact/effort scoring
        "balanced": "claude-sonnet-5", # interactive task breakdown
        "deep": "claude-opus-5",       # braindump compiler / bulk work
    },
}

DEFAULT_PROJECT_NAME = "Tasks"

# Which list is on screen. Stored as settings so a fresh tab and the API/MCP
# callers have an answer, but each browser tab also sends its own (see
# `ViewMiddleware` in main.py): two tabs on two different projects must not
# keep switching each other's list. While a request carries a view, reads of
# these keys see it, and writes to them update it as well as the stored
# default, so the reply is drawn for the view the request just moved to.
VIEW_KEYS = ("active_project", "all_tasks_view", "overview_view", "habits_view",
             "store_view")
_view: contextvars.ContextVar[dict | None] = contextvars.ContextVar(
    "adderall_view", default=None)


def set_view(view: dict | None) -> contextvars.Token:
    return _view.set(view)


def reset_view(token: contextvars.Token) -> None:
    _view.reset(token)

SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    order_index   INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
-- A repeating job: the rule, a snapshot of what to copy, and where in the
-- rhythm it has got to. It deliberately outlives its tasks — deleting the
-- copy on your list is how you clear today's chore, not how you cancel the
-- chore forever, and that only works if the series is not hanging off it.
CREATE TABLE IF NOT EXISTS series (
    id            TEXT PRIMARY KEY,
    project_id    TEXT REFERENCES projects(id) ON DELETE CASCADE,
    rule          TEXT NOT NULL,
    template      TEXT NOT NULL,
    anchor_at     TEXT NOT NULL,
    last_at       TEXT,
    next_at       TEXT,
    made          INTEGER NOT NULL DEFAULT 0,
    active        INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
    id            TEXT PRIMARY KEY,
    title         TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    parent_id     TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    project_id    TEXT REFERENCES projects(id) ON DELETE CASCADE,
    deadline      TEXT,
    -- When you would like to *begin* this, as opposed to when it must be
    -- finished by. Dinner is a six o'clock thing whatever its deadline says,
    -- and a game you will get round to eventually is a next-month thing; the
    -- scheduler reads this to decide which day and which hour a task lands on.
    start_at      TEXT,
    estimated_time INTEGER,
    actual_time   INTEGER,
    impact        INTEGER,
    effort        INTEGER,
    status        TEXT NOT NULL DEFAULT 'todo',
    ack_thankless INTEGER NOT NULL DEFAULT 0,
    collapsed     INTEGER NOT NULL DEFAULT 0,
    -- How movable this is, 1 to 5. 1 is a fixed point the plan is built
    -- around; 5 is filler that goes wherever there is room left. 3 is the
    -- default and is how everything behaved before the column existed. See
    -- `logic.FLEXIBILITY`.
    flexibility   INTEGER NOT NULL DEFAULT 3,
    -- "keep this off my days off". On by default: a day off you have to
    -- defend task by task is not a day off.
    workday_only  INTEGER NOT NULL DEFAULT 1,
    -- "This has no deadline": you cleared the one the app picked, so it
    -- stops picking one. Off by default, which is how auto-deadlines behave.
    no_deadline   INTEGER NOT NULL DEFAULT 0,
    -- Whether a step belongs to the next occurrence of a repeating task, not
    -- just this one. On by default, matching how every step has always
    -- behaved; turned off, a step is a one-off added to this occurrence and
    -- stops showing up in the template the series copies forward. See
    -- recurring.snapshot().
    repeat_carry  INTEGER NOT NULL DEFAULT 1,
    order_index   INTEGER NOT NULL DEFAULT 0,
    started_at    TEXT,
    xp_awarded    INTEGER,
    series_id     TEXT REFERENCES series(id) ON DELETE SET NULL,
    -- Set only on tasks imported from ClickUp; the id of the ClickUp task
    -- they were made from, so a re-sync can find and update them instead of
    -- creating duplicates. See clickup.py.
    clickup_id    TEXT,
    -- Put away out of the Done list. Purely about what is drawn: an archived
    -- task still counts everywhere the app does arithmetic (XP, averages,
    -- the learned buffer and day cap), which is why it is a flag and not a
    -- delete.
    archived      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
CREATE INDEX IF NOT EXISTS idx_series_next ON series(active, next_at);
CREATE TABLE IF NOT EXISTS settings (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
);
-- What the AI has cost, one row per call. Approximate by construction: the
-- tokens are the API's own count, but the prices are a table in `ai.py`, so
-- this is the app's estimate of the bill, not the bill. Kept as rows rather
-- than a running daily total because a total cannot be re-costed when a
-- price changes, and because "what did that braindump cost me" is a fair
-- question to be able to answer.
CREATE TABLE IF NOT EXISTS spend (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    at      TEXT NOT NULL,
    tier    TEXT NOT NULL,
    model   TEXT NOT NULL,
    usd     REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_spend_at ON spend(at);
-- Lifetime XP, in its own one-row table rather than in `settings`, because it
-- is not a preference: the page may never write it, and tidying up an old
-- finished task must never cost you a level.
-- What the app has planned, and whether that plan is still current.
--
-- `rev` is bumped by every write that could move work about; `planned_rev` is
-- the one the stored plan was made against. Equal means the plan on the tasks
-- is current and a read may simply read it — which is what makes two reads in
-- a row agree, and what keeps the app from quietly re-deciding your week every
-- time you look at it. See `scheduler.py` for when a replan happens.
CREATE TABLE IF NOT EXISTS plan (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    rev         INTEGER NOT NULL DEFAULT 0,
    planned_rev INTEGER NOT NULL DEFAULT -1,
    planned_at  TEXT,
    planned_day TEXT
);
CREATE TABLE IF NOT EXISTS progress (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    xp         INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    xp_formula INTEGER NOT NULL DEFAULT 0
);
-- Coins on hand. Paid in beside XP and taken out by the Store, and nothing
-- else writes it, so it has a row of its own like `progress` does.
CREATE TABLE IF NOT EXISTS wallet (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    coins      INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);
-- The rewards in the Store. Buying one takes its price out of the wallet and
-- keeps nothing: there is no inventory of what was bought.
CREATE TABLE IF NOT EXISTS store_items (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    price      INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
-- Routines, and the days you actually did them. Deliberately nothing to do
-- with tasks or series: a routine is never finished, has no estimate, no
-- score and no place in the plan — the only thing it ever records is a tick
-- against a date. See habits.py for what those ticks add up to.
CREATE TABLE IF NOT EXISTS habits (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    category   TEXT NOT NULL DEFAULT 'life',
    rule       TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
-- One row per day done. `day` is a local date, not an instant: "did you take
-- them today" is a question about your day, and storing it as UTC would move
-- the answer across midnight for half the world. `done_at` keeps the instant
-- anyway, because when a tick happened is occasionally worth knowing and
-- throwing it away cannot be undone.
CREATE TABLE IF NOT EXISTS habit_checkins (
    habit_id TEXT NOT NULL REFERENCES habits(id) ON DELETE CASCADE,
    day      TEXT NOT NULL,
    done_at  TEXT NOT NULL,
    PRIMARY KEY (habit_id, day)
);
CREATE INDEX IF NOT EXISTS idx_checkins_day ON habit_checkins(day);
-- Saved task templates: a named picture of a task and its steps, in the same
-- shape a repeating job's `series.template` uses, planted as a fresh copy on
-- demand. Not tied to any project or task, so deleting either leaves it be.
CREATE TABLE IF NOT EXISTS templates (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    template   TEXT NOT NULL,
    created_at TEXT NOT NULL
);
-- Outbound calls (to Claude, to ClickUp) that failed because this machine
-- itself had no route to the internet, not because the request was bad. Kept
-- so a queued item survives a restart; queue.py retries each on a timer
-- until it goes through or fails for a reason retrying can't fix.
CREATE TABLE IF NOT EXISTS queue (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    payload    TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""

TASK_FIELDS = {
    "title", "description", "parent_id", "project_id", "deadline", "start_at",
    "estimated_time",
    "actual_time", "impact", "effort", "status", "ack_thankless", "collapsed",
    "order_index", "started_at", "series_id", "clickup_id", "repeat_carry",
    "flexibility", "workday_only", "archived", "no_deadline",
}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def cutoff_iso(days: int) -> str:
    """`days` ago, in the same shape `now_iso` writes timestamps in.

    Every "in the last N days" query compares against this, and they can only
    compare as strings — so the cutoff has to be spelled exactly the way the
    stored timestamps are.
    """
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(
        timespec="seconds")


def new_id() -> str:
    return secrets.token_urlsafe(6)


def init() -> None:
    os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
    with connect() as conn:
        conn.executescript(SCHEMA)
        _migrate(conn)


def _migrate(conn: sqlite3.Connection) -> None:
    """Bring an older database up to the current schema.

    Databases written before projects existed have no `project_id` column and
    no projects at all. Adding the column and adopting every loose task into
    one default project keeps an upgrade a no-op from the user's side: their
    list is simply the first tab.
    """
    cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
    if "collapsed" not in cols:
        # Older databases predate collapsible tasks; everything starts open,
        # which is exactly how the list looked before the column existed.
        conn.execute(
            "ALTER TABLE tasks ADD COLUMN collapsed INTEGER NOT NULL DEFAULT 0"
        )
    if "xp_awarded" not in cols:
        # Nothing finished before XP existed pays out retroactively: the
        # column starts null everywhere, which reads as "never awarded", and
        # the running total in `progress` starts at zero to match.
        conn.execute("ALTER TABLE tasks ADD COLUMN xp_awarded INTEGER")
    if "series_id" not in cols:
        # Nothing repeated before this column existed, so every existing task
        # is a one-off: null everywhere is exactly right, and no series rows
        # means the sweep below has nothing to do on first boot.
        conn.execute(
            "ALTER TABLE tasks ADD COLUMN series_id TEXT "
            "REFERENCES series(id) ON DELETE SET NULL"
        )
    if "start_at" not in cols:
        # Nothing had a preferred start before this column existed, so null
        # everywhere is exactly right: those tasks keep being placed off their
        # quadrant horizon, the same as they were yesterday.
        conn.execute("ALTER TABLE tasks ADD COLUMN start_at TEXT")
    if "clickup_id" not in cols:
        # Nothing was imported before this column existed, so null everywhere
        # is exactly right: nothing looks like a ClickUp task that isn't one.
        conn.execute("ALTER TABLE tasks ADD COLUMN clickup_id TEXT")
    if "repeat_carry" not in cols:
        # Every step has always carried forward into the next occurrence, so
        # existing rows default to 1 (preserved) rather than changing their
        # behavior underneath anyone.
        conn.execute(
            "ALTER TABLE tasks ADD COLUMN repeat_carry INTEGER NOT NULL DEFAULT 1"
        )
    progress_cols = {r[1] for r in conn.execute("PRAGMA table_info(progress)").fetchall()}
    if "xp_formula" not in progress_cols:
        # Everything paid so far was paid under the first formula. Zero marks
        # it as older than any real one, so startup re-scores it once.
        conn.execute(
            "ALTER TABLE progress ADD COLUMN xp_formula INTEGER NOT NULL DEFAULT 0"
        )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_tasks_series ON tasks(series_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_tasks_clickup ON tasks(clickup_id)")
    if "project_id" not in cols:
        conn.execute(
            "ALTER TABLE tasks ADD COLUMN project_id TEXT "
            "REFERENCES projects(id) ON DELETE CASCADE"
        )
    # Indexed here rather than in SCHEMA: on an older database the column
    # does not exist until the line above has run.
    conn.execute("CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id)")
    if "workday_only" not in cols:
        conn.execute(
            "ALTER TABLE tasks ADD COLUMN workday_only INTEGER NOT NULL DEFAULT 1")
    if "flexibility" not in cols:
        # Everything that exists was scheduled as though it were ordinary, so
        # 3 everywhere keeps every existing plan exactly where it is.
        conn.execute(
            "ALTER TABLE tasks ADD COLUMN flexibility INTEGER NOT NULL DEFAULT 3")
    if "archived" not in cols:
        # Nothing was archived before the column existed.
        conn.execute("ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")
    if "no_deadline" not in cols:
        conn.execute("ALTER TABLE tasks ADD COLUMN no_deadline INTEGER NOT NULL DEFAULT 0")
    if "planned_at" not in cols:
        # Where the app decided this task goes, and the spans it booked for it.
        # Null on every existing row, which reads as "never planned" and is
        # exactly right: the first replan after an upgrade fills them in.
        conn.execute("ALTER TABLE tasks ADD COLUMN planned_at TEXT")
        conn.execute("ALTER TABLE tasks ADD COLUMN planned_blocks TEXT")
    if conn.execute("SELECT 1 FROM settings WHERE k = 'modules'").fetchone() is None:
        # XP and alarms had switches of their own before there were modules
        # (`gamification` and `alarms.enabled`), so a database from then keeps
        # whichever way they were set. Everything else starts on.
        old = {r["k"]: json.loads(r["v"]) for r in conn.execute(
            "SELECT k, v FROM settings WHERE k IN ('gamification', 'alarms')")}
        seeded = {**modules.DEFAULTS,
                  "xp": bool(old.get("gamification", True)),
                  "alarms": bool((old.get("alarms") or {}).get("enabled", True))}
        conn.execute("INSERT INTO settings (k, v) VALUES ('modules', ?)",
                     (json.dumps(seeded),))
    row = conn.execute(
        "SELECT id FROM projects ORDER BY order_index, created_at LIMIT 1"
    ).fetchone()
    if row is None:
        project_id = _insert_project(conn, DEFAULT_PROJECT_NAME)
    else:
        project_id = row["id"]
    # Tasks whose project was never set (pre-projects rows, or a row written
    # while the column was still nullable) belong to the first tab.
    conn.execute(
        "UPDATE tasks SET project_id = ? WHERE project_id IS NULL", (project_id,)
    )


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = FULL")
    return conn


@contextmanager
def connect():
    conn = _connect()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# ---------- projects (the tabs) ----------

def _insert_project(conn: sqlite3.Connection, name: str) -> str:
    ts = now_iso()
    project_id = new_id()
    order_index = conn.execute(
        "SELECT COALESCE(MAX(order_index), -1) + 1 FROM projects"
    ).fetchone()[0]
    conn.execute(
        "INSERT INTO projects (id, name, order_index, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?)",
        (project_id, name, order_index, ts, ts),
    )
    return project_id


def list_projects() -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM projects ORDER BY order_index, created_at"
        ).fetchall()
    return [dict(r) for r in rows]


def get_project(project_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM projects WHERE id = ?", (project_id,)
        ).fetchone()
    return dict(row) if row else None


def create_project(name: str) -> dict:
    with connect() as conn:
        project_id = _insert_project(conn, name)
    return get_project(project_id)


def rename_project(project_id: str, name: str) -> dict | None:
    with connect() as conn:
        cur = conn.execute(
            "UPDATE projects SET name = ?, updated_at = ? WHERE id = ?",
            (name, now_iso(), project_id),
        )
        if cur.rowcount == 0:
            return None
    return get_project(project_id)


def delete_project(project_id: str) -> bool:
    """Delete a project and, by cascade, every task inside it."""
    with connect() as conn:
        cur = conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
        return cur.rowcount > 0


def move_project(project_id: str, position: int | None = None) -> list[dict]:
    """Drop one tab at `position` in the strip, renumbering the whole row.

    `position` is the index among the *other* projects, so it means the same
    thing whichever way the tab is travelling; None sends it to the end.
    Order indices are rewritten as a dense 0..n-1 sequence so the next drop
    lands where it looked like it would.
    """
    order = [p["id"] for p in list_projects() if p["id"] != project_id]
    if position is None:
        position = len(order)
    position = max(0, min(position, len(order)))
    order.insert(position, project_id)
    with connect() as conn:
        for idx, pid in enumerate(order):
            conn.execute(
                "UPDATE projects SET order_index = ? WHERE id = ?", (idx, pid)
            )
        conn.execute(
            "UPDATE projects SET updated_at = ? WHERE id = ?",
            (now_iso(), project_id),
        )
    return list_projects()


def ensure_project() -> dict:
    """The first project, created if none exists. There is always a tab."""
    projects = list_projects()
    if projects:
        return projects[0]
    return create_project(DEFAULT_PROJECT_NAME)


def open_task_counts() -> dict[str, int]:
    """Unfinished tasks per project — the number on each tab.

    Top-level only, matching the rows the list shows: a task's steps are part
    of that one row, not extra tasks, and steps left open under a dropped
    parent are not on the list at all.
    """
    with connect() as conn:
        rows = conn.execute(
            "SELECT project_id, COUNT(*) AS n FROM tasks "
            "WHERE parent_id IS NULL AND status IN ('todo', 'in_progress') "
            "GROUP BY project_id"
        ).fetchall()
    return {r["project_id"]: r["n"] for r in rows}


def _row_to_task(row: sqlite3.Row) -> dict:
    task = dict(row)
    task["ack_thankless"] = bool(task["ack_thankless"])
    task["collapsed"] = bool(task["collapsed"])
    task["repeat_carry"] = bool(task["repeat_carry"])
    task["workday_only"] = bool(task["workday_only"])
    task["archived"] = bool(task["archived"])
    task["no_deadline"] = bool(task["no_deadline"])
    # Stored as JSON because a list of spans has no shape SQLite knows.
    if task.get("planned_blocks"):
        try:
            task["planned_blocks"] = json.loads(task["planned_blocks"])
        except (TypeError, ValueError):
            task["planned_blocks"] = None
    return task


def list_tasks(project_id: str | None = None) -> list[dict]:
    """Every task, or just the ones in one project (what a tab shows)."""
    sql = "SELECT * FROM tasks"
    params: tuple = ()
    if project_id is not None:
        sql += " WHERE project_id = ?"
        params = (project_id,)
    sql += " ORDER BY order_index, created_at"
    with connect() as conn:
        rows = conn.execute(sql, params).fetchall()
    return [_row_to_task(r) for r in rows]


def get_task(task_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return _row_to_task(row) if row else None


def get_task_by_clickup_id(clickup_id: str) -> dict | None:
    """The task a ClickUp import already made, if there is one — how a
    re-sync finds a task to update instead of creating a duplicate."""
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM tasks WHERE clickup_id = ?", (clickup_id,)
        ).fetchone()
    return _row_to_task(row) if row else None


def create_task(fields: dict) -> dict:
    task_id = new_id()
    ts = now_iso()
    with connect() as conn:
        if "order_index" not in fields or fields["order_index"] is None:
            row = conn.execute(
                "SELECT COALESCE(MAX(order_index), -1) + 1 FROM tasks "
                "WHERE parent_id IS ? AND project_id IS ?",
                (fields.get("parent_id"), fields.get("project_id")),
            ).fetchone()
            fields["order_index"] = row[0]
        cols = {k: v for k, v in fields.items() if k in TASK_FIELDS}
        cols.update({"id": task_id, "created_at": ts, "updated_at": ts})
        names = ", ".join(cols)
        marks = ", ".join("?" for _ in cols)
        conn.execute(f"INSERT INTO tasks ({names}) VALUES ({marks})", list(cols.values()))
    bump_plan_rev()
    return get_task(task_id)


def update_task(task_id: str, fields: dict) -> dict | None:
    cols = {k: v for k, v in fields.items() if k in TASK_FIELDS}
    if not cols:
        return get_task(task_id)
    if cols.get("status") in ("todo", "in_progress"):
        cols["archived"] = 0  # reopened: back where it can be seen
    cols["updated_at"] = now_iso()
    sets = ", ".join(f"{k} = ?" for k in cols)
    with connect() as conn:
        cur = conn.execute(
            f"UPDATE tasks SET {sets} WHERE id = ?", [*cols.values(), task_id]
        )
        if cur.rowcount == 0:
            return None
    bump_plan_rev()
    return get_task(task_id)


def set_archived(task_ids: list[str], archived: bool) -> int:
    """Put finished tasks away, or bring them back.

    Deliberately leaves `updated_at` alone: it stands in for when a task was
    finished (see `completed_history`), and tidying the Done list must not
    move a week-old finish onto today. Nothing about the plan changes either,
    so the plan rev is not bumped.
    """
    if not task_ids:
        return 0
    marks = ", ".join("?" for _ in task_ids)
    with connect() as conn:
        cur = conn.execute(
            f"UPDATE tasks SET archived = ? WHERE id IN ({marks}) "
            "AND status NOT IN ('todo', 'in_progress')",
            [int(archived), *task_ids])
    return cur.rowcount


def delete_task(task_id: str) -> bool:
    with connect() as conn:
        cur = conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
        gone = cur.rowcount > 0
    if gone:
        bump_plan_rev()
    return gone


def sibling_ids(parent_id: str | None, project_id: str,
                exclude: str | None = None) -> list[str]:
    """Ids under `parent_id` in `project_id`, in their current manual order.

    Top-level tasks of different projects all have a null parent, so the
    project is part of what "sibling" means — without it the tabs would
    renumber each other.
    """
    with connect() as conn:
        rows = conn.execute(
            "SELECT id FROM tasks WHERE parent_id IS ? AND project_id IS ? "
            "ORDER BY order_index, created_at",
            (parent_id, project_id),
        ).fetchall()
    return [r["id"] for r in rows if r["id"] != exclude]


def reorder_siblings(parent_id: str | None, project_id: str,
                     ordered_ids: list[str]) -> None:
    """Write `ordered_ids` back as the order_index sequence under `parent_id`.

    Ids not in the list keep their relative order and follow behind, so a
    partial list (say, only the tasks currently on screen) is safe to pass.
    """
    tail = [tid for tid in sibling_ids(parent_id, project_id)
            if tid not in ordered_ids]
    with connect() as conn:
        for idx, tid in enumerate([*ordered_ids, *tail]):
            conn.execute("UPDATE tasks SET order_index = ? WHERE id = ?", (idx, tid))


def move_task(task_id: str, parent_id: str | None, project_id: str,
              position: int | None = None) -> dict | None:
    """Reparent and/or reposition one task, renumbering its new siblings.

    `position` is the index among the target siblings *after* the task has
    been lifted out of wherever it was; None appends. Order indices are
    rewritten as a dense 0..n-1 sequence so later inserts stay unambiguous.
    """
    siblings = sibling_ids(parent_id, project_id, exclude=task_id)
    if position is None:
        position = len(siblings)
    position = max(0, min(position, len(siblings)))
    siblings.insert(position, task_id)
    ts = now_iso()
    with connect() as conn:
        for idx, tid in enumerate(siblings):
            if tid == task_id:
                conn.execute(
                    "UPDATE tasks SET parent_id = ?, order_index = ?, updated_at = ? "
                    "WHERE id = ?",
                    (parent_id, idx, ts, tid),
                )
            else:
                conn.execute("UPDATE tasks SET order_index = ? WHERE id = ?", (idx, tid))
    bump_plan_rev()
    return get_task(task_id)


def move_task_to_project(task_id: str, project_id: str) -> dict | None:
    """Move a task — and everything nested under it — into another project.

    The task lands at the top level of its new project: its old parent lives
    in a different tab, so the nesting it had there cannot survive the move.
    """
    ids = [task_id, *descendant_ids(task_id)]
    ts = now_iso()
    with connect() as conn:
        tail = conn.execute(
            "SELECT COALESCE(MAX(order_index), -1) + 1 FROM tasks "
            "WHERE parent_id IS NULL AND project_id IS ?",
            (project_id,),
        ).fetchone()[0]
        for tid in ids:
            conn.execute(
                "UPDATE tasks SET project_id = ?, updated_at = ? WHERE id = ?",
                (project_id, ts, tid),
            )
        conn.execute(
            "UPDATE tasks SET parent_id = NULL, order_index = ? WHERE id = ?",
            (tail, task_id),
        )
    bump_plan_rev()
    return get_task(task_id)


def descendant_ids(task_id: str) -> list[str]:
    tasks = list_tasks()
    children: dict[str | None, list[str]] = {}
    for t in tasks:
        children.setdefault(t["parent_id"], []).append(t["id"])
    result: list[str] = []
    stack = list(children.get(task_id, []))
    while stack:
        tid = stack.pop()
        result.append(tid)
        stack.extend(children.get(tid, []))
    return result


def completion_ratios(limit: int = 20) -> list[float]:
    """actual/estimated ratios of recently completed tasks, for adaptive buffering."""
    with connect() as conn:
        rows = conn.execute(
            """SELECT actual_time, estimated_time FROM tasks
               WHERE status = 'done' AND actual_time IS NOT NULL
                 AND estimated_time IS NOT NULL AND estimated_time > 0
               ORDER BY updated_at DESC LIMIT ?""",
            (limit,),
        ).fetchall()
    return [r["actual_time"] / r["estimated_time"] for r in rows]


def xp_estimate_pairs() -> list[dict]:
    """(xp, estimated_time) for every finished, paid-out task that carried an
    estimate, for the average-XP-per-minute stat."""
    with connect() as conn:
        rows = conn.execute(
            """SELECT xp_awarded, estimated_time FROM tasks
               WHERE status = 'done' AND xp_awarded IS NOT NULL
                 AND estimated_time IS NOT NULL AND estimated_time > 0"""
        ).fetchall()
    return [{"xp": r["xp_awarded"], "estimated_time": r["estimated_time"]} for r in rows]


def xp_since(days: int) -> int:
    """XP paid out by tasks finished inside the window, for the
    average-daily-XP stat.

    `xp_awarded` is the whole test, with no check on `status`: it is written
    once, when the task pays, and never again. Asking for `status = 'done'` as
    well would make earned XP fall back out of the pace the moment you
    reopened the task or dropped it — and XP already earned stays earned, which
    is the one promise the whole scheme rests on (see `award_xp`).

    `updated_at` stands in for the moment it was finished — the same stand-in
    `finished_log` makes, and with the same caveat: editing a done task moves
    it to today.
    """
    with connect() as conn:
        row = conn.execute(
            """SELECT COALESCE(SUM(xp_awarded), 0) AS xp FROM tasks
               WHERE xp_awarded IS NOT NULL AND updated_at >= ?""",
            (cutoff_iso(days),),
        ).fetchone()
    return int(row["xp"])


def xp_log(days: int) -> list[dict]:
    """Every paid-out, estimated task finished inside the window, with when.

    The same rows `xp_estimate_pairs` averages over, but dated, so the
    Overview can say what each day paid per hour rather than only what all of
    them did together. `updated_at` stands in for the finish, as it does in
    `xp_since`.
    """
    with connect() as conn:
        rows = conn.execute(
            """SELECT xp_awarded, estimated_time, updated_at FROM tasks
               WHERE status = 'done' AND xp_awarded IS NOT NULL
                 AND estimated_time IS NOT NULL AND estimated_time > 0
                 AND updated_at >= ?""",
            (cutoff_iso(days),),
        ).fetchall()
    return [{"xp": r["xp_awarded"], "estimated_time": r["estimated_time"],
             "finished_at": r["updated_at"]} for r in rows]


def xp_paid_log(days: int) -> list[dict]:
    """Every payout inside the window, with when — the rows `xp_since` sums,
    dated, so the daily average can be worked out as of any day in it."""
    with connect() as conn:
        rows = conn.execute(
            """SELECT xp_awarded, updated_at FROM tasks
               WHERE xp_awarded IS NOT NULL AND updated_at >= ?""",
            (cutoff_iso(days),),
        ).fetchall()
    return [{"xp": r["xp_awarded"], "finished_at": r["updated_at"]} for r in rows]


def completed_history(days: int = 45) -> list[dict]:
    """When recent work was finished and how long it took.

    The evidence the daily cap learns from (see `logic.capacity_plan`):
    `actual_time` when the task was timed, the estimate when it wasn't,
    because a task you ticked off without a timer still happened.
    """
    with connect() as conn:
        rows = conn.execute(
            """SELECT updated_at, actual_time, estimated_time FROM tasks
               WHERE status = 'done' AND updated_at >= ?
                 AND (actual_time IS NOT NULL OR estimated_time IS NOT NULL)
               ORDER BY updated_at DESC LIMIT 1000""",
            (cutoff_iso(days),),
        ).fetchall()
    return [{"finished_at": r["updated_at"],
             "minutes": r["actual_time"] or r["estimated_time"]} for r in rows]


def finished_log(days: int = 30) -> list[dict]:
    """Every task ticked off in the window, timed or not.

    `completed_history` above answers a narrower question — what the day cap
    can learn from — so it drops anything that carried neither a timer nor an
    estimate. Counting *how many things you finished* cannot drop those: a
    task you ticked off without ever estimating it is still one you finished,
    and leaving it out would draw a chart that disagrees with your own memory
    of the week. Its minutes are 0, which is the honest number for work nobody
    ever measured.

    `updated_at` stands in for the moment it was finished — the same stand-in
    `completed_history` makes, and with the same caveat: editing a done task
    moves it to today.
    """
    with connect() as conn:
        rows = conn.execute(
            """SELECT updated_at, actual_time, estimated_time FROM tasks
               WHERE status = 'done' AND updated_at >= ?
               ORDER BY updated_at DESC LIMIT 2000""",
            (cutoff_iso(days),),
        ).fetchall()
    return [{"finished_at": r["updated_at"],
             "minutes": r["actual_time"] or r["estimated_time"] or 0}
            for r in rows]


# ---------- series (work that comes back) ----------
# A series is the rhythm; the tasks it makes are the occurrences. Exactly one
# occurrence is ever open at a time — a fortnight away from a daily chore
# should leave you one thing to do, not fourteen — so the row also remembers
# where in the rhythm it has got to, and the sweep in `recurring.py` reads
# `next_at` to decide when the next copy is due.


def _row_to_series(row: sqlite3.Row) -> dict:
    series = dict(row)
    series["active"] = bool(series["active"])
    series["rule"] = json.loads(series["rule"])
    series["template"] = json.loads(series["template"])
    return series


def create_series(project_id: str, rule: dict, template: dict, anchor_at: str,
                  next_at: str | None, made: int = 0) -> dict:
    series_id = new_id()
    ts = now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO series (id, project_id, rule, template, anchor_at, "
            "last_at, next_at, made, active, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
            (series_id, project_id, json.dumps(rule), json.dumps(template),
             anchor_at, anchor_at, next_at, made, ts, ts),
        )
    return get_series(series_id)


def get_series(series_id: str | None) -> dict | None:
    if not series_id:
        return None
    with connect() as conn:
        row = conn.execute("SELECT * FROM series WHERE id = ?", (series_id,)).fetchone()
    return _row_to_series(row) if row else None


SERIES_FIELDS = {"project_id", "rule", "template", "anchor_at", "last_at",
                 "next_at", "made", "active"}


def update_series(series_id: str, fields: dict) -> dict | None:
    cols = {k: v for k, v in fields.items() if k in SERIES_FIELDS}
    if not cols:
        return get_series(series_id)
    for key in ("rule", "template"):
        if key in cols and not isinstance(cols[key], str):
            cols[key] = json.dumps(cols[key])
    if "active" in cols:
        cols["active"] = 1 if cols["active"] else 0
    cols["updated_at"] = now_iso()
    sets = ", ".join(f"{k} = ?" for k in cols)
    with connect() as conn:
        cur = conn.execute(
            f"UPDATE series SET {sets} WHERE id = ?", [*cols.values(), series_id]
        )
        if cur.rowcount == 0:
            return None
    return get_series(series_id)


def delete_series(series_id: str) -> bool:
    """Forget a rhythm entirely. Occurrences already on the list stay — they
    are real tasks you may still want to do; they simply stop coming back."""
    with connect() as conn:
        cur = conn.execute("DELETE FROM series WHERE id = ?", (series_id,))
        return cur.rowcount > 0


def list_series(active_only: bool = True) -> list[dict]:
    sql = "SELECT * FROM series"
    if active_only:
        sql += " WHERE active = 1"
    sql += " ORDER BY created_at"
    with connect() as conn:
        rows = conn.execute(sql).fetchall()
    return [_row_to_series(r) for r in rows]


def due_series(cutoff_iso: str) -> list[dict]:
    """Active series whose next occurrence is due at or before `cutoff_iso`.

    Instants are stored as ISO-8601 UTC to the second, which sorts
    lexicographically, so the comparison can happen in SQLite.
    """
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM series WHERE active = 1 AND next_at IS NOT NULL "
            "AND next_at <= ? ORDER BY next_at",
            (cutoff_iso,),
        ).fetchall()
    return [_row_to_series(r) for r in rows]


def series_occurrences(series_id: str, open_only: bool = False) -> list[dict]:
    """Every task this series has produced, oldest first."""
    sql = "SELECT * FROM tasks WHERE series_id = ?"
    if open_only:
        sql += " AND status IN ('todo', 'in_progress')"
    sql += " ORDER BY created_at"
    with connect() as conn:
        rows = conn.execute(sql, (series_id,)).fetchall()
    return [_row_to_task(r) for r in rows]


def has_open_occurrence(series_id: str) -> bool:
    """Is one of these already sitting on the list, waiting to be done?"""
    return open_occurrence(series_id) is not None


def open_occurrence(series_id: str) -> dict | None:
    """The copy of this job that is still on the list, if there is one.

    The oldest, on the vanishingly rare chance that there are two: the one
    that has been sitting there longest is the one a sweep has to decide about.
    """
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM tasks WHERE series_id = ? "
            "AND status IN ('todo', 'in_progress') "
            "ORDER BY deadline IS NULL, deadline, created_at LIMIT 1",
            (series_id,),
        ).fetchone()
    return _row_to_task(row) if row else None


def count_missed(series_id: str) -> int:
    """How many beats of this rhythm went by without being done."""
    with connect() as conn:
        row = conn.execute(
            "SELECT COUNT(*) FROM tasks WHERE series_id = ? AND status = 'missed'",
            (series_id,),
        ).fetchone()
    return int(row[0])


# ---------- the plan, and whether it is current ----------

def plan_state() -> dict:
    """`rev` (what the data is on) and what the last replan covered."""
    with connect() as conn:
        row = conn.execute("SELECT * FROM plan WHERE id = 1").fetchone()
    if row is None:
        return {"rev": 0, "planned_rev": -1, "planned_at": None, "planned_day": None}
    return {"rev": int(row["rev"]), "planned_rev": int(row["planned_rev"]),
            "planned_at": row["planned_at"], "planned_day": row["planned_day"]}


def bump_plan_rev() -> int:
    """Something changed that could move work about. Called by every write
    that is not the planner writing its own answer down."""
    with connect() as conn:
        conn.execute(
            "INSERT INTO plan (id, rev) VALUES (1, 1) "
            "ON CONFLICT(id) DO UPDATE SET rev = rev + 1")
        row = conn.execute("SELECT rev FROM plan WHERE id = 1").fetchone()
    return int(row["rev"])


def record_plan(rev: int, at: str, day: str) -> None:
    """Mark the stored plan as covering everything up to `rev`."""
    with connect() as conn:
        conn.execute(
            "INSERT INTO plan (id, rev, planned_rev, planned_at, planned_day) "
            "VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET "
            "planned_rev = excluded.planned_rev, planned_at = excluded.planned_at, "
            "planned_day = excluded.planned_day",
            (rev, rev, at, day))


def save_plan(task_id: str, planned_at: str | None, blocks: list | None) -> None:
    """Write down where the planner put a task.

    Deliberately not through `update_task`: this is the planner recording its
    own answer, not a change to the task, so it touches neither `updated_at`
    nor the rev. Otherwise every plan would invalidate itself.
    """
    with connect() as conn:
        conn.execute(
            "UPDATE tasks SET planned_at = ?, planned_blocks = ? WHERE id = ?",
            (planned_at, json.dumps(blocks) if blocks is not None else None, task_id))


def get_settings() -> dict:
    with connect() as conn:
        rows = conn.execute("SELECT k, v FROM settings").fetchall()
    stored = {r["k"]: json.loads(r["v"]) for r in rows}
    merged = json.loads(json.dumps(DEFAULT_SETTINGS))  # deep copy
    for key, value in stored.items():
        if key in merged and isinstance(merged[key], dict) and isinstance(value, dict):
            merged[key].update(value)
        else:
            merged[key] = value
    merged.update(_view.get() or {})
    return merged


# ---------- progress (lifetime XP) ----------

def get_xp() -> int:
    """Lifetime XP. Absent row means none earned yet, which is level 1."""
    with connect() as conn:
        row = conn.execute("SELECT xp FROM progress WHERE id = 1").fetchone()
    return int(row["xp"]) if row else 0


def xp_formula() -> int:
    """Which XP formula the running total was paid under; 0 for none yet."""
    with connect() as conn:
        row = conn.execute("SELECT xp_formula FROM progress WHERE id = 1").fetchone()
    return int(row["xp_formula"]) if row else 0


def rescore_xp(pay, formula: int) -> int:
    """Re-pay every task that has paid out, with `pay(row)`, and record that
    the total now stands under `formula`. Hands back the new total.

    XP from tasks deleted since they paid has no row left to re-score, so it
    stays on the total exactly as it was paid. One transaction, so a crash
    part-way leaves the old figures and the old formula, and the next start
    simply tries again.
    """
    ts = now_iso()
    with connect() as conn:
        rows = conn.execute(
            """SELECT id, impact, effort, estimated_time, actual_time, xp_awarded
               FROM tasks WHERE xp_awarded IS NOT NULL""").fetchall()
        row = conn.execute("SELECT xp FROM progress WHERE id = 1").fetchone()
        total = int(row["xp"]) if row else 0
        orphaned = max(0, total - sum(r["xp_awarded"] for r in rows))
        new_total = orphaned
        for r in rows:
            amount = max(0, int(pay(dict(r))))
            conn.execute("UPDATE tasks SET xp_awarded = ? WHERE id = ?",
                         (amount, r["id"]))
            new_total += amount
        conn.execute(
            "INSERT INTO progress (id, xp, updated_at, xp_formula) VALUES (1, ?, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET xp = excluded.xp, "
            "updated_at = excluded.updated_at, xp_formula = excluded.xp_formula",
            (new_total, ts, formula),
        )
    return new_total


def award_xp(task_id: str, amount: int, coins: int = 0) -> int:
    """Pay `amount` out for finishing `task_id`, and hand back the new total.

    Both halves in one transaction: the task remembers what it paid, so it can
    never pay twice, and the running total is the only thing levels are read
    from, so it survives that task being edited, reopened or deleted later.
    `coins` go into the wallet in the same transaction.
    """
    amount = max(0, int(amount))
    coins = max(0, int(coins))
    ts = now_iso()
    with connect() as conn:
        conn.execute("UPDATE tasks SET xp_awarded = ? WHERE id = ?", (amount, task_id))
        conn.execute(
            "INSERT INTO progress (id, xp, updated_at) VALUES (1, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET xp = xp + excluded.xp, "
            "updated_at = excluded.updated_at",
            (amount, ts),
        )
        conn.execute(
            "INSERT INTO wallet (id, coins, updated_at) VALUES (1, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET coins = coins + excluded.coins, "
            "updated_at = excluded.updated_at",
            (coins, ts),
        )
        row = conn.execute("SELECT xp FROM progress WHERE id = 1").fetchone()
    return int(row["xp"]) if row else 0


# ---------- economy (coins, and the store they buy from) ----------

def get_coins() -> int:
    with connect() as conn:
        row = conn.execute("SELECT coins FROM wallet WHERE id = 1").fetchone()
    return int(row["coins"]) if row else 0


def spend_coins(amount: int) -> bool:
    """Take `amount` out of the wallet. False, and nothing taken, when there
    are not that many. One UPDATE with the check in it, so two buys at once
    cannot both spend the same coins."""
    with connect() as conn:
        cur = conn.execute(
            "UPDATE wallet SET coins = coins - ?, updated_at = ? "
            "WHERE id = 1 AND coins >= ?",
            (amount, now_iso(), amount),
        )
        return cur.rowcount > 0


def list_store_items() -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, name, price FROM store_items ORDER BY created_at, id"
        ).fetchall()
    return [dict(r) for r in rows]


def get_store_item(item_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute(
            "SELECT id, name, price FROM store_items WHERE id = ?", (item_id,)
        ).fetchone()
    return dict(row) if row else None


def create_store_item(name: str, price: int) -> dict:
    item_id = new_id()
    ts = now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO store_items (id, name, price, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (item_id, name, price, ts, ts),
        )
    return get_store_item(item_id)


STORE_FIELDS = {"name", "price"}


def update_store_item(item_id: str, fields: dict) -> dict | None:
    cols = {k: v for k, v in fields.items() if k in STORE_FIELDS}
    if not cols:
        return get_store_item(item_id)
    cols["updated_at"] = now_iso()
    sets = ", ".join(f"{k} = ?" for k in cols)
    with connect() as conn:
        cur = conn.execute(
            f"UPDATE store_items SET {sets} WHERE id = ?", [*cols.values(), item_id]
        )
        if cur.rowcount == 0:
            return None
    return get_store_item(item_id)


def delete_store_item(item_id: str) -> bool:
    with connect() as conn:
        cur = conn.execute("DELETE FROM store_items WHERE id = ?", (item_id,))
        return cur.rowcount > 0


# ---------- habits (the things you do again) ----------
# No plan rev is bumped by anything down here, and that is the point: a
# routine is not scheduled, so ticking one off cannot move your week about.


def _row_to_habit(row: sqlite3.Row) -> dict:
    habit = dict(row)
    habit["rule"] = json.loads(habit["rule"])
    return habit


def list_habits() -> list[dict]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM habits ORDER BY created_at").fetchall()
    return [_row_to_habit(r) for r in rows]


def get_habit(habit_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM habits WHERE id = ?", (habit_id,)).fetchone()
    return _row_to_habit(row) if row else None


def create_habit(name: str, category: str, rule: dict) -> dict:
    habit_id = new_id()
    ts = now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO habits (id, name, category, rule, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (habit_id, name, category, json.dumps(rule), ts, ts),
        )
    return get_habit(habit_id)


HABIT_FIELDS = {"name", "category", "rule"}


def update_habit(habit_id: str, fields: dict) -> dict | None:
    cols = {k: v for k, v in fields.items() if k in HABIT_FIELDS}
    if not cols:
        return get_habit(habit_id)
    if "rule" in cols and not isinstance(cols["rule"], str):
        cols["rule"] = json.dumps(cols["rule"])
    cols["updated_at"] = now_iso()
    sets = ", ".join(f"{k} = ?" for k in cols)
    with connect() as conn:
        cur = conn.execute(
            f"UPDATE habits SET {sets} WHERE id = ?", [*cols.values(), habit_id]
        )
        if cur.rowcount == 0:
            return None
    return get_habit(habit_id)


def delete_habit(habit_id: str) -> bool:
    """Forget a routine, and by cascade every tick it ever collected."""
    with connect() as conn:
        cur = conn.execute("DELETE FROM habits WHERE id = ?", (habit_id,))
        return cur.rowcount > 0


def _row_to_template(row: sqlite3.Row) -> dict:
    template = dict(row)
    template["template"] = json.loads(template["template"])
    return template


def list_templates() -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM templates ORDER BY name COLLATE NOCASE, created_at"
        ).fetchall()
    return [_row_to_template(r) for r in rows]


def get_template(template_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM templates WHERE id = ?", (template_id,)).fetchone()
    return _row_to_template(row) if row else None


def create_template(name: str, template: dict) -> dict:
    template_id = new_id()
    with connect() as conn:
        conn.execute(
            "INSERT INTO templates (id, name, template, created_at) "
            "VALUES (?, ?, ?, ?)",
            (template_id, name, json.dumps(template), now_iso()),
        )
    return get_template(template_id)


def delete_template(template_id: str) -> bool:
    with connect() as conn:
        cur = conn.execute("DELETE FROM templates WHERE id = ?", (template_id,))
        return cur.rowcount > 0


def habit_checkins(since: str | None = None) -> dict[str, list[str]]:
    """{habit_id: [local day, ...]}, oldest first.

    Every tick, not a window of them: a streak that reset because it ran off
    the end of the heatmap would be a lie told by an implementation detail.
    """
    sql = "SELECT habit_id, day FROM habit_checkins"
    params: tuple = ()
    if since:
        sql += " WHERE day >= ?"
        params = (since,)
    sql += " ORDER BY day"
    with connect() as conn:
        rows = conn.execute(sql, params).fetchall()
    out: dict[str, list[str]] = {}
    for row in rows:
        out.setdefault(row["habit_id"], []).append(row["day"])
    return out


def set_checkin(habit_id: str, day: str, done: bool) -> None:
    """Tick or untick one day. Idempotent either way — the page can send the
    state it wants rather than having to know the state it is in."""
    with connect() as conn:
        if done:
            conn.execute(
                "INSERT INTO habit_checkins (habit_id, day, done_at) "
                "VALUES (?, ?, ?) ON CONFLICT(habit_id, day) DO NOTHING",
                (habit_id, day, now_iso()),
            )
        else:
            conn.execute(
                "DELETE FROM habit_checkins WHERE habit_id = ? AND day = ?",
                (habit_id, day),
            )


# ---------- spend (what the AI has cost today) ----------

def record_spend(tier: str, model: str, usd: float) -> None:
    """Book one call's estimated cost. Called after every API response."""
    with connect() as conn:
        conn.execute(
            "INSERT INTO spend (at, tier, model, usd) VALUES (?, ?, ?, ?)",
            (now_iso(), tier, model, max(0.0, float(usd))),
        )


def spend_since(cutoff_iso: str) -> float:
    """Estimated dollars spent since `cutoff_iso` — today's bill so far.

    Instants are stored as ISO-8601 UTC to the second, which sorts
    lexicographically, so the window can be applied in SQLite.
    """
    with connect() as conn:
        row = conn.execute(
            "SELECT COALESCE(SUM(usd), 0) FROM spend WHERE at >= ?", (cutoff_iso,)
        ).fetchone()
    return float(row[0])


# ---------- queue (outbound calls retried once this machine has internet
# again) ----------

def queue_add(kind: str, payload: dict) -> dict:
    ts = now_iso()
    qid = new_id()
    with connect() as conn:
        conn.execute(
            "INSERT INTO queue (id, kind, payload, attempts, created_at, updated_at) "
            "VALUES (?, ?, ?, 0, ?, ?)",
            (qid, kind, json.dumps(payload), ts, ts),
        )
    return {"id": qid, "kind": kind, "payload": payload, "attempts": 0,
            "last_error": None, "created_at": ts, "updated_at": ts}


def queue_pending() -> list[dict]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM queue ORDER BY created_at").fetchall()
    out = []
    for r in rows:
        row = dict(r)
        row["payload"] = json.loads(row["payload"])
        out.append(row)
    return out


def queue_retry(qid: str, error: str) -> None:
    """Still no route to the internet — leave the item queued, note why."""
    with connect() as conn:
        conn.execute(
            "UPDATE queue SET attempts = attempts + 1, updated_at = ?, last_error = ? "
            "WHERE id = ?",
            (now_iso(), error, qid),
        )


def queue_remove(qid: str) -> None:
    with connect() as conn:
        conn.execute("DELETE FROM queue WHERE id = ?", (qid,))


# Settings the plan is made of: changing one of these means the plan was made
# against a day that no longer exists. Changing the theme does not.
PLANNING_SETTINGS = {"day_start", "day_end", "day_capacity", "adaptive_capacity",
                     "working_days",
                     "buffer", "adaptive_buffer", "auto_deadlines", "spread_tasks",
                     "timezone", "matrix_threshold", "missed_grace_hours",
                     # Turning repeating tasks on or off adds or removes their
                     # forecast from the day book.
                     "modules"}


def update_settings(changes: dict) -> dict:
    if PLANNING_SETTINGS & set(changes):
        bump_plan_rev()
    view = _view.get()
    if view is not None:
        view.update({k: changes[k] for k in VIEW_KEYS if k in changes})
    current = get_settings()
    with connect() as conn:
        for key, value in changes.items():
            if key not in DEFAULT_SETTINGS:
                continue
            if isinstance(DEFAULT_SETTINGS[key], dict) and isinstance(value, dict):
                merged = {**current[key], **value}
                value = {k: v for k, v in merged.items() if k in DEFAULT_SETTINGS[key] or key == "models"}
            conn.execute(
                "INSERT INTO settings (k, v) VALUES (?, ?) "
                "ON CONFLICT(k) DO UPDATE SET v = excluded.v",
                (key, json.dumps(value)),
            )
    return get_settings()
