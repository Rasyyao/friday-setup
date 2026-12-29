// node --test test/host.test.mjs   How the mod starts programs on each system.
import test from "node:test";
import assert from "node:assert/strict";
import { world, cx, settle } from "./harness.mjs";
const host = await import("../host.js");

const HOST = `${process.env.HOME}/.config/crew/host.json`;
let calls;
const reset = (platform) => {
  calls = [];
  world.platform = platform;
  world.exec = async (...a) => { calls.push(a); return { code: 0, stdout: "", stderr: "" }; };
};

test("macOS starts crew and hc by path, and open for links", async () => {
  reset("macos");
  await host.crewExec(["ls"], { timeout: 5 });
  await host.hcExec(["get", "t1"]);
  host.openLink(cx, "https://example.com");
  host.openText(cx, "/a.md");
  await settle();
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [
    [`${process.env.HOME}/.local/bin/crew`, ["ls"]], [`${process.env.HOME}/.local/bin/hc`, ["get", "t1"]],
    ["/usr/bin/open", ["https://example.com"]], ["/usr/bin/open", ["-t", "/a.md"]]]);
});

test("Windows without host.json says what to do", async () => {
  reset("windows");
  world.files = {};
  await assert.rejects(host.crewExec(["ls"]), /install\.ps1/);
});

test("Windows starts crew through Python, so line breaks in arguments survive", async () => {
  reset("windows");
  world.files = { [HOST]: JSON.stringify({ python: "C:\\py\\python.exe", crew: "C:\\u\\crew" }) };
  await host.crewExec(["card", "add", "a\nb"], { timeout: 5 });
  await host.hcExec(["ls"]);
  const opened = [];
  host.openLink({ open_url: (u) => opened.push(u) }, "https://example.com");
  host.openText(cx, "C:\\a.md");
  await settle();
  assert.deepEqual(calls, [
    ["C:\\py\\python.exe", ["-X", "utf8", "C:\\u\\crew", "card", "add", "a\nb"], { timeout: 5 }], ["hc", ["ls"], undefined],
    ["C:\\py\\python.exe", ["-X", "utf8", "C:\\u\\crew", "open-text", "C:\\a.md"], { timeout: 10000 }]]);
  assert.deepEqual(opened, ["https://example.com"]);
});

test("paths", () => {
  assert.equal(host.baseName("C:\\code\\my-app\\"), "my-app");
  assert.equal(host.baseName("/code/my-app"), "my-app");
  assert.ok(host.samePath("C:\\Code\\App", "c:/code/app/", true));
  assert.ok(!host.samePath("/Code", "/code", false));
});
