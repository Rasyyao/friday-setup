"""Windows code paths, checked on any system by pretending. This does NOT prove that they work on a real PC: see WINDOWS-TEST.md.

Run from the repo folder: python3 -m unittest discover -s tests
"""
import ntpath, os, subprocess, sys, tempfile, types, unittest
from unittest import mock
import xml.etree.ElementTree as ET

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(REPO, "crew", "lib"), os.path.join(REPO, "setup")]
from crewhq import osdep, runner, util
import install

HOME = r"C:\Users\Budi Setiawan"
ENV = {"LOCALAPPDATA": HOME + r"\AppData\Local", "USERPROFILE": HOME, "ProgramFiles": r"C:\Program Files",
       "USERDOMAIN": "PC", "USERNAME": "Budi Setiawan", "PATH": r"C:\Windows\system32;C:\Windows"}
PYTHON = ENV["LOCALAPPDATA"] + r"\Programs\Python\Python313\python.exe"


class PretendWindows(unittest.TestCase):
    """Windows flags, backslash paths and ';' in PATH, only while a test runs."""

    def setUp(self):
        for patch in (mock.patch.object(osdep, "WINDOWS", True), mock.patch.object(osdep, "MACOS", False),
                      mock.patch.object(osdep, "NO_WINDOW", 0x08000000), mock.patch.object(osdep.os, "path", ntpath),
                      mock.patch.object(osdep.os, "pathsep", ";"), mock.patch.object(osdep, "home", lambda: HOME),
                      mock.patch.object(sys, "executable", PYTHON), mock.patch.dict(os.environ, ENV, clear=True)):
            patch.start()
            self.addCleanup(patch.stop)


class Paths(PretendWindows):
    def test_path_uses_semicolons_and_windows_folders(self):
        with mock.patch.object(ntpath, "isdir", lambda p: p.endswith((r"agy\bin", "herdr-core"))):
            parts = osdep.tool_path().split(";")
        self.assertEqual(parts, [HOME + r"\.local\bin", r"C:\Windows\system32", r"C:\Windows",
                                 HOME + r"\AppData\Local\Programs\herdr-core", HOME + r"\AppData\Local\agy\bin"])

    def test_crew_starts_through_python(self):
        self.assertEqual(osdep.script_cmd("crew"), [PYTHON, "-X", "utf8", HOME + r"\.config\crew\bin\crew"])

    def test_windowless_python_still_names_the_console_one(self):
        with mock.patch.object(sys, "executable", PYTHON.replace("python.exe", "pythonw.exe")):
            self.assertEqual(osdep.console_python(), PYTHON)

    def test_shims(self):
        files = osdep.windows_shims()
        self.assertEqual(sorted(files), ["crew", "crew.cmd", "friday", "friday.cmd"])
        self.assertEqual(files["crew.cmd"].decode(), '@echo off\r\n"%LOCALAPPDATA%\\Programs\\Python\\Python313\\python.exe" -X utf8 '
                                                     '"%USERPROFILE%\\.config\\crew\\bin\\crew" %*\r\n')
        self.assertEqual(files["friday"].decode(), "#!/bin/sh\nexec 'C:/Users/Budi Setiawan/AppData/Local/Programs/Python/Python313/python.exe' "
                                                   "-X utf8 'C:/Users/Budi Setiawan/.config/crew/bin/friday' \"$@\"\n")

    def test_statusline_has_no_backslash(self):
        for on in (True, False):
            self.assertNotIn("\\", osdep.statusline_command(on))

    def test_usagebar_runs_without_a_shell_script(self):
        command, env = osdep.usagebar_cmd()
        self.assertEqual(command, [HOME + r"\.local\bin\usagebar.exe"])
        self.assertEqual(env["USAGEBAR_DISABLE_BROWSER_COOKIES"], "1")

    def test_shell_names(self):
        self.assertTrue(osdep.is_shell("pwsh.exe") and osdep.is_shell("PowerShell.EXE") and osdep.is_shell("cmd"))
        self.assertFalse(osdep.is_shell("claude.exe"))

    def test_user_path_is_extended_once(self):
        want = [HOME + r"\.local\bin"]
        new = install.add_to_path(r"C:\A;C:\B;", want)
        self.assertEqual(new, r"C:\A;C:\B;" + want[0])
        self.assertEqual(install.add_to_path(new, want), new)
        self.assertEqual(install.add_to_path(want[0].lower() + "\\", want), want[0].lower() + "\\")
        self.assertEqual(install.add_to_path("", want), want[0])


class Processes(PretendWindows):
    def test_reused_parent_pid_is_not_a_parent(self):
        table = osdep.parse_windows_processes("10 1 100\r\n11 10 200\r\n12 10 50\r\nnoise\r\n")
        self.assertEqual(table, {10: (0, 0, 100, ""), 11: (10, 0, 200, ""), 12: (0, 0, 50, "")})

    def test_netstat_in_another_language(self):
        text = ("  Proto  Lokale Adresse  Remoteadresse  Status  PID\r\n"
                "  TCP    0.0.0.0:5173   0.0.0.0:0   ABH\xd6REN   11\r\n  TCP    [::]:5173   [::]:0   ABH\xd6REN   11\r\n"
                "  TCP    127.0.0.1:5173 127.0.0.1:60000 HERGESTELLT 11\r\n  TCP 127.0.0.1:8000 0.0.0.0:0 LISTENING 99\r\n"
                "  UDP    0.0.0.0:5353   *:*   11\r\n")
        self.assertEqual(osdep.parse_netstat(text, {11}), {5173: 11})

    def test_runner_finds_children_and_ports(self):
        out = {"powershell.exe": "10 1 100\n11 10 200\n12 11 300\n50 1 100\n", "netstat": "TCP 127.0.0.1:3000 0.0.0.0:0 LISTENING 12\n"}
        with mock.patch.object(runner, "run", lambda args, **k: subprocess.CompletedProcess(args, 0, out[args[0]], "")):
            table = runner._processes()
            pids = runner.tree("abc", 10, table)
            self.assertEqual(sorted(pids), [10, 11, 12])
            self.assertEqual(runner._listening(set(pids)), {3000: 12})

    def test_launch_has_no_unix_env_program(self):
        calls = []

        def hc(*args, **_):
            calls.append(args)
            raise util.CrewError("stop here")
        with mock.patch.object(runner, "_hc", hc), mock.patch.object(runner, "_terminals", lambda: []), \
                mock.patch.object(osdep, "find_tool", lambda n: rf"C:\nodejs\{n}.cmd"):
            with self.assertRaises(util.CrewError):
                runner._launch(r"C:\code\app", "x", ["npm", "run", "dev"])
        self.assertEqual(calls[-1][-4:], ("--", r"C:\nodejs\npm.cmd", "run", "dev"))

    def test_folder_walk_stops_at_the_drive(self):
        with mock.patch.object(runner, "detect", lambda f: {"options": [], "compose": [], "folder": f}), mock.patch.object(ntpath, "isdir", lambda p: True), \
                mock.patch.object(ntpath, "realpath", lambda p, **k: p), mock.patch.object(ntpath, "exists", lambda p: False), \
                mock.patch.object(runner, "_git_root", lambda f: "D:\\"):
            runner.projects_for("D:\\a\\b")  # would loop forever without the check


class Schedule(PretendWindows):
    def test_task(self):
        root = ET.fromstring(osdep.sync_task_xml(10).split("?>", 1)[1])
        ns = {"t": "http://schemas.microsoft.com/windows/2004/02/mit/task"}
        text = lambda path: root.find(".//t:" + path, ns).text
        self.assertEqual(text("Interval"), "PT10M")
        self.assertEqual(text("RunLevel"), "LeastPrivilege")
        self.assertEqual(text("UserId"), r"PC\Budi Setiawan")
        self.assertTrue(text("Command").endswith("pythonw.exe"))
        self.assertEqual(text("Arguments"), '-X utf8 "' + HOME + r'\.config\crew\bin\sync-hidden.pyw"')

    def test_schtasks_call(self):
        calls = []
        real = tempfile.mkstemp(suffix=".xml")
        with mock.patch.object(osdep.tempfile, "mkstemp", lambda **k: real), mock.patch.object(osdep.os, "makedirs"), \
                mock.patch.object(osdep.subprocess, "run", lambda a, **k: calls.append((a, k)) or subprocess.CompletedProcess(a, 0, "", "")):
            worked, _ = osdep.install_sync(5)
        self.assertTrue(worked)
        self.assertEqual(calls[0][0][:5], ["schtasks", "/Create", "/TN", "Crew GitHub Sync", "/XML"])
        self.assertEqual(calls[0][1]["creationflags"], 0x08000000)


class Imports(unittest.TestCase):
    def test_no_unix_modules_needed(self):
        code = """
import os, sys, subprocess, tempfile, shutil, webbrowser, sqlite3, datetime, uuid, urllib.request
for name in ("fcntl", "termios", "tty", "pwd", "grp", "resource"): sys.modules[name] = None
del os.getuid, os.uname, os.killpg, os.getpgid
import signal; del signal.SIGKILL
os.name = "nt"
import importlib
for f in sorted(os.listdir(sys.argv[1] + "/crewhq")):
    if f.endswith(".py") and f not in ("__init__.py", "test_runner.py"): importlib.import_module("crewhq." + f[:-3])
from crewhq import osdep
assert osdep.WINDOWS and osdep.lock_owner()
"""
        lib = os.path.join(REPO, "crew", "lib")
        r = subprocess.run([sys.executable, "-B", "-c", code, lib], capture_output=True, text=True, env={**os.environ, "PYTHONPATH": lib})
        self.assertEqual((r.returncode, r.stderr), (0, ""))

    def test_msvcrt_lock_waits(self):
        tries = []

        def locking(*_):
            tries.append(1)
            if len(tries) < 3:
                raise OSError(36, "deadlock avoided")
        fake = types.SimpleNamespace(LK_LOCK=1, locking=locking)
        with mock.patch.object(osdep, "WINDOWS", True), mock.patch.dict(sys.modules, {"msvcrt": fake}), tempfile.TemporaryFile("w") as f:
            osdep.lock_file(f)
        self.assertEqual(len(tries), 3)


if __name__ == "__main__":
    unittest.main()
