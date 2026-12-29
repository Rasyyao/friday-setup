"""Projects, kanban cards and the inbox."""
import os, re

from . import osdep
from .util import (COLUMNS, CrewError, c, clip, column, connect, die, event, now, pad, parse, run, width, ago)

KIND_COLOR = {"idea": "35", "review-request": "33", "pr": "36", "ci-failed": "31", "issue": "34", "mention": "33"}


# ---- projects

def git_root(folder):
    folder = os.path.realpath(os.path.expanduser(folder))
    if not os.path.isdir(folder):
        raise CrewError(f"no such folder: {folder}")
    r = run(["git", "-C", folder, "rev-parse", "--show-toplevel"])
    return osdep.native_path(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip() else folder


def detect_repo(folder):
    r = run(["git", "-C", folder, "remote", "get-url", "origin"])
    m = re.search(r"github\.com[:/]+([^/\s]+/[^/\s]+?)(?:\.git)?/?$", r.stdout.strip())
    return m.group(1) if m else None


def ensure_project(con, folder, repo=None, name=None, import_issues=None):
    root = git_root(folder)
    row = con.execute("SELECT * FROM projects WHERE folder=?", (root,)).fetchone()
    if row:
        if repo and row["repo"] != repo:
            con.execute("UPDATE projects SET repo=? WHERE id=?", (repo, row["id"]))
        if import_issues is not None:
            con.execute("UPDATE projects SET import_issues=? WHERE id=?", (int(import_issues), row["id"]))
        con.commit()
        return con.execute("SELECT * FROM projects WHERE id=?", (row["id"],)).fetchone()
    base = name or re.sub(r"[^A-Za-z0-9._-]+", "-", os.path.basename(root)) or "project"
    candidate, n = base, 2
    while con.execute("SELECT 1 FROM projects WHERE name=?", (candidate,)).fetchone():
        candidate, n = f"{base}-{n}", n + 1
    con.execute("INSERT INTO projects(name,folder,repo,import_issues,created) VALUES(?,?,?,?,?)",
                (candidate, root, repo or detect_repo(root), int(bool(import_issues)), now()))
    con.commit()
    return con.execute("SELECT * FROM projects WHERE folder=?", (root,)).fetchone()


def find_project(con, ref, create=True):
    """A project by id, name, repo, repo name or folder. None means the current folder's repository."""
    if ref is None:
        return ensure_project(con, os.getcwd()) if create else None
    ref = str(ref)
    if ref.isdigit():
        row = con.execute("SELECT * FROM projects WHERE id=?", (int(ref),)).fetchone()
        if row:
            return row
    row = con.execute("SELECT * FROM projects WHERE name=? OR lower(repo)=lower(?) OR lower(repo) LIKE lower(?)",
                      (ref, ref, f"%/{ref}")).fetchone()
    if row:
        return row
    path = os.path.expanduser(ref)
    if os.path.isdir(path):
        return ensure_project(con, path) if create else con.execute(
            "SELECT * FROM projects WHERE folder=?", (git_root(path),)).fetchone()
    raise CrewError(f"no project {ref!r} (see crew project ls, or crew project add <folder>)")


def project_by_repo(con, repo):
    return con.execute("SELECT * FROM projects WHERE lower(repo)=lower(?)", (repo,)).fetchone()


# ---- cards

def get_card(con, cid):
    row = con.execute("SELECT cards.*, projects.name AS project, projects.folder AS folder, projects.repo AS repo "
                      "FROM cards JOIN projects ON projects.id=cards.project_id WHERE cards.id=?",
                      (int(str(cid).lstrip("#")),)).fetchone()
    if not row:
        raise CrewError(f"no card #{cid}")
    return row


def add_card(con, project_id, title, col="backlog", body="", prio=2, issue_url=None, who="person"):
    t = now()
    cur = con.execute("INSERT INTO cards(project_id,title,body,col,prio,issue_url,created,updated) VALUES(?,?,?,?,?,?,?,?)",
                      (project_id, title.strip(), body or "", col, prio, issue_url, t, t))
    event(con, who, f"added #{cur.lastrowid} to {col}: {title}", cur.lastrowid, project_id)
    con.commit()
    return cur.lastrowid


def move_card(con, cid, col, who="person", why=""):
    card = get_card(con, cid)
    if card["col"] == col:
        return card
    con.execute("UPDATE cards SET col=?, updated=?, done_at=? WHERE id=?",
                (col, now(), now() if col == "done" else None, card["id"]))
    event(con, who, f"moved #{card['id']} {card['col']} -> {col}" + (f" ({why})" if why else ""), card["id"], card["project_id"])
    con.commit()
    updated = get_card(con, card["id"])
    if who != "jira":
        try:
            from .integrations import jira_transition_card, slack_notify_safe
            jira_transition_card(updated, col)
            if col in ("doing", "review", "done"):
                jkey = updated["jira_key"] if "jira_key" in updated.keys() else ""
                ref = f"[{jkey}] " if jkey else f"#{updated['id']} "
                slack_notify_safe(f"*{updated['project']}*: {ref}{updated['title']} moved `{card['col']}` -> `{col}` (by {who})", updated["project_id"])
        except Exception:
            pass
    return updated


def card_text(card):
    lines = [f"#{card['id']} [{card['col']}] {card['title']}",
             f"project: {card['project']} ({card['folder']})"]
    for k in ("worker", "branch", "issue_url", "pr_url"):
        if card[k]:
            lines.append(f"{k.replace('_url', '')}: {card[k]}")
    lines.append(f"priority: {card['prio']}  created {card['created']}  updated {card['updated']}")
    if card["body"]:
        lines += ["", card["body"]]
    return "\n".join(lines)


# ---- rendering

def board_lines(con, project, total_width=None, done_limit=6, max_rows=None):
    w = total_width or width()
    colw = max(14, (w - (len(COLUMNS) - 1)) // len(COLUMNS))
    cols = {}
    for name in COLUMNS:
        q = "SELECT * FROM cards WHERE project_id=? AND col=? ORDER BY prio, " + (
            "done_at DESC" if name == "done" else "updated DESC")
        cols[name] = con.execute(q, (project["id"], name)).fetchall()
    head = []
    for name in COLUMNS:
        label = f"{name.upper()} ({len(cols[name])})"
        head.append(pad(c(clip(label, colw), "1;" + {"doing": "33", "review": "36", "done": "32"}.get(name, "37")), colw))
    lines = [" ".join(head), " ".join("─" * colw for _ in COLUMNS)]
    shown = {k: (v[:done_limit] if k == "done" else v) for k, v in cols.items()}
    depth = max([len(v) for v in shown.values()] + [1])
    if max_rows:
        depth = min(depth, max_rows)
    for i in range(depth):
        cells = []
        for name in COLUMNS:
            items = shown[name]
            if i < len(items):
                card = items[i]
                mark = "!" if card["prio"] == 1 else ""
                who = f" @{card['worker']}" if card["worker"] and name in ("doing", "review") else ""
                text = clip(f"#{card['id']}{mark} {card['title']}{who}", colw)
                cells.append(pad(c(text, "2") if name == "done" else text, colw))
            else:
                cells.append(" " * colw)
        lines.append(" ".join(cells).rstrip())
    hidden = sum(max(0, len(cols[k]) - len(shown[k])) for k in COLUMNS) + sum(
        max(0, len(shown[k]) - depth) for k in COLUMNS)
    if hidden:
        lines.append(c(f"  … {hidden} more (crew board {project['name']})", "2"))
    return lines


def inbox_rows(con, include_all=False, limit=None):
    q = "SELECT * FROM inbox " + ("" if include_all else "WHERE state='open' ") + "ORDER BY updated DESC, id DESC"
    if limit:
        q += f" LIMIT {int(limit)}"
    return con.execute(q).fetchall()


def inbox_lines(rows, w=None):
    w = w or width()
    out = []
    for r in rows:
        where = r["repo"] or ""
        tag = c(f"{r['kind']:<14}", KIND_COLOR.get(r["kind"], "37"))
        state = "" if r["state"] == "open" else c(f" [{r['state']}]", "2")
        meta = c(f"{ago(r['updated'])}", "2")
        num = "#%-4s" % r["id"]
        line = f"{c(num, '1')} {tag} {clip(where, 22):<22} "
        room = w - 50 - len(ago(r["updated"]))
        out.append(f"{line}{clip(r['title'], room)}{state}  {meta}")
    return out


# ---- CLI

def who_label(who):
    return who or "person"


def cli_project(args, who):
    con = connect()
    sub = args[0] if args else "ls"
    if sub == "add":
        o, pos = parse(args[1:], values=("--repo", "--name"), flags=("--issues", "--no-issues"))
        if not pos:
            die("usage: crew project add <folder> [--repo owner/name] [--name N] [--issues]", 2)
        imp = True if o.get("issues") else (False if o.get("no-issues") else None)
        p = ensure_project(con, pos[0], o.get("repo"), o.get("name"), imp)
        print(f"{p['name']}: {p['folder']}  repo: {p['repo'] or '(none: add --repo owner/name)'}"
              f"  issues→cards: {'yes' if p['import_issues'] else 'no'}")
    elif sub == "ls":
        rows = con.execute("SELECT p.*, (SELECT count(*) FROM cards WHERE project_id=p.id AND col!='done') AS open_cards "
                           "FROM projects p ORDER BY name").fetchall()
        if not rows:
            return print("no projects yet: crew project add <folder>")
        for p in rows:
            print(f"{p['id']:>3}  {p['name']:<24} {p['open_cards']:>3} open  {p['repo'] or '-':<32} {p['folder']}")
    elif sub == "rm":
        if len(args) < 2:
            die("usage: crew project rm <name>", 2)
        p = find_project(con, args[1], create=False)
        n = con.execute("SELECT count(*) FROM cards WHERE project_id=?", (p["id"],)).fetchone()[0]
        if n and "--force" not in args:
            die(f"{p['name']} has {n} cards; add --force to delete them too")
        con.execute("DELETE FROM cards WHERE project_id=?", (p["id"],))
        con.execute("DELETE FROM projects WHERE id=?", (p["id"],))
        con.commit()
        print(f"removed {p['name']}")
    else:
        die("usage: crew project add|ls|rm", 2)


def cli_board(args, who):
    con = connect()
    o, pos = parse(args, flags=("--all",))
    from .util import BASE
    if o.get("all") or (not pos and os.path.realpath(os.getcwd()) == os.path.realpath(BASE)):
        projects = con.execute("SELECT * FROM projects ORDER BY name").fetchall()
        if not projects:
            return print("no projects yet: crew project add <folder>")
    else:
        projects = [find_project(con, pos[0] if pos else None)]
    for p in projects:
        print(c(f"▌ {p['name']}", "1;32") + c(f"  {p['repo'] or p['folder']}", "2"))
        print("\n".join(board_lines(con, p)))
        print()


def cli_card(args, who):
    con = connect()
    if not args:
        die("usage: crew card add|move|show|edit|link|assign|rm", 2)
    sub, rest = args[0], args[1:]
    if sub == "add":
        o, pos = parse(rest, values=("--project", "--col", "--body", "--prio", "--issue"))
        if not pos:
            die('usage: crew card add "title" [--project P] [--col todo] [--body ...] [--prio 1-3]', 2)
        p = find_project(con, o.get("project"))
        cid = add_card(con, p["id"], " ".join(pos), column(o.get("col", "backlog")), o.get("body", ""),
                       int(o.get("prio", 2)), o.get("issue"), who_label(who))
        print(f"#{cid} added to {p['name']} / {o.get('col', 'backlog')}")
    elif sub == "move":
        if len(rest) < 2:
            die("usage: crew card move <id> <column>", 2)
        card = move_card(con, rest[0], column(rest[1]), who_label(who))
        print(f"#{card['id']} is in {card['col']}")
    elif sub == "show":
        if not rest:
            die("usage: crew card show <id>", 2)
        print(card_text(get_card(con, rest[0])))
        ev = con.execute("SELECT * FROM events WHERE card_id=? ORDER BY id DESC LIMIT 8", (int(rest[0].lstrip("#")),)).fetchall()
        if ev:
            print("\nhistory:")
            for e in reversed(ev):
                print(f"  {e['ts']}  {e['who']}: {e['what']}")
    elif sub == "edit":
        o, pos = parse(rest, values=("--title", "--body", "--prio", "--branch", "--project"))
        if not pos:
            die("usage: crew card edit <id> [--title T] [--body B] [--prio N] [--branch B] [--project P]", 2)
        card = get_card(con, pos[0])
        sets = {k: o[k] for k in ("title", "body", "branch") if k in o}
        if "prio" in o:
            sets["prio"] = int(o["prio"])
        if "project" in o:
            sets["project_id"] = find_project(con, o["project"])["id"]
        if not sets:
            die("nothing to change", 2)
        con.execute(f"UPDATE cards SET {', '.join(f'{k}=?' for k in sets)}, updated=? WHERE id=?",
                    (*sets.values(), now(), card["id"]))
        event(con, who_label(who), f"edited #{card['id']}: {', '.join(sets)}", card["id"], card["project_id"])
        con.commit()
        print(f"#{card['id']} updated")
    elif sub == "link":
        if len(rest) < 2:
            die("usage: crew card link <id> <github PR or issue url>", 2)
        card, url = get_card(con, rest[0]), rest[1].rstrip("/")
        field = "pr_url" if "/pull/" in url else "issue_url" if "/issues/" in url else None
        if not field:
            die("that is not a GitHub pull request or issue URL")
        con.execute(f"UPDATE cards SET {field}=?, updated=? WHERE id=?", (url, now(), card["id"]))
        con.commit()
        print(f"#{card['id']} linked to {url}")
    elif sub == "assign":
        if len(rest) < 2:
            die("usage: crew card assign <id> <worker|->", 2)
        card = get_card(con, rest[0])
        con.execute("UPDATE cards SET worker=?, updated=? WHERE id=?", (None if rest[1] == "-" else rest[1], now(), card["id"]))
        con.commit()
        print(f"#{card['id']} assigned to {rest[1]}")
    elif sub == "rm":
        if not rest:
            die("usage: crew card rm <id>", 2)
        card = get_card(con, rest[0])
        con.execute("DELETE FROM cards WHERE id=?", (card["id"],))
        event(con, who_label(who), f"deleted #{card['id']}: {card['title']}", None, card["project_id"])
        con.commit()
        print(f"deleted #{card['id']}")
    else:
        die("usage: crew card add|move|show|edit|link|assign|rm", 2)


def cli_idea(args, who):
    o, pos = parse(args, values=("--project",))
    if not pos:
        die('usage: crew idea "..." [--project P]', 2)
    con = connect()
    p = find_project(con, o["project"]) if o.get("project") else None
    text = " ".join(pos).strip()
    title, _, body = text.partition("\n")
    t = now()
    cur = con.execute("INSERT INTO inbox(kind,title,body,project_id,repo,state,created,updated) VALUES('idea',?,?,?,?,'open',?,?)",
                      (title, body, p["id"] if p else None, p["name"] if p else None, t, t))
    event(con, who_label(who), f"idea #{cur.lastrowid}: {title}", None, p["id"] if p else None)
    con.commit()
    print(f"inbox #{cur.lastrowid}")


def inbox_item(con, iid):
    row = con.execute("SELECT * FROM inbox WHERE id=?", (int(str(iid).lstrip("#")),)).fetchone()
    if not row:
        raise CrewError(f"no inbox item #{iid}")
    return row


def cli_inbox(args, who):
    con = connect()
    sub = args[0] if args and not args[0].startswith("-") else "ls"
    rest = args[1:] if args and not args[0].startswith("-") else args
    if sub == "ls":
        o, _ = parse(rest, values=("--kind", "--limit"), flags=("--all",))
        rows = inbox_rows(con, o.get("all"))
        if o.get("kind"):
            rows = [r for r in rows if r["kind"] == o["kind"]]
        if o.get("limit"):
            rows = rows[: int(o["limit"])]
        if not rows:
            return print("inbox is empty" + ("" if o.get("all") else " (crew inbox --all shows handled items)"))
        print("\n".join(inbox_lines(rows)))
    elif sub == "show":
        r = inbox_item(con, rest[0] if rest else die("usage: crew inbox show <id>", 2))
        print(f"#{r['id']} {r['kind']} [{r['state']}] {r['title']}")
        for k in ("repo", "reason", "url", "created", "updated"):
            if r[k]:
                print(f"{k}: {r[k]}")
        if r["card_id"]:
            print(f"card: #{r['card_id']}")
        if r["body"]:
            print("\n" + r["body"])
    elif sub == "triage":
        o, pos = parse(rest, values=("--project", "--col", "--title", "--prio"))
        if not pos:
            die("usage: crew inbox triage <id> [--project P] [--col backlog] [--title T] [--prio N]", 2)
        r = inbox_item(con, pos[0])
        if o.get("project"):
            p = find_project(con, o["project"])
        elif r["project_id"]:
            p = con.execute("SELECT * FROM projects WHERE id=?", (r["project_id"],)).fetchone()
        elif r["repo"]:
            from .util import CrewError as _E
            p = con.execute("SELECT * FROM projects WHERE lower(repo)=lower(?)", (r["repo"],)).fetchone()
            if not p:
                raise _E(f"{r['repo']} is not a registered project: add --project P or crew project add <folder>")
        else:
            die("which project? add --project P")
        body = "\n".join(x for x in (r["body"], f"From inbox #{r['id']}" + (f": {r['url']}" if r["url"] else "")) if x)
        issue = r["url"] if r["url"] and "/issues/" in r["url"] else None
        cid = add_card(con, p["id"], o.get("title") or r["title"], column(o.get("col", "backlog")), body,
                       int(o.get("prio", 2)), issue, who_label(who))
        if r["url"] and "/pull/" in r["url"]:
            con.execute("UPDATE cards SET pr_url=? WHERE id=?", (r["url"], cid))
        con.execute("UPDATE inbox SET state='triaged', card_id=?, updated=? WHERE id=?", (cid, now(), r["id"]))
        con.commit()
        print(f"inbox #{r['id']} -> card #{cid} in {p['name']} / {o.get('col', 'backlog')}")
    elif sub in ("done", "archive"):
        if not rest:
            die(f"usage: crew inbox {sub} <id> [<id> ...]", 2)
        for iid in rest:
            r = inbox_item(con, iid)
            con.execute("UPDATE inbox SET state=?, updated=? WHERE id=?", ("done" if sub == "done" else "archived", now(), r["id"]))
        con.commit()
        print(f"{sub}: {', '.join('#' + x.lstrip('#') for x in rest)}")
    elif sub == "reopen":
        r = inbox_item(con, rest[0] if rest else die("usage: crew inbox reopen <id>", 2))
        con.execute("UPDATE inbox SET state='open', updated=? WHERE id=?", (now(), r["id"]))
        con.commit()
        print(f"#{r['id']} reopened")
    elif sub == "open":
        r = inbox_item(con, rest[0] if rest else die("usage: crew inbox open <id>", 2))
        if not r["url"]:
            die("that item has no link")
        osdep.open_url(r["url"])
        print(r["url"])
    elif sub == "review":
        r = inbox_item(con, rest[0] if rest else die("usage: crew inbox review <id>", 2))
        if not r["url"] or "/pull/" not in r["url"]:
            die("that item is not a pull request")
        from . import review
        review.cli_review([r["url"].split("#")[0], *rest[1:]], who)
        con.execute("UPDATE inbox SET state='done', updated=? WHERE id=?", (now(), r["id"]))
        con.commit()
    else:
        die("usage: crew inbox [ls|show|triage|done|archive|reopen|open|review]", 2)


def cli_log(args, who):
    con = connect()
    n = int(args[0]) if args and args[0].isdigit() else 30
    for e in reversed(con.execute("SELECT * FROM events ORDER BY id DESC LIMIT ?", (n,)).fetchall()):
        print(f"{e['ts']}  {e['who']}: {e['what']}")
