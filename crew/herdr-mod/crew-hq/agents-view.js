// Live Agent Topology Visualization for Crew HQ:
// Orchestrator -> Projects -> Spawned Sub-Agents (workers + Herdr sub_agents),
// with real-time state, current task, live status output, and direct terminal actions.
import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Input } from "gpui-base";
import { agents, focused, panes, run, settings, spaces, terminals } from "herdr";
import { baseName } from "./host.js";

const ICON = "mods/workspace-chrome";
const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";
const POSITIONS = ["builder", "tester", "researcher"];
const WORD = { working: "Working", blocked: "Needs you", error: "Failed", done: "Done", idle: "Idle", starting: "Starting" };

function age(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function statusColor(t, status) {
  if (status === "working") return t.working ?? t.accent;
  if (status === "blocked") return t.blocked;
  if (status === "error") return t.ansi1 ?? t.blocked;
  if (status === "done") return t.done;
  return t.muted;
}

function statusMark(t, status) {
  const slot = h_flex().w(14).h(14).flex_none().items_center().justify_center();
  if (status === "working") {
    return slot.child(svg(`${ICON}/spinner.svg`).size(12).text_color(t.working ?? t.accent).spin(900));
  }
  if (status === "blocked" || status === "error") {
    const col = status === "error" ? (t.ansi1 ?? t.blocked) : t.blocked;
    return slot.child(h_flex().size(14).items_center().justify_center().rounded(4).bg(col + "26")
      .text_size(10).font_bold().text_color(col).child("!"));
  }
  const dot = div().size(7).rounded_full();
  return slot.child(status === "done" ? dot.bg(t.done) : dot.border(1.5).border_color(t.idle ?? t.muted));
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

function normalizeStatus(term, ag) {
  // terminals() gives status as a plain word and keeps the agent's own report in `report`.
  const own = typeof term?.status === "string" ? term.status : term?.status?.state;
  const s = ag?.status ?? own ?? "idle";
  if (s === "failed") return "error";
  return s;
}

export function collectTopology(crewData) {
  const liveTerms = (terminals() ?? []).filter((t) => t.state === "live");
  const liveAgents = agents() ?? [];
  const livePanes = panes() ?? [];
  const liveSpaces = spaces() ?? [];
  const curFocus = focused();

  const agentByAddr = new Map(liveAgents.map((a) => [a.address, a]));
  const paneByTerm = new Map(livePanes.map((p) => [p.terminal, p]));
  const spaceById = new Map(liveSpaces.map((s) => [s.id, s]));
  const cardById = new Map((crewData?.cards ?? []).map((c) => [String(c.id), c]));

  let lead = null;
  const projectMap = new Map();
  const counts = { working: 0, blocked: 0, error: 0, done: 0, idle: 0, workers: 0 };

  const ensureGroup = (key, name, folder, repo) => {
    if (!projectMap.has(key)) {
      projectMap.set(key, { key, name, folder, repo: repo || "", nodes: [] });
    }
    return projectMap.get(key);
  };

  for (const p of crewData?.projects ?? []) {
    ensureGroup(p.folder, p.name, p.folder, p.repo);
  }

  const seen = new Set();
  const buildNode = (term, ag, depth = 0) => {
    const addr = term?.address ?? ag?.address;
    if (!addr || seen.has(addr)) return null;
    seen.add(addr);
    const labels = term?.labels ?? {};
    const role = labels["crew.role"] ?? null;
    const isWorker = role === "worker";
    const status = normalizeStatus(term, ag);
    const cardId = labels["crew.card"] ?? null;
    const card = cardId ? cardById.get(String(cardId)) : null;
    const pane = paneByTerm.get(addr);
    const space = pane ? spaceById.get(pane.space) : null;
    const folder = labels["crew.project"] || term?.cwd || space?.folder || "";
    const projectName = folder ? baseName(folder) : (space?.name || "Workspace");
    const task = labels["crew.task"] || card?.title || ag?.title || term?.title || "";
    const detail = term?.report?.msg || "";
    const since = ag?.since ?? term?.status_ms ?? null;
    const node = {
      address: addr,
      name: term?.name || ag?.pane_name || ag?.app || addr,
      role,
      isWorker,
      agent: labels["crew.agent"] || (ag?.app?.includes("claude") ? "claude" : ag?.app?.includes("antigravity") ? "agy" : ""),
      position: labels["crew.position"] || (isWorker ? "builder" : "agent"),
      cardId,
      cardTitle: card?.title ?? "",
      folder,
      projectName,
      task,
      detail,
      status,
      since,
      program: ag?.program ?? null,
      hasPane: Boolean(pane),
      focused: curFocus?.terminal === addr,
      depth,
      parent: term?.parent ?? null,
    };
    return node;
  };

  // 1. Identify Orchestrator first
  for (const term of liveTerms) {
    if (term?.labels?.["crew.role"] === "orchestrator") {
      lead = buildNode(term, agentByAddr.get(term.address), 0);
      break;
    }
  }

  // 2. Crew workers (spawned sub-agents)
  for (const term of liveTerms) {
    if (term?.labels?.["crew.role"] !== "worker") continue;
    const node = buildNode(term, agentByAddr.get(term.address), 0);
    if (!node) continue;
    counts.workers += 1;
    counts[node.status] = (counts[node.status] ?? 0) + 1;
    const grp = ensureGroup(node.folder || node.projectName, node.projectName, node.folder, "");
    grp.nodes.push(node);
  }

  // 3. Any other live agents in Herdr spaces (e.g., interactive Antigravity / Claude sessions)
  for (const ag of liveAgents) {
    if (seen.has(ag.address)) continue;
    const term = liveTerms.find((t) => t.address === ag.address);
    const node = buildNode(term, ag, 0);
    if (!node) continue;
    counts[node.status] = (counts[node.status] ?? 0) + 1;
    const grp = ensureGroup(node.folder || node.projectName, node.projectName, node.folder, "");
    grp.nodes.push(node);
  }

  // Sort groups: ones with active agents first, then alphabetical
  const groups = [...projectMap.values()].sort((a, b) => {
    const aw = a.nodes.length ? 0 : 1, bw = b.nodes.length ? 0 : 1;
    if (aw !== bw) return aw - bw;
    return a.name.localeCompare(b.name);
  });

  return { lead, groups, counts, now: Date.now() };
}

export function renderAgentsView(host, t, { btn, chip, sectionTitle, emptyState }) {
  const topo = collectTopology(host.data);
  const { lead, groups, counts, now } = topo;
  const projects = host.data?.projects ?? [];
  const spawnProj = projects.find((p) => p.id === host.projectId) ?? projects[0] ?? null;
  const events = host.data?.events ?? [];
  const lim = host.data?.limits;

  // 1. Live Status Counters Strip
  const statPill = (label, n, col) => h_flex().flex_1().min_w(0).px(8).py(6).gap(6).items_center().justify_between()
    .rounded(6).border_1().border_color(n > 0 && col !== t.muted ? col : t.border).bg(t.background)
    .child(div().text_size(11).text_color(t.muted).child(label))
    .child(div().font_family(mono()).text_size(12.5).font_semibold().text_color(n > 0 ? col : t.muted).child(String(n)));

  const summaryBar = h_flex().flex_none().gap(6)
    .child(statPill("Working", counts.working, t.working ?? t.accent))
    .child(statPill("Alerts", counts.blocked + counts.error, t.blocked))
    .child(statPill("Done", counts.done, t.done))
    .child(statPill("Workers", `${counts.workers}/6`, t.foreground));

  // 2. Quick Spawn Sub-Agent Form (optional toggle)
  const spawnForm = host.showSpawnForm && spawnProj ? v_flex().flex_none().p(10).gap(8).rounded(8).border_1().border_color(t.accent).bg(t.chrome)
    .child(sectionTitle(t, `Spawn sub-agent on ${spawnProj.name}`,
      div().font_family(mono()).text_size(11).text_color(lim?.claude_empty ? t.blocked : t.muted)
        .child(lim?.claude_empty ? `engine: Gemini (${lim.gemini_model})` : "engine: auto (Claude / Gemini)")))
    .child(h_flex().gap(6).items_center()
      .child(h_flex().flex_1().min_w(0).h(28).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(host.spawnInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
      .child(btn(t, "ag-spawn-go", "Spawn", (cx) => host.submitSpawn(cx), { primary: true, h: 28, px: 10, disabled: Boolean(host.busy) })))
    .child(h_flex().flex_wrap().gap(5).items_center()
      .child(div().text_size(11).text_color(t.muted).child("Project:"))
      .children(projects.map((p) => chip(t, `ag-sp-p-${p.id}`, p.name, p.id === spawnProj.id, (cx) => { host.projectId = p.id; cx.notify(); })))
      .child(div().pl(4).text_size(11).text_color(t.muted).child("Role:"))
      .children(POSITIONS.map((pos) => chip(t, `ag-sp-r-${pos}`, pos, host.spawnPos === pos, (cx) => { host.spawnPos = pos; cx.notify(); })))) : null;

  // 3. Root Orchestrator Node
  const leadCol = lead ? statusColor(t, lead.status) : t.muted;
  const leadNode = v_flex().id("topo-lead").flex_none().p(11).gap(6).rounded(8)
    .border_1().border_color(lead?.focused ? t.accent : (lead?.status === "blocked" || lead?.status === "error") ? t.blocked : t.border)
    .bg(t.chrome)
    .child(h_flex().items_center().justify_between().gap(8)
      .child(h_flex().gap(8).items_center().min_w(0)
        .child(lead ? programIcon(lead.program, lead.agent || "claude", 16, t) : svg("icons/agent.svg").size(16).text_color(t.muted))
        .child(div().text_size(13).font_semibold().text_color(t.accent).child("friday"))
        .when(Boolean(lead), (el) => el.child(
          h_flex().gap(4).items_center()
            .child(statusMark(t, lead.status))
            .child(div().text_size(11.5).font_medium().text_color(leadCol).child(WORD[lead.status] || lead.status))
        ))
        .when(Boolean(lead?.since), (el) => el.child(div().font_family(mono()).text_size(11).text_color(t.muted).child(age(now - lead.since)))))
      .child(h_flex().gap(5).flex_none()
        .when(Boolean(lead), (el) => el.child(btn(t, "topo-focus-lead", "Focus", () => run("pane.focus", { terminal: lead.address }), { h: 24, px: 8, size: 11.5 })))
        .when(!lead, (el) => el.child(btn(t, "topo-start-lead", "Start orchestrator", (cx) => host.runCrew(cx, "start", ["start"], "Could not start orchestrator", "Started orchestrator"), { primary: true, h: 24, px: 9, size: 11.5 })))
        .when(Boolean(spawnProj), (el) => el.child(btn(t, "topo-spawn-toggle", host.showSpawnForm ? "Cancel" : "+ Sub-agent", (cx) => {
          host.showSpawnForm = !host.showSpawnForm;
          if (host.showSpawnForm) host.spawnInput.focus(); else host.spawnInput.blur();
          cx.notify();
        }, { primary: !host.showSpawnForm, h: 24, px: 9, size: 11.5 })))))
    .child(div().text_size(12).line_height("17px").text_color(lead?.status === "blocked" || lead?.status === "error" ? t.blocked : t.muted)
      .child(lead ? (lead.detail || lead.task || "Coordinating workers across your projects") : "No orchestrator running. Start one to coordinate Claude and Gemini sub-agents."));

  // 4. Tree Connector Helper + Sub-Agent Node Card
  const renderWorkerNode = (node, isLast) => {
    const col = statusColor(t, node.status);
    const askingStop = host.confirmStopWorker === node.address;
    const openTerm = () => run(node.hasPane ? "pane.focus" : "terminal.peek", { terminal: node.address });

    return h_flex().id(`topo-row-${node.address}`).flex_none().items_stretch()
      // Tree trunk + horizontal elbow arm
      .child(h_flex().w(24).flex_none().items_center()
        .child(v_flex().w(2).h_full().flex_none()
          .child(div().w(2).flex_1().bg(col === t.muted ? t.border : col))
          .child(div().w(2).flex_1().bg(isLast ? t.background : t.border)))
        .child(div().w(14).h(2).flex_none().bg(col === t.muted ? t.border : col)))
      // Sub-agent node card
      .child(v_flex().flex_1().min_w(0).mb(7).p(9).gap(5).rounded(7)
        .border_1().border_color(node.focused ? t.accent : (node.status === "blocked" || node.status === "error") ? col : t.border)
        .bg(t.background)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_click(() => openTerm())
        .child(h_flex().items_center().justify_between().gap(6)
          .child(h_flex().gap(6).items_center().min_w(0)
            .child(programIcon(node.program, node.agent, 14, t))
            .child(div().truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(node.name))
            .child(div().font_family(mono()).text_size(10.5).text_color(t.muted).child(node.position))
            .when(Boolean(node.cardId), (el) => el.child(
              div().font_family(mono()).text_size(10.5).font_semibold().text_color(t.accent).child(`#${node.cardId}`)
            )))
          .child(h_flex().gap(5).items_center().flex_none()
            .when(Boolean(node.since), (el) => el.child(div().font_family(mono()).text_size(10.5).text_color(t.muted).child(age(now - node.since))))
            .child(statusMark(t, node.status))
            .child(div().text_size(11).font_medium().text_color(col).child(WORD[node.status] || node.status))))
        .when(Boolean(node.task), (el) => el.child(
          div().text_size(12).line_height("16px").text_color(t.foreground).child(`Working on: ${node.task}`)
        ))
        .when(Boolean(node.detail), (el) => el.child(
          div().text_size(11.5).line_height("16px").text_color(node.status === "blocked" || node.status === "error" ? col : t.muted)
            .child(node.detail)
        ))
        .child(h_flex().pt(2).gap(5).items_center().justify_between()
          .child(h_flex().gap(5).items_center()
            .child(btn(t, `ag-open-${node.address}`, node.hasPane ? "Focus" : "Peek", () => openTerm(), { h: 21, px: 7, size: 11 }))
            .when(node.status === "working" && node.isWorker, (el) => el.child(
              btn(t, `ag-int-${node.address}`, "Interrupt", (cx) => host.runCrew(cx, `int-${node.address}`, ["interrupt", node.name], "Interrupt failed", `Interrupted ${node.name}`), { h: 21, px: 7, size: 11 })
            )))
          .when(node.isWorker, (el) => el.child(
            askingStop
              ? h_flex().gap(4)
                .child(btn(t, `ag-sy-${node.address}`, "Confirm stop", (cx) => {
                  host.confirmStopWorker = null;
                  host.runCrew(cx, `stop-${node.address}`, ["stop", node.name], "Stop failed", `Stopped ${node.name}`);
                }, { danger: true, h: 21, px: 7, size: 11 }))
                .child(btn(t, `ag-sn-${node.address}`, "Cancel", (cx) => { host.confirmStopWorker = null; cx.notify(); }, { h: 21, px: 6, size: 11, quiet: true, color: t.muted }))
              : btn(t, `ag-st-${node.address}`, "Stop", (cx) => { host.confirmStopWorker = node.address; cx.notify(); }, { h: 21, px: 7, size: 11, quiet: true, color: t.muted })
          ))));
  };

  // 5. Project Branches under Orchestrator
  const treeBranches = groups.length
    ? v_flex().flex_none().pl(16)
      // Stem connecting Orchestrator down into project branches
      .child(div().w(2).h(10).bg(t.border))
      .children(groups.map((grp, gi) => {
        const lastGrp = gi === groups.length - 1;
        const proj = projects.find((p) => p.folder === grp.folder);
        return h_flex().id(`topo-proj-${grp.key}`).flex_none().items_stretch()
          .child(h_flex().w(18).flex_none().items_start()
            .child(v_flex().w(2).h_full().flex_none()
              .child(div().w(2).h(14).flex_none().bg(t.border))
              .child(div().w(2).flex_1().bg(lastGrp ? t.background : t.border)))
            .child(div().mt(13).w(12).h(2).flex_none().bg(t.border)))
          .child(v_flex().flex_1().min_w(0).pb(10)
            .child(h_flex().h(28).px(8).gap(8).items_center().justify_between().rounded(6).bg(t.chrome).border_1().border_color(t.border)
              .child(h_flex().gap(6).items_center().min_w(0)
                .child(div().truncate().text_size(12).font_semibold().text_color(t.foreground).child(grp.name))
                .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(`${grp.nodes.length} agent${grp.nodes.length === 1 ? "" : "s"}`)))
              .child(h_flex().gap(4).flex_none()
                .when(Boolean(proj), (el) => el.child(
                  btn(t, `topo-board-${proj.id}`, "Board", () => host.openBoardPopup(proj.id), { h: 20, px: 7, size: 10.5, tooltip: `Open Kanban & Git popup for ${proj.name}` })
                ))))
            .child(grp.nodes.length
              ? v_flex().pl(14).pt(6).children(grp.nodes.map((n, ni) => renderWorkerNode(n, ni === grp.nodes.length - 1)))
              : div().pl(16).py(6).text_size(11.5).text_color(t.muted).child("No active sub-agents on this project.")));
      }))
    : emptyState(t, "No live agents detected yet", "Start the orchestrator or spawn a sub-agent to watch its live topology here.");

  // 6. Recent Crew Activity Stream (real events from crew.db)
  const timeline = v_flex().flex_none().p(12).gap(6).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(sectionTitle(t, "Recent agent & board activity",
      div().font_family(mono()).text_size(11).text_color(t.muted).child(`${events.length} events`)))
    .children(events.length
      ? events.slice(0, 12).map((ev, i) => h_flex().id(`ev-${i}`).py(3).gap(8).items_start().border_t(i ? 1 : 0).border_color(t.border)
        .child(div().w(58).flex_none().font_family(mono()).text_size(10.5).text_color(t.muted).child(ev.ago))
        .child(div().flex_1().min_w(0).text_size(11.5).line_height("16px").text_color(t.foreground).child(`${ev.who}: ${ev.what}`)))
      : [div().text_size(12).text_color(t.muted).child("No recorded activity yet. Spawns, card moves, reviews, and commits appear here.")]);

  return v_flex().id("agents-scroll").flex_1().min_h(0).p(14).gap(10).overflow_y_scrollbar()
    .child(h_flex().flex_none().items_center().justify_between().gap(8)
      .child(div().min_w(0).truncate().text_size(12).text_color(t.muted).child("See how work moves from you to done"))
      .child(btn(t, "ag-visualize", "Visualize workflow", () => host.openWorkflowPopup(), { primary: true, h: 28, px: 12, tooltip: "Open the live workflow map" })))
    .child(summaryBar)
    .when(Boolean(spawnForm), (el) => el.child(spawnForm))
    .child(leadNode)
    .child(treeBranches)
    .child(timeline);
}
