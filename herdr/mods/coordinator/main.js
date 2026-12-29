// Friday Coordinator Sidebar: Friday orchestrator on top, Needs Review / Decision queue,
// and colorful dark worker cards grouped by project with role/status/decision badges.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  agents, checking, closeOverlay, focused, layout, notify, openOverlay,
  panes, props as blockProps, run, setAgentOrder, setShared, shared, settings, spaces, terminals, theme, window,
} from "herdr";
import { crewExec } from "./host.js";
import { age, coordinate, freeName, summary } from "./model.js";

const ICON = "mods/workspace-chrome";
const KINDS = [["claude", "Claude"], ["agy", "Antigravity"]];
const ROWS = "t3-agents.rows", ORDER = "t3.agentOrder";
const DISMISSED_KEY = "coordinator.dismissed.v1";
const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";

// High-contrast colorful dark badge palette (all WCAG AA >= 6.9:1 on #111318 / #151820)
const LIME = "#d9f94b";
const LIME_INK = "#111318";
const LIME_BG = "#1f2516";
const VIOLET = "#b794f6";
const EMERALD = "#34d399";
const AMBER = "#fbbf24";
const CYAN = "#38bdf8";
const CORAL = "#fb7185";

function stackOf(node) {
  if (node?.id === "sidebar-lists") return node;
  for (const c of node?.children ?? []) { const f = stackOf(c); if (f) return f; }
  return null;
}
const shownHere = () => stackOf(layout())?.active !== "inbox";

function programIcon(program, size, t) {
  if (!program?.icon) return svg("icons/agent.svg").size(size).flex_none().text_color(t.muted);
  return program.tint ? svg(program.icon).size(size).flex_none().text_color(t.foreground) : image(program.icon).w(size).h(size).flex_none();
}

function mark(t, status) {
  const slot = h_flex().w(14).h(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg(`${ICON}/spinner.svg`).size(12).text_color(AMBER).spin(900));
  if (status === "blocked" || status === "error") {
    const c = status === "error" ? CORAL : LIME;
    return slot.child(h_flex().size(14).items_center().justify_center().rounded(4).bg(c + "26").text_size(10).font_bold().text_color(c).child("!"));
  }
  const dot = div().size(7).rounded_full();
  return slot.child(status === "done" ? dot.bg(EMERALD) : dot.border(1.5).border_color(t.muted));
}

function outlineTag(label, color) {
  return h_flex().h(17).px(5).flex_none().items_center().rounded(3)
    .border_1().border_color(color).bg(color + "18")
    .font_family(mono()).text_size(9.5).font_semibold().text_color(color)
    .child(label);
}

function solidLimeTag(label) {
  return h_flex().h(17).px(6).flex_none().items_center().rounded(3)
    .bg(LIME).font_family(mono()).text_size(9.5).font_bold().text_color(LIME_INK)
    .child(label);
}

function roleTag(pos, worker) {
  if (!worker) return outlineTag("AGENT", CYAN);
  const p = (pos || "builder").toLowerCase();
  if (p === "tester") return outlineTag("TEST", AMBER);
  if (p === "researcher") return outlineTag("RESEARCH", CYAN);
  if (p === "reviewer") return outlineTag("REVIEW", CYAN);
  return outlineTag("BUILD", VIOLET);
}

function statusTag(status, t) {
  if (status === "done") return outlineTag("DONE", EMERALD);
  if (status === "working" || status === "starting") return outlineTag("WORKING", AMBER);
  if (status === "error") return outlineTag("ERROR", CORAL);
  if (status === "blocked") return outlineTag("BLOCKED", CORAL);
  return outlineTag("IDLE", t.muted);
}

const WORD = { working: "Working", blocked: "Needs you", error: "Failed", done: "Done", idle: "Idle", starting: "Starting" };

export default class Coordinator extends View {
  init(_props, cx) {
    this.role = blockProps()?.role ?? "sidebar";
    if (this.role === "worker-menu") {
      this.menu = blockProps();
      this.handle = cx.focus_handle();
      if (!checking()) this.handle.focus();
      return;
    }
    this.busy = null; this.confirm = null; this.hovered = null;
    this.reviewCards = []; this.readyReviews = [];
    try { this.folded = JSON.parse(localStorage.getItem("folded") ?? "{}") ?? {}; } catch { this.folded = {}; }
    if (checking()) return;
    this.loadReviewQueue(cx);
    cx.timer.every(12000, (cx) => { if (window()?.visible && shownHere()) this.loadReviewQueue(cx); });
    cx.timer.every(30000, (cx) => { if (window()?.visible && shownHere()) cx.notify(); });
    cx.timer.every(1000, () => this.publish());
  }

  openWorkerMenu(r) {
    openOverlay({
      mod: "coordinator",
      kind: "popup",
      frame: "none",
      at: "pointer",
      props: {
        role: "worker-menu",
        address: r.address,
        name: r.name,
        worker: Boolean(r.worker),
        hasPane: Boolean(r.pane),
        status: r.status,
      },
    });
  }

  renderWorkerMenu() {
    const t = theme(), m = this.menu ?? {};
    const close = () => { if (m.overlay) closeOverlay(m.overlay); };
    const item = (id, label, color, onClick) => h_flex().id(id).h(28).px(10).items_center().rounded(5)
      .text_size(12).text_color(color ?? t.foreground).cursor_pointer()
      .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);

    return v_flex().id("worker-ctx-menu").w(196).p(4).gap(2).rounded(8)
      .bg(t.popover ?? t.chrome).border_1().border_color(t.border).shadow_lg()
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { close(); cx.stop_propagation(); } })
      .child(div().px(10).py(4).font_family(mono()).text_size(11).text_color(t.muted).child(m.name || m.address || "worker"))
      .child(div().h(1).bg(t.border))
      .child(item("wm-open", m.hasPane ? "Focus terminal" : "Peek terminal", t.foreground, () => {
        close();
        run(m.hasPane ? "pane.focus" : "terminal.peek", { terminal: m.address });
      }))
      .child(item("wm-dismiss", "Dismiss from Needs Review", t.muted, () => {
        const cur = shared(DISMISSED_KEY) ?? {};
        setShared(DISMISSED_KEY, { ...cur, [m.address]: m.status || "blocked" });
        close();
      }))
      .child(item("wm-stop", m.worker ? "Close & stop worker" : "Kill terminal", CORAL, (cx) => {
        close();
        if (m.worker) {
          cx.spawn(async () => {
            const r = await crewExec(["stop", m.address], { timeout: 30000 });
            if (r.code !== 0) notify({ title: "Could not stop worker", body: (r.stderr || r.stdout).trim().slice(0, 200), level: "error" });
          });
        } else {
          run("terminal.kill", { terminal: m.address });
        }
      }));
  }

  loadReviewQueue(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(["snapshot", "--no-scan"], { timeout: 10000 });
        if (r.code !== 0) return;
        const snap = JSON.parse(r.stdout);
        this.reviewCards = (snap.cards ?? []).filter((c) => c.col === "review");
        this.readyReviews = (snap.reviews ?? []).filter((rv) => rv.state === "ready");
        cx.notify();
      } catch { /* keep last queue */ }
    });
  }

  data() { return coordinate({ spaces: spaces(), panes: panes(), agents: agents(), terminals: terminals() }); }

  publish() {
    if (!shownHere()) { this.order = null; return; }
    const { lead, projects } = this.data(), listed = new Set(agents().map((a) => a.address));
    const order = [lead?.address, ...projects.flatMap((p) => p.rows.map((r) => r.address))].filter((a) => listed.has(a));
    const rows = { order, view: focused()?.agent ?? null }, key = JSON.stringify(order);
    if (JSON.stringify(rows) !== JSON.stringify(shared(ROWS) ?? null)) setShared(ROWS, rows);
    if (key === this.order && shared(ORDER) === "lists") return;
    this.order = key;
    setAgentOrder(order);
    if (shared(ORDER) !== "lists") setShared(ORDER, "lists");
  }

  crew(cx, key, args, failed, after) {
    if (this.busy) return;
    this.busy = key; this.confirm = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(args, { timeout: 90000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().replace(/^crew: /, "") || `exit ${r.code}`);
        after?.(r.stdout);
      } catch (e) { notify({ title: failed, body: String(e?.message ?? e).slice(0, 300), level: "error" }); }
      finally { this.busy = null; cx.notify(); }
    });
  }

  spawn(cx, agent, project) {
    const name = freeName(agent, new Set(terminals().filter((t) => t.state === "live").map((t) => t.name)));
    this.crew(cx, `spawn-${project.id}`, ["spawn", agent, project.folder, name], "Could not start the worker",
      (text) => { const at = / is (\S+) on /.exec(text)?.[1]; if (at) run("terminal.peek", { terminal: at }); });
  }

  tool(t, id, glyph, label, action, color) {
    return h_flex().id(id).size(20).flex_none().items_center().justify_center().rounded(5).text_color(color ?? t.muted)
      .hover((s) => s.bg(t.selected).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", stop).on_click((e, cx) => { cx.stop_propagation(); action(cx); })
      .child(typeof glyph === "string" ? svg(glyph).size(13) : glyph);
  }

  heading(t, title, extra) {
    return h_flex().h(28).flex_none().pl(8).pr(4).items_center().justify_between()
      .text_size(11).font_semibold().text_color(t.muted).child(title).when(Boolean(extra), (el) => el.child(extra));
  }

  fridayCard(t, { lead, counts, workers }, now) {
    const starting = this.busy === "start", start = (_e, cx) => this.crew(cx, "start", ["start"], "Could not start Friday");
    if (!lead?.running) {
      return v_flex().id("lead").flex_none().p(10).gap(6).rounded(8).border_1().border_color(t.border).bg(t.background)
        .child(h_flex().gap(7).items_center()
          .child(svg("icons/agent.svg").size(15).text_color(LIME))
          .child(div().text_size(13.5).font_semibold().text_color(LIME).child("friday")))
        .child(div().text_size(11.5).line_height("16px").text_color(t.muted).child("Lead orchestrator for Claude Code and Gemini sub-agents."))
        .child(h_flex().id("lead-start").h(28).mt(2).items_center().justify_center().rounded(6).bg(LIME).text_color(LIME_INK)
          .text_size(12).font_semibold().cursor_pointer().hover((s) => s.opacity(0.9)).on_click(start)
          .child(starting ? "Starting Friday..." : lead ? "Restart friday" : "Start friday"));
    }

    const on = focused()?.terminal === lead.address;
    const alert = lead.status === "blocked" || lead.status === "error" || counts.blocked || counts.error;
    const engineLabel = lead.agentKind === "agy" ? "Gemini · Friday" : "Claude Code · Friday";

    return h_flex().id("lead").flex_none().rounded(8).overflow_hidden()
      .border_1().border_color(on ? LIME : alert ? CORAL : t.border)
      .bg(on ? LIME_BG : t.background)
      .cursor_pointer().hover((s) => s.bg(on ? LIME_BG : t.hover))
      .on_click(() => run("pane.focus", { terminal: lead.address }))
      .child(div().w(3).flex_none().bg(on ? LIME : alert ? CORAL : t.border))
      .child(v_flex().flex_1().min_w(0).p(9).gap(5)
        .child(h_flex().gap(7).items_center()
          .child(programIcon(lead.program, 15, t))
          .child(div().flex_1().min_w(0).truncate().text_size(13.5).font_semibold().text_color(LIME).child("friday"))
          .when(on, (el) => el.child(solidLimeTag("OPEN")))
          .when(lead.since !== null, (el) => el.child(div().flex_none().font_family(mono()).text_size(10.5).text_color(t.muted).child(age(now - lead.since))))
          .child(mark(t, lead.status)))
        .child(div().truncate().text_size(11.5).text_color(t.muted).child(engineLabel))
        .child(h_flex().flex_wrap().gap(5).items_center()
          .child(statusTag(lead.status, t))
          .when(Boolean(alert), (el) => el.child(solidLimeTag("DECISION")))
          .child(div().font_family(mono()).text_size(10.5).text_color(alert ? CORAL : t.muted).child(summary(counts, workers))))
        .when(Boolean(lead.detail), (el) => el.child(
          div().truncate().text_size(11).text_color(lead.status === "blocked" || lead.status === "error" ? CORAL : t.muted)
            .child(`-> ${lead.detail}`)
        )));
  }

  openApprovals() {
    openOverlay({
      mod: "crew-hq",
      kind: "dialog",
      modal: false,
      frame: "none",
      width: 0.82,
      height: 0.78,
      props: { role: "approvals-popup" },
    });
  }

  needsReviewSection(t, projects) {
    const dismissed = shared(DISMISSED_KEY) ?? {};
    const blockedWorkers = projects.flatMap((p) => p.rows
      .filter((r) => (r.status === "blocked" || r.status === "error") && dismissed[r.address] !== r.status)
      .map((r) => ({ ...r, project: p.name })));
    const total = blockedWorkers.length + this.reviewCards.length + this.readyReviews.length;
    if (!total) return null;

    return v_flex().flex_none().pt(4).gap(5)
      .child(h_flex().h(24).px(6).items_center().justify_between()
        .child(h_flex().gap(6).items_center()
          .child(div().text_size(11).font_semibold().text_color(LIME).child("NEEDS REVIEW"))
          .child(solidLimeTag(String(total))))
        .child(h_flex().id("nr-open-all").h(20).px(6).items_center().rounded(4).text_size(10.5).font_medium().text_color(LIME)
          .cursor_pointer().hover((s) => s.bg(t.selected)).on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); this.openApprovals(); }).child("Open popup")))
      .children(blockedWorkers.map((r) => h_flex().id(`nr-w-${r.address}`).rounded(7).overflow_hidden()
        .border_1().border_color(t.border).bg(t.background).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_mouse_down("right", (e, cx) => { cx.stop_propagation(); this.openWorkerMenu(r); })
        .on_click(() => run(r.pane ? "pane.focus" : "terminal.peek", { terminal: r.address }))
        .child(div().w(3).flex_none().bg(LIME))
        .child(v_flex().flex_1().min_w(0).px(8).py(6).gap(3)
          .child(h_flex().gap(5).items_center().justify_between()
            .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(r.name))
            .child(solidLimeTag("DECISION"))
            .child(this.tool(t, `nr-x-${r.address}`, `${ICON}/x.svg`, "Close and stop worker",
              (cx) => r.worker ? this.crew(cx, `nr-stop-${r.address}`, ["stop", r.address], "Could not stop worker") : run("terminal.kill", { terminal: r.address }), t.muted)))
          .child(div().truncate().text_size(11).text_color(CORAL).child(`-> ${r.detail || "Waiting for your decision"}`)))))
      .children(this.reviewCards.slice(0, 4).map((c) => h_flex().id(`nr-c-${c.id}`).rounded(7).overflow_hidden()
        .border_1().border_color(t.border).bg(t.background).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(() => openOverlay({ mod: "crew-hq", kind: "dialog", modal: false, frame: "none", width: 0.90, height: 0.86, props: { role: "board-popup", projectId: c.project_id } }))
        .child(div().w(3).flex_none().bg(CYAN))
        .child(v_flex().flex_1().min_w(0).px(8).py(6).gap(3)
          .child(h_flex().gap(6).items_center().justify_between()
            .child(div().font_family(mono()).text_size(11).text_color(CYAN).child(`#${c.id} · ${c.project}`))
            .child(outlineTag("REVIEW", CYAN)))
          .child(div().truncate().text_size(11.5).text_color(t.foreground).child(c.title)))))
      .children(this.readyReviews.slice(0, 3).map((rv) => h_flex().id(`nr-pr-${rv.id}`).rounded(7).overflow_hidden()
        .border_1().border_color(t.border).bg(t.background).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(() => { run("layout.show", { id: "crew-hq-panel" }); run("crew-hq.reviews"); })
        .child(div().w(3).flex_none().bg(LIME))
        .child(v_flex().flex_1().min_w(0).px(8).py(6).gap(3)
          .child(h_flex().gap(6).items_center().justify_between()
            .child(div().truncate().font_family(mono()).text_size(11).text_color(t.foreground).child(`${rv.repo}#${rv.number}`))
            .child(solidLimeTag("PR READY")))
          .child(div().truncate().text_size(11).text_color(t.muted).child(`-> ${rv.verdict || "ready"}: ${rv.title}`)))));
  }

  row(t, r, now) {
    const over = this.hovered === r.address, asking = this.confirm === r.address, on = r.focused || focused()?.terminal === r.address;
    const open = () => run(r.pane ? "pane.focus" : "terminal.peek", { terminal: r.address });
    const needsDecision = r.status === "blocked" || r.status === "error";
    const cardInReview = r.card && this.reviewCards.some((c) => String(c.id) === String(r.card));

    const tools = h_flex().flex_none().gap(2).items_center()
      .when(r.status === "working", (el) => el.child(this.tool(t, `pause-${r.address}`, div().size(8).rounded(2).bg(AMBER), "Interrupt this turn",
        (cx) => this.crew(cx, `row-${r.address}`, ["interrupt", r.address], "Could not interrupt the worker"))))
      .child(asking
        ? h_flex().id(`sure-${r.address}`).h(19).px(6).items_center().rounded(4).bg(CORAL + "28").text_color(CORAL).text_size(10.5).font_semibold().cursor_pointer()
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.crew(cx, `row-${r.address}`, ["stop", r.address], "Could not stop the worker"); }).child("Stop?")
        : this.tool(t, `stop-${r.address}`, `${ICON}/x.svg`, "Stop this worker", (cx) => { this.confirm = r.address; cx.notify(); }));

    const arrowLine = r.said || (r.detail && r.detail !== r.task ? r.detail : "");

    return h_flex().id(`agent-${r.address}`).flex_none().mb(4).ml(4 + 10 * (r.depth ?? 0)).rounded(7).overflow_hidden()
      .bg(on ? t.selected : t.background)
      .border_1().border_color(on ? LIME : t.border)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_mouse_down("right", (e, cx) => { cx.stop_propagation(); this.openWorkerMenu(r); })
      .on_click(open)
      .tooltip([r.name, WORD[r.status], r.task || r.detail].filter(Boolean).join(" · ").slice(0, 300))
      .on_hover((is, cx) => {
        if (is) this.hovered = r.address;
        else if (this.hovered === r.address) { this.hovered = null; this.confirm = null; }
        cx.notify();
      })
      .when(needsDecision || cardInReview, (el) => el.child(div().w(3).flex_none().bg(LIME)))
      .child(v_flex().flex_1().min_w(0).px(8).py(7).gap(4)
        .child(h_flex().gap(6).items_center()
          .child(programIcon(r.program, 14, t))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(r.name))
          .child(over && r.worker ? tools : div().flex_none().font_family(mono()).text_size(10.5).text_color(t.muted).child(r.since ? age(now - r.since) : ""))
          .child(mark(t, r.status)))
        .when(Boolean(r.task), (el) => el.child(
          div().truncate().text_size(11.5).text_color(t.muted).child(r.task)
        ))
        .child(h_flex().flex_wrap().gap(4).items_center()
          .child(roleTag(r.position, r.worker))
          .child(statusTag(r.status, t))
          .when(needsDecision, (el) => el.child(solidLimeTag("DECISION")))
          .when(!needsDecision && cardInReview, (el) => el.child(solidLimeTag("REVIEW")))
          .when(Boolean(r.card), (el) => el.child(div().font_family(mono()).text_size(10.5).text_color(t.muted).child(`#${r.card}`))))
        .when(Boolean(arrowLine), (el) => el.child(
          div().truncate().text_size(11).text_color(needsDecision ? CORAL : t.muted).child(`-> ${arrowLine}`)
        )));
  }

  project(t, p, now) {
    const folded = Boolean(this.folded[p.id]), key = `project-${p.id}`, over = this.hovered === key, local = !p.machine && Boolean(p.folder);
    const busy = this.busy === `spawn-${p.id}`;
    const openBoard = h_flex().id(`board-${p.id}`).h(20).px(6).items_center().rounded(5).text_size(11).font_semibold().text_color(LIME)
      .hover((s) => s.bg(t.selected)).cursor_pointer().tooltip(`Open Kanban board & Git for ${p.name}`)
      .on_mouse_down("left", stop).on_click((_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "crew-hq", kind: "dialog", modal: false, frame: "none", width: 0.90, height: 0.86, props: { role: "board-popup", folder: p.folder } });
      }).child("Board");
    const kinds = KINDS.map(([agent, label]) => h_flex().id(`add-${agent}-${p.id}`).h(20).px(5).items_center().rounded(5).text_size(10.5).text_color(t.muted)
      .hover((s) => s.bg(t.selected).text_color(t.foreground)).cursor_pointer().tooltip(`Start a ${label} worker here`)
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.spawn(cx, agent, p); }).child(`+${agent === "agy" ? "gem" : "cl"}`));
    const head = h_flex().id(key).h(30).flex_none().pl(4).pr(6).gap(6).items_center().rounded(7).cursor_pointer()
      .when(p.active, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .tooltip([p.name, p.branch, p.machine, p.folder].filter(Boolean).join(" · "))
      .on_hover((is, cx) => { if (is) this.hovered = key; else if (this.hovered === key) this.hovered = null; cx.notify(); })
      .on_click(() => { if (p.space) run("space.select", { id: p.space }); })
      .child(this.tool(t, `fold-${p.id}`, `${ICON}/chevron-${folded ? "right" : "down"}.svg`, folded ? "Show agents" : "Hide agents", (cx) => {
        this.folded[p.id] = !folded; localStorage.setItem("folded", JSON.stringify(this.folded)); cx.notify();
      }))
      .child(div().size(8).rounded(2).bg(AMBER).flex_none())
      .child(div().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(p.name))
      .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(10.5).text_color(t.muted).child(over ? "" : p.machine ?? p.branch ?? ""))
      .when(busy, (el) => el.child(div().text_size(11).text_color(AMBER).child("Starting...")))
      .when(over && local && !busy, (el) => el.child(openBoard).children(kinds).child(this.tool(t, `notes-${p.id}`, `${ICON}/file-text.svg`, "Open shared context",
        (cx) => this.crew(cx, `notes-${p.id}`, ["open-context", p.folder], "Could not open shared context"))))
      .when(!over && p.rows.length > 0, (el) => el.child(div().flex_none().font_family(mono()).text_size(11).text_color(t.muted).child(String(p.rows.length))));
    return v_flex().flex_none().pb(6).child(head)
      .when(!folded, (el) => el.child(v_flex().pt(3).children(p.rows.map((r) => this.row(t, r, now)))
        .when(!p.rows.length, (list) => list.child(div().h(22).pl(24).text_size(11).text_color(t.muted).child("No active workers")))));
  }

  render() {
    if (this.role === "worker-menu") return this.renderWorkerMenu();
    const t = theme(), d = this.data(), now = Date.now();
    const reviewQueue = this.needsReviewSection(t, d.projects);
    const pendingCount = d.projects.reduce((n, p) => n + p.rows.filter((r) => r.status === "blocked" || r.status === "error").length, 0)
      + this.reviewCards.length + this.readyReviews.length;
    const approvalsBtn = h_flex().id("coord-approvals").h(20).px(6).gap(4).items_center().rounded(4)
      .bg(pendingCount > 0 ? LIME : t.background).border_1().border_color(pendingCount > 0 ? LIME : t.border)
      .text_size(10.5).font_semibold().text_color(pendingCount > 0 ? LIME_INK : t.muted)
      .cursor_pointer().hover((s) => s.opacity(0.88)).on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); this.openApprovals(); })
      .tooltip("Open Agent Approvals popup")
      .child(pendingCount > 0 ? `Approvals (${pendingCount})` : "Approvals");
    return v_flex().id("coordinator").size_full().min_h(0).px(8).py(4).bg(t.chrome).text_size(13)
      .child(this.heading(t, "FRIDAY", approvalsBtn))
      .child(this.fridayCard(t, d, now))
      .when(Boolean(reviewQueue), (el) => el.child(reviewQueue))
      .child(div().h(6).flex_none())
      .child(this.heading(t, "PROJECTS", this.tool(t, "new-project", `${ICON}/plus.svg`, "Add a project", () => run("space.new"))))
      .child(v_flex().id("projects").flex_1().min_h(0).overflow_y_scrollbar().mode("hover").children(d.projects.map((p) => this.project(t, p, now))));
  }
}
