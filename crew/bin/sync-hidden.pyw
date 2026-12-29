"""Task Scheduler starts this with pythonw.exe, which has no window. It gives crew one hidden console that gh, git and hc
share; without it each of them would flash a console window every few minutes."""
import os, subprocess, sys

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(here), "lib"))
from crewhq import osdep

logs = os.path.join(osdep.crew_base(), "logs")
os.makedirs(logs, exist_ok=True)
with open(os.path.join(logs, "sync.log"), "a", encoding="utf-8") as out, open(os.path.join(logs, "sync.err"), "a", encoding="utf-8") as err:
    sys.exit(subprocess.call([*osdep.script_cmd("crew"), "sync", "--quiet"], stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                             creationflags=osdep.NO_WINDOW))
