// Full-window live map of the crew workflow for Crew HQ:
// Owner -> Friday -> workers -> Review -> Done, plus the card counts per board stage.
// Made to be shown to other people, so everything drawn goes through safeText() and
// worker tasks, status messages, folders and spend are left out on purpose.
import { PathBuilder, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, closeOverlay, settings, theme, window as herdrWindow } from "herdr";
import { crewExec } from "./host.js";
import { collectTopology } from "./agents-view.js";

const POLL_MS = 15000;
const LIVE_MS = 2000;
const WIDE_MIN = 900;
const COLS = ["backlog", "todo", "doing", "review", "done"];
const STAGE = {
  backlog: ["Backlog", "Ideas for later"],
  todo: ["Todo", "Ready to start"],
  doing: ["Doing", "A worker has it"],
  review: ["Review", "Waiting for a check"],
  done: ["Done", "Checked and accepted"],
};
const WORD = { working: "Working", blocked: "Needs owner", error: "Failed", done: "Finished", idle: "Idle", starting: "Starting" };
const ROLES = [
  ["Builder", "Changes the code for one card"],
  ["Tester", "Writes and runs the tests"],
  ["Researcher", "Reads code, docs and the web"],
];

const FLOW_STEPS = 8;
const FLOW_MS = 70;
const DOT_GAP = 11;
const FLOW_GLYPHS = ["●", "•", "·"];

const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function safeText(value) {
  return String(value ?? "")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
    .replace(/\b[a-z]+:\/\/\S+/gi, "[link]")
    .replace(/(^|[\s("'`=:])(?:~|\.{1,2})?\/(?:[^\s/"'`)]+\/)*([^\s/"'`)]*)/g, "$1$2")
    .replace(/[$€£]\s?\d[\d.,]*k?/gi, "[amount]")
    .replace(/\s+/g, " ")
    .trim();
}

// The kit has no line clamp, so long titles are cut to what fits in two lines.
function shorten(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function statusColor(t, status) {
  if (status === "working") return t.working ?? t.accent;
  if (status === "blocked") return t.blocked;
  if (status === "error") return t.ansi1 ?? t.blocked;
  if (status === "done") return t.done;
  return t.muted;
}

function stageColor(t, col) {
  if (col === "todo") return t.ansi4 ?? t.foreground;
  if (col === "doing") return t.working ?? t.accent;
  if (col === "review") return t.ansi5 ?? t.foreground;
  if (col === "done") return t.done;
  return t.muted;
}

function agentIcon(t, node, size) {
  const p = node.program;
  if (p?.icon) {
    return p.tint
      ? svg(p.icon).size(size).flex_none().text_color(t.foreground)
      : image(p.icon).w(size).h(size).flex_none();
  }
  if (node.agent === "claude") return image("icons/claude.svg").w(size).h(size).flex_none();
  if (node.agent === "agy") return image("icons/antigravity.svg").w(size).h(size).flex_none();
  return svg("icons/agent.svg").size(size).flex_none().text_color(t.muted);
}

// ---- Edge geometry ----

function curveBetween(a, b, vertical) {
  if (vertical) {
    const p0 = { x: a.x + a.w / 2, y: a.y + a.h }, p3 = { x: b.x + b.w / 2, y: b.y };
    const bend = (p3.y - p0.y) / 2;
    return [p0, { x: p0.x, y: p0.y + bend }, { x: p3.x, y: p3.y - bend }, p3];
  }
  const p0 = { x: a.x + a.w, y: a.y + a.h / 2 }, p3 = { x: b.x, y: b.y + b.h / 2 };
  const bend = (p3.x - p0.x) * 0.55;
  return [p0, { x: p0.x + bend, y: p0.y }, { x: p3.x - bend, y: p3.y }, p3];
}

function pointAt([a, b, c, d], u) {
  const v = 1 - u;
  const k0 = v * v * v, k1 = 3 * v * v * u, k2 = 3 * v * u * u, k3 = u * u * u;
  return { x: k0 * a.x + k1 * b.x + k2 * c.x + k3 * d.x, y: k0 * a.y + k1 * b.y + k2 * c.y + k3 * d.y };
}

function evenPoints(curve, gap) {
  const out = [];
  let prev = curve[0], walked = 0, next = gap;
  for (let i = 1; i <= 160; i++) {
    const p = pointAt(curve, i / 160);
    walked += Math.hypot(p.x - prev.x, p.y - prev.y);
    if (walked >= next) { out.push(p); next += gap; }
    prev = p;
  }
  return out.slice(0, -1);
}

// Dot i shows the comet's head at frame i, so the light travels one way along the curve.
// frames() runs natively on one shared clock, which keeps every path in step.
const FLOW_FRAMES = Array.from({ length: FLOW_STEPS }, (_, i) =>
  Array.from({ length: FLOW_STEPS }, (_, f) => FLOW_GLYPHS[(f - i + FLOW_STEPS) % FLOW_STEPS] ?? " "));

export default class WorkflowPopup {
  constructor(cx, initialProps) {
    this.overlayId = initialProps?.overlay ?? null;
    this.handle = cx.focus_handle();
    this.data = null;
    this.error = null;
    this.size = { width: 1200, height: 760 };
    if (checking()) {
      this.data = { projects: [], cards: [], reviews: [] };
      return;
    }
    this.handle.focus();
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => {
      if (herdrWindow()?.visible !== false) this.refresh(cx);
    });
    cx.timer.every(LIVE_MS, (cx) => {
      if (herdrWindow()?.visible !== false) cx.notify();
    });
  }

  close() {
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  refresh(cx) {
    if (this.fetching) return;
    this.fetching = true;
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(["snapshot", "--no-scan"], { timeout: 20000 });
        if (r.code !== 0) throw new Error(`exit ${r.code}`);
        this.data = JSON.parse(r.stdout);
        this.error = null;
      } catch {
        this.error = "Could not read the board. Trying again shortly.";
      } finally {
        this.fetching = false;
        cx.notify();
      }
    });
  }

  // ---- Header and board strip ----

  renderHeader(t, workers) {
    const n = (s) => workers.filter((w) => w.status === s).length;
    const blocked = n("blocked"), failed = n("error");
    const compact = this.size.width < 720;
    const summary = !workers.length
      ? "No workers running right now"
      : `${workers.length} ${workers.length === 1 ? "worker" : "workers"}, ${n("working")} working${blocked ? `, ${blocked} waiting for the owner` : ""}${failed ? `, ${failed} failed` : ""}`;
    const key = (label, color) => h_flex().gap(6).items_center()
      .child(div().size(8).rounded_full().bg(color))
      .child(div().text_size(12).text_color(t.muted).child(label));

    // The left inset keeps the title clear of the macOS window buttons.
    return h_flex().id("wf-header").h(56).flex_none().pl(88).pr(20).gap(16).items_center().justify_between()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().gap(12).items_center().min_w(0)
        .child(div().flex_none().text_size(17).font_semibold().text_color(t.foreground).child("Crew workflow"))
        .child(div().min_w(0).truncate().text_size(13).text_color(this.error ? t.blocked : t.muted).child(this.error ?? summary)))
      .child(h_flex().gap(16).items_center().flex_none()
        .when(!compact, (el) => el
          .child(key("Working", statusColor(t, "working")))
          .child(key("Needs owner", t.blocked))
          .child(key("Finished", t.done)))
        .child(h_flex().id("wf-close").h(30).px(12).items_center().rounded(6).border_1().border_color(t.border)
          .bg(t.background).text_size(12.5).font_medium().text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
          .tooltip("Close (Esc)")
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); this.close(); })
          .child("Close")));
  }

  renderStages(t, counts) {
    const showHint = this.size.width >= 820 && this.size.height >= 560;
    const ready = Boolean(this.data);
    return v_flex().flex_none().px(20).pt(12).pb(16).gap(10).bg(t.chrome).border_t(1).border_color(t.border)
      .child(div().text_size(12.5).text_color(t.muted).child("Every job is a card. Cards on the board now:"))
      .child(h_flex().gap(10).children(COLS.map((col) => {
        const [label, hint] = STAGE[col];
        const n = counts[col], color = stageColor(t, col);
        return v_flex().id(`wf-stage-${col}`).flex_1().min_w(0).gap(4)
          .child(div().h(3).w_full().rounded_full().bg(n > 0 ? color : t.border))
          .child(h_flex().pt(4).gap(8).items_center()
            .child(div().font_family(mono()).text_size(20).font_semibold().text_color(n > 0 ? t.foreground : t.muted).child(ready ? String(n) : "-"))
            .child(div().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground).child(label)))
          .when(showHint, (el) => el.child(div().truncate().text_size(12).text_color(t.muted).child(hint)));
      })));
  }

  // ---- Graph ----

  layoutGraph(W, H, count) {
    if (W >= WIDE_MIN) {
      const k = clamp(Math.min(W / 1240, H / 520), 0.92, 1.3);
      const pad = 24 * k;
      const side = 158 * k, worker = clamp(W * 0.25, 230, 380);
      const gap = (W - pad * 2 - side * 4 - worker) / 4;
      const sideH = 156 * k;
      // A full crew of six gets one-line cards so the whole flow fits without scrolling.
      const compact = count * 112 * k + (count - 1) * 14 * k + pad * 2 > H;
      const workerH = (compact ? 78 : 112) * k, rowGap = (compact ? 12 : 14) * k;
      const stackH = count * workerH + (count - 1) * rowGap;
      const height = Math.max(H, stackH + pad * 2);
      const mid = height / 2;
      const xs = [pad, pad + side + gap, pad + (side + gap) * 2, pad + (side + gap) * 2 + worker + gap, W - pad - side];
      const box = (x) => ({ x, y: mid - sideH / 2, w: side, h: sideH });
      return {
        k, height, compact, vertical: false,
        owner: box(xs[0]), lead: box(xs[1]), review: box(xs[3]), done: box(xs[4]),
        workers: Array.from({ length: count }, (_, i) => ({ x: xs[2], y: mid - stackH / 2 + i * (workerH + rowGap), w: worker, h: workerH })),
      };
    }
    const pad = 20, gapY = 40, nodeH = 116, workerH = 112, rowGap = 12;
    const w = Math.min(W - pad * 2, 620), left = (W - w) / 2;
    const perRow = w >= 520 ? 2 : 1;
    const cell = (w - rowGap * (perRow - 1)) / perRow;
    const rows = Math.ceil(count / perRow);
    const boxW = Math.min(w, 300), boxX = (W - boxW) / 2;
    let y = pad;
    const next = () => { const b = { x: boxX, y, w: boxW, h: nodeH }; y += nodeH + gapY; return b; };
    const owner = next(), lead = next();
    const workers = Array.from({ length: count }, (_, i) => {
      const row = Math.floor(i / perRow);
      const inRow = Math.min(perRow, count - row * perRow);
      const x0 = left + (w - inRow * cell - (inRow - 1) * rowGap) / 2;
      return { x: x0 + (i % perRow) * (cell + rowGap), y: y + row * (workerH + rowGap), w: cell, h: workerH };
    });
    y += rows * workerH + (rows - 1) * rowGap + gapY;
    const review = next(), done = next();
    return { k: 1, height: Math.max(H, y - gapY + pad), vertical: true, owner, lead, workers, review, done };
  }

  renderEdge(t, id, from, to, g, { color, flowing = false, dashed = false }) {
    const curve = curveBetween(from, to, g.vertical);
    const [p0, p1, p2, p3] = curve;
    const tip = 7;
    const end = g.vertical ? { x: p3.x, y: p3.y - tip } : { x: p3.x - tip, y: p3.y };
    let line = PathBuilder.stroke(flowing ? 2 : 1.5);
    if (dashed) line = line.dash_array([5, 5]);
    line = line.move_to(p0.x, p0.y).cubic_bezier_to(end.x, end.y, p1.x, p1.y, p2.x, p2.y);
    const head = g.vertical
      ? [[p3.x, p3.y - 1], [p3.x - 5, p3.y - 9], [p3.x + 5, p3.y - 9]]
      : [[p3.x - 1, p3.y], [p3.x - 9, p3.y - 5], [p3.x - 9, p3.y + 5]];
    const parts = [
      window.paint_path(line.build(), flowing ? color + "66" : color).absolute().inset_0(),
      window.paint_path(PathBuilder.fill().add_polygon(head, true).build(), color).absolute().inset_0(),
    ];
    if (flowing) {
      evenPoints(curve, DOT_GAP).forEach((p, i) => parts.push(
        h_flex().id(`${id}-dot-${i}`).absolute().left(p.x - 8).top(p.y - 8).w(16).h(16).items_center().justify_center()
          .font_family("Menlo").text_size(13).line_height("16px").text_color(color)
          .frames(FLOW_FRAMES[i % FLOW_STEPS], FLOW_MS)));
    }
    return parts;
  }

  nodeBox(t, id, r, borderColor) {
    return v_flex().id(id).absolute().left(r.x).top(r.y).w(r.w).h(r.h).overflow_hidden()
      .rounded(10).border_1().border_color(borderColor).bg(t.surface ?? t.chrome);
  }

  renderSideNode(t, id, r, k, { icon, title, badge, badgeColor, text, border }) {
    return this.nodeBox(t, id, r, border ?? t.border).p(13 * k).gap(6 * k)
      .child(h_flex().flex_none().gap(8).items_center().justify_between()
        .child(h_flex().gap(8 * k).items_center().min_w(0)
          .child(icon)
          .child(div().min_w(0).truncate().text_size(15 * k).font_semibold().text_color(t.foreground).child(title)))
        .when(badge != null, (el) => el.child(
          div().flex_none().font_family(mono()).text_size(16 * k).font_semibold().text_color(badgeColor ?? t.foreground).child(badge))))
      .child(div().text_size(12.5 * k).line_height(`${Math.round(17 * k)}px`).text_color(t.muted).child(text));
  }

  renderWorker(t, node, r, k, compact) {
    const color = statusColor(t, node.status);
    const live = node.status === "working" || node.status === "blocked" || node.status === "error";
    const card = node.cardId
      ? `#${node.cardId} ${safeText(node.cardTitle)}`.trim()
      : "No card yet";
    const twoLines = Math.floor(((r.w - 26 * k) / (6.6 * k)) * 2) - 8;
    const mark = node.status === "working"
      ? svg("mods/workspace-chrome/spinner.svg").size(13 * k).flex_none().text_color(color).spin(900)
      : div().size(8 * k).flex_none().rounded_full().bg(color);
    return this.nodeBox(t, `wf-w-${node.address}`, r, live ? color : t.border).p(12 * k).gap(5 * k)
      .child(h_flex().flex_none().gap(8).items_center().justify_between()
        .child(h_flex().gap(8 * k).items_center().min_w(0)
          .child(agentIcon(t, node, 18 * k))
          .child(div().min_w(0).truncate().text_size(14.5 * k).font_semibold().text_color(t.foreground).child(safeText(node.name))))
        .child(h_flex().flex_none().gap(6).items_center()
          .child(mark)
          .child(div().text_size(12.5 * k).font_medium().text_color(color).child(WORD[node.status] ?? safeText(node.status)))))
      .when(!compact, (el) => el.child(div().flex_none().truncate().text_size(12.5 * k).text_color(t.muted)
        .child(`${safeText(node.position)} on ${safeText(node.projectName)}`)))
      .child(div().text_size(12.5 * k).line_height(`${Math.round(17 * k)}px`)
        .when(compact, (el) => el.truncate())
        .text_color(node.cardId ? t.foreground : t.muted).child(compact ? `${safeText(node.position)}: ${card}` : shorten(card, twoLines)));
  }

  renderRole(t, i, r, k) {
    const [title, text] = ROLES[i];
    return v_flex().id(`wf-role-${i}`).absolute().left(r.x).top(r.y).w(r.w).h(r.h).overflow_hidden()
      .p(12 * k).gap(5 * k).justify_center().rounded(10).border_1().border_dashed().border_color(t.border).bg(t.background)
      .child(div().text_size(14 * k).font_medium().text_color(t.foreground).child(title))
      .child(div().text_size(12.5 * k).line_height(`${Math.round(17 * k)}px`).text_color(t.muted).child(text));
  }

  renderGraph(t, topo, workers, counts) {
    const chromeH = 56 + (this.size.width >= 820 && this.size.height >= 560 ? 116 : 98);
    const W = this.size.width - 2, H = Math.max(120, this.size.height - chromeH - 2);
    const slots = workers.length || ROLES.length;
    const g = this.layoutGraph(W, H, slots);
    const { k } = g;
    const lead = topo.lead;
    const leadBusy = ["working", "blocked", "error"].includes(lead?.status);
    const leadColor = leadBusy ? statusColor(t, lead.status) : t.muted;
    const cardCol = new Map((this.data?.cards ?? []).map((c) => [String(c.id), c.col]));
    const reviewing = workers.some((w) => w.status === "working" && w.position === "reviewer");
    const quiet = t.input && t.input !== t.background ? t.input : t.dim ?? t.border;
    const icon = (name, color) => svg(`mods/workspace-chrome/${name}.svg`).size(17 * k).flex_none().text_color(color);

    const busy = (i) => (workers[i]?.status === "working" ? 1 : 0);

    const edges = [
      ...this.renderEdge(t, "wf-e-owner", g.owner, g.lead, g, {
        color: lead?.status === "working" ? leadColor : quiet, flowing: lead?.status === "working", dashed: !lead,
      }),
      // Quiet paths first, so a working path stays on top where they meet.
      ...g.workers.map((r, i) => [r, i]).sort((a, b) => busy(a[1]) - busy(b[1])).flatMap(([r, i]) => {
        const w = workers[i];
        if (!w) {
          return [
            ...this.renderEdge(t, `wf-e-in-${i}`, g.lead, r, g, { color: quiet, dashed: true }),
            ...this.renderEdge(t, `wf-e-out-${i}`, r, g.review, g, { color: quiet, dashed: true }),
          ];
        }
        const flowing = w.status === "working";
        const handedIn = ["review", "done"].includes(cardCol.get(String(w.cardId)));
        const alert = w.status === "blocked" || w.status === "error";
        const inColor = flowing || alert ? statusColor(t, w.status) : handedIn ? t.done : quiet;
        const outColor = flowing ? statusColor(t, w.status) : handedIn ? t.done : quiet;
        return [
          ...this.renderEdge(t, `wf-e-in-${i}`, g.lead, r, g, { color: inColor, flowing }),
          ...this.renderEdge(t, `wf-e-out-${i}`, r, g.review, g, { color: outColor, flowing }),
        ];
      }),
      ...this.renderEdge(t, "wf-e-done", g.review, g.done, g, { color: reviewing ? statusColor(t, "working") : quiet, flowing: reviewing }),
    ];

    const nodes = [
      this.renderSideNode(t, "wf-owner", g.owner, k, {
        icon: icon("square-pen", t.foreground), title: "Owner",
        text: "A person. Sets the goal and approves anything risky.",
      }),
      this.renderSideNode(t, "wf-lead", g.lead, k, {
        icon: lead ? agentIcon(t, { ...lead, agent: lead.agent || "claude" }, 18 * k) : svg("icons/agent.svg").size(18 * k).flex_none().text_color(t.muted),
        title: "Friday",
        border: leadBusy ? leadColor : t.border,
        text: "The lead agent. Splits the goal into cards and picks a worker for each.",
      }).child(div().flex_none().text_size(12.5 * k).font_medium().text_color(leadColor)
        .child(!lead ? "Not running" : leadBusy ? WORD[lead.status] : "Ready")),
      ...g.workers.map((r, i) => (workers[i] ? this.renderWorker(t, workers[i], r, k, g.compact) : this.renderRole(t, i, r, k))),
      this.renderSideNode(t, "wf-review", g.review, k, {
        icon: icon("search", stageColor(t, "review")), title: "Review",
        badge: this.data ? String(counts.review) : "-", badgeColor: counts.review ? stageColor(t, "review") : t.muted,
        text: "Friday checks the result before it counts as finished.",
      }),
      this.renderSideNode(t, "wf-done", g.done, k, {
        icon: icon("circle-check", t.done), title: "Done",
        badge: this.data ? String(counts.done) : "-", badgeColor: counts.done ? t.done : t.muted,
        text: "Checked, accepted, and reported to the owner.",
      }),
    ];

    return div().id("wf-scroll").flex_1().min_h(0).w_full().overflow_y_scrollbar()
      .child(div().relative().w(W).h(g.height).children(edges).children(nodes));
  }

  render(_cx) {
    const t = theme();
    const topo = collectTopology(this.data);
    const workers = topo.groups.flatMap((grp) => grp.nodes).filter((n) => n.isWorker);
    const cards = this.data?.cards ?? [];
    const counts = Object.fromEntries(COLS.map((c) => [c, cards.filter((x) => x.col === c).length]));

    return v_flex().id("crew-workflow-popup").size_full().overflow_hidden()
      .bg(t.background)
      .track_focus(this.handle)
      .on_size_change((sz, cx) => {
        if (Math.abs(sz.width - this.size.width) >= 1 || Math.abs(sz.height - this.size.height) >= 1) {
          this.size = sz;
          cx.notify();
        }
      })
      .on_key_down((e, cx) => {
        if (e.key === "escape") { this.close(); cx.stop_propagation(); }
      })
      .child(this.renderHeader(t, workers))
      .child(this.renderGraph(t, topo, workers, counts))
      .child(this.renderStages(t, counts));
  }
}
