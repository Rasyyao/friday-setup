// Approvals Popup for Crew HQ: focused dark-backdrop queue of every agent waiting for approval,
// Kanban card in Review, and PR review ready to post to GitHub, with live terminal output preview.
import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  agents, checking, closeOverlay, notify, openOverlay,
  panes, run, settings, spaces, terminals, theme,
} from "herdr";
import { baseName, crewExec, hcExec } from "./host.js";
import { errorLabel, readAgent, samePrompt, sendIfUnchanged, shorten } from "./approvals-model.js";

// A prompt that has just appeared cannot be answered yet: the click was meant for the one before it.
const SETTLE_MS = 800;

const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";

const LIME = "#d9f94b";
const LIME_INK = "#111318";
const CYAN = "#38bdf8";
const EMERALD = "#34d399";
const CORAL = "#fb7185";
const AMBER = "#fbbf24";

function age(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function btn(t, id, label, onClick, opts = {}) {
  const primary = Boolean(opts.primary);
  const danger = Boolean(opts.danger);
  const disabled = Boolean(opts.disabled);
  const h = opts.h ?? 26;
  const bg = primary ? (t.solid ?? LIME) : danger ? (CORAL + "24") : t.chrome;
  const fg = primary ? (t.solid_foreground ?? LIME_INK) : danger ? CORAL : (opts.color ?? t.foreground);
  let el = h_flex().id(id).h(h).px(opts.px ?? 9).gap(5).flex_none().items_center().justify_center().rounded(6)
    .text_size(opts.size ?? 12).font_medium().bg(bg).text_color(disabled ? t.dim : fg);
  if (!primary && !opts.quiet) el = el.border_1().border_color(danger ? CORAL : t.border);
  if (opts.tooltip) el = el.tooltip(opts.tooltip);
  if (disabled) return el.child(label);
  return el.cursor_pointer()
    .hover((s) => (primary ? s.opacity(0.88) : s.bg(t.hover)))
    .active((s) => (primary ? s.opacity(0.74) : s.bg(t.selected)))
    .on_mouse_down("left", stop)
    .on_click((e, cx) => { cx.stop_propagation(); onClick(cx, e); })
    .child(label);
}

function tag(label, color, solid = false) {
  return h_flex().h(18).px(6).flex_none().items_center().rounded(4)
    .bg(solid ? color : color + "1a")
    .when(!solid, (el) => el.border_1().border_color(color))
    .font_family(mono()).text_size(10).font_semibold().text_color(solid ? LIME_INK : color)
    .child(label);
}

function programIcon(program, agentHint, size, t) {
  if (program?.icon) {
    return program.tint
      ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
      : image(program.icon).w(size).h(size).flex_none();
  }
  if (agentHint === "claude") return image("icons/claude.svg").w(size).h(size).flex_none();
  if (agentHint === "agy") return image("icons/antigravity.svg").w(size).h(size).flex_none();
  return svg("icons/agent.svg").size(size).flex_none().text_color(t.muted);
}

export function collectApprovalAgents() {
  const liveTerms = (terminals() ?? []).filter((t) => t.state === "live");
  const liveAgents = agents() ?? [];
  const livePanes = panes() ?? [];
  const liveSpaces = spaces() ?? [];
  const agentByAddr = new Map(liveAgents.map((a) => [a.address, a]));
  const paneByTerm = new Map(livePanes.map((p) => [p.terminal, p]));
  const spaceById = new Map(liveSpaces.map((s) => [s.id, s]));

  const items = [];
  const seen = new Set();

  for (const term of liveTerms) {
    const ag = agentByAddr.get(term.address);
    const status = term.report?.state ?? ag?.status ?? term.status ?? "idle";
    if (status !== "blocked" && status !== "error") continue;
    seen.add(term.address);
    const labels = term.labels ?? {};
    const pane = paneByTerm.get(term.address);
    const space = pane ? spaceById.get(pane.space) : null;
    const folder = labels["crew.project"] || term.cwd || space?.folder || "";
    const project = folder ? baseName(folder) : (space?.name || "workspace");
    items.push({
      address: term.address,
      name: labels["crew.role"] === "orchestrator" ? "friday" : (term.name || ag?.pane_name || ag?.title || term.address),
      role: labels["crew.role"] || "agent",
      worker: labels["crew.role"] === "worker",
      position: labels["crew.position"] || (labels["crew.role"] === "orchestrator" ? "orchestrator" : "agent"),
      agent: labels["crew.agent"] || (ag?.app?.includes("claude") ? "claude" : ag?.app?.includes("antigravity") ? "agy" : ""),
      card: labels["crew.card"] || null,
      project,
      task: labels["crew.task"] || ag?.title || "",
      detail: (term.report?.msg ?? "").replace(/\s+/g, " ").trim(),
      status,
      since: ag?.since ?? term.status_ms ?? null,
      program: ag?.program ?? term.program ?? null,
      hasPane: Boolean(pane),
    });
  }

  for (const ag of liveAgents) {
    if (seen.has(ag.address)) continue;
    if (ag.status !== "blocked" && ag.status !== "error") continue;
    const space = spaceById.get(ag.space);
    items.push({
      address: ag.address,
      name: ag.pane_name || ag.title || ag.program?.name || ag.address,
      role: "agent",
      worker: false,
      position: "agent",
      agent: ag.app?.includes("claude") ? "claude" : ag.app?.includes("antigravity") ? "agy" : "",
      card: null,
      project: space?.name || "workspace",
      task: ag.title || "",
      detail: "",
      status: ag.status,
      since: ag.since ?? null,
      program: ag.program ?? null,
      hasPane: Boolean(ag.pane),
    });
  }

  return items;
}

export default class ApprovalsPopup {
  constructor(cx, initialProps) {
    this.overlayId = initialProps?.overlay ?? null;
    this.handle = cx.focus_handle();
    this.data = null;
    this.loading = true;
    this.error = null;
    this.busy = null;
    this.notice = null;
    this.selectedAddr = null;
    this.selectedInfo = null; // last known row of the selected agent, kept after it stops waiting
    this.screen = null; // what readAgent returned for the selected agent
    this.screenError = "";
    this.screenAt = 0; // when the shown prompt last changed
    this.screenRead = 0; // newest read; older ones are dropped
    this.confirmPost = null; // { id, mode }
    this.confirmStop = null; // addr

    this.replyInput = InputState.new({ placeholder: "Type a reply or answer to send to the selected agent..." });
    this.replyInput.on("submit", (_e, cx) => this.sendReply(cx));

    if (checking()) {
      this.loading = false;
      this.data = { cards: [], reviews: [] };
      return;
    }
    this.handle.focus();
    this.refresh(cx);
    this.watchAgents(cx);
    cx.timer.every(3000, (cx) => { if (!this.busy) this.watchAgents(cx); });
  }

  close() {
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  say(kind, text, cx) {
    this.notice = { kind, text, at: Date.now() };
    cx.notify();
  }

  refresh(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(["snapshot", "--no-scan"], { timeout: 15000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `exit ${r.code}`);
        this.data = JSON.parse(r.stdout);
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e).slice(0, 240);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  /** Picks the first waiting agent once, when nothing is selected. It never replaces a selection. */
  watchAgents(cx) {
    if (!this.selectedAddr) {
      const first = collectApprovalAgents()[0];
      if (first) this.select(cx, first);
    } else this.loadScreen(cx);
    cx.notify();
  }

  select(cx, agent) {
    this.selectedAddr = agent.address;
    this.selectedInfo = agent;
    this.screen = null;
    this.screenError = "";
    this.confirmStop = null;
    this.loadScreen(cx);
    cx.notify();
  }

  async hc(args, timeout = 10000) {
    const r = await hcExec(args, { timeout });
    if (r.code !== 0) {
      const out = (r.stderr || r.stdout).trim();
      let message = out;
      try { message = JSON.parse(out).error.message; } catch { /* hc printed plain text */ }
      throw new Error(message || `hc ${args[0]}: exit ${r.code}`);
    }
    return r.stdout;
  }

  loadScreen(cx) {
    cx.spawn((cx) => this.readScreen(cx));
  }

  async readScreen(cx) {
    const addr = this.selectedAddr;
    if (!addr) return;
    const read = ++this.screenRead;
    let next = null, error = "";
    try {
      next = await readAgent((args) => this.hc(args), addr);
    } catch (e) {
      error = String(e?.message ?? e).slice(0, 200);
    }
    if (read !== this.screenRead || addr !== this.selectedAddr) return;
    if (!samePrompt(this.screen, next)) this.screenAt = Date.now();
    this.screen = next;
    this.screenError = error;
    cx.notify();
  }

  runCrew(cx, key, args, failTitle, okMessage) {
    if (this.busy) return;
    this.busy = key;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(args, { timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().replace(/^crew:\s*/, "") || `exit ${r.code}`);
        if (okMessage) this.say("ok", typeof okMessage === "function" ? okMessage(r.stdout.trim()) : okMessage, cx);
        this.busy = null;
        this.refresh(cx);
        run("crew-hq.refresh");
      } catch (e) {
        const msg = String(e?.message ?? e).slice(0, 260);
        this.busy = null;
        this.say("error", `${failTitle}: ${msg}`, cx);
        notify({ title: failTitle, body: msg, level: "error" });
      }
    });
  }

  /** Sends to the agent whose screen is shown, after checking that nothing changed since it was drawn. */
  answer(cx, wanted, args, done, onSent) {
    const shown = this.screen, name = this.selectedInfo?.name ?? shown?.address;
    if (this.busy || !shown || shown.address !== this.selectedAddr) return;
    if (Date.now() - this.screenAt < SETTLE_MS) return this.say("error", "Nothing sent: this prompt just appeared. Read it, then click again.", cx);
    this.busy = "answer";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const result = await sendIfUnchanged((a) => this.hc(a, a[0] === "send" ? 75000 : 10000), shown, wanted, args);
        if (result.sent) {
          onSent?.();
          this.say("ok", `${done} ${name}`, cx);
          if (this.selectedAddr === shown.address) this.screen = null;
          await new Promise((r) => setTimeout(r, 600));
        } else {
          this.say("error", `Nothing sent to ${name}: ${result.reason}. The screen below is now up to date.`, cx);
        }
      } catch (e) {
        this.say("error", `Could not answer ${name}: ${String(e?.message ?? e).slice(0, 220)}`, cx);
      }
      await this.readScreen(cx);
      this.busy = null;
      cx.notify();
    });
  }

  sendReply(cx) {
    const text = this.replyInput.value().trim();
    if (this.screen?.state !== "error") return this.say("error", "Nothing sent: replies only go to an agent that stopped with an error", cx);
    if (this.screen.menu) return this.say("error", "Nothing sent: this agent shows a menu, and a reply would choose its highlighted option", cx);
    if (!text) return this.say("error", "Type a reply first", cx);
    this.answer(cx, "error", ["send", this.screen.address, text], "Sent reply to", () => this.replyInput.set_value(""));
  }

  focusTerminal(agent) {
    this.close();
    run(agent.hasPane ? "pane.focus" : "terminal.peek", { terminal: agent.address });
  }

  renderAgentRow(t, ag, now) {
    const on = this.selectedAddr === ag.address;
    const isErr = ag.status === "error";
    return h_flex().id(`ap-ag-${ag.address}`).rounded(8).overflow_hidden()
      .border_1().border_color(on ? LIME : t.border).bg(on ? t.selected : t.background)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => this.select(cx, ag))
      .child(div().w(3).flex_none().bg(isErr ? CORAL : LIME))
      .child(v_flex().flex_1().min_w(0).p(9).gap(4)
        .child(h_flex().items_center().justify_between().gap(6)
          .child(h_flex().gap(6).items_center().min_w(0)
            .child(programIcon(ag.program, ag.agent, 14, t))
            .child(div().truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(ag.name))
            .child(div().font_family(mono()).text_size(10.5).text_color(t.muted).child(ag.project)))
          .child(h_flex().gap(5).items_center().flex_none()
            .when(Boolean(ag.since), (e) => e.child(div().font_family(mono()).text_size(10.5).text_color(t.muted).child(age(now - ag.since))))
            .child(tag(isErr ? errorLabel(ag.detail) : "APPROVAL", isErr ? CORAL : LIME, !isErr))))
        .when(Boolean(ag.task), (e) => e.child(div().truncate().text_size(11.5).text_color(t.muted).child(ag.task)))
        .when(Boolean(ag.detail), (e) => e.child(div().truncate().text_size(11.5).text_color(CORAL).child(`-> ${ag.detail}`))));
  }

  /** The controls under the screen. Every button acts on `agent`, the one whose screen is shown. */
  renderAnswer(t, agent, waits) {
    const screen = this.screen;
    const line = (text) => div().flex_1().min_w(0).text_size(12).line_height("17px").text_color(t.muted).child(text);
    const focus = () => btn(t, "ap-focus2", agent.hasPane ? "Focus terminal" : "Peek terminal", () => this.focusTerminal(agent), { primary: true, h: 26, px: 10 });
    const reload = btn(t, "ap-read", "Reload screen", (cx) => this.loadScreen(cx), { h: 26, px: 9 });
    const row = () => h_flex().flex_wrap().gap(6).items_center();

    if (!waits) return row().child(line(`${agent.name} no longer waits. Pick the next agent on the left.`));
    if (!screen || screen.state !== agent.status) return row().child(line(this.busy ? "Checking the terminal..." : "Reading the terminal...")).child(reload);
    if (agent.status === "error") {
      const what = row().child(line(`${agent.name} stopped: ${agent.detail || "it reported an error without a message"}. There is nothing to approve.`)).child(reload);
      if (screen.menu) return what.child(focus());
      return v_flex().gap(8).child(what)
        .child(h_flex().gap(6).items_center()
          .child(h_flex().flex_1().min_w(0).h(30).px(10).items_center().rounded(6).border_1().border_color(t.border).bg(t.chrome)
            .child(Input.new(this.replyInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
          .child(btn(t, "ap-send", "Send reply", (cx) => this.sendReply(cx), { primary: true, h: 30, px: 12, disabled: Boolean(this.busy) })));
    }
    if (!screen.menu) return row().child(line("The highlighted option can't be read from here. Answer in the terminal.")).child(reload).child(focus());

    const { highlighted, esc } = screen.menu;
    const disabled = Boolean(this.busy);
    return v_flex().gap(6)
      .child(row()
        .child(btn(t, "ap-enter", `Press Enter: ${shorten(highlighted, 64)}`, (cx) => this.answer(cx, "blocked", ["keys", screen.address, "enter"], `Pressed Enter (${shorten(highlighted, 40)}) for`),
          { primary: true, h: 26, px: 10, disabled, tooltip: `Chooses the highlighted option: ${highlighted}` }))
        .child(btn(t, "ap-esc", `Press Esc: ${esc}`, (cx) => this.answer(cx, "blocked", ["keys", screen.address, "esc"], `Pressed Esc (${esc}) for`),
          { danger: true, h: 26, px: 10, disabled }))
        .child(reload))
      .child(row().child(line(`For another option or a written answer, use ${agent.hasPane ? "Focus" : "Peek"} terminal.`)));
  }

  render(cx) {
    const t = theme(), now = Date.now();
    const waiting = collectApprovalAgents();
    const approvals = waiting.filter((x) => x.status === "blocked");
    const stopped = waiting.filter((x) => x.status === "error");
    const reviewCards = (this.data?.cards ?? []).filter((c) => c.col === "review");
    const readyReviews = (this.data?.reviews ?? []).filter((r) => r.state === "ready");
    const total = waiting.length + reviewCards.length + readyReviews.length;
    const live = waiting.find((x) => x.address === this.selectedAddr) ?? null;
    if (live) this.selectedInfo = live;
    const selected = this.selectedInfo;

    const header = h_flex().h(46).flex_none().px(14).gap(10).items_center().justify_between()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Agent Approvals"))
        .child(tag(total ? `${total} pending` : "All clear", total ? LIME : EMERALD, total > 0))
        .child(div().text_size(11.5).text_color(t.muted).child("Blocked agents, cards in review, and ready PR reviews")))
      .child(h_flex().gap(6).items_center()
        .child(btn(t, "ap-refresh", "Refresh", (cx) => { this.refresh(cx); this.watchAgents(cx); }, { h: 26, px: 9, disabled: Boolean(this.busy) }))
        .child(btn(t, "ap-close", "Close", () => this.close(), { h: 26, px: 9, quiet: true, color: t.muted })));

    const noticeBar = this.error
      ? h_flex().flex_none().px(14).py(7).items_center().justify_between().bg(t.selected).border_b(1).border_color(CORAL)
        .child(div().text_size(12).text_color(CORAL).child(`Error: ${this.error}`))
        .child(btn(t, "ap-retry", "Retry", (cx) => this.refresh(cx), { h: 22, px: 8, size: 11 }))
      : this.notice && Date.now() - this.notice.at < 7000
        ? h_flex().flex_none().px(14).py(6).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.border)
          .child(div().text_size(12).text_color(this.notice.kind === "error" ? CORAL : EMERALD).child(this.notice.text))
          .child(btn(t, "ap-nx", "Dismiss", (cx) => { this.notice = null; cx.notify(); }, { h: 20, px: 6, size: 11, quiet: true, color: t.muted }))
        : null;

    const emptyAll = v_flex().flex_1().items_center().justify_center().p(32).gap(8)
      .child(div().text_size(15).font_semibold().text_color(EMERALD).child("No approvals waiting"))
      .child(div().text_size(12.5).text_color(t.muted).child("All agents are running cleanly, no cards are waiting in Review, and no PR reviews are awaiting GitHub post."))
      .when(Boolean(selected), (el) => el.child(div().text_size(12).text_color(t.muted).child(`${selected?.name} no longer waits.`)))
      .child(h_flex().pt(6).child(btn(t, "ap-empty-close", "Close", () => this.close(), { primary: true })));

    // Left column: Queue of blocked agents + cards in review + ready PR reviews
    const leftQueue = v_flex().id("ap-left").w(390).flex_none().h_full().p(12).gap(12)
      .bg(t.chrome).border_r(1).border_color(t.border).overflow_y_scrollbar()
      // 1. Agents needing approval / decision
      .child(v_flex().gap(6)
        .child(h_flex().items_center().justify_between()
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`Agents needing approval (${approvals.length})`))
          .child(div().text_size(11).text_color(t.muted).child("Click to inspect")))
        .children(approvals.length
          ? approvals.map((ag) => this.renderAgentRow(t, ag, now))
          : [div().p(10).rounded(7).bg(t.background).border_1().border_color(t.border).text_size(12).text_color(t.muted).child("No agent is waiting for approval.")]))
      .when(stopped.length > 0, (el) => el.child(
        v_flex().gap(6)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`Stopped with an error (${stopped.length})`))
          .children(stopped.map((ag) => this.renderAgentRow(t, ag, now)))))
      // 2. Kanban Cards in Review
      .when(reviewCards.length > 0, (el) => el.child(
        v_flex().gap(6)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`Cards in Review (${reviewCards.length})`))
          .children(reviewCards.map((c) => v_flex().id(`ap-card-${c.id}`).p(9).gap(6).rounded(8).bg(t.background).border_1().border_color(t.border)
            .child(h_flex().items_center().justify_between().gap(6)
              .child(div().font_family(mono()).text_size(11).text_color(CYAN).child(`#${c.id} · ${c.project}`))
              .child(tag("REVIEW", CYAN)))
            .child(div().text_size(12).text_color(t.foreground).child(c.title))
            .child(h_flex().flex_wrap().gap(5)
              .child(btn(t, `ap-cdone-${c.id}`, "Approve -> Done", (cx) => this.runCrew(cx, `done-${c.id}`, ["card", "move", String(c.id), "done"], "Move failed", `Approved #${c.id} -> Done`), { primary: true, h: 23, px: 8, size: 11 }))
              .child(btn(t, `ap-cback-${c.id}`, "Send to Doing", (cx) => this.runCrew(cx, `back-${c.id}`, ["card", "move", String(c.id), "doing"], "Move failed", `Moved #${c.id} back to Doing`), { h: 23, px: 8, size: 11 }))
              .child(btn(t, `ap-cboard-${c.id}`, "Board", () => {
                this.close();
                openOverlay({ mod: "crew-hq", kind: "dialog", modal: false, frame: "none", width: 0.90, height: 0.86, props: { role: "board-popup", projectId: c.project_id } });
              }, { h: 23, px: 7, size: 11 })))))
      ))
      // 3. Ready PR Reviews awaiting GitHub Post
      .when(readyReviews.length > 0, (el) => el.child(
        v_flex().gap(6)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`PR reviews ready to post (${readyReviews.length})`))
          .children(readyReviews.map((rv) => v_flex().id(`ap-rv-${rv.id}`).p(9).gap(6).rounded(8).bg(t.background).border_1().border_color(t.border)
            .child(h_flex().items_center().justify_between().gap(6)
              .child(div().truncate().font_family(mono()).text_size(11).text_color(t.foreground).child(`${rv.repo}#${rv.number}`))
              .child(tag(rv.verdict || "ready", LIME, true)))
            .child(div().text_size(12).text_color(t.muted).child(rv.title))
            .child(this.confirmPost?.id === rv.id
              ? h_flex().gap(5)
                .child(btn(t, `ap-rvy-${rv.id}`, `Confirm ${this.confirmPost.mode}`, (cx) => {
                  const mode = this.confirmPost.mode;
                  this.confirmPost = null;
                  const flag = mode === "approve" ? ["--approve"] : mode === "request-changes" ? ["--request-changes"] : [];
                  this.runCrew(cx, `rpost-${rv.id}`, ["review", "post", String(rv.id), ...flag], "Post failed", `Posted review #${rv.id} to GitHub`);
                }, { primary: true, h: 23, px: 8, size: 11 }))
                .child(btn(t, `ap-rvn-${rv.id}`, "Cancel", (cx) => { this.confirmPost = null; cx.notify(); }, { h: 23, px: 7, size: 11 }))
              : h_flex().flex_wrap().gap(5)
                .child(btn(t, `ap-rvp-${rv.id}`, "Post Comment", (cx) => { this.confirmPost = { id: rv.id, mode: "comment" }; cx.notify(); }, { h: 23, px: 8, size: 11 }))
                .child(btn(t, `ap-rva-${rv.id}`, "Post Approve", (cx) => { this.confirmPost = { id: rv.id, mode: "approve" }; cx.notify(); }, { primary: true, h: 23, px: 8, size: 11 }))
                .child(btn(t, `ap-rvx-${rv.id}`, "Clean", (cx) => this.runCrew(cx, `rclean-${rv.id}`, ["review", "clean", String(rv.id)], "Clean failed", `Cleaned review #${rv.id}`), { h: 23, px: 7, size: 11, quiet: true, color: t.muted })))))
      ));

    // Right column: Live terminal screen preview + Direct approve / reply controls for selected agent
    const rightInspector = selected
      ? v_flex().flex_1().min_w(0).h_full().p(14).gap(10).bg(t.background)
        .child(h_flex().flex_none().items_center().justify_between().gap(8)
          .child(v_flex().min_w(0).gap(2)
            .child(h_flex().gap(8).items_center()
              .child(programIcon(selected.program, selected.agent, 16, t))
              .child(div().text_size(14).font_semibold().text_color(t.foreground).child(selected.name))
              .child(tag(selected.position.toUpperCase(), CYAN))
              .when(Boolean(selected.card), (e) => e.child(div().font_family(mono()).text_size(11.5).text_color(LIME).child(`#${selected.card}`))))
            .child(div().truncate().text_size(11.5).text_color(t.muted).child(`${selected.project}${selected.task ? ` · ${selected.task}` : ""}`)))
          .child(h_flex().gap(6).flex_none()
            .child(btn(t, "ap-focus", selected.hasPane ? "Focus terminal" : "Peek terminal", () => this.focusTerminal(selected), { h: 26, px: 9 }))
            .when(Boolean(live) && selected.worker, (e) => e.child(
              this.confirmStop === selected.address
                ? h_flex().gap(4)
                  .child(btn(t, "ap-stop-y", "Confirm stop", (cx) => {
                    this.confirmStop = null;
                    this.runCrew(cx, `stop-${selected.address}`, ["stop", selected.address], "Stop failed", `Stopped ${selected.name}`);
                  }, { danger: true, h: 26, px: 9 }))
                  .child(btn(t, "ap-stop-n", "Cancel", (cx) => { this.confirmStop = null; cx.notify(); }, { h: 26, px: 8 }))
                : btn(t, "ap-stop", "Stop worker", (cx) => { this.confirmStop = selected.address; cx.notify(); }, { danger: true, h: 26, px: 9 })
            ))))
        .child(div().id("ap-screen").flex_1().min_h(0).p(12).rounded(8).bg(t.chrome).border_1().border_color(t.border).overflow_y_scrollbar()
          .font_family(mono()).text_size(11.5).line_height("17px").text_color(t.foreground)
          .child(this.screenError
            ? `Could not read the terminal: ${this.screenError}`
            : !this.screen ? "Reading live terminal screen..." : this.screen.text || "(The terminal is empty.)"))
        .when(Boolean(live && this.screen?.hidden), (e) => e.child(
          div().flex_none().text_size(12).text_color(AMBER).child(`${this.screen?.hidden} Read it all in the terminal before you answer.`)))
        .child(v_flex().flex_none().pt(2).child(this.renderAnswer(t, selected, Boolean(live))))
      : v_flex().flex_1().items_center().justify_center().p(24).gap(6)
        .child(div().text_size(13).font_medium().text_color(t.foreground).child("No agent selected"))
        .child(div().text_size(12).text_color(t.muted).child("Review cards and ready PRs on the left can be approved directly."));

    return v_flex().id("crew-approvals-popup").size_full().rounded(12).overflow_hidden()
      .bg(t.background).border_1().border_color(t.border).shadow_lg()
      .track_focus(this.handle)
      .on_mouse_down("left", stop)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.confirmPost || this.confirmStop) {
            this.confirmPost = null; this.confirmStop = null; cx.notify(); cx.stop_propagation(); return;
          }
          this.replyInput.blur();
          this.close();
          cx.stop_propagation();
        }
      })
      .child(header)
      .when(Boolean(noticeBar), (el) => el.child(noticeBar))
      .child(this.loading && !this.data
        ? v_flex().flex_1().items_center().justify_center().child(div().text_size(13).text_color(t.muted).child("Loading pending approvals..."))
        : total === 0
          ? emptyAll
          : h_flex().flex_1().w_full().min_h(0).items_stretch().child(leftQueue).child(rightInspector));
  }
}
