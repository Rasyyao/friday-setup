"""crew sync: GitHub notifications, review requests, PRs, CI, issues and contributions into the inbox and boards."""
import datetime, json, re

from .board import add_card, move_card
from .util import CrewError, connect, event, kv_get, kv_set, now, parse, parse_ts, run

CARD_REF = re.compile(r"(?:crew#|card[-_#])(\d+)\b", re.I)
FAILED = {"FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"}
PENDING = {"PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"}
PR_FIELDS = ("number,title,url,state,isDraft,author,headRefName,body,updatedAt,createdAt,mergedAt,"
             "reviewDecision,statusCheckRollup,closingIssuesReferences")
CONTRIB_QUERY = """query { viewer { login contributionsCollection { contributionCalendar {
  totalContributions weeks { contributionDays { date contributionCount contributionLevel weekday } } } } } }"""


def gh(*args, timeout=90):
    try:
        r = run(["gh", *args], timeout=timeout)
    except FileNotFoundError:
        raise CrewError("the GitHub CLI (gh) is not installed: brew install gh")
    if r.returncode != 0:
        msg = (r.stderr or r.stdout).strip().splitlines()
        raise CrewError("gh " + " ".join(args[:2]) + ": " + (msg[-1] if msg else "failed"))
    out = r.stdout.strip()
    return json.loads(out) if out[:1] in ("[", "{") else out


def login(con):
    who = kv_get(con, "gh_login")
    if not who:
        who = gh("api", "user", "--jq", ".login")
        kv_set(con, "gh_login", who)
    return who


def api_to_html(url, repo):
    if not url:
        return f"https://github.com/{repo}"
    m = re.match(r"https://api\.github\.com/repos/([^/]+/[^/]+)/(pulls|issues|commits|releases)/([^/]+)", url)
    if not m:
        return f"https://github.com/{repo}"
    kind = {"pulls": "pull", "issues": "issues", "commits": "commit", "releases": "releases"}[m.group(2)]
    return f"https://github.com/{m.group(1)}/{kind}/{m.group(3)}"


def inbox_upsert(con, kind, title, url, repo, reason="", body="", updated=None, project_id=None):
    """Add an item, or bring a handled one back if GitHub shows newer activity. Returns True if new."""
    d = parse_ts(updated)
    updated = d.strftime("%Y-%m-%d %H:%M:%S") if d else now()
    row = con.execute("SELECT * FROM inbox WHERE url=?", (url,)).fetchone()
    if not row:
        con.execute("INSERT INTO inbox(kind,title,body,url,repo,project_id,reason,state,created,updated) "
                    "VALUES(?,?,?,?,?,?,?,'open',?,?)", (kind, title, body[:4000], url, repo, project_id, reason, now(), updated))
        return True
    newer = (parse_ts(updated) or datetime.datetime.min.replace(tzinfo=datetime.timezone.utc)) > \
        (parse_ts(row["updated"]) or datetime.datetime.min.replace(tzinfo=datetime.timezone.utc))
    if newer:
        state = "open" if row["state"] in ("done", "archived") and kind in ("review-request", "ci-failed", "mention") else row["state"]
        con.execute("UPDATE inbox SET title=?, reason=?, updated=?, state=? WHERE id=?",
                    (title, reason or row["reason"], updated, state, row["id"]))
    return False


def checks_state(rollup):
    states = set()
    for ch in rollup or []:
        states.add((ch.get("conclusion") or ch.get("state") or ch.get("status") or "").upper())
    if states & FAILED:
        return "failing"
    if states & PENDING or "" in states and rollup:
        return "pending"
    return "passing" if rollup else ""


def sync_notifications(con, stats):
    for n in gh("api", "notifications?per_page=50") or []:
        subj, repo = n.get("subject") or {}, (n.get("repository") or {}).get("full_name", "")
        reason = n.get("reason", "")
        url = api_to_html(subj.get("url"), repo)
        if not subj.get("url"):
            url = f"{url}#notification-{n.get('id')}"
        kind = {"review_requested": "review-request", "mention": "mention", "team_mention": "mention",
                "ci_activity": "ci-failed", "assign": "issue"}.get(reason) or (
            "pr" if subj.get("type") == "PullRequest" else "issue" if subj.get("type") == "Issue" else "notification")
        p = con.execute("SELECT id FROM projects WHERE lower(repo)=lower(?)", (repo,)).fetchone()
        if inbox_upsert(con, kind, subj.get("title") or "(untitled)", url, repo, reason,
                        updated=n.get("updated_at"), project_id=p["id"] if p else None):
            stats["inbox"] += 1


def sync_review_requests(con, stats):
    for pr in gh("search", "prs", "--review-requested=@me", "--state=open", "--limit", "50",
                 "--json", "url,title,repository,author,updatedAt,number,body") or []:
        repo = (pr.get("repository") or {}).get("nameWithOwner", "")
        p = con.execute("SELECT id FROM projects WHERE lower(repo)=lower(?)", (repo,)).fetchone()
        by = (pr.get("author") or {}).get("login", "")
        if inbox_upsert(con, "review-request", f"{pr['title']} (by {by})", pr["url"], repo, "review requested",
                        pr.get("body") or "", pr.get("updatedAt"), p["id"] if p else None):
            stats["inbox"] += 1


def linked_cards(con, project, pr):
    refs = set(int(x) for x in CARD_REF.findall(" ".join([pr.get("title") or "", pr.get("body") or "", pr.get("headRefName") or ""])))
    issues = [i.get("url") for i in (pr.get("closingIssuesReferences") or []) if i.get("url")]
    rows = con.execute("SELECT * FROM cards WHERE project_id=?", (project["id"],)).fetchall()
    return [r for r in rows if r["id"] in refs or r["pr_url"] == pr["url"]
            or (r["branch"] and r["branch"] == pr.get("headRefName")) or (r["issue_url"] and r["issue_url"] in issues)]


def sync_repo_prs(con, project, me, stats):
    repo = project["repo"]
    for pr in gh("pr", "list", "--repo", repo, "--state", "all", "--limit", "40", "--json", PR_FIELDS) or []:
        author = (pr.get("author") or {}).get("login", "")
        checks = checks_state(pr.get("statusCheckRollup"))
        old = con.execute("SELECT * FROM gh_items WHERE url=?", (pr["url"],)).fetchone()
        con.execute("INSERT INTO gh_items(url,kind,repo,number,title,author,state,draft,branch,checks,review,updated,merged_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET title=excluded.title, state=excluded.state, "
                    "draft=excluded.draft, checks=excluded.checks, review=excluded.review, updated=excluded.updated, "
                    "merged_at=excluded.merged_at",
                    (pr["url"], "pr", repo, pr["number"], pr["title"], author, pr["state"], int(pr.get("isDraft") or False),
                     pr.get("headRefName"), checks, pr.get("reviewDecision") or "", pr.get("updatedAt"), pr.get("mergedAt")))
        if pr["state"] == "OPEN" and author != me and not old:
            if inbox_upsert(con, "pr", f"{pr['title']} (by {author})", pr["url"], repo, "new pull request",
                            pr.get("body") or "", pr.get("updatedAt"), project["id"]):
                stats["inbox"] += 1
        if pr["state"] == "OPEN" and author == me and checks == "failing" and (not old or old["checks"] != "failing"):
            if inbox_upsert(con, "ci-failed", f"CI failing: {pr['title']}", pr["url"] + "/checks", repo, "checks failing",
                            updated=pr.get("updatedAt"), project_id=project["id"]):
                stats["inbox"] += 1
        for card in linked_cards(con, project, pr):
            if not card["pr_url"]:
                con.execute("UPDATE cards SET pr_url=?, branch=COALESCE(branch, ?) WHERE id=?",
                            (pr["url"], pr.get("headRefName"), card["id"]))
            target = None
            if pr["state"] == "MERGED" and card["col"] != "done":
                target = "done"
            elif pr["state"] == "OPEN" and card["col"] in ("backlog", "todo", "doing"):
                target = "review"
            if target:
                move_card(con, card["id"], target, "github", f"PR #{pr['number']} {pr['state'].lower()}")
                stats["moved"] += 1
            elif pr["state"] == "CLOSED" and (not old or old["state"] != "CLOSED"):
                event(con, "github", f"PR #{pr['number']} for #{card['id']} closed without merge", card["id"], project["id"])


def sync_repo_issues(con, project, me, stats):
    repo = project["repo"]
    recent = datetime.datetime.now().astimezone() - datetime.timedelta(days=14)
    for it in gh("issue", "list", "--repo", repo, "--state", "all", "--limit", "60",
                 "--json", "number,title,url,state,body,author,updatedAt,createdAt") or []:
        author = (it.get("author") or {}).get("login", "")
        old = con.execute("SELECT * FROM gh_items WHERE url=?", (it["url"],)).fetchone()
        con.execute("INSERT INTO gh_items(url,kind,repo,number,title,author,state,updated) VALUES(?,?,?,?,?,?,?,?) "
                    "ON CONFLICT(url) DO UPDATE SET title=excluded.title, state=excluded.state, updated=excluded.updated",
                    (it["url"], "issue", repo, it["number"], it["title"], author, it["state"], it.get("updatedAt")))
        card = con.execute("SELECT * FROM cards WHERE issue_url=?", (it["url"],)).fetchone()
        if project["import_issues"]:
            if it["state"] == "OPEN" and not card:
                add_card(con, project["id"], f"{it['title']} (#{it['number']})", "backlog", (it.get("body") or "")[:4000],
                         2, it["url"], "github")
                stats["cards"] += 1
        elif it["state"] == "OPEN" and author != me and not old and (parse_ts(it.get("createdAt")) or recent) >= recent:
            if inbox_upsert(con, "issue", f"{it['title']} (by {author})", it["url"], repo, "new issue",
                            it.get("body") or "", it.get("updatedAt"), project["id"]):
                stats["inbox"] += 1
        if card and it["state"] == "CLOSED" and card["col"] != "done":
            move_card(con, card["id"], "done", "github", f"issue #{it['number']} closed")
            stats["moved"] += 1


def sync_contributions(con):
    data = gh("api", "graphql", "-f", f"query={CONTRIB_QUERY}")
    cal = data["data"]["viewer"]["contributionsCollection"]["contributionCalendar"]
    kv_set(con, "contrib", json.dumps(cal))
    kv_set(con, "contrib_at", now())
    return cal["totalContributions"]


def sync(quiet=False, only=None):
    con = connect()
    stats = {"inbox": 0, "moved": 0, "cards": 0}
    errors = []
    try:
        me = login(con)
    except CrewError as e:
        raise CrewError(f"{e}\nLog in once with: gh auth login")
    steps = [("notifications", lambda: sync_notifications(con, stats)),
             ("review requests", lambda: sync_review_requests(con, stats))]
    for p in con.execute("SELECT * FROM projects WHERE repo IS NOT NULL AND repo != ''").fetchall():
        steps.append((f"{p['repo']} PRs", lambda p=p: sync_repo_prs(con, p, me, stats)))
        steps.append((f"{p['repo']} issues", lambda p=p: sync_repo_issues(con, p, me, stats)))
    steps.append(("contributions", lambda: stats.__setitem__("contrib", sync_contributions(con))))
    for name, fn in steps:
        if only and only not in name:
            continue
        try:
            fn()
            con.commit()
        except (CrewError, KeyError, TypeError, ValueError) as e:
            con.rollback()
            errors.append(f"{name}: {e}")
    kv_set(con, "last_sync", now())
    kv_set(con, "last_sync_errors", json.dumps(errors))
    con.commit()
    if not quiet or errors:
        msg = f"synced as {me}: {stats['inbox']} new inbox, {stats['moved']} cards moved, {stats['cards']} cards from issues"
        if "contrib" in stats:
            msg += f", {stats['contrib']} contributions this year"
        print(msg)
        for e in errors:
            print(f"  ! {e}")
    return stats, errors


def cli_sync(args, who):
    o, _ = parse(args, values=("--only",), flags=("--quiet", "-q"))
    _, errors = sync(quiet=o.get("quiet") or o.get("q"), only=o.get("only"))
    return 1 if errors else 0
