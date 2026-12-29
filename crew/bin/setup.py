#!/usr/bin/env python3
"""Wire up the crew command, Claude Code statusLine, scheduled GitHub sync, and existing projects."""
import json, os, shutil, subprocess, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "lib"))
from crewhq import osdep
from crewhq.config import load_config

HOME = osdep.home()
BASE = osdep.crew_base()
BACKUP = os.path.join(BASE, "backup")
os.makedirs(BACKUP, exist_ok=True)

# 1. Put crew and friday in ~/.local/bin: links to the scripts, or small .cmd files on Windows
os.makedirs(osdep.bin_dir(), exist_ok=True)
if osdep.WINDOWS:
    for name, content in osdep.windows_shims(BASE).items():
        with open(os.path.join(osdep.bin_dir(), name), "wb") as f:
            f.write(content)
        print(f"wrote {os.path.join(osdep.bin_dir(), name)}")
else:
    for name in ("crew", "friday"):
        dst, src = os.path.join(osdep.bin_dir(), name), os.path.join(BASE, "bin", name)
        if os.path.lexists(dst):
            if not os.path.islink(dst) and not os.path.exists(os.path.join(BACKUP, name + ".orig")):
                shutil.copy2(dst, os.path.join(BACKUP, name + ".orig"))
            os.unlink(dst)
        os.symlink(src, dst)
        print(f"linked {dst} -> {src}")

# 2. Configure Claude Code statusLine in ~/.claude/settings.json
claude_dir = os.path.join(HOME, ".claude")
settings_path = os.path.join(claude_dir, "settings.json")
os.makedirs(claude_dir, exist_ok=True)
data = {}
if os.path.exists(settings_path):
    bak = os.path.join(BACKUP, "claude-settings.json.orig")
    if not os.path.exists(bak):
        shutil.copy2(settings_path, bak)
    with open(settings_path, encoding="utf-8") as f:
        data = json.load(f)
data["statusLine"] = {"type": "command", "command": osdep.statusline_command(load_config()["statusline_enabled"])}
with open(settings_path, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
print(f"configured statusLine in {settings_path}")

# 3. GitHub sync every few minutes: launchd on macOS, Task Scheduler on Windows
worked, said = osdep.install_sync(load_config()["sync_interval_min"], BASE)
print("sync:", said if worked else f"NOT installed: {said}")

# 4. Auto-register any existing project mentioned in context/*.md
ctx_dir = os.path.join(BASE, "context")
if os.path.isdir(ctx_dir):
    for name in sorted(os.listdir(ctx_dir)):
        if not name.endswith(".md"):
            continue
        for line in open(os.path.join(ctx_dir, name), encoding="utf-8"):
            if line.startswith("Folder: "):
                folder = line.split("Folder: ", 1)[1].strip()
                if os.path.isdir(folder):
                    out = subprocess.run([*osdep.script_cmd("crew"), "project", "add", folder], capture_output=True, text=True)
                    print("project:", (out.stdout or out.stderr).strip())
                break
