"""Everything that differs between macOS, Linux and Windows. It imports nothing from crewhq, so the installer can use it."""
import json, os, re, shutil, signal, subprocess, sys, tempfile, webbrowser
from xml.sax.saxutils import escape

WINDOWS = os.name == "nt"
MACOS = sys.platform == "darwin"
# Without this, a program started from a process that has no console opens a console window of its own.
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if WINDOWS else 0
SYNC_LABEL = "com.crew.sync"
SYNC_TASK = "Crew GitHub Sync"
SHELLS = {"zsh", "bash", "sh", "fish", "nu", "login", "pwsh", "powershell", "cmd"}


def home():
    return os.path.expanduser("~")


def bin_dir():
    return os.path.join(home(), ".local", "bin")


def crew_base():
    return os.environ.get("CREW_HOME") or os.path.join(home(), ".config", "crew")


def usage_dir():
    return os.path.join(home(), ".config", "agent-usage")


# ---- Process start ----

def ensure_utf8():
    """Windows consoles and files default to a legacy code page. Start again in UTF-8 mode unless already in it."""
    if not WINDOWS:
        return
    os.environ["PYTHONUTF8"] = "1"
    if not sys.flags.utf8_mode:
        sys.exit(run_foreground([sys.executable, "-X", "utf8", *sys.argv]))


def run_foreground(argv):
    """Runs argv in this terminal and returns its exit code. Ctrl+C is for the program, not for this wrapper."""
    before = signal.signal(signal.SIGINT, signal.SIG_IGN)
    try:
        return subprocess.call(resolve(argv))
    finally:
        signal.signal(signal.SIGINT, before)


def replace_process(argv):
    """exec on macOS and Linux. Windows has no exec: there it would return to the shell while the program still runs."""
    if WINDOWS:
        sys.exit(run_foreground(argv))
    os.execvp(argv[0], argv)


def windows_tool_dirs():
    """Where the official Windows installers put their programs."""
    local = os.environ.get("LOCALAPPDATA") or os.path.join(home(), "AppData", "Local")
    files = os.environ.get("ProgramFiles") or r"C:\Program Files"
    return [os.path.join(local, "Programs", "herdr-core"), os.path.join(local, "Programs", "herdr-app"),
            os.path.join(local, "agy", "bin"), os.path.join(files, "GitHub CLI"), os.path.join(files, "Git", "cmd")]


def tool_path():
    """PATH for crew itself. A program started from the Dock or by a scheduler gets a short one."""
    current = os.environ.get("PATH") or ("" if WINDOWS else "/usr/bin:/bin")
    if not WINDOWS:
        return os.pathsep.join([bin_dir(), "/opt/homebrew/bin", current])
    have = {p.rstrip("\\").lower() for p in current.split(os.pathsep)}
    extra = [d for d in windows_tool_dirs() if os.path.isdir(d) and d.rstrip("\\").lower() not in have]
    return os.pathsep.join([bin_dir(), *([current] if current else []), *extra])


def find_tool(name):
    """Full path of a program, or None. The core may be installed as herdr-core without its hc link."""
    return shutil.which(name) or (shutil.which("herdr-core") if name == "hc" else None)


def resolve(argv):
    """On Windows a bare name only finds .exe files, so look up .cmd ones (npm and similar) too."""
    if not WINDOWS or os.path.dirname(argv[0]):
        return list(argv)
    return [find_tool(argv[0]) or argv[0], *argv[1:]]


def console_python():
    """python.exe, also when this process is the windowless pythonw.exe."""
    folder, name = os.path.split(sys.executable)
    if name.lower().startswith("pythonw"):
        return os.path.join(folder, "python" + name[len("pythonw"):])
    return sys.executable


def script_cmd(name, base=None):
    """The command that starts crew or friday without a shell in between."""
    if WINDOWS:
        return [console_python(), "-X", "utf8", os.path.join(base or crew_base(), "bin", name)]
    return [os.path.join(bin_dir(), name)]


def usagebar_cmd():
    """(command, environment) for usagebar with its config folder and without reading browser cookies."""
    env = {**os.environ, "HERDR_PLUGIN_CONFIG_DIR": usage_dir(), "USAGEBAR_DISABLE_BROWSER_COOKIES": "1"}
    if WINDOWS:
        return [os.path.join(bin_dir(), "usagebar.exe")], env
    return [os.path.join(usage_dir(), "usagebar-no-cookies.sh")], env


def native_path(path):
    """git prints C:/a/b on Windows, everything else there says C:\\a\\b. One spelling keeps one project one project."""
    return os.path.realpath(path) if WINDOWS and path else path


def is_shell(name):
    return re.sub(r"\.exe$", "", (name or "").lower()) in SHELLS


def command_text(argv):
    if WINDOWS:
        return subprocess.list2cmdline(argv)
    import shlex
    return shlex.join(argv)


# ---- Opening things ----

def open_url(url):
    if MACOS:
        subprocess.run(["open", url], check=False)
    else:
        webbrowser.open(url)


def open_text(path):
    if WINDOWS:
        subprocess.Popen(["notepad.exe", os.path.normpath(path)])
    elif MACOS:
        subprocess.run(["open", "-t", path], check=False)
    else:
        subprocess.run(["xdg-open", path], check=False)


# ---- Files the setup generates ----

def statusline_command(enabled=True):
    if WINDOWS:
        # Claude Code runs this in Git Bash or PowerShell. Both take ~ and forward slashes; Git Bash eats backslashes.
        return "~/.local/bin/crew.cmd statusline" if enabled else \
            "~/.local/bin/usagebar.exe --config-dir ~/.config/agent-usage statusline"
    if enabled:
        return os.path.join(bin_dir(), "crew") + " statusline"
    return f"HERDR_PLUGIN_CONFIG_DIR={usage_dir()} {os.path.join(bin_dir(), 'usagebar')} statusline"


def _batch_path(path):
    """Prefer %VARIABLES% so that a user name outside ASCII does not end up in a batch file."""
    for name in ("LOCALAPPDATA", "USERPROFILE"):
        root = os.environ.get(name)
        if root and path.lower().startswith(root.lower().rstrip("\\") + "\\"):
            return f"%{name}%" + path[len(root.rstrip('\\')):]
    return path.replace("%", "%%")


def windows_shims(base=None):
    """{file name: bytes} for ~/.local/bin. cmd and PowerShell use the .cmd file; Git Bash uses the one without extension,
    which also passes line breaks and % through unchanged."""
    files = {}
    for name in ("crew", "friday"):
        script = os.path.join(base or crew_base(), "bin", name)
        batch = f'@echo off\r\n"{_batch_path(console_python())}" -X utf8 "{_batch_path(script)}" %*\r\n'
        try:
            files[name + ".cmd"] = batch.encode("ascii")
        except UnicodeEncodeError:
            files[name + ".cmd"] = batch.encode("oem" if os.name == "nt" else "utf-8")
        import shlex
        python, target = (shlex.quote(p.replace("\\", "/")) for p in (console_python(), script))
        files[name] = f'#!/bin/sh\nexec {python} -X utf8 {target} "$@"\n'.encode()
    return files


def host_info(base=None):
    """What the Herdr mods need on Windows, where they cannot start a script by its name."""
    return {"python": console_python(), "crew": os.path.join(base or crew_base(), "bin", "crew"),
            "agy": find_tool("agy") or windows_tool_dirs()[2] + "\\agy.exe"}


def usage_local(base=None):
    """usage/local.json of the Usage page: where usagebar and its config are."""
    command, _ = usagebar_cmd()
    found = {"binary": command[0], "configDir": usage_dir()}
    if WINDOWS:
        found["agy"] = host_info(base)["agy"]
    return found


# ---- GitHub sync every few minutes ----

def sync_plist(minutes, base=None):
    base = base or crew_base()
    with open(os.path.join(base, "launchd", SYNC_LABEL + ".plist.template"), encoding="utf-8") as f:
        text = f.read()
    for key, value in (("HOME", home()), ("CREW", base), ("SECONDS", str(int(minutes) * 60))):
        text = text.replace("{{" + key + "}}", escape(value))
    return text


def sync_task_xml(minutes, base=None):
    """A Task Scheduler task for the current user, without admin rights and without a console window."""
    python = console_python()
    windowless = os.path.join(os.path.dirname(python), "pythonw.exe")
    script = os.path.join(base or crew_base(), "bin", "sync-hidden.pyw")
    user = "\\".join(x for x in (os.environ.get("USERDOMAIN"), os.environ.get("USERNAME")) if x)
    who = f"<UserId>{escape(user)}</UserId>" if user else ""
    return f"""<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>crew sync: GitHub into the crew inbox and boards</Description></RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition><Interval>PT{int(minutes)}M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">{who}<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT10M</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>{escape(windowless)}</Command><Arguments>-X utf8 {escape(subprocess.list2cmdline([script]))}</Arguments></Exec>
  </Actions>
</Task>
"""


def _quiet(args):
    return subprocess.run(args, capture_output=True, text=True, errors="replace", stdin=subprocess.DEVNULL, creationflags=NO_WINDOW)


def _plist_path():
    return os.path.join(home(), "Library", "LaunchAgents", SYNC_LABEL + ".plist")


def sync_installed():
    if WINDOWS:
        return _quiet(["schtasks", "/Query", "/TN", SYNC_TASK]).returncode == 0
    return MACOS and os.path.isfile(_plist_path())


def install_sync(minutes, base=None):
    """Installs or updates the sync job. Returns (worked, sentence)."""
    if os.environ.get("CREW_NO_SERVICE"):
        return True, "skipped (CREW_NO_SERVICE is set)"
    os.makedirs(os.path.join(base or crew_base(), "logs"), exist_ok=True)
    if WINDOWS:
        fd, path = tempfile.mkstemp(suffix=".xml")
        try:
            with os.fdopen(fd, "w", encoding="utf-16") as f:
                f.write(sync_task_xml(minutes, base))
            r = _quiet(["schtasks", "/Create", "/TN", SYNC_TASK, "/XML", path, "/F"])
        finally:
            os.unlink(path)
        return r.returncode == 0, f"Task Scheduler \"{SYNC_TASK}\" every {minutes} min" if r.returncode == 0 else (r.stderr or r.stdout).strip()
    if not MACOS:
        return False, "no scheduler set up on this system; run `crew sync --quiet` from cron"
    path, text = _plist_path(), sync_plist(minutes, base)
    target = f"gui/{os.getuid()}"
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as f:
            same = f.read() == text
        if same and _quiet(["launchctl", "print", f"{target}/{SYNC_LABEL}"]).returncode == 0:
            return True, f"launchd {SYNC_LABEL} already runs every {minutes} min"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    _quiet(["launchctl", "bootout", f"{target}/{SYNC_LABEL}"])
    r = _quiet(["launchctl", "bootstrap", target, path])
    if r.returncode != 0:
        r = _quiet(["launchctl", "load", "-w", path])
    return r.returncode == 0, f"launchd {SYNC_LABEL} every {minutes} min" if r.returncode == 0 else (r.stderr or r.stdout).strip()


# ---- Locks ----

def lock_file(f):
    """Waits for an exclusive lock on an open file; closing the file releases it."""
    if not WINDOWS:
        import fcntl
        return fcntl.flock(f, fcntl.LOCK_EX)
    import msvcrt
    while True:
        f.seek(0)
        try:
            return msvcrt.locking(f.fileno(), msvcrt.LK_LOCK, 1)
        except OSError as e:  # LK_LOCK gives up after ten tries, one second apart
            if e.errno not in (13, 36):
                raise


def lock_owner():
    return str(os.getuid()) if hasattr(os, "getuid") else re.sub(r"\W+", "-", os.environ.get("USERNAME") or "user")


# ---- Processes on Windows ----

WINDOWS_PROCESSES = (
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | "
    "ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().Ticks }")


def parse_windows_processes(text):
    """pid -> (parent, no group, start time, no environment). Drops parents that are younger: their pid was reused."""
    table = {}
    for line in text.splitlines():
        part = line.split()
        if len(part) == 3 and all(x.isdigit() for x in part):
            table[int(part[0])] = (int(part[1]), 0, int(part[2]), "")
    return {pid: ((parent if parent in table and table[parent][2] <= start else 0), group, start, env)
            for pid, (parent, group, start, env) in table.items()}


def parse_netstat(text, pids):
    """port -> pid of listening TCP sockets. The state word is translated on some systems, so go by the foreign address."""
    ports = {}
    for line in text.splitlines():
        part = line.split()
        if len(part) >= 4 and part[0].upper() == "TCP" and part[2] in ("0.0.0.0:0", "[::]:0") and part[-1].isdigit():
            port = part[1].rsplit(":", 1)[-1]
            if int(part[-1]) in pids and port.isdigit():
                ports.setdefault(int(port), int(part[-1]))
    return ports


def dump_json(data):
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"
