"""The installer in temporary home folders. The scheduler and the real home are never touched."""
import contextlib, io, json, os, sys, tempfile, types, unittest
from unittest import mock

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(REPO, "crew", "lib"), os.path.join(REPO, "setup")]
from crewhq import osdep
import install


def read(path, mode="r"):
    with open(path, mode, encoding=None if "b" in mode else "utf-8") as f:
        return f.read()


def snapshot(home):
    found = {}
    for folder, _, files in os.walk(home):
        for name in files:
            path = os.path.join(folder, name)
            found[os.path.relpath(path, home)] = os.readlink(path) if os.path.islink(path) else read(path, "rb")
    return found


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = os.path.realpath(folder.name)
        env = {k: v for k, v in os.environ.items() if k not in ("CREW_HOME", "HERDR_APP_HOME")}
        patch = mock.patch.dict(os.environ, {**env, "HOME": self.home, "APPDATA": os.path.join(self.home, "AppData", "Roaming"),
                                             "LOCALAPPDATA": os.path.join(self.home, "AppData", "Local")}, clear=True)
        patch.start()
        self.addCleanup(patch.stop)

    def path(self, *parts):
        return os.path.join(self.home, *parts)

    def write(self, text, *parts):
        os.makedirs(os.path.dirname(self.path(*parts)), exist_ok=True)
        with open(self.path(*parts), "w", encoding="utf-8") as f:
            f.write(text)

    def json(self, *parts):
        with open(self.path(*parts), encoding="utf-8") as f:
            return json.load(f)

    def install(self, **options):
        one = install.Installer(service=False, **options)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            one.run()
        self.said = out.getvalue()
        return one


class Mac(Base):
    def setUp(self):
        super().setUp()
        for name, value in (("WINDOWS", False), ("NO_WINDOW", 0)):
            patch = mock.patch.object(osdep, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def test_dry_run_writes_nothing(self):
        self.install(dry=True)
        self.assertEqual(os.listdir(self.home), [])

    def test_second_run_changes_nothing(self):
        self.install()
        before = snapshot(self.home)
        self.assertEqual(self.install().changed, [])
        self.assertEqual(snapshot(self.home), before)
        self.assertNotIn("{{", read(self.path(".config", "skillshare", "config.yaml")))

    def test_what_the_person_has_is_kept(self):
        self.write("not a database", ".config", "crew", "crew.db")
        self.write('{"max_workers": 2, "sync_interval_min": 15}', ".config", "crew", "config.json")
        self.write('{"model": "opus", "hooks": {"Stop": []}, "statusLine": {"command": "old"}}', ".claude", "settings.json")
        self.write("# Mine\nSpeak Indonesian.\n", ".claude", "CLAUDE.md")
        self.write('{"global": {"cmd-t": "mine"}, "mod:own": {"a": "b"}}', ".config", "herdr-app", "keys.json")
        self.write("old crew", ".local", "bin", "crew")
        one = self.install()
        self.assertEqual(read(self.path(".config", "crew", "crew.db")), "not a database")
        self.assertEqual(self.json(".config", "crew", "config.json")["max_workers"], 2)
        settings = self.json(".claude", "settings.json")
        self.assertEqual((settings["model"], settings["hooks"]), ("opus", {"Stop": []}))
        self.assertTrue(settings["statusLine"]["command"].endswith("crew statusline"))
        text = read(self.path(".claude", "CLAUDE.md"))
        self.assertTrue(text.startswith("# Mine\nSpeak Indonesian.") and install.TITLE in text)
        keys = self.json(".config", "herdr-app", "keys.json")
        self.assertEqual((keys["global"]["cmd-t"], keys["mod:own"]), ("mine", {"a": "b"}))
        self.assertIn("layout:coordinator", keys)
        saved = snapshot(one.backup)
        self.assertEqual(saved[os.path.join(".local", "bin", "crew")], b"old crew")
        self.assertIn(b'"old"', saved[os.path.join(".claude", "settings.json")])
        self.assertEqual(self.install().changed, [])

    def test_broken_settings_are_left_alone(self):
        self.write("{ // comment\n}", ".claude", "settings.json")
        self.install()
        self.assertEqual(read(self.path(".claude", "settings.json")), "{ // comment\n}")
        self.assertIn("not a valid JSON object", self.said)

    def test_other_coordinator_layouts(self):
        where = (".config", "herdr-app", "layouts")
        self.write('{"children": [{"id": "tabs-row", "children": [{"id": "tabs"}, {"id": "tabs-end"}]}], "id": "root"}', *where, "coordinator.json")
        self.install()
        row = self.json(*where, "coordinator.json")["children"][0]["children"]
        self.assertEqual([c["id"] for c in row], ["tabs", "crew-hq-run", "crew-hq-toggle", "tabs-end"])
        strange = '{"id": "root", "type": "row"}'
        self.write(strange, *where, "coordinator.json")
        self.install()
        self.assertEqual(read(self.path(*where, "coordinator.json")), strange)
        self.assertTrue(os.path.isfile(self.path(*where, "friday.json")))


class PretendWindows(Base):
    """The Windows branch of the installer, on this system's file system."""

    def setUp(self):
        super().setUp()
        store = self.registry = {"Path": r"C:\Windows"}

        def query(_key, name):
            if name not in store:
                raise FileNotFoundError(name)
            return store[name], 2
        registry = types.SimpleNamespace(HKEY_CURRENT_USER=1, REG_EXPAND_SZ=2, REG_SZ=1, CreateKey=lambda *_: contextlib.nullcontext(1),
                                         QueryValueEx=query, SetValueEx=lambda _k, name, _r, _t, value: store.__setitem__(name, value))
        for patch in (mock.patch.object(osdep, "WINDOWS", True), mock.patch.object(osdep, "MACOS", False),
                      mock.patch.dict(sys.modules, {"winreg": registry}),
                      mock.patch("ctypes.windll", mock.MagicMock(), create=True)):
            patch.start()
            self.addCleanup(patch.stop)

    def test_install_twice(self):
        self.install()
        self.assertFalse(any(os.path.islink(os.path.join(d, n)) for d, _, names in os.walk(self.home) for n in names))
        self.assertTrue(os.path.isfile(self.path(".local", "bin", "crew.cmd")))
        self.assertFalse(os.path.exists(self.path(".config", "agent-usage", "usagebar-no-cookies.sh")))
        keys = self.json(".config", "herdr-app", "keys.json")
        self.assertFalse({"global", "terminal"} & set(keys))
        self.assertEqual(self.json(".claude", "settings.json")["statusLine"]["command"], "~/.local/bin/crew.cmd statusline")
        self.assertTrue(self.json(".config", "crew", "host.json")["crew"].endswith("crew"))
        for mod in ("crew-hq", "skillshare"):
            self.assertTrue(self.json(".config", "herdr-app", "mods", mod, "usage", "local.json")["binary"].endswith("usagebar.exe"))
        self.assertTrue(os.path.isfile(self.path("AppData", "Roaming", "skillshare", "config.yaml")))
        self.assertIn(self.path(".local", "bin"), self.registry["Path"])
        self.assertEqual(self.registry["USAGEBAR_DISABLE_BROWSER_COOKIES"], "1")
        self.assertEqual(self.install().changed, [])

    def test_dry_run_writes_nothing(self):
        self.install(dry=True)
        self.assertEqual((os.listdir(self.home), self.registry), ([], {"Path": r"C:\Windows"}))


if __name__ == "__main__":
    unittest.main()
