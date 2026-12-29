"""crew review: a reviewer worker per pull request, in a detached worktree; posting only on request."""
import os, re, shutil, subprocess, sys

from . import osdep
from .board import find_project, project_by_repo
from .github import gh
from .util import BASE, CrewError, c, connect, die, event, now, parse, run, clip

REVIEWS = os.path.join(BASE, "reviews")
WORKTREES = os.path.join(BASE, "worktrees")

TASK = """Review pull request {url} ("{title}" by {author}, {base} <- {head}, +{additions} -{deletions} in {files} files).

You are in a detached git worktree of the PR head: {worktree}
The project's real folder is {folder}; never edit it.

Steps:
1. `crew whoami`, `crew context`, then read the project's AGENTS.md / CLAUDE.md for its rules.
2. Read the change: `git diff {base_sha}...HEAD` (and `gh pr view {number} --repo {repo} --comments` for the discussion).
3. If the project has tests, lint or a type check, run them here and note the result. Installing dependencies is fine inside this worktree only.
4. Look for: bugs and edge cases, security issues (injection, auth, secrets, unsafe input), breaking changes, missing tests, performance traps, and anything that breaks the project's own rules. Skip style nits a formatter would fix.
5. Write REVIEW.md in this worktree's root, in this shape:

   Verdict: approve | comment | request-changes
   Summary: two or three sentences.
   ## Must fix
   - file:line - problem - suggested fix
   ## Should fix
   - ...
   ## Checks run
   - command - result
   ## Notes
   - optional

6. Run `crew review submit {review_id} REVIEW.md`. Then `crew report "review of #{number} submitted: <verdict>"`.

Do not edit project code, commit, push, or post anything to GitHub. The owner decides what gets posted."""


def parse_pr_ref(ref):
    m = re.match(r"https://github\.com/([^/]+/[^/]+)/pull/(\d+)", ref)
    if m:
        return m.group(1), int(m.group(2))
    m = re.match(r"^([\w.-]+/[\w.-]+)#(\d+)$", ref)
    if m:
        return m.group(1), int(m.group(2))
    if ref.lstrip("#").isdigit():
        return None, int(ref.lstrip("#"))
    raise CrewError(f"not a pull request: {ref} (use a URL, owner/repo#N or #N with --project)")


def git(folder, *args, timeout=180):
    r = run(["git", "-C", folder, *args], timeout=timeout)
    if r.returncode != 0:
        raise CrewError(f"git {args[0]}: {(r.stderr or r.stdout).strip()}")
    return r.stdout.strip()


def make_worktree(folder, path, number):
    if os.path.exists(path):
        run(["git", "-C", folder, "worktree", "remove", "--force", path])
        shutil.rmtree(path, ignore_errors=True)
    git(folder, "worktree", "prune")
    git(folder, "fetch", "--quiet", "origin", f"pull/{number}/head")
    sha = git(folder, "rev-parse", "FETCH_HEAD")
    os.makedirs(WORKTREES, exist_ok=True)
    git(folder, "worktree", "add", "--detach", path, sha)
    return sha


def crew_cmd():
    if osdep.WINDOWS:
        return osdep.script_cmd("crew")
    path = os.path.realpath(sys.argv[0]) if sys.argv and sys.argv[0] else ""
    return [path if path and os.path.basename(path) == "crew" else shutil.which("crew") or "crew"]


def start(ref, project_ref=None, cross=False, agent="claude", model=None, who="person", allow_fallback=True):
    from . import limits
    con = connect()
    repo, number = parse_pr_ref(ref)
    project = project_by_repo(con, repo) if repo else None
    if not project:
        project = find_project(con, project_ref) if project_ref or not repo else None
    if not project:
        raise CrewError(f"{repo} is not a registered project. Clone it, then: crew project add <folder> --repo {repo}")
    repo = repo or project["repo"]
    if not repo:
        raise CrewError(f"{project['name']} has no GitHub repo: crew project add {project['folder']} --repo owner/name")
    pr = gh("pr", "view", str(number), "--repo", repo, "--json",
            "number,title,url,author,headRefName,baseRefName,additions,deletions,changedFiles,state")
    short = re.sub(r"[^a-z0-9-]+", "-", repo.split("/")[1].lower())[:14].strip("-") or "pr"
    worktree = os.path.join(WORKTREES, f"{short}-pr{number}")
    head_sha = make_worktree(project["folder"], worktree, number)
    try:
        git(project["folder"], "fetch", "--quiet", "origin", pr["baseRefName"])
        base_sha = git(project["folder"], "merge-base", "FETCH_HEAD", head_sha)
    except CrewError:
        base_sha = f"origin/{pr['baseRefName']}"
    empty = allow_fallback and limits.claude_empty()
    if agent == "auto" or (agent == "claude" and empty):
        if empty and agent != "agy":
            print("crew: claude usage is empty -> reviewing with agy (Gemini)", file=sys.stderr)
        agent = "agy" if empty else "claude"
    agents = [agent]
    if cross:
        other = {"claude": "agy", "agy": "claude"}[agent]
        if other == "claude" and empty:
            print("crew: skipping --cross claude reviewer because claude usage is empty", file=sys.stderr)
        else:
            agents.append(other)
    started = []
    for a in agents:
        cur = con.execute("INSERT INTO reviews(project_id,repo,number,url,title,agent,worktree,state,created) "
                          "VALUES(?,?,?,?,?,?,?,'running',?)",
                          (project["id"], repo, number, pr["url"], pr["title"], a, worktree, now()))
        rid = cur.lastrowid
        name = f"rv{rid}-{short}-{number}"[:32].strip("-")
        con.execute("UPDATE reviews SET worker=? WHERE id=?", (name, rid))
        con.commit()
        task = TASK.format(url=pr["url"], title=pr["title"], author=(pr.get("author") or {}).get("login", "?"),
                           base=pr["baseRefName"], head=pr["headRefName"], additions=pr["additions"],
                           deletions=pr["deletions"], files=pr["changedFiles"], worktree=worktree,
                           folder=project["folder"], base_sha=base_sha or f"origin/{pr['baseRefName']}",
                           number=number, repo=repo, review_id=rid)
        if a != agents[0]:
            task = task.replace("REVIEW.md", f"REVIEW-{a}.md") + "\n\nAnother reviewer works in the same worktree; write only your own file."
        cmd = [*crew_cmd(), "spawn", a, project["folder"], name, "-", "--cwd", worktree, "--position", "reviewer",
               "--review", str(rid)] + (["--model", model] if model and a == agent else [])
        r = subprocess.run(cmd, input=task, capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            con.execute("UPDATE reviews SET state='failed' WHERE id=?", (rid,))
            con.commit()
            raise CrewError(f"could not start reviewer: {(r.stderr or r.stdout).strip()}")
        event(con, who, f"review #{rid} of {repo}#{number} started ({a})", None, project["id"])
        con.commit()
        started.append((rid, name, a))
    for rid, name, a in started:
        print(f"review {rid}: {name} ({a}) on {pr['url']}")
    print(f"worktree: {worktree}")


def get(con, rid):
    r = con.execute("SELECT * FROM reviews WHERE id=?", (int(rid),)).fetchone()
    if not r:
        raise CrewError(f"no review {rid}")
    return r


def submit(rid, file, who):
    con = connect()
    rv = get(con, rid)
    path = file if os.path.isabs(file) else os.path.join(os.getcwd(), file)
    if not os.path.isfile(path):
        raise CrewError(f"no such file: {path}")
    text = open(path, encoding="utf-8").read()
    m = re.search(r"verdict:\s*\**\s*(approve|comment|request[- ]changes)", text, re.I)
    verdict = m.group(1).lower().replace(" ", "-") if m else "comment"
    os.makedirs(REVIEWS, exist_ok=True)
    dest = os.path.join(REVIEWS, f"{rv['repo'].replace('/', '__')}-pr{rv['number']}-{rv['id']}.md")
    with open(dest, "w", encoding="utf-8") as f:
        f.write(text)
    con.execute("UPDATE reviews SET state='ready', verdict=?, file=? WHERE id=?", (verdict, dest, rv["id"]))
    event(con, who, f"review #{rv['id']} of {rv['repo']}#{rv['number']}: {verdict}", None, rv["project_id"])
    con.commit()
    print(f"review {rv['id']} saved ({verdict}): {dest}")


def post(rid, mode, who):
    con = connect()
    rv = get(con, rid)
    if not rv["file"] or not os.path.isfile(rv["file"]):
        raise CrewError(f"review {rid} has no submitted file yet")
    flag = {"comment": "--comment", "approve": "--approve", "request-changes": "--request-changes"}[mode]
    body = open(rv["file"], encoding="utf-8").read()
    body += f"\n\n<sub>Reviewed by {rv['agent']} via crew.</sub>\n"
    r = run(["gh", "pr", "review", str(rv["number"]), "--repo", rv["repo"], flag, "--body-file", "-"], timeout=60, stdin_text=body)
    if r.returncode != 0:
        raise CrewError(f"gh pr review: {(r.stderr or r.stdout).strip()}")
    con.execute("UPDATE reviews SET state='posted', posted_at=? WHERE id=?", (now(), rv["id"]))
    event(con, who, f"posted review #{rv['id']} on {rv['repo']}#{rv['number']} as {mode}", None, rv["project_id"])
    con.commit()
    print(f"posted on {rv['url']} as {mode}")


def clean(rid, who):
    con = connect()
    rv = get(con, rid)
    others = con.execute("SELECT count(*) FROM reviews WHERE worktree=? AND id!=? AND state='running'",
                         (rv["worktree"], rv["id"])).fetchone()[0]
    subprocess.run([*crew_cmd(), "stop", rv["worker"]], capture_output=True, text=True, timeout=60)
    if rv["worktree"] and os.path.exists(rv["worktree"]) and not others:
        p = con.execute("SELECT folder FROM projects WHERE id=?", (rv["project_id"],)).fetchone()
        if p:
            run(["git", "-C", p["folder"], "worktree", "remove", "--force", rv["worktree"]])
        shutil.rmtree(rv["worktree"], ignore_errors=True)
    if rv["state"] == "running":
        con.execute("UPDATE reviews SET state='cancelled' WHERE id=?", (rv["id"],))
    con.commit()
    print(f"cleaned review {rid}")


def cli_review(args, who):
    sub = args[0] if args else "ls"
    rest = args[1:]
    con = connect()
    if sub == "ls":
        rows = con.execute("SELECT * FROM reviews ORDER BY id DESC LIMIT 30").fetchall()
        if not rows:
            return print("no reviews yet: crew review <PR url>")
        color = {"running": "33", "ready": "36", "posted": "32", "failed": "31", "cancelled": "2"}
        for r in rows:
            state = "%-9s" % r["state"]
            print(f"{r['id']:>3}  {c(state, color.get(r['state'], '37'))} {r['verdict'] or '-':<15} "
                  f"{r['agent']:<6} {r['repo']}#{r['number']}  {clip(r['title'], 50)}")
    elif sub == "show":
        rv = get(con, rest[0] if rest else die("usage: crew review show <id>", 2))
        print(f"review {rv['id']} [{rv['state']}] {rv['repo']}#{rv['number']} {rv['title']}\n{rv['url']}\n"
              f"agent: {rv['agent']}  worker: {rv['worker']}  verdict: {rv['verdict'] or '-'}\n")
        if rv["file"] and os.path.isfile(rv["file"]):
            print(open(rv["file"], encoding="utf-8").read())
        else:
            print("(not submitted yet: crew read " + (rv["worker"] or "?") + ")")
    elif sub == "submit":
        if len(rest) < 2:
            die("usage: crew review submit <id> <file>", 2)
        submit(rest[0], rest[1], who)
    elif sub == "post":
        o, pos = parse(rest, flags=("--approve", "--request-changes", "--comment"))
        if not pos:
            die("usage: crew review post <id> [--approve|--request-changes]  (needs the owner's go-ahead)", 2)
        mode = "approve" if o.get("approve") else "request-changes" if o.get("request-changes") else "comment"
        post(pos[0], mode, who)
    elif sub == "clean":
        if not rest:
            die("usage: crew review clean <id>", 2)
        clean(rest[0], who)
    else:
        from .config import load_config
        cfg = load_config()
        o, pos = parse(args, values=("--project", "--agent", "--model"), flags=("--cross", "--no-fallback"))
        if not pos:
            die("usage: crew review <PR url | owner/repo#N | #N --project P> [--cross] [--agent claude|agy|auto]", 2)
        agent = o.get("agent") or cfg.get("default_review_agent") or "auto"
        if agent not in ("claude", "agy", "auto"):
            die("--agent is claude, agy or auto", 2)
        cross = bool(o.get("cross", False) or cfg.get("cross_review_default", False))
        start(pos[0], o.get("project"), cross, agent, o.get("model"), who, not o.get("no-fallback"))
