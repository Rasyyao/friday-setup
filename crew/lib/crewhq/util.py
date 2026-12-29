"""Shared helpers: paths, the SQLite store, option parsing, time and formatting."""
import datetime, json, os, re, shutil, sqlite3, subprocess, sys

from . import osdep

HOME = os.path.expanduser("~")
BASE = os.environ.get("CREW_HOME") or os.path.join(HOME, ".config", "crew")
DB_PATH = os.path.join(BASE, "crew.db")
HANDBOOK = os.path.join(BASE, "CREW.md")
COLUMNS = ["backlog", "todo", "doing", "review", "done"]
COL_ALIASES = {"b": "backlog", "backlog": "backlog", "t": "todo", "todo": "todo", "to-do": "todo",
               "d": "doing", "doing": "doing", "wip": "doing", "progress": "doing", "in-progress": "doing",
               "r": "review", "review": "review", "pr": "review", "x": "done", "done": "done", "closed": "done"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS projects(
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, folder TEXT UNIQUE NOT NULL, repo TEXT,
  import_issues INTEGER DEFAULT 0, created TEXT);
CREATE TABLE IF NOT EXISTS cards(
  id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL, title TEXT NOT NULL, body TEXT DEFAULT '',
  col TEXT NOT NULL DEFAULT 'backlog', prio INTEGER DEFAULT 2, worker TEXT, issue_url TEXT, pr_url TEXT,
  branch TEXT, created TEXT, updated TEXT, done_at TEXT);
CREATE TABLE IF NOT EXISTS inbox(
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT DEFAULT '', url TEXT UNIQUE,
  repo TEXT, project_id INTEGER, reason TEXT, state TEXT DEFAULT 'open', card_id INTEGER,
  created TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS gh_items(
  url TEXT PRIMARY KEY, kind TEXT, repo TEXT, number INTEGER, title TEXT, author TEXT, state TEXT,
  draft INTEGER DEFAULT 0, branch TEXT, checks TEXT, review TEXT, updated TEXT, merged_at TEXT);
CREATE TABLE IF NOT EXISTS reviews(
  id INTEGER PRIMARY KEY, project_id INTEGER, repo TEXT, number INTEGER, url TEXT, title TEXT, agent TEXT,
  worker TEXT, worktree TEXT, file TEXT, state TEXT DEFAULT 'running', verdict TEXT, created TEXT, posted_at TEXT);
CREATE TABLE IF NOT EXISTS usage(
  key TEXT PRIMARY KEY, session TEXT, project TEXT, model TEXT, ts TEXT, day TEXT,
  input INTEGER, output INTEGER, cache_write INTEGER, cache_read INTEGER, cost REAL);
CREATE INDEX IF NOT EXISTS usage_day ON usage(day);
CREATE INDEX IF NOT EXISTS usage_session ON usage(session, ts);
CREATE TABLE IF NOT EXISTS prompts(session TEXT PRIMARY KEY, ts TEXT);
CREATE TABLE IF NOT EXISTS scan(path TEXT PRIMARY KEY, offset INTEGER, size INTEGER);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts TEXT, who TEXT, what TEXT, card_id INTEGER, project_id INTEGER);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
"""


class CrewError(Exception):
    pass


def die(msg, code=1):
    print(f"crew: {msg}", file=sys.stderr)
    sys.exit(code)


def run(args, timeout=60, cwd=None, stdin_text=None):
    kw = {"input": stdin_text} if stdin_text is not None else {"stdin": subprocess.DEVNULL}
    return subprocess.run(osdep.resolve(args), capture_output=True, text=True, timeout=timeout, cwd=cwd,
                          creationflags=osdep.NO_WINDOW, **kw)


def connect():
    os.makedirs(BASE, mode=0o700, exist_ok=True)
    con = sqlite3.connect(DB_PATH, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=15000")
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    _migrate(con)
    return con


def _migrate(con):
    p_cols = {r["name"] for r in con.execute("PRAGMA table_info(projects)")}
    for col, ddl in (("jira_project", "TEXT DEFAULT ''"), ("slack_channel", "TEXT DEFAULT ''")):
        if col not in p_cols:
            con.execute(f"ALTER TABLE projects ADD COLUMN {col} {ddl}")
    c_cols = {r["name"] for r in con.execute("PRAGMA table_info(cards)")}
    for col, ddl in (("jira_key", "TEXT DEFAULT ''"), ("jira_url", "TEXT DEFAULT ''")):
        if col not in c_cols:
            con.execute(f"ALTER TABLE cards ADD COLUMN {col} {ddl}")
    con.commit()


def kv_get(con, k, default=None):
    r = con.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
    return r["v"] if r else default


def kv_set(con, k, v):
    con.execute("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))


def event(con, who, what, card_id=None, project_id=None):
    con.execute("INSERT INTO events(ts,who,what,card_id,project_id) VALUES(?,?,?,?,?)",
                (now(), who, what, card_id, project_id))


def parse(args, values=(), flags=()):
    """Split args into ({option: value}, positional). Values may come anywhere."""
    opts, pos, i = {}, [], 0
    while i < len(args):
        a = args[i]
        if a in values:
            if i + 1 >= len(args):
                die(f"{a} needs a value", 2)
            opts[a.lstrip("-")] = args[i + 1]
            i += 2
        elif a in flags:
            opts[a.lstrip("-")] = True
            i += 1
        elif a == "--":
            pos += args[i + 1:]
            break
        else:
            pos.append(a)
            i += 1
    return opts, pos


def column(name):
    c = COL_ALIASES.get((name or "").lower())
    if not c:
        die(f"unknown column {name!r}; use one of: {', '.join(COLUMNS)}", 2)
    return c


# ---- time

def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def parse_ts(s):
    """ISO timestamp (UTC 'Z' or offset or naive local) -> aware local datetime."""
    if not s:
        return None
    try:
        d = datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.astimezone()
    return d.astimezone()


def ago(s):
    d = parse_ts(s)
    if not d:
        return "never"
    sec = (datetime.datetime.now().astimezone() - d).total_seconds()
    if sec < 60:
        return "just now"
    for unit, size in (("d", 86400), ("h", 3600), ("m", 60)):
        if sec >= size:
            return f"{int(sec // size)}{unit} ago"
    return "just now"


# ---- formatting

def tok(n):
    n = n or 0
    if n >= 1_000_000:
        return f"{n / 1_000_000:.2f}M"
    if n >= 1000:
        return f"{n / 1000:.1f}k"
    return str(n)


def money(x):
    x = x or 0.0
    if x >= 100:
        return f"${x:,.0f}"
    if x >= 10:
        return f"${x:.1f}"
    return f"${x:.2f}"


def duration(ms):
    s = int((ms or 0) / 1000)
    h, m = s // 3600, (s % 3600) // 60
    if h:
        return f"{h}h{m:02d}m"
    if m:
        return f"{m}m"
    return f"{s}s"


def width():
    return shutil.get_terminal_size((120, 40)).columns


def clip(s, n):
    s = " ".join(str(s or "").split())
    if n <= 0:
        return ""
    return s if len(s) <= n else s[: max(0, n - 1)] + "…"


COLOR = bool(sys.stdout) and sys.stdout.isatty() and not os.environ.get("NO_COLOR")


if COLOR and osdep.WINDOWS:
    os.system("")  # turns on escape codes in the classic Windows console


def c(text, code):
    return f"\x1b[{code}m{text}\x1b[0m" if COLOR else str(text)


def visible_len(s):
    return len(re.sub(r"\x1b\[[0-9;]*m", "", s))


def pad(s, n):
    return s + " " * max(0, n - visible_len(s))


def dumps(x):
    return json.dumps(x, ensure_ascii=False)
