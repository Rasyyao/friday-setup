// node --test test/live.test.mjs
// Drives the popup against real hc terminals that only imitate prompts. It sees no other terminal, and removes its own.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { world, open, view, settle, sleep } from "./harness.mjs";

const LABEL = `crew.test=approvals-${process.pid}`;
const dir = mkdtempSync(join(tmpdir(), "approvals-"));
const here = (p) => new URL(p, import.meta.url).pathname;
const started = [];

const HC = `${process.env.HOME}/.local/bin/hc`;

world.exec = (bin, args) => new Promise((done) => {
  if (bin !== HC) return done({ code: 0, stdout: '{"cards":[],"reviews":[]}', stderr: "" });
  execFile(bin, args, { timeout: 20000 }, (e, stdout, stderr) => done({ code: e ? (e.code || 1) : 0, stdout, stderr }));
});
const hc = (...args) => world.exec(HC, args);

async function start(name, screen, ...more) {
  const log = join(dir, `${name}.log`);
  const r = await hc("run", "--bg", "--no-notify", "--label", LABEL, "python3", here("./imitate.py"), here(`./screens/${screen}.txt`), log, ...more);
  const address = JSON.parse(r.stdout).address;
  started.push(address);
  return { address, keys: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}
async function publish() {
  const own = JSON.parse((await hc("ls", "--json", "--label", LABEL)).stdout).terminals;
  world.terminals = await Promise.all(own.map(async (o) => {
    const t = JSON.parse((await hc("get", "--json", o.address)).stdout);
    return { ...t, report: t.status, status: t.status?.state };
  }));
}
after(async () => {
  for (const a of started) { await hc("kill", a); await hc("rm", a); }
  assert.deepEqual(JSON.parse((await hc("ls", "--all", "--json", "--label", LABEL)).stdout).terminals, []);
});

test("keys reach only the shown terminal, a changed prompt gets none, a limit gets a reply", async () => {
  const changed = join(dir, "changed.txt");
  writeFileSync(changed, readFileSync(here("./screens/claude-permission.txt"), "utf8").replace("rm -rf dist", "rm -rf /tmp/other"));
  const a = await start("a", "claude-permission", "--next", changed);
  const b = await start("b", "claude-trust");
  const c = await start("c", "agy-permission", "--next", here("./screens/claude-trust.txt"));
  const d = await start("d", "claude-limit-idle", "--state", "error", "--msg", "You've hit your limit · resets 3am");
  await sleep(1500);
  await publish();
  assert.deepEqual(world.terminals.map((t) => t.status).sort(), ["blocked", "blocked", "blocked", "error"]);

  const popup = await open();
  const show = async (t) => { view(popup).click(`ap-ag-${t.address}`); await settle(); await sleep(850); };

  await show(b);
  assert.equal(view(popup).label("ap-enter"), "Press Enter: No, exit");
  view(popup).click("ap-enter"); await settle();
  assert.deepEqual([a.keys(), b.keys(), c.keys(), d.keys()], [[], ["b'\\r'"], [], []]);

  await publish();
  assert.match(view(popup).text, /no longer waits/);
  assert.equal(view(popup).has("ap-enter"), false);

  await show(a);
  process.kill(JSON.parse((await hc("get", "--json", a.address)).stdout).pid, "SIGUSR1");
  await sleep(300);
  view(popup).click("ap-enter"); await settle();
  assert.deepEqual(a.keys(), []);
  assert.match(view(popup).text, /Nothing sent.*rm -rf \/tmp\/other/s);

  await show(c);
  view(popup).click("ap-enter"); view(popup).has("ap-enter") && view(popup).click("ap-enter");
  await sleep(700);
  view(popup).has("ap-enter") && view(popup).click("ap-enter");
  await settle();
  assert.deepEqual(c.keys(), ["b'\\r'"]);
  await sleep(850);
  view(popup).click("ap-esc"); await settle();
  assert.deepEqual(c.keys(), ["b'\\r'", "b'\\x1b'"]);

  await show(d);
  assert.equal(view(popup).has("ap-enter"), false);
  popup.replyInput.set_value("go on");
  view(popup).click("ap-send"); await settle();
  assert.match(d.keys().join(""), /go on/);
  assert.deepEqual(a.keys(), []);

  const refused = await hc("send", a.address, "hello");
  assert.notEqual(refused.code, 0, "hc refuses text for a blocked agent, so the popup offers no reply there");
  assert.deepEqual(a.keys(), []);
});
