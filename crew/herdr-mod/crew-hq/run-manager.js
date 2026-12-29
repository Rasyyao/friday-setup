// Run manager, shared by the Run control in the tab bar and run-popup.js. `crew run` does the work and keeps
// no state: every run is a labelled background terminal, so a reloaded mod just asks again what is there.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, layout, openOverlay, run, spaces, terminals, theme, window as herdrWindow } from "herdr";
import { crewExec } from "./host.js";

const BLOCK = "crew-hq-run";
const BLOCK_PX = 132;
const TICK_MS = 1000;

export const STATE_WORD = {
  stopped: "Stopped", starting: "Starting", running: "Running", failed: "Failed", finished: "Finished",
};
export const isLive = (r) => r?.state === "running" || r?.state === "starting";
const stop = (_e, cx) => cx.stop_propagation();

export function stateColor(t, state) {
  if (state === "running") return t.done;
  if (state === "starting" || state === "restarting") return t.working ?? t.accent;
  if (state === "failed" || state === "dead") return t.ansi1 ?? t.blocked;
  return t.dim ?? t.muted;
}

export async function crewRun(args, timeout = 30000) {
  const r = await crewExec(["run", ...args], { timeout });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().replace(/^crew: /, "") || `crew run exited ${r.code}`);
  return JSON.parse(r.stdout);
}

/** The local folder the owner is in, or null (nothing open, or a space on another machine). */
export function currentFolder() {
  const f = focused();
  const all = spaces() ?? [];
  const space = all.find((s) => s.id === f?.space) ?? all.find((s) => s.active);
  if (space?.machine || f?.terminal?.includes("/")) return null;
  return f?.cwd || space?.folder || null;
}

export function openRunPopup(folder) {
  openOverlay({
    mod: "crew-hq", kind: "dialog", modal: false, frame: "none", width: 0.88, height: 0.86,
    props: { role: "run-popup", folder },
  });
}

function findBlock(node) {
  if (node?.id === BLOCK) return node;
  for (const ch of node?.children ?? []) {
    const hit = findBlock(ch);
    if (hit) return hit;
  }
  return null;
}

/** Changes when a run starts, stops or ends, without asking the backend. */
function runsSignature() {
  return (terminals() ?? []).filter((x) => x.labels?.["crew.kind"] === "run")
    .map((x) => `${x.address}:${x.state}:${x.labels["crew.run.stopped"] ?? ""}`).join(" ");
}

export class RunControl {
  constructor(cx) {
    this.folder = null;
    this.projects = [];
    this.runs = [];
    this.asked = "";
    this.askedAt = 0;
    this.busy = false;
    this.error = null;
    cx.timer.every(TICK_MS, (cx) => this.tick(cx));
    this.tick(cx);
  }

  mine() {
    const folders = new Set(this.projects.map((p) => p.folder));
    return this.runs.filter((r) => folders.has(r.folder));
  }

  tick(cx) {
    if (this.busy || herdrWindow()?.visible === false) return;
    const folder = currentFolder();
    const want = `${folder}|${runsSignature()}`;
    const mine = this.mine();
    const every = mine.some((r) => r.state === "starting") ? 1500 : 15000;
    if (want === this.asked && Date.now() - this.askedAt < every) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const got = folder ? await crewRun(["ls", folder]) : { projects: [], runs: [] };
        this.projects = got.projects;
        this.runs = got.runs;
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.folder = folder;
        this.asked = want;
        this.askedAt = Date.now();
        this.busy = false;
        this.fit();
        cx.notify();
      }
    });
  }

  fit() {
    const node = findBlock(layout());
    const px = this.projects.length ? BLOCK_PX : 0;
    if (node && node.size?.px !== px) run("layout.resize", { id: BLOCK, px });
  }

  render() {
    const t = theme();
    if (!this.projects.length) return div().size_full().bg(t.chrome);
    const mine = this.mine(), live = mine.filter(isLive);
    const state = mine.some((r) => r.state === "failed") ? "failed"
      : live.some((r) => r.state === "starting") ? "starting" : live.length ? "running" : "stopped";
    const ports = live.flatMap((r) => r.ports);
    const label = state === "running"
      ? (live.length > 1 ? `${live.length} running` : ports.length ? `Running :${ports[0]}` : "Running")
      : state === "stopped" ? "Run" : STATE_WORD[state];
    const project = this.projects[0];
    const tip = this.error ? `Run manager: ${this.error}`
      : live.length ? live.map((r) => `${r.command}${r.ports.length ? `  :${r.ports.join(", :")}` : ""}`).join("\n")
      : `Commands and containers in ${project.name}`;
    return h_flex().size_full().pr(8).items_center().justify_end().bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().id("run-control").h(26).max_w(BLOCK_PX - 8).px(9).gap(7).items_center().rounded(6)
        .border_1().border_color(state === "failed" ? stateColor(t, state) : t.border).bg(t.raised)
        .text_size(12).font_medium().text_color(t.foreground)
        .cursor_pointer().hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
        .tooltip(tip)
        .on_mouse_down("left", stop)
        .on_click(() => openRunPopup(this.folder))
        .child(div().size(7).flex_none().rounded_full().bg(stateColor(t, state)))
        .child(div().min_w(0).truncate().child(label)));
  }
}
