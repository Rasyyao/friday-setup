"""crew git: per-project git status, staging, commit, branch switch/create, merge and push."""
import json, os

from .board import find_project
from .util import CrewError, connect, die, event, parse, run


def _git(folder, *args, timeout=60):
    r = run(["git", "-C", folder, *args], timeout=timeout)
    if r.returncode != 0:
        msg = (r.stderr or r.stdout).strip()
        raise CrewError(f"git {args[0]}: {msg or f'exit {r.returncode}'}")
    return r.stdout


def _default_branch(folder):
    r = run(["git", "-C", folder, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    if r.returncode == 0 and r.stdout.strip():
        return r.stdout.strip().split("/", 1)[-1]
    for cand in ("main", "master"):
        if run(["git", "-C", folder, "show-ref", "--verify", "--quiet", f"refs/heads/{cand}"]).returncode == 0:
            return cand
    return "main"


def status_data(project):
    folder = project["folder"]
    if not os.path.isdir(os.path.join(folder, ".git")) and run(["git", "-C", folder, "rev-parse", "--git-dir"]).returncode != 0:
        return {"is_git": False, "folder": folder, "branch": "", "default_branch": "", "ahead": 0, "behind": 0,
                "merging": False, "branches": [], "changes": [], "commits": []}

    branch_r = run(["git", "-C", folder, "rev-parse", "--abbrev-ref", "HEAD"])
    branch = branch_r.stdout.strip() if branch_r.returncode == 0 else "HEAD"
    default_br = _default_branch(folder)

    ahead, behind = 0, 0
    up_r = run(["git", "-C", folder, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
    upstream = up_r.stdout.strip() if up_r.returncode == 0 else ""
    if upstream:
        ab = run(["git", "-C", folder, "rev-list", "--left-right", "--count", f"{upstream}...HEAD"])
        if ab.returncode == 0 and len(ab.stdout.split()) == 2:
            behind, ahead = int(ab.stdout.split()[0]), int(ab.stdout.split()[1])

    git_dir_r = run(["git", "-C", folder, "rev-parse", "--git-dir"])
    git_dir = git_dir_r.stdout.strip() if git_dir_r.returncode == 0 else ".git"
    if not os.path.isabs(git_dir):
        git_dir = os.path.join(folder, git_dir)
    merging = os.path.exists(os.path.join(git_dir, "MERGE_HEAD"))

    br_out = run(["git", "-C", folder, "for-each-ref", "--sort=-committerdate",
                  "--format=%(refname:short)\t%(HEAD)\t%(committerdate:relative)", "refs/heads"]).stdout
    branches = []
    for line in br_out.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        name = parts[0]
        branches.append({"name": name, "current": (parts[1] == "*") if len(parts) > 1 else (name == branch),
                         "ago": parts[2] if len(parts) > 2 else "", "is_default": name == default_br})

    porcelain = run(["git", "-C", folder, "status", "--porcelain=v1", "-uall"]).stdout
    changes = []
    for line in porcelain.splitlines():
        if len(line) < 4:
            continue
        x, y, path = line[0], line[1], line[3:]
        if " -> " in path:
            path = path.split(" -> ", 1)[1]
        staged = x not in (" ", "?")
        unstaged = y != " "
        code = (x if x != " " else y)
        changes.append({"xy": x + y, "code": code, "staged": staged, "unstaged": unstaged, "path": path})

    log_out = run(["git", "-C", folder, "log", "-n", "8", "--pretty=format:%h\t%s\t%cr\t%an"]).stdout
    commits = []
    for line in log_out.splitlines():
        parts = line.split("\t")
        if len(parts) >= 3:
            commits.append({"hash": parts[0], "subject": parts[1], "ago": parts[2], "author": parts[3] if len(parts) > 3 else ""})

    return {
        "is_git": True, "folder": folder, "repo": project["repo"] or "", "branch": branch,
        "upstream": upstream, "default_branch": default_br, "ahead": ahead, "behind": behind,
        "merging": merging, "branches": branches[:20], "changes": changes[:60], "commits": commits,
    }


def cli_git(args, who):
    if len(args) < 2:
        die("usage: crew git <status|stage|unstage|commit|checkout|branch|merge|merge-abort|push> <project> [...]", 2)
    sub, proj_ref, rest = args[0], args[1], args[2:]
    con = connect()
    p = find_project(con, proj_ref, create=False)
    folder = p["folder"]

    if sub == "status":
        print(json.dumps(status_data(p), ensure_ascii=False))
        return
    if sub == "stage":
        if not rest or rest[0] == "--all":
            _git(folder, "add", "-A")
            print("staged all changes")
        else:
            _git(folder, "add", "--", *rest)
            print(f"staged {len(rest)} file(s)")
        return
    if sub == "unstage":
        if not rest or rest[0] == "--all":
            run(["git", "-C", folder, "reset", "HEAD"])
            print("unstaged all changes")
        else:
            _git(folder, "reset", "HEAD", "--", *rest)
            print(f"unstaged {len(rest)} file(s)")
        return
    if sub == "commit":
        o, pos = parse(rest, values=("-m", "--message"), flags=("--all", "-a"))
        msg = (o.get("m") or o.get("message") or " ".join(pos)).strip()
        if not msg:
            die("commit message required: crew git commit <project> -m \"message\"", 2)
        st = status_data(p)
        if o.get("all") or o.get("a") or not any(ch["staged"] for ch in st["changes"]):
            _git(folder, "add", "-A")
        out = _git(folder, "commit", "-m", msg)
        first = out.strip().splitlines()[0] if out.strip() else "committed"
        event(con, who or "person", f"git commit on {p['name']}: {msg[:120]}", None, p["id"])
        con.commit()
        print(first)
        return
    if sub == "checkout":
        if not rest:
            die("usage: crew git checkout <project> <branch>", 2)
        _git(folder, "checkout", rest[0])
        event(con, who or "person", f"switched {p['name']} to {rest[0]}", None, p["id"])
        con.commit()
        print(f"switched to {rest[0]}")
        return
    if sub == "branch":
        if not rest:
            die("usage: crew git branch <project> <new-branch>", 2)
        _git(folder, "checkout", "-b", rest[0])
        event(con, who or "person", f"created branch {rest[0]} on {p['name']}", None, p["id"])
        con.commit()
        print(f"created and switched to {rest[0]}")
        return
    if sub == "merge":
        if not rest:
            die("usage: crew git merge <project> <source-branch>", 2)
        r = run(["git", "-C", folder, "merge", "--no-edit", rest[0]], timeout=90)
        if r.returncode != 0:
            raise CrewError((r.stderr or r.stdout).strip() or f"merge {rest[0]} failed")
        first = (r.stdout or "merged").strip().splitlines()[0]
        event(con, who or "person", f"merged {rest[0]} in {p['name']}", None, p["id"])
        con.commit()
        print(first)
        return
    if sub == "merge-abort":
        _git(folder, "merge", "--abort")
        print("aborted merge")
        return
    if sub == "push":
        br = _git(folder, "rev-parse", "--abbrev-ref", "HEAD").strip()
        _git(folder, "push", "-u", "origin", br, timeout=120)
        event(con, who or "person", f"pushed {br} on {p['name']}", None, p["id"])
        con.commit()
        print(f"pushed {br} to origin")
        return
    die(f"unknown git subcommand: {sub}", 2)
