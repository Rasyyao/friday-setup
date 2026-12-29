#!/usr/bin/env python3
"""Installs Friday/Crew and the Herdr setup from this repo into the home folder. install.sh and install.ps1 start it.

It can run any number of times. A file that would be replaced is first copied to ~/.config/crew/backup/install-<time>/.
Settings that belong to the person are kept when they already exist. crew.db is never read or written.
"""
import argparse, json, os, shutil, stat, sys, time

if sys.version_info < (3, 9):
    sys.exit("friday-setup needs Python 3.9 or newer; this is " + sys.version.split()[0])

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(REPO, "crew", "lib"))
from crewhq import herdr_layout, osdep

SKIP = {"__pycache__", "node_modules", ".git", ".trash", ".DS_Store", "gpui-kit.d.ts", "jsconfig.json"}
TITLE = "# Global AI Workflow: Friday"


class Installer:
    def __init__(self, dry=False, service=True, path=True):
        self.dry, self.service, self.path = dry, service, path
        self.home = osdep.home()
        self.crew = osdep.crew_base()
        self.herdr = os.environ.get("HERDR_APP_HOME") or os.path.join(self.home, ".config", "herdr-app")
        self.backup = os.path.join(self.crew, "backup", "install-" + time.strftime("%Y%m%d-%H%M%S"))
        self.changed, self.same, self.backed_up, self.notes = [], 0, 0, []

    # ---- Writing ----

    def say(self, verb, path, why=""):
        self.changed.append(path)
        print(f"  {'would ' + verb if self.dry else verb:<14} {self.short(path)}{'  (' + why + ')' if why else ''}")

    def short(self, path):
        return "~" + path[len(self.home):] if path.startswith(self.home + os.sep) else path

    def save_old(self, path):
        self.backed_up += 1
        if self.dry:
            return
        relative = os.path.relpath(path, self.home) if path.startswith(self.home + os.sep) else os.path.basename(path)
        target = os.path.join(self.backup, relative)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copy2(path, target, follow_symlinks=False)

    def put(self, path, content, mode=None, keep=False):
        """Writes bytes to path unless they are there already. keep leaves any existing file alone."""
        if os.path.isdir(path) and not os.path.islink(path):
            raise SystemExit(f"{path} is a folder, expected a file; nothing was changed there")
        old = None
        if os.path.isfile(path):
            with open(path, "rb") as f:
                old = f.read()
        if old == content and not os.path.islink(path) or keep and old is not None:
            self.same += 1
            return
        exists = os.path.lexists(path)
        self.say("replace" if exists else "create", path)
        if exists:
            self.save_old(path)
        if self.dry:
            return
        os.makedirs(os.path.dirname(path), exist_ok=True)
        temporary = path + ".friday-new"
        with open(temporary, "wb") as f:
            f.write(content)
        if mode is None and exists and not os.path.islink(path):
            mode = stat.S_IMODE(os.stat(path).st_mode)
        if mode is not None:
            os.chmod(temporary, mode)
        os.replace(temporary, path)

    def put_file(self, source, path, keep=False):
        with open(source, "rb") as f:
            content = f.read()
        self.put(path, content, 0o755 if content.startswith(b"#!") else None, keep)

    def put_tree(self, source, target):
        for folder, folders, files in os.walk(source):
            folders[:] = sorted(d for d in folders if d not in SKIP)
            for name in sorted(files):
                if name not in SKIP and not name.endswith(".pyc"):
                    inside = os.path.relpath(os.path.join(folder, name), source)
                    self.put_file(os.path.join(folder, name), os.path.join(target, inside))

    def put_json(self, path, data):
        self.put(path, osdep.dump_json(data).encode("utf-8"))

    def read_json(self, path):
        """The object in a JSON file, {} when there is no file, None when it cannot be read as an object."""
        if not os.path.isfile(path):
            return {}
        try:
            with open(path, encoding="utf-8-sig") as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = None
        if isinstance(data, dict):
            return data
        self.notes.append(f"{self.short(path)} is not a valid JSON object, so it was left as it is. Fix it and run the installer again.")
        return None

    def merge_json(self, path, change):
        old = self.read_json(path)
        if old is None:
            return
        new = change(json.loads(json.dumps(old)))
        if new == old:
            self.same += 1
        else:
            self.put_json(path, new)

    # ---- Parts ----

    def crew_files(self):
        print("Crew")
        source = os.path.join(REPO, "crew")
        for name in ("bin", "lib", "herdr-mod", "launchd", ".claude"):
            self.put_tree(os.path.join(source, name), os.path.join(self.crew, name))
        for name in ("CREW.md", "CLAUDE.md"):
            self.put_file(os.path.join(source, name), os.path.join(self.crew, name))
        for name in ("config.json", "prices.json"):
            self.put_file(os.path.join(source, name), os.path.join(self.crew, name), keep=True)
        if osdep.WINDOWS:  # links need admin rights or developer mode there
            self.put_file(os.path.join(source, "CLAUDE.md"), os.path.join(self.crew, "AGENTS.md"))
            self.put_json(os.path.join(self.crew, "host.json"), osdep.host_info(self.crew))
        else:
            self.link(os.path.join(self.crew, "AGENTS.md"), "CLAUDE.md")
        if not self.dry:
            for name in ("backup", "context", "logs", "reviews", "tasks", "worktrees"):
                os.makedirs(os.path.join(self.crew, name), exist_ok=True)
            if not osdep.WINDOWS:
                os.chmod(self.crew, 0o700)

    def link(self, path, target):
        if os.path.islink(path) and os.readlink(path) == target:
            self.same += 1
            return
        if os.path.isdir(path) and not os.path.islink(path):
            raise SystemExit(f"{path} is a folder, expected a file; nothing was changed there")
        exists = os.path.lexists(path)
        self.say("relink" if exists else "link", path, "-> " + target)
        if exists:
            self.save_old(path)
        if self.dry:
            return
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if exists:
            os.unlink(path)
        os.symlink(target, path)

    def commands(self):
        print("Commands")
        if osdep.WINDOWS:
            for name, content in osdep.windows_shims(self.crew).items():
                self.put(os.path.join(osdep.bin_dir(), name), content)
        else:
            for name in ("crew", "friday"):
                self.link(os.path.join(osdep.bin_dir(), name), os.path.join(self.crew, "bin", name))

    def usage(self):
        print("Usage")
        for name in ("config.toml", *(() if osdep.WINDOWS else ("usagebar-no-cookies.sh",))):
            self.put_file(os.path.join(REPO, "agent-usage", name), os.path.join(osdep.usage_dir(), name), keep=name == "config.toml")

    def herdr_files(self):
        print("Herdr")
        if not os.path.isdir(self.herdr):
            self.notes.append("Herdr has no settings folder yet. Open Herdr once, close it, and run this installer again "
                              "so that the keys and the layout are added to its own files.")
        source = os.path.join(REPO, "herdr")
        for name in ("themes", "mods"):
            self.put_tree(os.path.join(source, name), os.path.join(self.herdr, name))
        self.put_tree(os.path.join(REPO, "crew", "herdr-mod", "crew-hq"), os.path.join(self.herdr, "mods", "crew-hq"))
        for folder in (os.path.join(self.crew, "herdr-mod", "crew-hq"), os.path.join(self.herdr, "mods", "crew-hq"),
                       os.path.join(self.herdr, "mods", "skillshare")):
            self.put_json(os.path.join(folder, "usage", "local.json"), osdep.usage_local(self.crew))
        for name in sorted(os.listdir(os.path.join(source, "layouts"))):
            if name != "coordinator.json":
                self.put_file(os.path.join(source, "layouts", name), os.path.join(self.herdr, "layouts", name))
        self.layout(os.path.join(source, "layouts", "coordinator.json"), os.path.join(self.herdr, "layouts", "coordinator.json"))
        with open(os.path.join(source, "keys.json"), encoding="utf-8") as f:
            keys = json.load(f)
        if osdep.WINDOWS:  # these two are Herdr's macOS defaults; Windows has its own with Ctrl
            keys = {k: v for k, v in keys.items() if k not in ("global", "terminal")}
        self.merge_json(os.path.join(self.herdr, "keys.json"), lambda old: fill(old, keys))
        with open(os.path.join(source, "settings.json"), encoding="utf-8") as f:
            settings = json.load(f)
        self.merge_json(os.path.join(self.herdr, "settings.json"), lambda old: fill(old, settings))

    def layout(self, source, path):
        """Installs the coordinator layout, or adds Crew HQ to the one that is there."""
        if not os.path.isfile(path):
            return self.put_file(source, path)
        doc = self.read_json(path)
        if doc is not None and herdr_layout.wired(doc):
            self.same += 1
            return None
        if doc is not None and herdr_layout.wire(doc):
            return self.put_json(path, doc)
        other = os.path.join(os.path.dirname(path), "friday.json")
        self.put_file(source, other)
        self.notes.append(f"{self.short(path)} has another structure and was left as it is. "
                          "This repo's layout was installed next to it: choose \"friday\" in Herdr.")
        return None

    def claude(self):
        print("Claude Code")
        with open(os.path.join(REPO, "claude", "CLAUDE.md"), encoding="utf-8") as f:
            ours = f.read()
        path, old = os.path.join(self.home, ".claude", "CLAUDE.md"), ""
        if os.path.isfile(path):
            with open(path, encoding="utf-8-sig") as f:
                old = f.read()
        if ours.strip() in old:
            self.same += 1
        else:  # keep instructions that are not from this repo
            before = old[:old.index(TITLE)] if TITLE in old else old
            self.put(path, ((before.rstrip() + "\n\n" if before.strip() else "") + ours).encode("utf-8"))
        config = self.read_json(os.path.join(self.crew, "config.json")) or {}
        if config.get("statusline_enabled", True):
            line = {"type": "command", "command": osdep.statusline_command()}
            self.merge_json(os.path.join(self.home, ".claude", "settings.json"), lambda data: {**data, "statusLine": line})

    def skills(self):
        print("Skills")
        if osdep.WINDOWS:
            base = os.path.join(os.environ.get("APPDATA") or os.path.join(self.home, "AppData", "Roaming"), "skillshare")
        else:
            base = os.path.join(self.home, ".config", "skillshare")
        self.put_tree(os.path.join(REPO, "skills", "skills"), os.path.join(base, "skills"))
        with open(os.path.join(REPO, "skills", "config.yaml.template"), encoding="utf-8") as f:
            text = f.read()
        text = text.replace("{{SKILLSHARE}}", base.replace("\\", "/")).replace("{{HOME}}", self.home.replace("\\", "/"))
        self.put(os.path.join(base, "config.yaml"), text.encode("utf-8"), keep=True)

    def sync(self):
        print("GitHub sync")
        minutes = (self.read_json(os.path.join(self.crew, "config.json")) or {}).get("sync_interval_min", 5)
        if not self.service:
            print("  skipped        --no-service")
        elif self.dry:
            print(f"  would install  {'Task Scheduler' if osdep.WINDOWS else 'launchd'}, every {minutes} min")
        else:
            worked, said = osdep.install_sync(minutes, self.crew)
            print(f"  {'ok' if worked else 'FAILED':<14} {said}")
            if not worked:
                self.notes.append(f"The GitHub sync job was not installed: {said}")

    def user_path(self):
        """Adds ~/.local/bin (and Git's sh, which some Herdr mods call) to the user's PATH on Windows."""
        if not osdep.WINDOWS:
            if osdep.bin_dir() not in os.environ.get("PATH", "").split(os.pathsep):
                self.notes.append("~/.local/bin is not in your PATH. Add this line to ~/.zshrc: export PATH=\"$HOME/.local/bin:$PATH\"")
            return
        print("PATH")
        if not self.path:
            print("  skipped        --no-path")
            return
        wanted = [osdep.bin_dir()]
        if not shutil.which("sh") and git_sh_dir():
            wanted.append(git_sh_dir())
        import winreg
        no_cookies = "USAGEBAR_DISABLE_BROWSER_COOKIES"
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
            # A mod cannot pass environment variables to usagebar, so this one is set for the user
            try:
                right = winreg.QueryValueEx(key, no_cookies)[0] == "1"
            except FileNotFoundError:
                right = False
            if not right:
                self.say("set", no_cookies + "=1", "user environment")
                if not self.dry:
                    winreg.SetValueEx(key, no_cookies, 0, winreg.REG_SZ, "1")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
            try:
                current, kind = winreg.QueryValueEx(key, "Path")
            except FileNotFoundError:
                current, kind = "", winreg.REG_EXPAND_SZ
            new = add_to_path(current, wanted)
            if new == current:
                self.same += 1
                return
            self.say("add to PATH", ", ".join(wanted))
            if self.dry:
                return
            os.makedirs(self.backup, exist_ok=True)
            with open(os.path.join(self.backup, "user-path.txt"), "w", encoding="utf-8") as f:
                f.write(current)
            winreg.SetValueEx(key, "Path", 0, kind, new)
        import ctypes
        # WM_SETTINGCHANGE to all windows, so that programs started from now on see it
        ctypes.windll.user32.SendMessageTimeoutW(0xFFFF, 0x001A, 0, "Environment", 0x0002, 2000, None)
        self.notes.append("PATH changed: close and reopen your terminals and Herdr.")

    def run(self):
        print(f"friday-setup -> {self.home}{'  (dry run, nothing is written)' if self.dry else ''}")
        for part in (self.crew_files, self.commands, self.usage, self.herdr_files, self.claude, self.skills, self.sync, self.user_path):
            part()
        print(f"\n{len(self.changed)} {'would change' if self.dry else 'changed'}, {self.same} already right or kept, {self.backed_up} backed up")
        if self.backed_up and not self.dry:
            print(f"Old versions: {self.backup}")
        check_tools()
        for note in self.notes:
            print(f"\nNote: {note}")
        print("\nNext: log in with claude, agy and gh; run `skillshare sync`; then choose the coordinator layout in Herdr. See README.md.")


def fill(old, new):
    """Adds what old lacks. What is there already wins."""
    for key, value in new.items():
        if key not in old:
            old[key] = value
        elif isinstance(old[key], dict) and isinstance(value, dict):
            fill(old[key], value)
    return old


def add_to_path(current, wanted):
    def same(p):
        return os.path.expandvars(p).replace("/", "\\").rstrip("\\").lower()
    have = {same(p) for p in current.split(";") if p}
    missing = [p for p in wanted if same(p) not in have]
    return ";".join([*([current.rstrip(";")] if current else []), *missing]) if missing else current


def git_sh_dir():
    git = shutil.which("git")
    folder = os.path.join(os.path.dirname(os.path.dirname(git)), "bin") if git else ""
    return folder if os.path.isfile(os.path.join(folder, "sh.exe")) else None


def tools():
    """(name, found, how to install). The commands come from each tool's own site; this script never runs them."""
    local = osdep.bin_dir()
    if osdep.WINDOWS:
        app = os.path.isfile(os.path.join(osdep.windows_tool_dirs()[1], "herdr-app.exe"))
        ps = 'powershell -c "irm {} | iex"'.format
        return [
            ("git", osdep.find_tool("git"), "winget install Git.Git"),
            ("gh", osdep.find_tool("gh"), "winget install GitHub.cli"),
            ("claude", osdep.find_tool("claude"), ps("https://claude.ai/install.ps1")),
            ("agy", osdep.find_tool("agy"), ps("https://antigravity.google/cli/install.ps1")),
            ("Herdr app", app, ps("https://releases.herdr.dev/app/install.ps1")),
            ("Herdr core (hc)", osdep.find_tool("hc"), ps("https://releases.herdr.dev/core/install.ps1")),
            ("usagebar", os.path.isfile(os.path.join(local, "usagebar.exe")),
             "download usagebar-windows-amd64.exe from https://github.com/senna-lang/herdr-agent-usage/releases and save it as " + os.path.join(local, "usagebar.exe")),
            ("skillshare", osdep.find_tool("skillshare"), ps("https://raw.githubusercontent.com/runkids/skillshare/main/install.ps1")),
        ]
    app = shutil.which("herdr-app") or any(os.path.isdir(os.path.join(d, "Herdr.app")) for d in ("/Applications", os.path.join(osdep.home(), "Applications")))
    return [
        ("git", osdep.find_tool("git"), "xcode-select --install"),
        ("gh", osdep.find_tool("gh"), "brew install gh   (https://cli.github.com)"),
        ("claude", osdep.find_tool("claude"), "https://code.claude.com/docs/en/setup"),
        ("agy", osdep.find_tool("agy"), "https://antigravity.google/docs/cli/install"),
        ("Herdr app", app, "https://herdr.dev/download/"),
        ("Herdr core (hc)", osdep.find_tool("hc"), "https://herdr.dev/core/"),
        ("usagebar", os.path.isfile(os.path.join(local, "usagebar")),
         "download the build for your Mac from https://github.com/senna-lang/herdr-agent-usage/releases and save it as " + os.path.join(local, "usagebar") + " (chmod +x)"),
        ("skillshare", osdep.find_tool("skillshare"), "https://github.com/runkids/skillshare#installation"),
    ]


def check_tools():
    os.environ["PATH"] = osdep.tool_path()
    print("\nPrograms")
    for name, found, how in tools():
        print(f"  {'found' if found else 'MISSING':<9}{name}" + ("" if found else f"\n             {how}"))


def main():
    parser = argparse.ArgumentParser(description="Install Friday/Crew and the Herdr setup.")
    parser.add_argument("--dry-run", action="store_true", help="show what would change and write nothing")
    parser.add_argument("--no-service", action="store_true", help="do not install the GitHub sync job")
    parser.add_argument("--no-path", action="store_true", help="Windows: do not change the user PATH and environment")
    args = parser.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    Installer(args.dry_run, not args.no_service, not args.no_path).run()


if __name__ == "__main__":
    main()
