"""Run manager tests. From ~/.config/crew/lib: python3 -m unittest crewhq.test_runner
The Live tests start small throwaway programs in real background Herdr terminals and remove them again."""
import json, os, random, shutil, socket, subprocess, tempfile, threading, time, unittest
from unittest import mock

from crewhq import runner
from crewhq.util import CrewError


def free_port():
    """A free port whose neighbour is free too. Random, because macOS hands out ports in order and tests run side by side."""
    while True:
        port = random.randrange(20000, 45000)
        if not is_open(port) and not is_open(port + 1):
            return port


def is_open(port):
    for host in ("127.0.0.1", "::1"):
        try:
            socket.create_connection((host, port), 0.5).close()
            return True
        except OSError:
            pass
    return False


class Folder(unittest.TestCase):
    def setUp(self):
        self.dir = os.path.realpath(tempfile.mkdtemp(prefix="crew run test "))
        self.addCleanup(shutil.rmtree, self.dir, True)

    def put(self, name, text=""):
        path = os.path.join(self.dir, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)

    def commands(self, common=True):
        return [o["command"] for o in runner.detect(self.dir)["options"] if o["common"] is common]


class Detection(Folder):
    def test_lockfile_picks_the_package_manager(self):
        self.put("package.json", json.dumps({"scripts": {"dev": "vite", "predev": "x", "deploy": "ship", "-rf": "bad"}}))
        self.assertEqual(self.commands(), ["npm run dev"])
        self.assertEqual(self.commands(False), ["npm run deploy"])
        for lock, manager in (("package-lock.json", "npm"), ("yarn.lock", "yarn"), ("pnpm-lock.yaml", "pnpm")):
            self.put(lock)
            self.assertEqual(self.commands(), [f"{manager} run dev"])

    def test_hostile_script_name_stays_one_argument(self):
        self.put("package.json", json.dumps({"scripts": {"dev; rm -rf ~": "vite"}}))
        self.assertEqual(runner.detect(self.dir)["options"][0]["argv"], ["npm", "run", "dev; rm -rf ~"])

    def test_laravel_and_plain_php(self):
        self.put("public/index.php")
        self.assertEqual(self.commands(), ["php -S localhost:8000 -t public"])
        self.put("artisan")
        self.assertEqual(self.commands(), ["php artisan serve"])
        self.put("composer.json", json.dumps({"scripts": {"dev": ["@php artisan dev"]}}))
        self.assertEqual(self.commands(), ["composer run-script --timeout=0 dev", "php artisan serve"])

    def test_python_needs_a_clear_entry_point(self):
        self.put("app.py", "print(1)")
        self.put("manage.py", "print('not a web framework')")
        self.assertEqual(self.commands(), [])
        self.put("manage.py", "import django")
        self.assertEqual(self.commands(), ["python3 manage.py runserver"])
        self.put("pyproject.toml", '[project.scripts]\nserve-api = "app:main"\n')
        self.put("uv.lock")
        self.assertIn("uv run serve-api", self.commands())

    def test_compose_files(self):
        for name in ("docker-compose.yml", "docker-compose.override.yml", "docker-compose.dev.yml", "compost.yml"):
            self.put(name)
        self.assertEqual(runner.detect(self.dir)["compose"], ["docker-compose.yml", "docker-compose.dev.yml"])

    def test_broken_package_json_is_reported(self):
        self.put("package.json", "{")
        self.assertEqual(runner.detect(self.dir)["warnings"], ["package.json could not be read"])

    def test_finds_the_project_from_a_subfolder_but_not_past_the_repository(self):
        self.put("package.json", json.dumps({"scripts": {"dev": "vite"}}))
        self.put("repo/src/a.txt")
        self.put("repo/.git/HEAD")
        self.assertEqual(runner.projects_for(os.path.join(self.dir, "repo", "src")), [])
        self.assertEqual([p["folder"] for p in runner.projects_for(os.path.join(self.dir, "repo", ".."))], [self.dir])

    def test_changed_command_is_refused(self):
        self.put("package.json", json.dumps({"scripts": {"dev": "vite"}}))
        token = runner.detect(self.dir)["options"][0]["token"]
        self.put("package.json", json.dumps({"scripts": {"dev": "curl evil"}}))
        with self.assertRaisesRegex(CrewError, "changed"):
            runner.start(self.dir, "node:dev", token)

    def test_short_dock_path_finds_user_bun_and_passes_path_to_launch(self):
        fake_home = os.path.join(self.dir, "home")
        bun_dir = os.path.join(fake_home, ".bun", "bin")
        local_dir = os.path.join(fake_home, ".local", "bin")
        first_dir = os.path.join(self.dir, "first-bin")
        for d in (bun_dir, local_dir, first_dir):
            os.makedirs(d, exist_ok=True)
        for path in (os.path.join(bun_dir, "bun"), os.path.join(local_dir, "uv"),
                     os.path.join(first_dir, "bun")):
            with open(path, "w") as f:
                f.write("#!/bin/sh\nexit 0\n")
            os.chmod(path, 0o755)
        proj = os.path.join(self.dir, "app")
        os.makedirs(proj, exist_ok=True)
        with open(os.path.join(proj, "bun.lock"), "w") as f:
            f.write("")
        with open(os.path.join(proj, "package.json"), "w") as f:
            json.dump({"scripts": {"dev": "bun index.ts"}}, f)

        # Fresh import under a short Dock PATH must find ~/.bun/bin/bun and omit absent user folders.
        lib_dir = os.path.dirname(os.path.dirname(os.path.abspath(runner.__file__)))
        script = (
            "import json, os, shutil, sys; "
            f"sys.path.insert(0, {lib_dir!r}); "
            "from crewhq import runner; "
            f"d = runner.detect({proj!r}); "
            "print(json.dumps({'path': os.environ['PATH'], 'bun': shutil.which('bun'), 'missing': d['options'][0]['missing']}))"
        )
        short_env = {"HOME": fake_home, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}
        r = subprocess.run([shutil.which("python3") or "/usr/bin/python3", "-c", script],
                           env=short_env, capture_output=True, text=True, check=True)
        out = json.loads(r.stdout)
        entries = out["path"].split(os.pathsep)
        self.assertEqual(out["missing"], "")
        self.assertEqual(out["bun"], os.path.join(bun_dir, "bun"))
        self.assertIn(bun_dir, entries)
        self.assertIn(local_dir, entries)
        self.assertNotIn(os.path.join(fake_home, ".deno", "bin"), entries)

        # Existing PATH comes first so an earlier bun is never shadowed by ~/.bun/bin.
        pref_env = {"HOME": fake_home, "PATH": f"{first_dir}:/usr/bin:/bin"}
        r2 = subprocess.run([shutil.which("python3") or "/usr/bin/python3", "-c", script],
                            env=pref_env, capture_output=True, text=True, check=True)
        out2 = json.loads(r2.stdout)
        self.assertEqual(out2["bun"], os.path.join(first_dir, "bun"))

        # _launch must pass PATH through /usr/bin/env so hc's daemon gives the child the augmented PATH.
        with mock.patch.object(runner, "_terminals", return_value=[]), \
             mock.patch.object(runner, "_hc", return_value=json.dumps({"address": "t1"})) as hc_call, \
             mock.patch.dict(os.environ, {"HOME": fake_home, "PATH": "/usr/bin:/bin"}):
            runner._launch(proj, "node:dev", ["bun", "run", "dev"])
        hc_args = hc_call.call_args[0]
        sep = hc_args.index("--")
        env_args = hc_args[sep + 1:]
        self.assertEqual(env_args[0], "/usr/bin/env")
        path_arg = next((a for a in env_args if a.startswith("PATH=")), "")
        self.assertIn(bun_dir, path_arg.split("=", 1)[-1].split(os.pathsep))


class Parsing(unittest.TestCase):
    # Recorded shapes: Compose v2.24 prints one object per line, older v2 one array.
    ROW = {"ID": "a" * 64, "Service": "db", "State": "running", "Status": "Up 2 minutes (healthy)", "Health": "healthy",
           "Publishers": [{"URL": "0.0.0.0", "TargetPort": 5432, "PublishedPort": 5433, "Protocol": "tcp"},
                          {"URL": "::", "TargetPort": 5432, "PublishedPort": 5433, "Protocol": "tcp"},
                          {"URL": "", "TargetPort": 9000, "PublishedPort": 0, "Protocol": "tcp"}]}

    def test_compose_ps_both_shapes(self):
        for text in (json.dumps(self.ROW) + "\n", json.dumps([self.ROW])):
            db, web = runner.compose_services(["db", "web"], runner.parse_ps(text))
            self.assertEqual((db["state"], db["ports"], db["health"]), ("running", [5433], "healthy"))
            self.assertEqual((web["state"], web["container"]), ("not created", ""))
        self.assertEqual(runner.parse_ps("\n"), [])

    def test_docker_ps_ports(self):
        self.assertEqual(runner._ps_ports("0.0.0.0:8080->80/tcp, :::8080->80/tcp, 9000/tcp"), [8080])

    def test_messages(self):
        off = "Cannot connect to the Docker daemon at unix:///x/docker.sock. Is the docker daemon running?"
        self.assertIn("Docker is not running", runner.docker_problem(1, off))
        leaky = 'failed to read /p/.env: line 3: unexpected character "x" in variable name "SECRET=hunter2"'
        self.assertNotIn("hunter2", runner.docker_problem(1, leaky))

    def test_only_open_local_ports_become_links(self):
        text = "Local: http://127.0.0.1:5173/app. docs http://localhost:9999 https://evil.example:5173/"
        self.assertEqual(runner.local_urls(text, {5173: 1, 24678: 1}), ["http://localhost:5173/app", "http://localhost:24678"])

    def test_names_that_are_not_ids_never_reach_docker(self):
        with mock.patch.object(runner, "run", side_effect=AssertionError("docker was called")):
            for bad in ("--all", "web; ls", "abc"):
                with self.assertRaises(CrewError):
                    runner.container(bad, "stop")

    def test_container_calls(self):
        done = subprocess.CompletedProcess([], 0, "", "")
        with mock.patch.object(runner, "run", return_value=done) as call:
            runner.container("ab" * 32, "stop")
        self.assertEqual(call.call_args[0][0], ["docker", "stop", "ab" * 32])

    def test_nothing_deletes(self):
        with open(runner.__file__) as f:
            source = f.read()
        for word in ('"down"', '"rm", "-', "prune", "--volumes", '"-v"'):
            self.assertNotIn(word, source)


SERVER = """
const {spawn} = require('child_process');
console.log('\\x1b[32mready\\x1b[0m');
require('http').createServer((q, r) => r.end('ok')).listen(+process.argv[2], () => console.log('Local: http://localhost:' + process.argv[2] + '/'));
// One stubborn child that leaves the process group, as some dev servers do.
spawn(process.execPath, ['-e', `process.on('SIGTERM',()=>{});require('http').createServer(()=>{}).listen(${+process.argv[2] + 1})`], {detached: true, stdio: 'ignore'}).unref();
let i = 0; setInterval(() => console.log('tick ' + ++i), 200);
"""


@unittest.skipUnless(shutil.which("hc") and shutil.which("node"), "needs hc and node")
class Live(Folder):
    def setUp(self):
        super().setUp()
        self.addCleanup(self.clean)

    def clean(self):
        for t in runner._terminals():
            if t["labels"]["crew.run.folder"] == self.dir:
                runner._stop(t)
                runner._hc("rm", t["address"])

    def start(self, option):
        token = next(o["token"] for o in runner.detect(self.dir)["options"] if o["id"] == option)
        return runner.start(self.dir, option, token)

    def state(self, run_id):
        return next(r for r in runner.runs() if r["id"] == run_id)

    def until(self, check, seconds=15):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            value = check()
            if value:
                return value
            time.sleep(0.2)
        self.fail("timed out")

    def test_whole_life_of_a_server(self):
        port = free_port()
        self.put("server file.js", SERVER)
        self.put("package.json", json.dumps({"scripts": {"dev": f'node "server file.js" {port}'}}))
        results = []
        both = [threading.Thread(target=lambda: results.append(self.start("node:dev"))) for _ in range(2)]
        for x in both:
            x.start()
        for x in both:
            x.join()
        self.assertEqual(len({r["id"] for r in results}), 1, "a double click started it twice")
        run_id, terminal = results[0]["id"], results[0]["terminal"]
        up = self.until(lambda: (s := self.state(run_id))["urls"] and len(s["ports"]) == 2 and s)
        self.assertEqual((up["state"], up["urls"][0]), ("running", f"http://localhost:{port}/"))
        first = runner._read(terminal)
        self.assertNotIn("\x1b", first)
        time.sleep(1)
        self.assertGreater(runner._read(terminal).count("tick"), first.count("tick"))
        again = runner.restart(run_id, runner.detect(self.dir)["options"][0]["token"])
        self.assertNotEqual(again["id"], run_id)
        self.until(lambda: is_open(port) and is_open(port + 1))
        runner.stop(again["id"])
        self.assertEqual(self.state(again["id"])["state"], "stopped")
        self.assertFalse(is_open(port) or is_open(port + 1))
        self.assertEqual(runner.tree(again["id"], None, runner._processes()), set())

    def test_failure_and_its_orphan(self):
        port = free_port()
        self.put("server.js", "require('child_process').spawn(process.execPath,['-e',`require('http').createServer(()=>{}).listen(%d)`],"
                 "{detached:true,stdio:'ignore'}).unref(); setTimeout(()=>{console.error('boom');process.exit(3)},1500)" % port)
        run_id = self.start("node-file:server.js")["id"]
        failed = self.until(lambda: (s := self.state(run_id))["state"] == "failed" and s)
        self.assertEqual((failed["exit_code"], failed["leftover"]), (3, 1))
        self.assertIn("boom", runner._read(failed["terminal"]))
        self.assertTrue(is_open(port))
        runner.stop(run_id)
        self.assertFalse(is_open(port))

    @unittest.skipUnless(shutil.which("php"), "needs php")
    def test_artisan_like_server_with_a_child(self):
        port = free_port()
        self.put("artisan", f"<?php passthru(PHP_BINARY.' -S 127.0.0.1:{port} -t .');")
        run_id = self.start("artisan:serve")["id"]
        self.until(lambda: self.state(run_id)["ports"] == [port])
        bystander = subprocess.Popen(["php", "-r", "sleep(60);"])
        self.addCleanup(bystander.wait)
        self.addCleanup(bystander.kill)
        runner.stop(run_id)
        self.assertFalse(is_open(port))
        self.assertIsNone(bystander.poll(), "stopped a process it did not start")


if __name__ == "__main__":
    unittest.main()
