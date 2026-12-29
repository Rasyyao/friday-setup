// node --test test/approvals.test.mjs   (APPROVALS_POPUP=<file> runs it against another copy of the popup)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { world, open, view, settle, tick, sleep, cx } from "./harness.mjs";

const screen = (name) => readFileSync(new URL(`./screens/${name}.txt`, import.meta.url), "utf8");
const ENTER = "ap-enter", ESC = "ap-esc";
let sent, terms, crew;

function setup(list) {
  sent = []; crew = [];
  terms = Object.fromEntries(list.map(([address, shown, state = "blocked", msg = ""]) => [address, { address, shown, state, msg, since: 1 }]));
  publish();
  world.onRun = (name, a) => { if (name === "terminal.send_key") press(a.terminal, a.keys); };
  world.exec = async (bin, args) => {
    const ok = (o) => ({ code: 0, stdout: typeof o === "string" ? o : JSON.stringify(o), stderr: "" });
    if (bin.endsWith("/crew")) { crew.push(args); return ok({ cards: world.cards ?? [], reviews: world.reviews ?? [] }); }
    const t = args.map((a) => terms[a]).find(Boolean);
    if (args[0] === "read") return ok(args.includes("--json") ? { text: t.shown, complete: true } : t.shown);
    if (args[0] === "get") return ok({ address: t.address, state: "live", status: { state: t.state, msg: t.msg }, status_ms: t.since });
    if (args[0] === "keys") press(t.address, args.at(-1));
    if (args[0] === "send") sent.push([t.address, "text", args.at(-1)]);
    return ok("{}");
  };
}
function press(address, key) {
  sent.push([address, key]);
  const t = terms[address];
  if (t.next) { t.shown = t.next; t.next = null; }
}
function publish() {
  world.terminals = Object.values(terms).map((t) => ({ address: t.address, name: `agent-${t.address}`, state: "live", status: t.state, report: { state: t.state, msg: t.msg }, status_ms: t.since, labels: { "crew.role": "worker" }, cwd: "/x/demo" }));
}
async function opened() { const p = await open(); await sleep(850); return p; }

test("1: when the shown agent stops waiting, no button acts on another agent", async () => {
  setup([["tA", screen("claude-permission")], ["tB", screen("claude-trust")]]);
  const p = await opened();
  terms.tA.state = "working"; publish();
  const v = view(p);
  for (const id of [ENTER, ESC]) if (v.has(id)) v.click(id);
  await settle();
  assert.deepEqual(sent, []);
  assert.match(view(p).text, /agent-tA no longer waits/);
  assert.equal(view(p).has("ap-stop"), false);
  view(p).click("ap-ag-tB"); await settle(); await sleep(850);
  view(p).click(ENTER); await settle();
  assert.deepEqual(sent, [["tB", "enter"]]);
});

test("2: buttons say what the key does", async () => {
  for (const [name, label] of [
    ["claude-trust", "Press Enter: No, exit"],
    ["claude-permission", "Press Enter: Yes"],
    ["claude-macos", "Press Enter: Open System Settings → Accessibility"],
    ["agy-permission", "Press Enter: Yes, run command"],
  ]) {
    setup([["tA", screen(name)]]);
    const v = view(await opened());
    assert.equal(v.label(ENTER), label, name);
    assert.equal(v.label(ESC), "Press Esc: cancel", name);
  }
});

test("2: no blind Enter when the highlighted option can't be read", async () => {
  const perm = screen("claude-permission");
  for (const shown of [
    "Overwrite config.json? [y/N]",
    perm.replace("❯", " "),
    perm.replace("   3. No", " ❯ 3. No"),
    perm.replace(" ❯ 1. Yes\n", ""),
    `${perm}\nsome later output\n`,
    "",
  ]) {
    setup([["tA", shown]]);
    const v = view(await opened());
    assert.equal(v.has(ENTER), false, shown.slice(-120));
    assert.equal(v.has("ap-focus2"), true);
  }
});

test("3: a prompt that changed since it was shown gets no key", async () => {
  setup([["tA", screen("claude-permission")]]);
  const p = await opened();
  terms.tA.shown = screen("claude-permission").replace("rm -rf dist", "rm -rf ~");
  view(p).click(ENTER); await settle();
  assert.deepEqual(sent, []);
  assert.match(view(p).text, /Nothing sent/);
  assert.match(view(p).text, /rm -rf ~/);
});

test("3: an agent that no longer waits gets no key, even before the window knows", async () => {
  setup([["tA", screen("claude-permission")]]);
  const p = await opened();
  terms.tA.state = "working";
  view(p).click(ENTER); await settle();
  assert.deepEqual(sent, []);
});

test("3: the same text asked again is a new prompt", async () => {
  setup([["tA", screen("claude-permission")]]);
  const p = await opened();
  terms.tA.since = 2;
  view(p).click(ENTER); await settle();
  assert.deepEqual(sent, []);
});

test("3: a double click answers one prompt", async () => {
  for (const gap of [0, 650]) {
    setup([["tA", screen("claude-permission")]]);
    terms.tA.next = screen("claude-trust");
    const p = await opened();
    const before = view(p);
    before.click(ENTER);
    await sleep(gap);
    before.click(ENTER);
    if (view(p).has(ENTER)) view(p).click(ENTER);
    await settle();
    assert.deepEqual(sent, [["tA", "enter"]], `gap ${gap}`);
  }
});

test("4: no reply to a stopped agent that shows a menu, because it ends with Enter", async () => {
  setup([["tA", screen("claude-limit"), "error", "You've hit your limit"]]);
  const p = await opened();
  p.replyInput.set_value("continue");
  assert.equal(view(p).has("ap-send"), false);
  p.sendReply(cx); await settle();
  assert.deepEqual(sent, []);
});

test("4: a stopped agent is not an approval", async () => {
  setup([["tA", screen("claude-limit-idle"), "error", "You've hit your limit · resets 3am"]]);
  const p = await opened(), v = view(p);
  assert.equal(v.has(ENTER), false);
  assert.equal(v.has(ESC), false);
  assert.match(v.text, /Agents needing approval \(0\)/);
  assert.match(v.text, /USAGE LIMIT/);
  assert.match(v.text, /stopped: You've hit your limit/);
  p.replyInput.set_value("continue");
  v.click("ap-send"); await settle();
  assert.deepEqual(sent, [["tA", "text", "continue"]]);
  p.replyInput.set_value("again"); await sleep(850);
  terms.tA.state = "working";
  p.sendReply(cx); await settle();
  assert.equal(sent.length, 1);
  assert.equal(p.replyInput.value(), "again");
});

test("5: a long command is shown whole, and hidden lines are reported", async () => {
  const command = Array.from({ length: 60 }, (_, i) => `   echo step-${i}`).join("\n");
  setup([["tA", screen("claude-permission").replace(/ {3}rm -rf dist.*/, command)], ["tB", screen("agy-permission")]]);
  const p = await opened();
  assert.match(view(p).text, /echo step-0\n/);
  assert.match(view(p).text, /echo step-59\n/);
  assert.doesNotMatch(view(p).text, /hides/);
  view(p).click("ap-ag-tB"); await settle();
  assert.match(view(p).text, /hides 36 lines/);
});

test("6: agents appear and leave while the popup is open", async () => {
  setup([]);
  const p = await open();
  assert.match(view(p).text, /No approvals waiting/);
  setup([["tA", screen("claude-permission")]]);
  await tick();
  assert.equal(view(p).label(ENTER), "Press Enter: Yes");
  terms.tC = { address: "tC", shown: screen("claude-trust"), state: "blocked", msg: "", since: 1 }; publish();
  assert.equal(view(p).has("ap-ag-tC"), true);
  delete terms.tC; publish();
  assert.equal(view(p).has("ap-ag-tC"), false);
});

test("7: cards still move, and posting a review still takes two clicks", async () => {
  world.cards = [{ id: 9, col: "review", title: "T", project: "p" }];
  world.reviews = [{ id: 4, state: "ready", repo: "a/b", number: 1, title: "R" }];
  setup([]);
  const p = await open();
  view(p).click("ap-cdone-9"); await settle();
  assert.deepEqual(crew.filter((a) => a[0] === "card"), [["card", "move", "9", "done"]]);
  view(p).click("ap-rva-4"); await settle();
  assert.equal(crew.some((a) => a[0] === "review"), false);
  view(p).click("ap-rvy-4"); await settle();
  assert.deepEqual(crew.filter((a) => a[0] === "review"), [["review", "post", "4", "--approve"]]);
  world.cards = world.reviews = undefined;
});
