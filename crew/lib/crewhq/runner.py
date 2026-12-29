"""Run manager: find what a project can run, run it in background Herdr terminals, and drive its Docker containers.

Every run is an `hc` terminal labelled crew.run=<id>, so runs are found again after any restart and nothing is
stored here. The id is also in the environment of everything the run starts, which is how its processes are told
apart from everyone else's.
"""
import contextlib, hashlib, json, os, re, shutil, signal, subprocess, tempfile, time, uuid

from . import osdep
from .util import CrewError, run

ENV_MARK = "CREW_RUN_ID"
START_GRACE_S = 12
STOP_GRACE_S = 6
LOG_LINES = 2000
COMPOSE_DEFAULTS = ("compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml")
COMPOSE_FILE = re.compile(r"^(docker-)?compose([.-][\w.-]+)?\.ya?ml$")
SERVER_SCRIPT = re.compile(r"^(dev|start|serve|server|preview|watch|storybook)([:._-].*)?$|[:._-](dev|serve|watch)$")
LOCKFILES = (("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lock", "bun"), ("bun.lockb", "bun"),
             ("package-lock.json", "npm"), ("npm-shrinkwrap.json", "npm"))
LOCAL_URL = re.compile(r"\b(https?)://(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(/[\w\-./~%]*)?")
EXTRA_SYSTEM_PATHS = ("/opt/homebrew/bin", "/usr/local/bin", "/usr/sbin")
EXTRA_USER_PATHS = (
    ".bun/bin",
    ".local/bin",
    ".cargo/bin",
    ".volta/bin",
    ".deno/bin",
    ".yarn/bin",
    ".npm-global/bin",
    ".local/share/pnpm",
    "Library/pnpm",
    ".mise/shims",
    ".local/share/mise/shims",
    ".asdf/shims",
    ".pyenv/shims",
    ".rbenv/shims",
    ".nodenv/shims",
    ".fnm/current/bin",
    ".nvm/current/bin",
    ".composer/vendor/bin",
    ".config/composer/vendor/bin",
    "go/bin",
)


def _augmented_path(current=None, home=None):
    """Append system and present per-user tool folders after the existing PATH without duplicates."""
    base = os.environ.get("PATH", "" if osdep.WINDOWS else "/usr/bin:/bin") if current is None else current
    parts = [p for p in base.split(os.pathsep) if p]
    seen = set(parts)
    home_dir = os.path.expanduser("~") if home is None else home
    extras = [*(osdep.windows_tool_dirs() if osdep.WINDOWS else EXTRA_SYSTEM_PATHS), *(os.path.join(home_dir, rel) for rel in EXTRA_USER_PATHS)]
    for folder in extras:
        if folder not in seen and os.path.isdir(folder):
            parts.append(folder)
            seen.add(folder)
    return os.pathsep.join(parts)


# Apps started from the Dock get a short PATH without Homebrew or per-user tool folders.
os.environ["PATH"] = _augmented_path()
ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
CONTAINER_ID = re.compile(r"^[0-9a-f]{12,64}$")
SERVICE = re.compile(r"^[A-Za-z0-9][\w.-]*$")


# ---- Detection ----

def _json_file(path):
    """The file's JSON object, {} if there is none, None if it cannot be read."""
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _git_root(folder):
    while True:
        if os.path.exists(os.path.join(folder, ".git")):
            return folder
        up = os.path.dirname(folder)
        if up == folder:
            return None
        folder = up


def _package_manager(folder, top, package):
    at = folder
    while True:
        for name, manager in LOCKFILES:
            if os.path.isfile(os.path.join(at, name)):
                return manager
        if at == top or os.path.dirname(at) == at:
            break
        at = os.path.dirname(at)
    named = str(package.get("packageManager") or "").split("@")[0]
    return named if named in ("npm", "pnpm", "yarn", "bun") else "npm"


def _option(kind, name, argv, detail="", common=True, needs=None):
    needs = needs or argv[0]
    missing = "" if shutil.which(needs) else f"{os.path.basename(needs)} is not installed"
    command = osdep.command_text(argv)
    token = hashlib.sha256(json.dumps([argv, detail]).encode()).hexdigest()[:16]
    return {"id": f"{kind}:{name}", "kind": kind, "name": name, "argv": argv, "command": command, "detail": detail,
            "common": common, "missing": missing, "token": token}


def _node_options(folder, top, warnings):
    package = _json_file(os.path.join(folder, "package.json"))
    if package is None:
        warnings.append("package.json could not be read")
        return []
    scripts = package.get("scripts")
    scripts = scripts if isinstance(scripts, dict) else {}
    manager = _package_manager(folder, top, package)
    found = []
    for name, body in scripts.items():
        hook = re.match(r"^(pre|post)(.+)$", name)
        if not isinstance(body, str) or name.startswith("-") or (hook and hook[2] in scripts):
            continue
        found.append(_option("node", name, [manager, "run", name], body, bool(SERVER_SCRIPT.search(name))))
    if "start" not in scripts and os.path.isfile(os.path.join(folder, "server.js")):
        found.append(_option("node-file", "server.js", ["node", "server.js"]))
    if found and (package.get("dependencies") or package.get("devDependencies")) and not (
            os.path.isdir(os.path.join(folder, "node_modules")) or os.path.isdir(os.path.join(top, "node_modules"))):
        warnings.append(f"Packages are not installed yet ({manager} install)")
    return found


def _php_options(folder, warnings):
    composer = _json_file(os.path.join(folder, "composer.json"))
    if composer is None:
        warnings.append("composer.json could not be read")
        composer = {}
    artisan = os.path.isfile(os.path.join(folder, "artisan"))
    found = []
    scripts = composer.get("scripts")
    dev = scripts.get("dev") if isinstance(scripts, dict) else None
    if dev:
        body = " && ".join(str(x) for x in dev) if isinstance(dev, list) else str(dev)
        # Composer stops scripts after 300 seconds unless told otherwise.
        found.append(_option("composer", "dev", ["composer", "run-script", "--timeout=0", "dev"], body))
    if artisan:
        found.append(_option("artisan", "serve", ["php", "artisan", "serve"]))
    else:
        for root in ("public", "."):
            if os.path.isfile(os.path.join(folder, root, "index.php")):
                found.append(_option("php", "server", ["php", "-S", "localhost:8000", "-t", root]))
                break
    if found and composer.get("require") and not os.path.isdir(os.path.join(folder, "vendor")):
        warnings.append("Packages are not installed yet (composer install)")
    return found


def _python_options(folder, warnings):
    scripts, suffix = ("Scripts", ".exe") if osdep.WINDOWS else ("bin", "")
    venv = next((d for d in (".venv", "venv") if os.path.isfile(os.path.join(folder, d, scripts, "python" + suffix))), None)
    found = []
    manage = os.path.join(folder, "manage.py")
    if os.path.isfile(manage):
        with open(manage, encoding="utf-8", errors="replace") as f:
            if "django" in f.read(20000).lower():
                python = os.path.join(folder, venv, scripts, "python" + suffix) if venv else ("python" if osdep.WINDOWS else "python3")
                found.append(_option("django", "runserver", [python, "manage.py", "runserver"]))
    project = os.path.join(folder, "pyproject.toml")
    if os.path.isfile(project):
        try:
            import tomllib
        except ImportError:  # the Python that ships with macOS is older than 3.11
            warnings.append("pyproject.toml was skipped: it needs Python 3.11 or newer")
            return found
        try:
            with open(project, "rb") as f:
                data = tomllib.load(f)
        except (OSError, ValueError):
            warnings.append("pyproject.toml could not be read")
            return found
        poetry = (data.get("tool") or {}).get("poetry") or {}
        for table, runner in (((data.get("project") or {}).get("scripts"), "uv"), (poetry.get("scripts"), "poetry")):
            for name, target in (table or {}).items():
                if not SERVICE.match(name):
                    continue
                installed = os.path.join(folder, venv, scripts, name + suffix) if venv else ""
                if installed and os.path.isfile(installed):
                    argv = [installed]
                elif runner == "poetry" or os.path.isfile(os.path.join(folder, "uv.lock")):
                    argv = [runner, "run", name]
                else:
                    continue
                found.append(_option("python", name, argv, str(target)))
    return found


def _compose_files(folder):
    """Compose files to offer: the default one (docker applies its override itself), then each other variant."""
    names = sorted(n for n in os.listdir(folder) if COMPOSE_FILE.match(n) and os.path.isfile(os.path.join(folder, n)))
    default = next((n for n in COMPOSE_DEFAULTS if n in names), None)
    rest = [n for n in names if n not in COMPOSE_DEFAULTS and ".override." not in n]
    return ([default] if default else []) + rest


def detect(folder):
    """What can run in one folder: {folder, name, options, compose, warnings}."""
    warnings, top = [], _git_root(folder) or folder
    try:
        options = _php_options(folder, warnings) + _node_options(folder, top, warnings) + _python_options(folder, warnings)
        compose = _compose_files(folder)
    except OSError as e:
        raise CrewError(f"cannot read {folder}: {e.strerror}")
    options.sort(key=lambda o: not o["common"])
    return {"folder": folder, "name": os.path.basename(folder), "options": options, "compose": compose, "warnings": warnings}


def projects_for(folder):
    """The nearest runnable folder at or above `folder`, plus the repository root when that is runnable too."""
    folder = os.path.realpath(os.path.expanduser(folder))
    if not os.path.isdir(folder):
        return []
    home = os.path.realpath(os.path.expanduser("~"))
    top, at, found = _git_root(folder), folder, []
    while at not in (home, "/"):
        project = detect(at)
        if project["options"] or project["compose"]:
            found.append(project)
            break
        if at == top or (top is None and at != folder):
            break  # without a repository only the folder and its parent count
        if os.path.dirname(at) == at:
            break  # the top of a Windows drive
        at = os.path.dirname(at)
    if top and top != home and found and found[0]["folder"] != top:
        project = detect(top)
        if project["options"] or project["compose"]:
            found.append(project)
    return found


# ---- Processes ----

def _processes():
    """Own processes: pid -> (parent, group, start time, command with environment). Never print the last one."""
    if osdep.WINDOWS:
        r = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", osdep.WINDOWS_PROCESSES], timeout=20)
        table = osdep.parse_windows_processes(r.stdout)
        if r.returncode != 0 or not table:
            raise CrewError("could not list processes")
        return table
    r = run(["ps", "-xwwE", "-o", "pid=,ppid=,pgid=,lstart=,command="], timeout=10)
    if r.returncode != 0:
        raise CrewError("could not list processes")
    table = {}
    for line in r.stdout.splitlines():
        part = line.split(None, 8)
        if len(part) == 9 and part[0].isdigit():
            table[int(part[0])] = (int(part[1]), int(part[2]), " ".join(part[3:8]), part[8])
    return table


def tree(run_id, root, table):
    """Pids of one run. `root` is its first process while the terminal lives, else None.

    macOS hides the environment of system programs such as /bin/sh, so the marker is joined with the descendants
    and the process group of the live root. Windows shows no environment at all, so there only the live root and its
    descendants count; herdr-core ends whatever is left of a terminal with its job object.
    """
    mark = re.compile(rf"(?:^|\s){ENV_MARK}={re.escape(run_id)}(?:\s|$)")
    pids = {p for p, row in table.items() if mark.search(row[3])}
    if root in table:
        pids.add(root)
        pids |= {p for p, row in table.items() if row[1] == root}
    grew = True
    while grew:
        more = {p for p, row in table.items() if row[0] in pids and p not in pids}
        pids |= more
        grew = bool(more)
    return pids - {0, 1, os.getpid(), os.getppid()}


def _signal(pids, table, sig):
    now = _processes()
    for pid in pids:
        if pid in now and now[pid][2] == table[pid][2]:  # same start time, so not a reused pid
            with contextlib.suppress(OSError if osdep.WINDOWS else (ProcessLookupError, PermissionError)):
                os.kill(pid, sig)


def _end_tree(run_id, root):
    """Ends a run's processes, politely first. Returns how many survived."""
    known, table = set(), {}

    def look():
        now = _processes()
        fresh = tree(run_id, root, now)
        for pid in fresh - known:
            table[pid] = now[pid]
        known.update(fresh)
        return {p for p in known if p in now and now[p][2] == table[p][2] and "<defunct>" not in now[p][3]}

    # Windows has no polite signal: os.kill ends the process at once. _stop sends Ctrl+C before it gets here.
    for sig, wait in ((signal.SIGTERM, STOP_GRACE_S), (getattr(signal, "SIGKILL", signal.SIGTERM), 2)):
        alive = look()
        _signal(alive, table, sig)
        until = time.monotonic() + wait
        while alive and time.monotonic() < until:
            time.sleep(0.15)
            alive = look()
        if not alive:
            return 0
    return len(alive)


def _listening(pids):
    if not pids:
        return {}
    if osdep.WINDOWS:
        return osdep.parse_netstat(run(["netstat", "-ano"], timeout=10).stdout, pids)
    r = run(["lsof", "-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", ",".join(map(str, sorted(pids))), "-Fpn"], timeout=10)
    ports, pid = {}, None
    for line in r.stdout.splitlines():  # lsof exits 1 when nothing listens
        if line.startswith("p"):
            pid = int(line[1:])
        elif line.startswith("n") and pid is not None and line.rsplit(":", 1)[-1].isdigit():
            ports.setdefault(int(line.rsplit(":", 1)[-1]), pid)
    return ports


# ---- Runs ----

def _hc(*args, timeout=20):
    r = run(["hc", *args], timeout=timeout)
    if r.returncode != 0:
        try:
            message = json.loads(r.stderr)["error"]["message"]
        except (ValueError, KeyError, TypeError):
            message = r.stderr.strip() or f"hc {args[0]} failed"
        raise CrewError(message)
    return r.stdout


def _terminals():
    found = json.loads(_hc("ls", "--all", "--json", "--label", "crew.kind=run"))["terminals"]
    detailed = []
    for t in found:
        r = run(["hc", "get", t["address"], "--json"], timeout=20)
        if r.returncode == 0:  # it may have been removed since the listing
            detailed.append(json.loads(r.stdout))
    return detailed


def _read(address, lines=LOG_LINES):
    return json.loads(_hc("read", address, "--json", "--lines", str(lines)))["text"]


def local_urls(text, ports):
    """Localhost addresses printed in the log that are really open, then open ports nobody printed."""
    urls, seen = [], set()
    for scheme, _host, port, path in LOCAL_URL.findall(text):
        port = int(port)
        if port in ports and port not in seen:
            seen.add(port)
            urls.append(f"{scheme}://localhost:{port}{path.rstrip('.')}")
    return urls + [f"http://localhost:{p}" for p in sorted(ports) if p not in seen]


def _describe(t, table):
    labels, live = t["labels"], t["state"] == "live"
    pids = tree(labels["crew.run"], t.get("pid") if live else None, table)
    ports = _listening(pids) if live else {}
    age = time.time() - t["created_ms"] / 1000
    if live:
        state = "running" if ports or age > START_GRACE_S else "starting"
    elif labels.get("crew.run.stopped"):
        state = "stopped"
    else:
        state = "finished" if t.get("exit_code") == 0 else "failed"
    return {"id": labels["crew.run"], "terminal": t["address"], "folder": labels["crew.run.folder"],
            "option": labels["crew.run.option"], "command": labels["crew.run.command"], "state": state,
            "exit_code": t.get("exit_code"), "signal": t.get("signal"), "since": t["created_ms"],
            "ended": t.get("finished_ms"), "urls": local_urls(_read(t["address"]), ports) if ports else [],
            "ports": sorted(ports), "leftover": 0 if live else len(pids)}


def runs():
    found = _terminals()
    if not found:
        return []
    table = _processes()
    return sorted((_describe(t, table) for t in found), key=lambda r: r["since"])


def _find(run_id):
    for t in _terminals():
        if t["labels"]["crew.run"] == run_id:
            return t
    raise CrewError("that run is gone; refresh the list")


@contextlib.contextmanager
def _locked(key):
    """One start or stop at a time per command, so a double click cannot start it twice."""
    name = hashlib.sha256(key.encode()).hexdigest()[:24]
    with open(os.path.join(tempfile.gettempdir(), f"crew-run-{osdep.lock_owner()}-{name}.lock"), "w") as f:
        osdep.lock_file(f)
        yield


def _launch(folder, option, argv):
    """Starts argv unless that command already runs here. The caller holds the lock."""
    for t in _terminals():
        labels = t["labels"]
        if labels["crew.run.folder"] != folder or labels["crew.run.option"] != option:
            continue
        if t["state"] == "live":
            return {"id": labels["crew.run"], "terminal": t["address"], "already": True}
        if _end_tree(labels["crew.run"], None):
            raise CrewError("processes from the last run are still alive and could not be stopped")
        _hc("rm", t["address"])
    run_id = uuid.uuid4().hex
    labels = {"crew.kind": "run", "crew.run": run_id, "crew.run.folder": folder, "crew.run.option": option, "crew.run.command": osdep.command_text(argv)}
    flags = [x for k, v in labels.items() for x in ("--label", f"{k}={v}")]
    # env replaces itself with the program, so no shell ever reads the arguments.
    # Pass PATH explicitly because hc starts programs from its own server, which may have a short Dock PATH.
    if osdep.WINDOWS:
        # No env program there. hc reads the user's PATH from the registry itself and quotes .cmd arguments safely.
        command = osdep.resolve(argv)
    else:
        command = ["/usr/bin/env", f"{ENV_MARK}={run_id}", f"PATH={_augmented_path()}", *argv]
    started = json.loads(_hc("run", "--json", "--bg", "--no-parent", "--no-notify", "--cwd", folder, *flags, "--", *command))
    return {"id": run_id, "terminal": started["address"], "already": False}


def start(folder, option_id, token):
    folder = os.path.realpath(os.path.expanduser(folder))
    option = next((o for o in detect(folder)["options"] if o["id"] == option_id), None)
    if not option:
        raise CrewError("this command is no longer in the project; refresh the list")
    if option["token"] != token:
        raise CrewError("the command changed since it was shown; check it and press Start again")
    if option["missing"]:
        raise CrewError(option["missing"])
    with _locked(folder + "\n" + option_id):
        return _launch(folder, option_id, option["argv"])


def _ask_to_stop(address):
    """Ctrl+C, and a moment for the program to close its files."""
    with contextlib.suppress(CrewError):
        _hc("keys", address, "ctrl+c")
        until = time.monotonic() + 3
        while time.monotonic() < until and json.loads(_hc("get", address, "--json"))["state"] == "live":
            time.sleep(0.25)


def _stop(t):
    run_id = t["labels"]["crew.run"]
    live = t["state"] == "live"
    if live:
        _hc("label", t["address"], "crew.run.stopped=1")
        if osdep.WINDOWS:
            _ask_to_stop(t["address"])
    left = _end_tree(run_id, t.get("pid") if live else None)
    if live and json.loads(_hc("get", t["address"], "--json"))["state"] == "live":
        _hc("kill", t["address"])
    if left:
        raise CrewError(f"{left} process(es) of this run could not be stopped")


def stop(run_id):
    t = _find(run_id)
    with _locked(t["labels"]["crew.run.folder"] + "\n" + t["labels"]["crew.run.option"]):
        _stop(t)
    return {"id": run_id}


def restart(run_id, token):
    t = _find(run_id)
    folder, option = t["labels"]["crew.run.folder"], t["labels"]["crew.run.option"]
    if option.startswith("compose:"):
        raise CrewError("use the Docker buttons for this one")
    current = next((o for o in detect(folder)["options"] if o["id"] == option), None)
    if not current or current["token"] != token:
        raise CrewError("the command changed since it was shown; stop it, check it and start it again")
    with _locked(folder + "\n" + option):
        _stop(t)
        return _launch(folder, option, current["argv"])


def clear(run_id):
    """Forgets a run that ended, with its log."""
    t = _find(run_id)
    if t["state"] == "live":
        raise CrewError("stop it first")
    if _end_tree(run_id, None):
        raise CrewError("processes from this run are still alive and could not be stopped")
    _hc("rm", t["address"])
    return {"id": run_id}


# ---- Docker ----

def docker_problem(code, stderr):
    """A sentence for the owner, without repeating .env lines that docker quotes in its errors."""
    text = stderr.strip()
    if "Cannot connect to the Docker daemon" in text or "daemon running" in text or "docker.sock" in text or "docker_engine" in text \
            or "dockerDesktopLinuxEngine" in text:
        return "Docker is not running. Open Docker Desktop, then press Refresh."
    if ".env" in text or "variable name" in text:
        return "Docker could not read an environment file of this project."
    return (text.splitlines()[-1][:200] if text else f"docker exited with {code}")


def _docker(args, cwd=None, timeout=60):
    if not shutil.which("docker"):
        raise CrewError("Docker is not installed.")
    try:
        r = run(["docker", *args], timeout=timeout, cwd=cwd)
    except subprocess.TimeoutExpired:
        raise CrewError("Docker did not answer in time.")
    if r.returncode != 0:
        raise CrewError(docker_problem(r.returncode, r.stderr))
    return r


def parse_ps(text):
    """`--format json` output: one object per line, or one array from older Compose versions."""
    text = text.strip()
    if not text:
        return []
    if text.startswith("["):
        return json.loads(text)
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def _compose_ports(row):
    ports = {p["PublishedPort"] for p in row.get("Publishers") or [] if p.get("PublishedPort")}
    return sorted(ports)


def _ps_ports(text):
    return sorted({int(p) for p in re.findall(r":(\d+)->", text or "")})


def _compose_args(folder, name):
    if name not in _compose_files(folder):
        raise CrewError("that Compose file is no longer in the project")
    return ["compose"] if name in COMPOSE_DEFAULTS else ["compose", "-f", name]


def compose_services(declared, rows):
    services = []
    for name in declared:
        mine = [r for r in rows if r.get("Service") == name]
        best = next((r for r in mine if r.get("State") == "running"), mine[0] if mine else {})
        services.append({"name": name, "state": best.get("State") or "not created", "status": best.get("Status") or "",
                         "health": best.get("Health") or "", "container": best.get("ID") or "", "ports": _compose_ports(best)})
    return services


def docker_state(folder=None):
    """{error, groups: [{folder, file, command, services, error}], others: [...]}."""
    projects = projects_for(folder) if folder else []
    try:
        rows = parse_ps(_docker(["ps", "-a", "--no-trunc", "--format", "json"], timeout=15).stdout)
        error = ""
    except CrewError as e:
        rows, error = [], str(e)
    groups, mine = [], set()
    for project in projects:
        for name in project["compose"]:
            args = _compose_args(project["folder"], name)
            group = {"folder": project["folder"], "file": name, "command": osdep.command_text(["docker", *args, "up", "-d"]),
                     "services": [], "error": ""}
            try:
                declared = sorted(_docker([*args, "config", "--services"], project["folder"], 20).stdout.split())
                found = [] if error else parse_ps(_docker([*args, "ps", "-a", "--no-trunc", "--format", "json"], project["folder"], 20).stdout)
                group["services"] = compose_services(declared, found)
                if error:
                    group["services"] = [{**x, "state": "unknown"} for x in group["services"]]
                mine |= {r.get("ID") for r in found}
            except CrewError as e:
                group["error"] = str(e)
            groups.append(group)
    others = [{"id": r["ID"], "name": r.get("Names") or r["ID"][:12], "image": r.get("Image") or "", "state": r.get("State") or "",
               "status": r.get("Status") or "", "ports": _ps_ports(r.get("Ports"))} for r in rows if r.get("ID") not in mine]
    return {"error": error, "groups": groups, "others": others}


def compose(folder, name, action, service=None):
    folder = os.path.realpath(os.path.expanduser(folder))
    args = _compose_args(folder, name)
    if service is not None and not SERVICE.match(service):
        raise CrewError("not a service name")
    target = [service] if service else []
    if action == "up":
        # Runs like a server because the first start can download images for minutes; its log shows the progress.
        _docker(["version", "--format", "{{.Server.Version}}"], timeout=15)
        option = f"compose:{name}:{service or ''}"
        with _locked(folder + "\n" + option):
            return _launch(folder, option, ["docker", *args, "up", "-d", *target])
    if action not in ("stop", "restart"):
        raise CrewError("use up, stop or restart")
    _docker([*args, action, *target], folder, 90)
    return {}


def container(container_id, action):
    if not CONTAINER_ID.match(container_id):
        raise CrewError("not a container id")
    if action == "logs":
        if not shutil.which("docker"):
            raise CrewError("Docker is not installed.")
        r = subprocess.run(["docker", "logs", "--tail", str(LOG_LINES), container_id], stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=20)
        text = r.stdout.decode("utf-8", "replace")
        if r.returncode != 0:
            raise CrewError(docker_problem(r.returncode, text))
        return {"text": ANSI.sub("", text).replace("\r\n", "\n")}
    if action not in ("start", "stop", "restart"):
        raise CrewError("use start, stop, restart or logs")
    _docker([action, container_id], timeout=90)
    return {}


# ---- Command line ----

def listing(folder=None):
    return {"projects": projects_for(folder) if folder else [], "runs": runs()}


USAGE = """usage: crew run ls [folder]                                   what can run there and every current run
       crew run start <folder> <option> <token>              (option and token come from ls)
       crew run stop <run> | restart <run> <token> | clear <run>
       crew run docker [folder]                              Compose services and containers
       crew run compose <folder> <file> up|stop|restart [service]
       crew run container <id> start|stop|restart|logs"""


def cli_run(args, _who):
    """Always prints JSON; the Crew HQ mod reads it."""
    # name: (function, fewest arguments, most arguments)
    actions = {"ls": (listing, 0, 1), "start": (start, 3, 3), "stop": (stop, 1, 1), "restart": (restart, 2, 2),
               "clear": (clear, 1, 1), "docker": (docker_state, 0, 1), "compose": (compose, 3, 4),
               "container": (container, 2, 2)}
    action, low, high = actions.get(args[0] if args else "", (None, 0, 0))
    if not action or not low <= len(args) - 1 <= high:
        print(USAGE)
        return 2
    result = action(*args[1:])
    print(json.dumps(result))
    return 0
