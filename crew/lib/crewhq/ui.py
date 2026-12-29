"""crew snapshot: fast single-shot JSON payload for the Herdr crew-hq native UI mod."""
import datetime, json, os, re

from .board import inbox_rows
from .config import load_config
from .cost import maybe_scan_all, periods
from .integrations import public_status
from .limits import fallback_pct, gemini_model
from .util import COLUMNS, ago, connect, duration, kv_get, parse_ts, run

SESSION_LIMIT = 100
_HEX_SHA = re.compile(r"^[0-9a-fA-F]{40,64}$")


def _git_dir(folder):
    """Locate the .git directory (handling worktrees and subdirectories) without spawning git."""
    if not folder:
        return None
    try:
        at = os.path.realpath(os.path.expanduser(folder))
    except OSError:
        return None
    if not os.path.isdir(at):
        return None
    home = os.path.realpath(os.path.expanduser("~"))
    while at and at != "/":
        if at == home:
            return None
        dot_git = os.path.join(at, ".git")
        if os.path.isdir(dot_git):
            return dot_git
        if os.path.isfile(dot_git):
            try:
                with open(dot_git, encoding="utf-8", errors="replace") as f:
                    first = f.readline().strip()
            except OSError:
                return None
            if first.startswith("gitdir:"):
                target = first[len("gitdir:"):].strip()
                if not os.path.isabs(target):
                    target = os.path.normpath(os.path.join(at, target))
                return target if os.path.isdir(target) else None
            return None
        parent = os.path.dirname(at)
        if parent == at:
            break
        at = parent
    return None


def git_branch_info(folder):
    """Return (branch_label, is_detached) for a git folder, or ('', False) when not a git repo."""
    gdir = _git_dir(folder)
    if not gdir:
        return ("", False)
    head_path = os.path.join(gdir, "HEAD")
    try:
        with open(head_path, encoding="utf-8", errors="replace") as f:
            head = f.readline().strip()
    except OSError:
        return ("", False)
    if head == "ref: refs/heads/.invalid":
        # Reftable storage fallback.
        r = run(["git", "-C", folder, "symbolic-ref", "--short", "HEAD"], timeout=5)
        if r.returncode == 0 and r.stdout.strip():
            return (r.stdout.strip(), False)
        r2 = run(["git", "-C", folder, "rev-parse", "--short", "HEAD"], timeout=5)
        if r2.returncode == 0 and r2.stdout.strip():
            return (r2.stdout.strip(), True)
        return ("", False)
    if head.startswith("ref: refs/heads/"):
        return (head[len("ref: refs/heads/"):], False)
    if head.startswith("ref: "):
        ref = head[len("ref: "):]
        return (ref[len("refs/"):] if ref.startswith("refs/") else ref, False)
    if _HEX_SHA.match(head):
        return (head[:7], True)
    return ("", False)


def _daily(con, n=14):
    today = datetime.date.today()
    since = (today - datetime.timedelta(days=n - 1)).isoformat()
    rows = {r["day"]: r for r in con.execute(
        "SELECT day, COALESCE(sum(cost),0) c, COALESCE(sum(input+output+cache_write+cache_read),0) t "
        "FROM usage WHERE day>=? GROUP BY day", (since,))}
    out = []
    for i in range(n):
        d = today - datetime.timedelta(days=n - 1 - i)
        r = rows.get(d.isoformat())
        out.append({"day": d.isoformat(), "label": d.strftime("%d %b"), "weekday": d.strftime("%a"),
                    "cost": round(r["c"], 4) if r else 0.0, "tokens": int(r["t"]) if r else 0})
    return out


def _sessions(con, limit=SESSION_LIMIT):
    q = ("SELECT session, min(ts) t0, max(ts) t1, max(project) project, sum(input) i, sum(output) o, "
         "sum(cache_write+cache_read) k, sum(cost) c, count(*) n "
         "FROM usage GROUP BY session ORDER BY t1 DESC LIMIT ?")
    out = []
    for r in con.execute(q, (limit,)):
        t0, t1 = parse_ts(r["t0"]), parse_ts(r["t1"])
        dur = duration((t1 - t0).total_seconds() * 1000) if t0 and t1 else ""
        out.append({"id": r["session"][:8], "project": os.path.basename(r["project"] or "") or "unknown",
                    "updated": (r["t1"] or "")[:16], "duration": dur,
                    "input": int(r["i"] or 0), "output": int(r["o"] or 0), "cache": int(r["k"] or 0),
                    "cost": round(float(r["c"] or 0), 4), "messages": int(r["n"] or 0)})
    return out


def _sessions_total(con):
    row = con.execute("SELECT count(DISTINCT session) FROM usage").fetchone()
    return int(row[0] or 0) if row else 0


def _streak(cal):
    if not cal or not cal.get("weeks"):
        return 0
    today = datetime.date.today().isoformat()
    streak = 0
    for wk in reversed(cal["weeks"]):
        for d in reversed(wk["contributionDays"]):
            if d["date"] > today:
                continue
            if d["contributionCount"]:
                streak += 1
            elif d["date"] != today:
                return streak
    return streak


def snapshot(scan=True):
    con = connect()
    if scan:
        try:
            maybe_scan_all(con, every=45)
        except Exception:
            pass

    projects = []
    for p in con.execute("SELECT * FROM projects ORDER BY name"):
        open_prs = con.execute("SELECT count(*) FROM gh_items WHERE kind='pr' AND state='OPEN' AND lower(repo)=lower(?)",
                               (p["repo"] or "",)).fetchone()[0]
        git_branch, git_detached = git_branch_info(p["folder"])
        projects.append({
            "id": p["id"], "name": p["name"], "folder": p["folder"], "repo": p["repo"] or "",
            "import_issues": bool(p["import_issues"]), "open_prs": int(open_prs),
            "jira_project": p["jira_project"] or "", "slack_channel": p["slack_channel"] or "",
            "git_branch": git_branch, "git_detached": git_detached,
        })

    cards = []
    for c in con.execute("SELECT cards.*, projects.name AS project FROM cards "
                         "JOIN projects ON projects.id=cards.project_id "
                         "ORDER BY prio, updated DESC"):
        cards.append({
            "id": c["id"], "project_id": c["project_id"], "project": c["project"],
            "title": c["title"], "body": c["body"] or "", "col": c["col"], "prio": c["prio"],
            "worker": c["worker"] or "", "issue_url": c["issue_url"] or "", "pr_url": c["pr_url"] or "",
            "jira_key": c["jira_key"] or "", "jira_url": c["jira_url"] or "",
            "branch": c["branch"] or "", "updated": c["updated"] or "", "ago": ago(c["updated"]),
        })

    inbox = []
    for r in inbox_rows(con, include_all=True, limit=120):
        inbox.append({
            "id": r["id"], "kind": r["kind"], "title": r["title"], "body": (r["body"] or "")[:800],
            "url": r["url"] or "", "repo": r["repo"] or "", "project_id": r["project_id"],
            "reason": r["reason"] or "", "state": r["state"], "card_id": r["card_id"],
            "updated": r["updated"] or "", "ago": ago(r["updated"]),
        })

    reviews = []
    for r in con.execute("SELECT * FROM reviews ORDER BY id DESC LIMIT 30"):
        body = ""
        if r["file"] and os.path.isfile(r["file"]):
            try:
                body = open(r["file"], encoding="utf-8").read()[:12000]
            except OSError:
                body = ""
        reviews.append({
            "id": r["id"], "project_id": r["project_id"], "repo": r["repo"] or "", "number": r["number"],
            "url": r["url"] or "", "title": r["title"] or "", "agent": r["agent"] or "",
            "worker": r["worker"] or "", "state": r["state"], "verdict": r["verdict"] or "",
            "created": r["created"] or "", "ago": ago(r["created"]), "posted_at": r["posted_at"] or "",
            "body": body,
        })

    p = periods(con)
    month0 = datetime.date.today().replace(day=1).isoformat()
    by_model = [{"model": r["model"], "cost": round(float(r["c"] or 0), 4),
                 "input": int(r["i"] or 0), "output": int(r["o"] or 0)}
                for r in con.execute("SELECT model, sum(cost) c, sum(input) i, sum(output) o FROM usage "
                                     "WHERE day>=? GROUP BY model ORDER BY c DESC LIMIT 6", (month0,))]
    by_project = [{"project": os.path.basename(r["project"] or "") or "unknown", "cost": round(float(r["c"] or 0), 4)}
                  for r in con.execute("SELECT project, sum(cost) c FROM usage WHERE day>=? "
                                       "GROUP BY project ORDER BY c DESC LIMIT 6", (month0,))]

    min_pct_raw = kv_get(con, "claude_min_pct")
    min_pct = float(min_pct_raw) if min_pct_raw is not None else None
    agy_lines = json.loads(kv_get(con, "agy_limits") or "[]")

    contrib_raw = kv_get(con, "contrib")
    cal = json.loads(contrib_raw) if contrib_raw else None
    weeks = []
    if cal and cal.get("weeks"):
        for wk in cal["weeks"][-52:]:
            weeks.append([{"date": d["date"], "count": d["contributionCount"], "level": d["contributionLevel"],
                           "wd": d["weekday"]} for d in wk["contributionDays"]])

    events = [{"ts": e["ts"], "ago": ago(e["ts"]), "who": e["who"], "what": e["what"]}
              for e in con.execute("SELECT ts, who, what FROM events ORDER BY id DESC LIMIT 20")]

    return {
        "columns": COLUMNS,
        "projects": projects,
        "cards": cards,
        "inbox": inbox,
        "reviews": reviews,
        "cost": {
            "today": round(p["today"][0], 4), "today_tokens": int(p["today"][1]),
            "yesterday": round(p["yesterday"][0], 4),
            "week": round(p["week"][0], 4), "week_proj": round(p["week_proj"], 4),
            "month": round(p["month"][0], 4), "month_proj": round(p["month_proj"], 4),
            "last7": round(p["last7"][0], 4), "last30": round(p["last30"][0], 4),
            "day_avg": round(p["day_avg"], 4),
            "daily": _daily(con, 14),
            "by_model": by_model,
            "by_project": by_project,
            "sessions": _sessions(con, SESSION_LIMIT),
            "sessions_total": _sessions_total(con),
        },
        "limits": {
            "claude_line": kv_get(con, "limits") or "",
            "claude_min_pct": min_pct,
            "claude_empty": min_pct is not None and min_pct <= fallback_pct(),
            "agy_lines": agy_lines,
            "updated_ago": ago(kv_get(con, "limits_at")),
            "gemini_model": gemini_model(),
        },
        "config": load_config(),
        "integrations": public_status(con),
        "github": {
            "login": kv_get(con, "gh_login") or "",
            "last_sync": kv_get(con, "last_sync") or "",
            "last_sync_ago": ago(kv_get(con, "last_sync")),
            "errors": json.loads(kv_get(con, "last_sync_errors") or "[]"),
            "contrib_total": cal["totalContributions"] if cal else 0,
            "contrib_ago": ago(kv_get(con, "contrib_at")),
            "streak": _streak(cal),
            "weeks": weeks,
        },
        "events": events,
    }


def cli_snapshot(args, who):
    print(json.dumps(snapshot(scan="--no-scan" not in args), ensure_ascii=False))
