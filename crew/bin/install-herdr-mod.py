#!/usr/bin/env python3
"""Install crew-hq (with merged Usage + Skillshare Overview/Library) into Herdr and remove the separate skillshare UI."""
import json, os, shutil, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "lib"))
from crewhq import herdr_layout, osdep

CREW = osdep.crew_base()
HERDR = os.environ.get("HERDR_APP_HOME") or os.path.join(osdep.home(), ".config", "herdr-app")
MOD_SRC = os.path.join(CREW, "herdr-mod", "crew-hq")
MOD_DST = os.path.join(HERDR, "mods", "crew-hq")
LAYOUT = os.path.join(HERDR, "layouts", "coordinator.json")
BACKUP = os.path.join(CREW, "backup", "coordinator.json.orig")

# 1. Copy full mod tree (including usage/) so Herdr's file watcher hot-reloads reliably
if os.path.islink(MOD_DST) or os.path.isfile(MOD_DST):
    os.unlink(MOD_DST)
elif os.path.isdir(MOD_DST):
    # Windows refuses to delete a file that Herdr is reading; the copy below then writes over it
    shutil.rmtree(MOD_DST, ignore_errors=osdep.WINDOWS)
shutil.copytree(MOD_SRC, MOD_DST, dirs_exist_ok=True)
print(f"installed crew-hq mod tree to {MOD_DST}")

# 2. Backup and wire coordinator.json (removing separate skillshare-toggle and skillshare-panel UI)
if not os.path.isfile(LAYOUT):
    raise SystemExit(f"{LAYOUT} does not exist; run the friday-setup installer, it brings that layout")
with open(LAYOUT, encoding="utf-8") as f:
    doc = json.load(f)
if not herdr_layout.wire(doc):
    raise SystemExit("tabs-row not found in coordinator.json; the layout was left as it is")
if not os.path.exists(BACKUP):
    os.makedirs(os.path.dirname(BACKUP), exist_ok=True)
    shutil.copy2(LAYOUT, BACKUP)
    print(f"backed up layout to {BACKUP}")
with open(LAYOUT, "w", encoding="utf-8") as f:
    json.dump(doc, f, indent=2)
    f.write("\n")
print(f"updated {LAYOUT}: removed skillshare UI, wired crew-hq-toggle and crew-hq-panel")
