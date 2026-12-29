// Crew HQ: native Herdr panel for per-project Kanban boards, brainstorming + GitHub PR inbox,
// detached-worktree code reviews, Claude/Gemini quota + API-equivalent spend, and GitHub activity.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  checking, exec, home, layout, nextCommand, notify, openOverlay, props as blockProps,
  run, settings, shared, setShared, theme, window as herdrWindow,
} from "herdr";
import { crewExec, isWindows, openLink } from "./host.js";
import UsagePage from "./usage/page.js";
import BoardPopup from "./board-popup.js";
import ApprovalsPopup, { collectApprovalAgents } from "./approvals-popup.js";
import WorkflowPopup from "./workflow-popup.js";
import RunPopup from "./run-popup.js";
import { RunControl, currentFolder, openRunPopup } from "./run-manager.js";
import { renderAgentsView } from "./agents-view.js";
import { renderSettingsView } from "./settings-view.js";
import {
  PAGE_SIZE, filterInbox, filterSkills, paginate, skillFacets, skillOrigin, skillOriginLabel, skillSourceRepo,
} from "./list-model.js";
import { renderPagination } from "./pagination.js";
import { renderBoardToolbar } from "./board-toolbar.js";

const PANEL = "crew-hq-panel";
const BADGE_KEY = "crew-hq.badge.v1";
const POLL_MS = 15000;
const WIDE_PX = 960;
const COMPACT_PX = 620;
const COLS = ["backlog", "todo", "doing", "review", "done"];
const TAB_KEYS = { 1: "board", 2: "agents", 3: "inbox", 4: "reviews", 5: "usage", 6: "skills", 7: "settings" };
const COL_LABEL = { backlog: "Backlog", todo: "Todo", doing: "Doing", review: "Review", done: "Done" };
// macOS and Linux only: apps started from the Dock get a short PATH.
const SH_PATH = 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"';

// Official GitHub contribution green ramps (dark + light).
const GH_DARK = { NONE: "#161b22", FIRST_QUARTILE: "#0e4429", SECOND_QUARTILE: "#006d32", THIRD_QUARTILE: "#26a641", FOURTH_QUARTILE: "#39d353" };
const GH_LIGHT = { NONE: "#ebedf0", FIRST_QUARTILE: "#9be9a8", SECOND_QUARTILE: "#40c463", THIRD_QUARTILE: "#30a14e", FOURTH_QUARTILE: "#216e39" };

const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";
const isLight = () => settings().appearance === "light";

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const ch of node?.children ?? []) {
    const hit = findNode(ch, id);
    if (hit) return hit;
  }
  return null;
}

function money(n) {
  const v = Number(n ?? 0);
  if (v >= 100) return `$${Math.round(v).toLocaleString("en-US")}`;
  if (v >= 10) return `$${v.toFixed(1)}`;
  return `$${v.toFixed(2)}`;
}

function tok(n) {
  const v = Number(n ?? 0);
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
}

function kindMeta(t, kind) {
  if (kind === "review-request") return { label: "review", color: t.blocked };
  if (kind === "ci-failed") return { label: "ci failed", color: t.ansi1 ?? t.blocked };
  if (kind === "pr") return { label: "pr", color: t.accent };
  if (kind === "issue") return { label: "issue", color: t.working ?? t.accent };
  if (kind === "mention") return { label: "mention", color: t.blocked };
  if (kind === "idea") return { label: "idea", color: t.done };
  return { label: kind || "item", color: t.muted };
}

function btn(t, id, label, onClick, opts = {}) {
  const primary = Boolean(opts.primary);
  const danger = Boolean(opts.danger);
  const disabled = Boolean(opts.disabled);
  const h = opts.h ?? 26;
  const bg = primary ? (t.solid ?? t.accent) : danger ? (t.ansi1 + "22") : t.chrome;
  const fg = primary ? (t.solid_foreground ?? t.accent_foreground) : danger ? (t.ansi1 ?? t.blocked) : (opts.color ?? t.foreground);
  let el = h_flex().id(id).h(h).px(opts.px ?? 9).gap(5).flex_none().items_center().justify_center().rounded(6)
    .text_size(opts.size ?? 12).font_medium().bg(bg).text_color(disabled ? t.dim : fg);
  if (!primary && !opts.quiet) el = el.border_1().border_color(danger ? (t.ansi1 ?? t.blocked) : t.border);
  if (opts.tooltip) el = el.tooltip(opts.tooltip);
  if (disabled) return el.child(label);
  return el.cursor_pointer()
    .hover((s) => (primary ? s.opacity(0.88) : s.bg(t.hover)))
    .active((s) => (primary ? s.opacity(0.74) : s.bg(t.selected)))
    .on_mouse_down("left", stop)
    .on_click((e, cx) => { cx.stop_propagation(); onClick(cx, e); })
    .child(label);
}

function chip(t, id, label, active, onClick) {
  return h_flex().id(id).h(24).px(9).flex_none().items_center().rounded(6)
    .bg(active ? t.selected : t.chrome)
    .border_1().border_color(active ? t.accent : t.border)
    .text_size(11.5).text_color(active ? t.foreground : t.muted)
    .when(active, (el) => el.font_semibold())
    .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_mouse_down("left", stop)
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
    .child(label);
}

function sectionTitle(t, title, right) {
  return h_flex().flex_none().items_center().justify_between().gap(8).pb(6)
    .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
    .when(Boolean(right), (el) => el.child(right));
}

function emptyState(t, headline, detail, action) {
  return v_flex().flex_none().p(16).gap(6).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(div().text_size(13).font_medium().text_color(t.foreground).child(headline))
    .child(div().text_size(12).line_height("17px").text_color(t.muted).child(detail))
    .when(Boolean(action), (el) => el.child(h_flex().pt(4).child(action)));
}

function renderToggle() {
  const t = theme(), root = layout(), node = findNode(root, PANEL), on = Boolean(node && !node.hidden);
  const badge = shared(BADGE_KEY) ?? { open: 0, fallback: false };
  const button = h_flex().id("toggle-crew-hq").h(26).px(8).gap(6).flex_none().items_center().rounded(6)
    .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
    .when(on, (el) => el.font_medium())
    .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).active((s) => s.bg(t.selected))
    .tooltip("Toggle Crew HQ (Board, Inbox, Reviews, Usage & GitHub)")
    .on_mouse_down("left", stop)
    .on_click(() => run("layout.toggle", { id: PANEL }))
    .child(svg("icons/agent.svg").size(13).flex_none().text_color(on ? t.accent : t.muted))
    .child("Crew HQ")
    .when(badge.open > 0, (el) => el.child(
      h_flex().h(16).px(5).items_center().rounded(4).bg(t.raised)
        .font_family(mono()).text_size(10.5).text_color(t.foreground).child(String(badge.open))
    ))
    .when(Boolean(badge.fallback), (el) => el.child(
      div().id("crew-hq-fb-dot").size(6).rounded_full().bg(t.blocked).tooltip("Claude limit reached: Gemini fallback active")
    ));
  return h_flex().size_full().pr(8).items_center().bg(t.chrome).border_b(1).border_color(t.border).child(button);
}

export default class CrewHQ extends View {
  init(_props, cx) {
    this.role = blockProps()?.role ?? "panel";
    if (this.role === "toggle") return;
    if (this.role === "board-popup") {
      this.popup = new BoardPopup(cx, blockProps());
      return;
    }
    if (this.role === "approvals-popup") {
      this.popup = new ApprovalsPopup(cx, blockProps());
      return;
    }
    if (this.role === "workflow-popup") {
      this.popup = new WorkflowPopup(cx, blockProps());
      return;
    }
    if (this.role === "run-popup") {
      this.popup = new RunPopup(cx, blockProps());
      return;
    }
    if (this.role === "run") {
      this.popup = new RunControl(cx);
      return;
    }
    this.handle = cx.focus_handle();
    this.tab = "board"; // board | agents | inbox | reviews | usage | skills
    this.data = null;
    this.loading = true;
    this.error = null;
    this.busy = null;
    this.notice = null;
    this.panelW = COMPACT_PX;
    this.wide = false;
    this.projectId = null;
    this.colFilter = "all";
    this.inboxFilter = "open";
    this.inboxPage = 1;
    this.sessionsPage = 1;
    this.skillsPage = 1;
    this.ideaProjectIdx = 0; // 0 = global, 1..N = project
    this.showAddCard = false;
    this.newCardCol = "todo";
    this.newCardPrio = 2;
    this.showAddProject = false;
    this.confirmDeleteCard = null;
    this.selectedReviewId = null;
    this.confirmPost = null; // { id, mode }
    this.crossReview = false;
    this.wasHidden = false;
    // Live Agents visualization state
    this.showSpawnForm = false;
    this.spawnPos = "builder";
    this.confirmStopWorker = null;
    this.confirmResetSettings = false;
    this.showJiraPicker = false;
    this._integSeeded = false;
    // Skillshare Overview + Library state
    this.ssStatus = null;
    this.ssList = [];
    this.ssLoading = false;
    this.ssError = null;
    this.ssLoaded = false;
    this.ssQuery = "";
    this.ssKind = "all";
    this.ssOrigin = "all";
    this.ssStatusFilter = "all";
    this.ssAudit = null;
    this.confirmUninstall = null;

    this.ideaInput = InputState.new({ placeholder: "Capture a brainstorm idea or task..." });
    this.ideaInput.on("submit", (_e, cx) => this.submitIdea(cx));
    this.cardInput = InputState.new({ placeholder: "Card title (e.g. Auth: token expiry tests)" });
    this.cardInput.on("submit", (_e, cx) => this.submitCard(cx));
    this.projectInput = InputState.new({ placeholder: "Local folder path (e.g. ~/Documents/code/app)" });
    this.projectInput.on("submit", (_e, cx) => this.submitProject(cx));
    this.reviewInput = InputState.new({ placeholder: "PR URL or owner/repo#12" });
    this.reviewInput.on("submit", (_e, cx) => this.submitReview(cx));
    this.spawnInput = InputState.new({ placeholder: "Task for sub-agent (scope and done check)..." });
    this.spawnInput.on("submit", (_e, cx) => this.submitSpawn(cx));
    this.ssInstallInput = InputState.new({ placeholder: "Install skill or agent (owner/repo or GitHub URL)" });
    this.ssInstallInput.on("submit", (_e, cx) => this.installSkill(cx));
    this.ssFilterInput = InputState.new({ placeholder: "Filter installed skills and agents..." });
    this.ssFilterInput.on("change", (_e, cx) => {
      this.ssQuery = this.ssFilterInput.value();
      this.skillsPage = 1;
      cx.notify();
    });
    this.jiraUrlInput = InputState.new({ placeholder: "Jira URL (https://your-org.atlassian.net)" });
    this.jiraEmailInput = InputState.new({ placeholder: "Jira account email" });
    this.jiraTokenInput = InputState.new({ placeholder: "Jira API token (stored in 0600 integrations.json)" });
    this.jiraKeyInput = InputState.new({ placeholder: "Jira project key (e.g. KAN)" });
    this.jiraKeyInput.on("submit", (_e, cx) => this.submitJiraLink(cx));
    this.slackWebhookInput = InputState.new({ placeholder: "Slack Incoming Webhook URL (https://hooks.slack.com/...)" });
    this.slackTokenInput = InputState.new({ placeholder: "Or Slack Bot Token (xoxb-...)" });
    this.slackChannelInput = InputState.new({ placeholder: "Channel ID (C01234...)" });

    // Inputs do not report their focus, so remember which one has the keyboard.
    // Every InputState drawn in this panel must be listed here.
    this.typingIn = null;
    for (const input of [
      this.ideaInput, this.cardInput, this.projectInput, this.reviewInput, this.spawnInput,
      this.ssInstallInput, this.ssFilterInput,
      this.jiraUrlInput, this.jiraEmailInput, this.jiraTokenInput, this.jiraKeyInput,
      this.slackWebhookInput, this.slackTokenInput, this.slackChannelInput,
    ]) {
      input.on("focus", () => { this.typingIn = input; });
      input.on("blur", () => { if (this.typingIn === input) this.typingIn = null; });
    }

    const panelVisible = () => !findNode(layout(), PANEL)?.hidden && herdrWindow()?.visible !== false;
    this.usagePage = new UsagePage(cx, () => this.tab === "usage" && panelVisible());

    if (checking()) {
      this.loading = false;
      this.data = {
        columns: COLS, projects: [], cards: [], inbox: [], reviews: [],
        cost: { today: 0, week: 0, week_proj: 0, month: 0, month_proj: 0, day_avg: 0, daily: [], by_model: [], by_project: [], sessions: [], sessions_total: 0 },
        limits: { claude_line: "", claude_empty: false, agy_lines: [], updated_ago: "never", gemini_model: "gemini-4-neon-high" },
        github: { login: "", last_sync_ago: "never", errors: [], contrib_total: 0, streak: 0, weeks: [] },
        events: [],
      };
      return;
    }

    this.refresh(cx, true);
    cx.timer.every(POLL_MS, (cx) => {
      if (herdrWindow()?.visible === false) return;
      if (findNode(layout(), PANEL)?.hidden) return;
      if (!this.busy) this.refresh(cx, false);
    });
    cx.timer.every(2000, (cx) => {
      if (this.tab === "agents" && panelVisible()) cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") this.handle.focus();
        else if (cmd === "toggle") run("layout.toggle", { id: PANEL });
        else if (cmd === "board-popup") this.openBoardPopup();
        else if (cmd === "approvals-popup") this.openApprovalsPopup();
        else if (cmd === "workflow") this.openWorkflowPopup();
        else if (cmd === "run") openRunPopup(currentFolder());
        else if (cmd === "sync") this.runSync(cx);
        else if (cmd === "refresh") { this.refresh(cx, true); if (this.tab === "skills") this.loadSkillshare(cx); if (this.tab === "usage") this.usagePage.refresh(cx, true); }
        else if (["board", "agents", "inbox", "reviews", "usage", "skills", "settings"].includes(cmd)) {
          this.tab = cmd;
          if (cmd === "usage") this.usagePage.refresh(cx);
          if (cmd === "skills" && !this.ssLoaded) this.loadSkillshare(cx);
        }
        cx.notify();
      }
    });
  }

  say(kind, text, cx) {
    this.notice = { kind, text, at: Date.now() };
    cx.notify();
  }

  refresh(cx, showLoading = false) {
    if (showLoading) { this.loading = true; cx.notify(); }
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(["snapshot"], { timeout: 25000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `exit ${r.code}`);
        const d = JSON.parse(r.stdout);
        this.data = d;
        this.error = null;
        if (!this.projectId && d.projects.length) this.projectId = d.projects[0].id;
        if (this.projectId && !d.projects.some((p) => p.id === this.projectId)) {
          this.projectId = d.projects[0]?.id ?? null;
        }
        if (!this.selectedReviewId && d.reviews.length) this.selectedReviewId = d.reviews[0].id;
        if (!this._integSeeded && d.integrations) {
          this._integSeeded = true;
          if (d.integrations.jira_url) this.jiraUrlInput.set_value(d.integrations.jira_url);
          if (d.integrations.jira_email) this.jiraEmailInput.set_value(d.integrations.jira_email);
          if (d.integrations.slack_channel) this.slackChannelInput.set_value(d.integrations.slack_channel);
        }
        const openCount = d.inbox.filter((x) => x.state === "open").length;
        const nextBadge = { open: openCount, fallback: Boolean(d.limits?.claude_empty) };
        if (JSON.stringify(shared(BADGE_KEY) ?? null) !== JSON.stringify(nextBadge)) {
          setShared(BADGE_KEY, nextBadge);
        }
      } catch (e) {
        this.error = String(e?.message ?? e).slice(0, 260);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  runCrew(cx, busyKey, args, failTitle, okMessage, after) {
    if (this.busy) return;
    this.busy = busyKey;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(args, { timeout: 90000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().replace(/^crew:\s*/, "") || `exit ${r.code}`);
        if (okMessage) this.say("ok", typeof okMessage === "function" ? okMessage(r.stdout.trim()) : okMessage, cx);
        after?.(r.stdout);
        this.busy = null;
        this.refresh(cx, false);
      } catch (e) {
        const msg = String(e?.message ?? e).slice(0, 280);
        this.busy = null;
        this.say("error", `${failTitle}: ${msg}`, cx);
        notify({ title: failTitle, body: msg, level: "error" });
      }
    });
  }

  runSync(cx) {
    this.runCrew(cx, "sync", ["sync"], "GitHub sync failed", (out) => out.split("\n")[0] || "GitHub synced");
  }

  runUsage(cx) {
    this.runCrew(cx, "usage", ["usage"], "Quota check failed", "Updated Claude and Gemini limits");
  }

  toggleWidth(cx) {
    this.wide = !this.wide;
    run("layout.resize", { id: PANEL, px: this.wide ? WIDE_PX : COMPACT_PX });
    cx.notify();
  }

  openBoardPopup(projectId = null, folder = null) {
    openOverlay({
      mod: "crew-hq",
      kind: "dialog",
      modal: false,
      frame: "none",
      width: 0.90,
      height: 0.86,
      props: { role: "board-popup", projectId: projectId ?? this.projectId, folder },
    });
  }

  openWorkflowPopup() {
    openOverlay({
      mod: "crew-hq",
      kind: "dialog",
      modal: false,
      frame: "none",
      // Covers the app fully: the panel behind it shows spend and folder paths.
      width: 1,
      height: 1,
      props: { role: "workflow-popup" },
    });
  }

  submitSpawn(cx) {
    const task = this.spawnInput.value().trim();
    const p = this.activeProject();
    if (!p) return this.say("error", "Add a project first before spawning a sub-agent", cx);
    if (!task) return this.say("error", "Enter a task for the sub-agent", cx);
    const slug = `${this.spawnPos.slice(0, 4)}-${Math.floor(Date.now() / 1000) % 1000}`;
    this.spawnInput.set_value("");
    this.showSpawnForm = false;
    this.runCrew(cx, `spawn-${slug}`, ["spawn", "auto", p.folder, slug, task, "--position", this.spawnPos],
      "Could not spawn sub-agent", `Spawned ${slug} (${this.spawnPos}) on ${p.name}`, (out) => {
        const at = / is (\S+) on /.exec(out)?.[1];
        if (at) run("terminal.peek", { terminal: at });
      });
  }

  saveJira(cx) {
    const url = this.jiraUrlInput.value().trim();
    const email = this.jiraEmailInput.value().trim();
    const token = this.jiraTokenInput.value().trim();
    const args = ["jira", "config"];
    if (url) args.push("--url", url);
    if (email) args.push("--email", email);
    if (token) args.push("--token", token);
    if (args.length === 2) return this.say("error", "Enter Jira URL, email, or API token first", cx);
    if (token) this.jiraTokenInput.set_value("");
    this.runCrew(cx, "jira-save", args, "Could not save Jira settings", "Saved Jira settings");
  }

  saveSlack(cx) {
    const wh = this.slackWebhookInput.value().trim();
    const tok = this.slackTokenInput.value().trim();
    const ch = this.slackChannelInput.value().trim();
    const args = ["slack", "config"];
    if (wh) args.push("--webhook", wh);
    if (tok) args.push("--token", tok);
    if (ch) args.push("--channel", ch);
    if (args.length === 2) return this.say("error", "Enter a Slack Webhook URL or Bot Token + Channel ID", cx);
    if (wh) this.slackWebhookInput.set_value("");
    if (tok) this.slackTokenInput.set_value("");
    this.runCrew(cx, "slack-save", args, "Could not save Slack settings", "Saved Slack settings");
  }

  submitJiraLink(cx) {
    const p = this.activeProject();
    const key = this.jiraKeyInput.value().trim().toUpperCase();
    if (!p) return;
    if (!key) return this.say("error", "Enter a Jira project key (e.g. KAN)", cx);
    this.jiraKeyInput.set_value("");
    this.showJiraPicker = false;
    this.runCrew(cx, `jlink-${p.id}`, ["jira", "link", p.name, key], "Jira link failed", `Linked ${p.name} to Jira ${key}`);
  }

  activeProject() {
    const ps = this.data?.projects ?? [];
    return ps.find((p) => p.id === this.projectId) ?? ps[0] ?? null;
  }

  submitIdea(cx) {
    const text = this.ideaInput.value().trim();
    if (!text) return this.say("error", "Type an idea before saving", cx);
    const ps = this.data?.projects ?? [];
    const p = this.ideaProjectIdx > 0 ? ps[this.ideaProjectIdx - 1] : null;
    const args = ["idea", text, ...(p ? ["--project", p.name] : [])];
    this.ideaInput.set_value("");
    this.runCrew(cx, "idea", args, "Could not save idea", p ? `Saved idea to ${p.name}` : "Saved idea to inbox");
  }

  submitCard(cx) {
    const title = this.cardInput.value().trim();
    const p = this.activeProject();
    if (!p) return this.say("error", "Add a project first before creating a card", cx);
    if (!title) return this.say("error", "Type a card title first", cx);
    this.cardInput.set_value("");
    this.showAddCard = false;
    this.runCrew(cx, "card-add", ["card", "add", title, "--project", p.name, "--col", this.newCardCol, "--prio", String(this.newCardPrio)],
      "Could not add card", `Added card to ${p.name} / ${COL_LABEL[this.newCardCol]}`);
  }

  submitProject(cx) {
    const folder = this.projectInput.value().trim();
    if (!folder) return this.say("error", "Enter a local project folder path", cx);
    this.projectInput.set_value("");
    this.showAddProject = false;
    this.runCrew(cx, "proj-add", ["project", "add", folder], "Could not add project", (out) => out.split("\n")[0] || "Project added");
  }

  submitReview(cx) {
    const ref = this.reviewInput.value().trim();
    if (!ref) return this.say("error", "Paste a GitHub PR URL or owner/repo#N", cx);
    const p = this.activeProject();
    const args = ["review", ref, ...(p && !ref.includes("/") ? ["--project", p.name] : []), ...(this.crossReview ? ["--cross"] : [])];
    this.reviewInput.set_value("");
    this.runCrew(cx, "review-start", args, "Could not start review", (out) => out.split("\n")[0] || "Reviewer started");
  }

  spawnCard(cx, card) {
    const p = (this.data?.projects ?? []).find((x) => x.id === card.project_id);
    if (!p) return;
    const name = `c${card.id}-${p.name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 12) || "work"}`;
    const task = `Card #${card.id}: ${card.title}${card.body ? "\n\n" + card.body : ""}`;
    this.runCrew(cx, `spawn-${card.id}`, ["spawn", "auto", p.folder, name, task, "--card", String(card.id)],
      "Could not start worker", `Started worker ${name} on #${card.id}`, (out) => {
        const at = / is (\S+) on /.exec(out)?.[1];
        if (at) run("terminal.peek", { terminal: at });
      });
  }

  openUrl(cx, url) {
    openLink(cx, url);
  }

  // ---- Skillshare Overview + Library actions ----

  shSkillshare(args, timeout = 60000) {
    if (isWindows()) return exec("skillshare", args, { timeout });
    const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
    return exec("/bin/sh", ["-c", `${SH_PATH} skillshare ${args.map(q).join(" ")}`], { timeout });
  }

  loadSkillshare(cx) {
    if (this.ssLoading) return;
    this.ssLoading = true;
    this.ssError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [st, ls] = await Promise.all([
          this.shSkillshare(["status", "--json"], 25000),
          this.shSkillshare(["list", "--all", "--json", "--no-tui"], 25000),
        ]);
        if (st.code !== 0) throw new Error((st.stderr || st.stdout).trim() || `skillshare status exited ${st.code}`);
        this.ssStatus = JSON.parse(st.stdout);
        this.ssList = ls.code === 0 && ls.stdout.trim() ? JSON.parse(ls.stdout) : [];
        this.ssLoaded = true;
        this.ssError = null;
      } catch (e) {
        this.ssError = String(e?.message ?? e).slice(0, 260);
      } finally {
        this.ssLoading = false;
        cx.notify();
      }
    });
  }

  runSkillshare(cx, key, args, failTitle, okMessage, after) {
    if (this.busy) return;
    this.busy = key;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.shSkillshare(args, 120000);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `exit ${r.code}`);
        after?.(r.stdout);
        if (okMessage) this.say("ok", typeof okMessage === "function" ? okMessage(r.stdout.trim()) : okMessage, cx);
        this.busy = null;
        this.loadSkillshare(cx);
      } catch (e) {
        const msg = String(e?.message ?? e).slice(0, 280);
        this.busy = null;
        this.say("error", `${failTitle}: ${msg}`, cx);
      }
    });
  }

  installSkill(cx) {
    const src = this.ssInstallInput.value().trim();
    if (!src) return this.say("error", "Enter a GitHub owner/repo or URL to install", cx);
    this.ssInstallInput.set_value("");
    this.runSkillshare(cx, "ss-install", ["install", src], "Install failed", `Installed from ${src}`);
  }

  auditSkills(cx) {
    this.runSkillshare(cx, "ss-audit", ["audit", "--json"], "Audit failed", "Skillshare audit finished", (out) => {
      try {
        const d = JSON.parse(out);
        const findings = d.findings ?? d.issues ?? [];
        this.ssAudit = Array.isArray(findings)
          ? (findings.length ? `${findings.length} finding(s) reported` : "Audit clean: 0 issues found")
          : "Audit completed";
      } catch {
        this.ssAudit = out.trim().split("\n").slice(-1)[0] || "Audit completed";
      }
    });
  }

  // ---- Header + Tabs ----

  openApprovalsPopup() {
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

  renderHeader(t) {
    const lim = this.data?.limits;
    const openInbox = (this.data?.inbox ?? []).filter((x) => x.state === "open").length;
    const readyReviews = (this.data?.reviews ?? []).filter((x) => x.state === "ready" || x.state === "running").length;
    const approvalCount = collectApprovalAgents().filter((a) => a.status === "blocked").length
      + (this.data?.cards ?? []).filter((c) => c.col === "review").length
      + (this.data?.reviews ?? []).filter((r) => r.state === "ready").length;
    const tabs = [
      ["board", "Board"],
      ["agents", "Agents"],
      ["inbox", openInbox ? `Inbox (${openInbox})` : "Inbox"],
      ["reviews", readyReviews ? `Reviews (${readyReviews})` : "Reviews"],
      ["usage", "Usage"],
      ["skills", "Skills"],
    ];

    return v_flex().flex_none().bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().h(40).px(14).items_center().justify_between().gap(8)
        .child(h_flex().items_center().gap(8).min_w(0)
          .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("Crew HQ"))
          .when(Boolean(lim?.claude_empty), (el) => el.child(
            h_flex().h(20).px(7).gap(5).items_center().rounded(5).bg(t.selected).border_1().border_color(t.blocked)
              .child(div().size(6).rounded_full().bg(t.blocked))
              .child(div().text_size(11).font_medium().text_color(t.blocked).child("Gemini fallback"))
          ))
          .when(Boolean(this.busy), (el) => el.child(
            div().text_size(11.5).text_color(t.muted).child(`Working (${this.busy})...`)
          )))
        .child(h_flex().items_center().gap(4).flex_none()
          .child(btn(t, "hq-approvals", approvalCount ? `Approvals (${approvalCount})` : "Approvals", () => this.openApprovalsPopup(), { h: 24, px: 8, size: 11.5, primary: approvalCount > 0, tooltip: "Open Agent Approvals popup (key a)" }))
          .child(btn(t, "hq-settings", "Settings", (cx) => {
            this.tab = this.tab === "settings" ? "board" : "settings";
            this.confirmResetSettings = false;
            cx.notify();
          }, { h: 24, px: 8, size: 11.5, primary: this.tab === "settings", tooltip: "Configure Friday, Claude Code, Antigravity (Gemini), sync and theme (key 7)" }))
          .child(btn(t, "hq-width", this.wide ? "Compact" : "Wide", (cx) => this.toggleWidth(cx), { h: 24, px: 8, size: 11.5, tooltip: "Switch panel width (620px / 960px)" }))
          .child(btn(t, "hq-close", "Close", () => run("layout.hide", { id: PANEL }), { h: 24, px: 8, size: 11.5, quiet: true, color: t.muted, tooltip: "Hide Crew HQ panel" }))))
      .child(h_flex().px(14).gap(14).items_center()
        .children(tabs.map(([id, label]) => {
          const active = this.tab === id;
          return h_flex().id(`hq-tab-${id}`).h(32).items_center().cursor_pointer()
            .border_b(2).border_color(active ? t.accent : t.chrome)
            .text_size(12.5).text_color(active ? t.foreground : t.muted)
            .when(active, (el) => el.font_semibold())
            .hover((s) => s.text_color(t.foreground))
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => {
              this.tab = id;
              this.confirmDeleteCard = null;
              this.confirmPost = null;
              this.confirmUninstall = null;
              if (id === "usage") this.usagePage.refresh(cx);
              if (id === "skills" && !this.ssLoaded) this.loadSkillshare(cx);
              cx.notify();
            })
            .child(label);
        })));
  }

  renderNotice(t) {
    if (this.error) {
      return h_flex().flex_none().px(14).py(8).gap(8).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.blocked).child(`Error: ${this.error}`))
        .child(btn(t, "hq-retry", "Retry", (cx) => this.refresh(cx, true), { h: 24, px: 8, size: 11.5 }));
    }
    if (!this.notice || Date.now() - this.notice.at > 7000) return null;
    const isErr = this.notice.kind === "error";
    return h_flex().flex_none().px(14).py(7).gap(8).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).text_size(12).text_color(isErr ? t.blocked : t.done).child(this.notice.text))
      .child(btn(t, "hq-notice-x", "Dismiss", (cx) => { this.notice = null; cx.notify(); }, { h: 22, px: 6, size: 11, quiet: true, color: t.muted }));
  }

  // ---- View 1: Kanban Board ----

  renderBoard(t) {
    const projects = this.data?.projects ?? [];
    const active = this.activeProject();
    const cards = active ? (this.data?.cards ?? []).filter((c) => c.project_id === active.id) : [];
    const fiveCol = this.panelW >= 740;
    const toolbar = renderBoardToolbar(this, t, { btn });

    const addProjectForm = this.showAddProject ? h_flex().flex_none().p(10).gap(8).items_center().rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(h_flex().flex_1().min_w(0).h(28).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.projectInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
      .child(btn(t, "proj-add-save", "Add project", (cx) => this.submitProject(cx), { primary: true, h: 28 })) : null;

    const addCardForm = this.showAddCard && active ? v_flex().flex_none().p(10).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(h_flex().gap(8).items_center()
        .child(h_flex().flex_1().min_w(0).h(28).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
          .child(Input.new(this.cardInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
        .child(btn(t, "card-add-save", "Add card", (cx) => this.submitCard(cx), { primary: true, h: 28 })))
      .child(h_flex().flex_wrap().gap(6).items_center()
        .child(div().text_size(11.5).text_color(t.muted).child("Column:"))
        .children(["backlog", "todo", "doing"].map((col) => chip(t, `new-col-${col}`, COL_LABEL[col], this.newCardCol === col, (cx) => {
          this.newCardCol = col; cx.notify();
        })))
        .child(div().pl(6).text_size(11.5).text_color(t.muted).child("Priority:"))
        .children([1, 2, 3].map((pr) => chip(t, `new-prio-${pr}`, `P${pr}`, this.newCardPrio === pr, (cx) => {
          this.newCardPrio = pr; cx.notify();
        })))) : null;

    const integ = this.data?.integrations ?? {};
    const jiraProjs = integ.jira_projects ?? [];
    const jiraPickerBar = this.showJiraPicker && active ? v_flex().flex_none().p(10).gap(8).rounded(8).border_1().border_color(t.accent).bg(t.chrome)
      .child(sectionTitle(t, `Connect Jira board to ${active.name}`,
        btn(t, "jp-open-set", "Jira Settings", (cx) => { this.showJiraPicker = false; this.tab = "settings"; cx.notify(); }, { h: 22, px: 7, size: 11 })))
      .when(jiraProjs.length > 0, (el) => el.child(
        h_flex().flex_wrap().gap(5)
          .children(jiraProjs.slice(0, 14).map((jp) => chip(t, `jp-pick-${jp.key}`, `${jp.key}: ${jp.name}`, active.jira_project === jp.key, (cx) => {
            this.showJiraPicker = false;
            this.runCrew(cx, `jlink-${active.id}`, ["jira", "link", active.name, jp.key], "Jira link failed", `Linked ${active.name} to Jira ${jp.key}`);
          })))
      ))
      .child(h_flex().gap(6).items_center()
        .child(h_flex().flex_1().min_w(0).h(26).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
          .child(Input.new(this.jiraKeyInput).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground)))
        .child(btn(t, "jp-link-save", "Link key", (cx) => this.submitJiraLink(cx), { primary: true, h: 26, px: 9, size: 11.5 }))
        .when(Boolean(active.jira_project), (el) => el.child(
          btn(t, "jp-unlink", "Unlink", (cx) => {
            this.showJiraPicker = false;
            this.runCrew(cx, `junlink-${active.id}`, ["jira", "link", active.name, "-"], "Unlink failed", `Unlinked Jira from ${active.name}`);
          }, { h: 26, px: 8, size: 11.5, quiet: true, color: t.muted })
        ))) : null;

    if (!projects.length) {
      return v_flex().flex_1().min_h(0).p(14).gap(12).overflow_y_scrollbar()
        .child(toolbar)
        .when(Boolean(addProjectForm), (el) => el.child(addProjectForm))
        .child(emptyState(t, "No projects registered yet",
          "Add a local git repository folder to track its Kanban board and link GitHub PRs and issues automatically.",
          btn(t, "empty-add-proj", "+ Add project", (cx) => { this.showAddProject = true; this.projectInput.focus(); cx.notify(); }, { primary: true })));
    }

    const renderCard = (card) => {
      const idx = COLS.indexOf(card.col);
      const askingDel = this.confirmDeleteCard === card.id;
      return v_flex().id(`card-${card.id}`).flex_none().p(9).gap(6).rounded(7)
        .border_1().border_color(card.prio === 1 ? t.blocked : t.border).bg(t.background)
        .child(h_flex().items_center().justify_between().gap(6)
          .child(h_flex().items_center().gap(6)
            .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(`#${card.id}`))
            .when(Boolean(card.jira_key), (el) => el.child(
              btn(t, `card-jk-${card.id}`, card.jira_key, (cx) => this.openUrl(cx, card.jira_url), { h: 18, px: 5, size: 10, color: t.accent, tooltip: "Open in Jira" })
            ))
            .when(card.prio === 1, (el) => el.child(div().text_size(10.5).font_semibold().text_color(t.blocked).child("P1"))))
          .child(div().text_size(10.5).text_color(t.dim).child(card.ago)))
        .child(div().text_size(12.5).line_height("17px").text_color(t.foreground).child(card.title))
        .when(Boolean(card.worker || card.pr_url), (el) => el.child(
          h_flex().flex_wrap().gap(6).items_center()
            .when(Boolean(card.worker), (e) => e.child(div().font_family(mono()).text_size(11).text_color(t.accent).child(`@${card.worker}`)))
            .when(Boolean(card.pr_url), (e) => e.child(btn(t, `card-pr-${card.id}`, "Open PR", (cx) => this.openUrl(cx, card.pr_url), { h: 20, px: 6, size: 11 })))
        ))
        .child(h_flex().flex_wrap().gap(4).items_center().justify_between().pt(2)
          .child(h_flex().gap(4).items_center()
            .when(idx > 0, (e) => e.child(btn(t, `mv-l-${card.id}`, "<", (cx) => this.runCrew(cx, `mv-${card.id}`, ["card", "move", String(card.id), COLS[idx - 1]],
              "Move failed", `Moved #${card.id} to ${COL_LABEL[COLS[idx - 1]]}`), { h: 22, px: 6, size: 11, tooltip: `Move to ${COL_LABEL[COLS[idx - 1]]}` })))
            .when(idx < COLS.length - 1, (e) => e.child(btn(t, `mv-r-${card.id}`, ">", (cx) => this.runCrew(cx, `mv-${card.id}`, ["card", "move", String(card.id), COLS[idx + 1]],
              "Move failed", `Moved #${card.id} to ${COL_LABEL[COLS[idx + 1]]}`), { h: 22, px: 6, size: 11, tooltip: `Move to ${COL_LABEL[COLS[idx + 1]]}` })))
            .when(card.col !== "done", (e) => e.child(btn(t, `sp-${card.id}`, "Spawn", (cx) => this.spawnCard(cx, card),
              { h: 22, px: 7, size: 11, tooltip: "Start worker on this card (uses Gemini if Claude is empty)" }))))
          .child(askingDel
            ? h_flex().gap(4)
              .child(btn(t, `del-y-${card.id}`, "Confirm", (cx) => {
                this.confirmDeleteCard = null;
                this.runCrew(cx, `del-${card.id}`, ["card", "rm", String(card.id)], "Delete failed", `Deleted #${card.id}`);
              }, { danger: true, h: 22, px: 6, size: 11 }))
              .child(btn(t, `del-n-${card.id}`, "No", (cx) => { this.confirmDeleteCard = null; cx.notify(); }, { h: 22, px: 6, size: 11, quiet: true, color: t.muted }))
            : btn(t, `del-${card.id}`, "Del", (cx) => { this.confirmDeleteCard = card.id; cx.notify(); }, { h: 22, px: 6, size: 11, quiet: true, color: t.muted })));
    };

    const boardBody = !cards.length
      ? emptyState(t, `No cards on ${active.name} yet`,
          "Create a card above, or switch to Inbox to triage a brainstorm idea or GitHub PR directly onto this board.",
          h_flex().gap(8)
            .child(btn(t, "empty-new-card", "+ New card", (cx) => { this.showAddCard = true; this.cardInput.focus(); cx.notify(); }, { primary: true }))
            .child(btn(t, "empty-go-inbox", "Open Inbox", (cx) => { this.tab = "inbox"; cx.notify(); })))
      : fiveCol
        ? h_flex().flex_1().min_h(0).gap(8).items_start()
          .children(COLS.map((col) => {
            const list = cards.filter((c) => c.col === col);
            return v_flex().id(`col-${col}`).flex_1().min_w(0).h_full().p(8).gap(8).rounded(8).bg(t.chrome).border_1().border_color(t.border)
              .child(h_flex().flex_none().items_center().justify_between()
                .child(div().text_size(12).font_semibold().text_color(col === "doing" ? t.working ?? t.accent : col === "done" ? t.done : t.foreground).child(COL_LABEL[col]))
                .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(String(list.length))))
              .child(v_flex().id(`col-scroll-${col}`).flex_1().min_h(0).gap(6).overflow_y_scrollbar()
                .children(list.length ? list.map(renderCard) : [div().py(6).text_size(11.5).text_color(t.dim).child("Empty")]));
          }))
        : v_flex().flex_1().min_h(0).gap(10).overflow_y_scrollbar()
          .child(h_flex().flex_none().flex_wrap().gap(5)
            .child(chip(t, "cf-all", `All (${cards.length})`, this.colFilter === "all", (cx) => { this.colFilter = "all"; cx.notify(); }))
            .children(COLS.map((col) => {
              const n = cards.filter((c) => c.col === col).length;
              return chip(t, `cf-${col}`, `${COL_LABEL[col]} (${n})`, this.colFilter === col, (cx) => { this.colFilter = col; cx.notify(); });
            })))
          .children((this.colFilter === "all" ? COLS : [this.colFilter]).map((col) => {
            const list = cards.filter((c) => c.col === col);
            if (!list.length && this.colFilter === "all") return null;
            return v_flex().flex_none().gap(6)
              .child(h_flex().items_center().justify_between().pt(2)
                .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`${COL_LABEL[col]} (${list.length})`))
                .child(div().text_size(11).text_color(t.dim).child(active.repo || active.folder)))
              .children(list.length ? list.map(renderCard) : [div().text_size(12).text_color(t.dim).child("No cards in this column.")]);
          }).filter(Boolean));

    return v_flex().flex_1().min_h(0).p(14).gap(10)
      .child(toolbar)
      .when(Boolean(jiraPickerBar), (el) => el.child(jiraPickerBar))
      .when(Boolean(addProjectForm), (el) => el.child(addProjectForm))
      .when(Boolean(addCardForm), (el) => el.child(addCardForm))
      .child(boardBody);
  }

  // ---- View 2: Inbox (Brainstorming + GitHub PRs / CI) ----

  renderInbox(t) {
    const all = this.data?.inbox ?? [];
    const projects = this.data?.projects ?? [];
    const active = this.activeProject();
    const ideaScope = this.ideaProjectIdx > 0 ? projects[this.ideaProjectIdx - 1] : null;

    const filtered = filterInbox(all, this.inboxFilter);
    const pager = paginate(filtered, this.inboxPage, PAGE_SIZE);
    this.inboxPage = pager.page;

    const captureBar = v_flex().flex_none().p(10).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(h_flex().gap(8).items_center()
        .child(h_flex().flex_1().min_w(0).h(30).px(10).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
          .child(Input.new(this.ideaInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground)))
        .child(btn(t, "idea-scope", ideaScope ? ideaScope.name : "Global", (cx) => {
          this.ideaProjectIdx = (this.ideaProjectIdx + 1) % (projects.length + 1);
          cx.notify();
        }, { h: 30, px: 9, size: 11.5, tooltip: "Cycle target project for this idea" }))
        .child(btn(t, "idea-save", "Save idea", (cx) => this.submitIdea(cx), { primary: true, h: 30, px: 12 })));

    const setInboxFilter = (next, cx) => {
      this.inboxFilter = next;
      this.inboxPage = 1;
      cx.notify();
    };
    const filters = h_flex().flex_none().flex_wrap().gap(6).items_center().justify_between()
      .child(h_flex().flex_wrap().gap(5)
        .child(chip(t, "if-open", `Open (${all.filter((x) => x.state === "open").length})`, this.inboxFilter === "open", (cx) => setInboxFilter("open", cx)))
        .child(chip(t, "if-idea", "Ideas", this.inboxFilter === "idea", (cx) => setInboxFilter("idea", cx)))
        .child(chip(t, "if-pr", "PRs & Reviews", this.inboxFilter === "pr", (cx) => setInboxFilter("pr", cx)))
        .child(chip(t, "if-ci", "Failing CI", this.inboxFilter === "ci", (cx) => setInboxFilter("ci", cx)))
        .child(chip(t, "if-all", "All", this.inboxFilter === "all", (cx) => setInboxFilter("all", cx))))
      .child(btn(t, "inbox-sync", "Sync GitHub", (cx) => this.runSync(cx), { h: 24, px: 9, size: 11.5, disabled: Boolean(this.busy) }));

    const list = !pager.total
      ? emptyState(t, "No items in this inbox filter",
          "Capture a brainstorm idea above, switch filters, or run Sync GitHub to pull incoming PRs, review requests, and CI failures.",
          btn(t, "empty-inbox-sync", "Sync GitHub", (cx) => this.runSync(cx)))
      : v_flex().id("inbox-scroll").flex_1().min_h(0).gap(6).overflow_y_scrollbar()
        .children(pager.items.map((item) => {
          const meta = kindMeta(t, item.kind);
          const isPr = item.url && item.url.includes("/pull/");
          const targetProject = projects.find((p) => p.id === item.project_id) ?? active;
          return v_flex().id(`inb-${item.id}`).flex_none().p(10).gap(6).rounded(7).border_1().border_color(t.border).bg(t.background)
            .child(h_flex().items_center().justify_between().gap(8)
              .child(h_flex().items_center().gap(8).min_w(0)
                .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(`#${item.id}`))
                .child(div().text_size(11).font_semibold().text_color(meta.color).child(meta.label))
                .when(Boolean(item.repo), (e) => e.child(div().truncate().text_size(11.5).text_color(t.muted).child(item.repo)))
                .when(item.state !== "open", (e) => e.child(div().text_size(11).text_color(t.dim).child(`[${item.state}]`))))
              .child(div().flex_none().text_size(11).text_color(t.dim).child(item.ago)))
            .child(div().text_size(12.5).line_height("17px").text_color(t.foreground).child(item.title))
            .child(h_flex().flex_wrap().gap(5).items_center()
              .when(item.state === "open" && Boolean(targetProject), (e) => e.child(
                btn(t, `inb-tri-${item.id}`, `To ${targetProject.name}`, (cx) => this.runCrew(cx, `tri-${item.id}`,
                  ["inbox", "triage", String(item.id), "--project", targetProject.name, "--col", "todo"],
                  "Triage failed", `Moved inbox #${item.id} to ${targetProject.name} / Todo`), { h: 23, px: 8, size: 11.5 })
              ))
              .when(Boolean(isPr), (e) => e.child(
                btn(t, `inb-rev-${item.id}`, "Review PR", (cx) => this.runCrew(cx, `rev-${item.id}`,
                  ["inbox", "review", String(item.id)], "Could not start PR review",
                  (out) => out.split("\n")[0] || "PR review started", () => { this.tab = "reviews"; }), { primary: true, h: 23, px: 8, size: 11.5 })
              ))
              .when(Boolean(item.url), (e) => e.child(
                btn(t, `inb-open-${item.id}`, "Open", (cx) => this.openUrl(cx, item.url), { h: 23, px: 8, size: 11.5 })
              ))
              .when(item.state === "open", (e) => e.child(
                btn(t, `inb-done-${item.id}`, "Done", (cx) => this.runCrew(cx, `done-${item.id}`,
                  ["inbox", "done", String(item.id)], "Update failed", `Marked #${item.id} done`), { h: 23, px: 8, size: 11.5, quiet: true, color: t.muted })
              ))
              .when(item.state !== "open", (e) => e.child(
                btn(t, `inb-re-${item.id}`, "Reopen", (cx) => this.runCrew(cx, `re-${item.id}`,
                  ["inbox", "reopen", String(item.id)], "Reopen failed", `Reopened #${item.id}`), { h: 23, px: 8, size: 11.5 })
              )));
        }));

    const pagerBar = renderPagination(t, "inbox-pg", pager, (nextPage, cx) => {
      this.inboxPage = nextPage;
      cx.notify();
    });

    return v_flex().flex_1().min_h(0).p(14).gap(10)
      .child(captureBar)
      .child(filters)
      .child(list)
      .when(Boolean(pagerBar), (el) => el.child(pagerBar));
  }

  // ---- View 3: Code Reviews ----

  renderReviews(t) {
    const reviews = this.data?.reviews ?? [];
    const selected = reviews.find((r) => r.id === this.selectedReviewId) ?? reviews[0] ?? null;

    const startForm = h_flex().flex_none().p(10).gap(8).items_center().rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(h_flex().flex_1().min_w(0).h(30).px(10).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.reviewInput).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground)))
      .child(chip(t, "rev-cross", "Cross", this.crossReview, (cx) => { this.crossReview = !this.crossReview; cx.notify(); }))
      .child(btn(t, "rev-go", "Start review", (cx) => this.submitReview(cx), { primary: true, h: 30, px: 12, disabled: Boolean(this.busy) }));

    if (!reviews.length) {
      return v_flex().flex_1().min_h(0).p(14).gap(12)
        .child(startForm)
        .child(emptyState(t, "No pull request reviews yet",
          "Paste a GitHub PR URL above (or click Review PR from the Inbox tab). Reviews run in a detached git worktree and never post to GitHub until you confirm."));
    }

    const list = v_flex().id("rev-list").flex_none().max_h(190).gap(5).overflow_y_scrollbar()
      .children(reviews.map((rv) => {
        const on = rv.id === selected?.id;
        const stColor = rv.state === "posted" ? t.done : rv.state === "ready" ? t.accent : rv.state === "running" ? t.working ?? t.blocked : t.muted;
        return h_flex().id(`rv-${rv.id}`).px(10).py(8).gap(8).items_center().justify_between().rounded(7)
          .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { this.selectedReviewId = rv.id; this.confirmPost = null; cx.notify(); })
          .child(h_flex().flex_1().min_w(0).gap(8).items_center()
            .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(`#${rv.id}`))
            .child(div().text_size(11).font_semibold().text_color(stColor).child(rv.state))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(`${rv.repo}#${rv.number} ${rv.title}`)))
          .child(h_flex().flex_none().gap(8).items_center()
            .when(Boolean(rv.verdict), (e) => e.child(div().text_size(11).font_medium().text_color(t.foreground).child(rv.verdict)))
            .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(rv.agent)));
      }));

    const detail = selected ? v_flex().flex_1().min_h(0).p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(h_flex().flex_none().items_center().justify_between().gap(8)
        .child(v_flex().min_w(0).gap(2)
          .child(div().truncate().text_size(13).font_semibold().text_color(t.foreground).child(`${selected.repo}#${selected.number}: ${selected.title}`))
          .child(div().text_size(11.5).text_color(t.muted).child(`Agent: ${selected.agent} · Status: ${selected.state} · Verdict: ${selected.verdict || "pending"} · ${selected.ago}`)))
        .child(h_flex().flex_none().gap(5)
          .when(Boolean(selected.url), (e) => e.child(btn(t, `rv-open-${selected.id}`, "Open PR", (cx) => this.openUrl(cx, selected.url), { h: 24, px: 8, size: 11.5 })))
          .child(btn(t, `rv-clean-${selected.id}`, "Clean", (cx) => this.runCrew(cx, `clean-${selected.id}`, ["review", "clean", String(selected.id)],
            "Cleanup failed", `Cleaned worktree for review #${selected.id}`), { h: 24, px: 8, size: 11.5 }))))
      .when(selected.state === "ready", (el) => el.child(
        this.confirmPost?.id === selected.id
          ? h_flex().flex_none().p(8).gap(8).items_center().justify_between().rounded(6).bg(t.background).border_1().border_color(t.blocked)
            .child(div().text_size(12).text_color(t.foreground).child(`Publish review #${selected.id} to GitHub as ${this.confirmPost.mode}?`))
            .child(h_flex().gap(6)
              .child(btn(t, "rv-post-confirm", "Confirm post", (cx) => {
                const mode = this.confirmPost.mode;
                this.confirmPost = null;
                const flag = mode === "approve" ? ["--approve"] : mode === "request-changes" ? ["--request-changes"] : [];
                this.runCrew(cx, `post-${selected.id}`, ["review", "post", String(selected.id), ...flag], "Post failed", `Posted review #${selected.id} to GitHub`);
              }, { primary: true, h: 24, px: 9, size: 11.5 }))
              .child(btn(t, "rv-post-cancel", "Cancel", (cx) => { this.confirmPost = null; cx.notify(); }, { h: 24, px: 8, size: 11.5 })))
          : h_flex().flex_none().flex_wrap().gap(6).items_center()
            .child(div().text_size(11.5).text_color(t.muted).child("Post to GitHub:"))
            .child(btn(t, "rv-post-comment", "Comment", (cx) => { this.confirmPost = { id: selected.id, mode: "comment" }; cx.notify(); }, { h: 24, px: 9, size: 11.5 }))
            .child(btn(t, "rv-post-approve", "Approve", (cx) => { this.confirmPost = { id: selected.id, mode: "approve" }; cx.notify(); }, { h: 24, px: 9, size: 11.5 }))
            .child(btn(t, "rv-post-changes", "Request changes", (cx) => { this.confirmPost = { id: selected.id, mode: "request-changes" }; cx.notify(); }, { h: 24, px: 9, size: 11.5 }))
      ))
      .child(div().id("rv-body").flex_1().min_h(0).p(10).rounded(6).bg(t.background).border_1().border_color(t.border).overflow_y_scrollbar()
        .font_family(mono()).text_size(11.5).line_height("17px").text_color(t.foreground)
        .child(selected.body || (selected.state === "running"
          ? `Reviewer worker "${selected.worker}" is running. Refresh in a moment or inspect with: crew read ${selected.worker}`
          : "No review markdown recorded."))) : null;

    return v_flex().flex_1().min_h(0).p(14).gap(10).child(startForm).child(list).when(Boolean(detail), (el) => el.child(detail));
  }

  // ---- View 4: Live Claude + AGY Usage, Money & GitHub Heatmap ----

  renderUsage(t, cx) {
    const cost = this.data?.cost ?? {};
    const lim = this.data?.limits ?? {};
    const gh = this.data?.github ?? {};
    const ramp = isLight() ? GH_LIGHT : GH_DARK;

    // 1. Live Claude & Antigravity Usage Bars (merged from skillshare usage) + Auto-Fallback notice
    const liveUsageCard = this.usagePage.renderEmbedded(cx);
    const fallbackBanner = lim.claude_empty
      ? h_flex().flex_none().p(10).gap(8).items_center().justify_between().rounded(8).border_1().border_color(t.blocked).bg(t.selected)
        .child(div().flex_1().min_w(0).text_size(12).font_medium().text_color(t.blocked)
          .child(`Claude 5h limit reached: new spawns, reviews, and orchestrator starts switch to Gemini (${lim.gemini_model}).`))
        .child(btn(t, "usage-sync-lim", "Recheck", (cx) => { this.runUsage(cx); this.usagePage.refresh(cx, true); }, { h: 24, px: 8, size: 11.5, disabled: Boolean(this.busy) }))
      : null;

    // 2. Spend Strip (Daily / Weekly / Monthly + Estimates)
    const metric = (label, main, sub) => v_flex().flex_1().min_w(0).p(10).gap(3).rounded(7).border_1().border_color(t.border).bg(t.background)
      .child(div().text_size(11).text_color(t.muted).child(label))
      .child(div().font_family(mono()).text_size(16).font_semibold().text_color(t.foreground).child(main))
      .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(sub));

    const spendBox = v_flex().flex_none().gap(8)
      .child(sectionTitle(t, "Claude Code Spend (API-equivalent)",
        div().text_size(11).text_color(t.muted).child(`Last 30d: ${money(cost.last30)}`)))
      .child(h_flex().gap(8)
        .child(metric("Today", money(cost.today), `avg ${money(cost.day_avg)}/d (7d)`))
        .child(metric("This week", money(cost.week), `est ${money(cost.week_proj)}`))
        .child(metric("This month", money(cost.month), `est ${money(cost.month_proj)}`)));

    // 3. 14-Day Daily Bar Chart
    const daily = cost.daily ?? [];
    const maxDay = Math.max(0.01, ...daily.map((d) => d.cost));
    const chartBox = v_flex().flex_none().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(sectionTitle(t, "Daily Claude spend (API-equivalent), last 14 days",
        div().font_family(mono()).text_size(11).text_color(t.muted).child(`peak ${money(maxDay)}`)))
      .child(h_flex().h(76).gap(4).items_end()
        .children(daily.map((d) => {
          const barH = d.cost > 0 ? Math.max(4, Math.round((d.cost / maxDay) * 62)) : 2;
          return v_flex().id(`day-bar-${d.day}`).flex_1().min_w(0).h_full().items_center().justify_end().gap(4)
            .tooltip(`${d.weekday} ${d.label}: ${money(d.cost)} (${tok(d.tokens)} tokens)`)
            .child(div().w_full().h(barH).rounded(3).bg(d.cost > 0 ? t.accent : t.border))
            .child(div().font_family(mono()).text_size(9.5).text_color(t.muted).child(d.label.slice(0, 2)));
        })));

    // 4. GitHub Contribution Heatmap (Green Squares!)
    const allWeeks = gh.weeks ?? [];
    const fitWeeks = Math.max(18, Math.min(allWeeks.length || 52, Math.floor((this.panelW - 60) / 13)));
    const weeks = allWeeks.slice(-fitWeeks);
    const heatmapBox = v_flex().flex_none().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(sectionTitle(t, gh.login ? `GitHub Activity: @${gh.login}` : "GitHub Activity",
        h_flex().gap(8).items_center()
          .child(div().font_family(mono()).text_size(11.5).text_color(t.foreground).child(`${Number(gh.contrib_total ?? 0).toLocaleString("en-US")} / yr`))
          .child(btn(t, "gh-sync-btn", "Sync", (cx) => this.runSync(cx), { h: 22, px: 8, size: 11, disabled: Boolean(this.busy) }))))
      .child(weeks.length
        ? v_flex().gap(6)
          .child(h_flex().gap(3).items_start()
            .child(v_flex().w(20).gap(3).pt(1)
              .children(["", "M", "", "W", "", "F", ""].map((d) => div().h(10).text_size(9.5).text_color(t.muted).child(d))))
            .children(weeks.map((wk) => v_flex().gap(3)
              .children([0, 1, 2, 3, 4, 5, 6].map((wd) => {
                const day = wk.find((x) => x.wd === wd);
                if (!day) return div().size(10);
                return div().id(`gh-c-${day.date}`).size(10).rounded(2).bg(ramp[day.level] ?? ramp.NONE)
                  .tooltip(`${day.date}: ${day.count} contribution${day.count === 1 ? "" : "s"}`);
              })))))
          .child(h_flex().items_center().justify_between().pt(2)
            .child(div().text_size(11).text_color(t.muted).child(`Streak: ${gh.streak ?? 0} day${gh.streak === 1 ? "" : "s"} · Synced ${gh.last_sync_ago || "never"}`))
            .child(h_flex().gap(3).items_center()
              .child(div().pr(3).text_size(10.5).text_color(t.muted).child("Less"))
              .children(["NONE", "FIRST_QUARTILE", "SECOND_QUARTILE", "THIRD_QUARTILE", "FOURTH_QUARTILE"].map((lvl) => div().size(9).rounded(2).bg(ramp[lvl])))
              .child(div().pl(3).text_size(10.5).text_color(t.muted).child("More"))))
        : div().text_size(12).text_color(t.muted).child("No GitHub contribution calendar loaded yet. Click Sync to fetch via gh CLI."));

    // 5. Breakdown by Model & Latest Sessions
    const models = cost.by_model ?? [];
    const sessions = cost.sessions ?? [];
    const breakdownBox = v_flex().flex_none().p(12).gap(6).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(sectionTitle(t, "This month by model"))
      .children(models.length
        ? models.map((m) => h_flex().items_center().justify_between().gap(8).py(2)
          .child(div().truncate().font_family(mono()).text_size(11.5).text_color(t.foreground).child(m.model))
          .child(div().flex_none().font_family(mono()).text_size(11.5).text_color(t.muted).child(`in ${tok(m.input)} · out ${tok(m.output)} · ${money(m.cost)}`)))
        : [div().text_size(12).text_color(t.dim).child("No model usage recorded this month.")]);

    const sessionsTotal = Math.max(sessions.length, Number(cost.sessions_total ?? sessions.length));
    const sessionsCapped = sessionsTotal > sessions.length;
    const sessPager = paginate(sessions, this.sessionsPage, PAGE_SIZE);
    this.sessionsPage = sessPager.page;
    const sessPagerBar = renderPagination(t, "sessions-pg", sessPager, (nextPage, cx) => {
      this.sessionsPage = nextPage;
      cx.notify();
    });

    const sessionsBox = v_flex().id("usage-sessions-box").flex_none().p(12).gap(6).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(sectionTitle(t, "Latest sessions",
        sessions.length
          ? div().font_family(mono()).text_size(11).text_color(t.muted)
            .child(sessionsCapped ? `Latest ${sessions.length} of ${sessionsTotal}` : `${sessions.length}`)
          : null))
      .children(sessPager.items.length
        ? sessPager.items.map((s) => h_flex().items_center().justify_between().gap(8).py(2).border_t(1).border_color(t.border)
          .child(v_flex().flex_1().min_w(0)
            .child(div().truncate().text_size(12).text_color(t.foreground).child(s.project))
            .child(div().font_family(mono()).text_size(10.5).text_color(t.dim).child(`${s.updated} · ${s.duration || "<1m"} · in ${tok(s.input)} out ${tok(s.output)}`)))
          .child(div().flex_none().font_family(mono()).text_size(12).font_semibold().text_color(t.foreground).child(money(s.cost))))
        : [div().text_size(12).text_color(t.dim).child("No Claude Code sessions scanned yet.")])
      .when(Boolean(sessPagerBar), (el) => el.child(sessPagerBar))
      .when(sessionsCapped, (el) => el.child(
        div().id("sessions-cap-note").pt(2).text_size(11).text_color(t.muted)
          .child(`Showing the latest ${sessions.length} of ${sessionsTotal} sessions; older sessions are not loaded.`)
      ));

    return v_flex().id("usage-scroll").flex_1().min_h(0).p(14).gap(12).overflow_y_scrollbar()
      .child(liveUsageCard)
      .when(Boolean(fallbackBanner), (el) => el.child(fallbackBanner))
      .child(spendBox).child(chartBox).child(heatmapBox).child(breakdownBox).child(sessionsBox);
  }

  // ---- View 5: Skillshare Overview & Library (merged from skillshare UI) ----

  renderSkills(t) {
    if (this.ssLoading && !this.ssLoaded) {
      return v_flex().flex_1().items_center().justify_center().p(24).gap(6)
        .child(div().text_size(13).font_medium().text_color(t.foreground).child("Loading Skillshare Overview & Library..."))
        .child(div().text_size(12).text_color(t.muted).child("Reading installed skills, agents, and target sync state."));
    }
    if (this.ssError && !this.ssLoaded) {
      return v_flex().flex_1().p(14)
        .child(emptyState(t, "Could not read Skillshare", this.ssError,
          btn(t, "ss-retry", "Retry", (cx) => this.loadSkillshare(cx), { primary: true })));
    }

    const st = this.ssStatus ?? {};
    const targets = st.targets ?? [];
    const skillCount = st.skill_count ?? this.ssList.filter((x) => x.kind !== "agent").length;
    const agentCount = (st.agents?.count) ?? this.ssList.filter((x) => x.kind === "agent").length;
    const syncedTargets = targets.filter((x) => x.status === "merged" || x.status === "linked" || x.status === "synced").length;
    const allInSync = targets.length > 0 && syncedTargets === targets.length;
    const ver = st.version ? `v${String(st.version).replace(/^v/, "")}` : "";

    const stat = (label, val) => v_flex().flex_1().min_w(0).p(9).gap(2).rounded(7).border_1().border_color(t.border).bg(t.background)
      .child(div().font_family(mono()).text_size(15).font_semibold().text_color(t.foreground).child(String(val)))
      .child(div().text_size(11).text_color(t.muted).child(label));

    const overviewCard = v_flex().flex_none().p(12).gap(10).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(sectionTitle(t, allInSync ? "Skillshare Overview: Everything in sync" : "Skillshare Overview",
        div().font_family(mono()).text_size(11).text_color(t.muted).child(ver)))
      .child(h_flex().gap(8)
        .child(stat("Skills", skillCount))
        .child(stat("Agents", agentCount))
        .child(stat("Targets", `${syncedTargets}/${targets.length}`)))
      .child(h_flex().flex_wrap().gap(6).items_center()
        .child(btn(t, "ss-sync-all", "Sync all", (cx) => this.runSkillshare(cx, "ss-sync", ["sync", "--all"], "Sync failed", "Synced all Skillshare targets"), { primary: true, h: 26, px: 10, disabled: Boolean(this.busy) }))
        .child(btn(t, "ss-update-all", "Update all", (cx) => this.runSkillshare(cx, "ss-update", ["update", "--all"], "Update failed", "Updated Skillshare resources"), { h: 26, px: 10, disabled: Boolean(this.busy) }))
        .child(btn(t, "ss-audit", "Audit", (cx) => this.auditSkills(cx), { h: 26, px: 10, disabled: Boolean(this.busy) }))
        .child(btn(t, "ss-reload", "Reload", (cx) => this.loadSkillshare(cx), { h: 26, px: 9, disabled: Boolean(this.ssLoading) })))
      .when(Boolean(this.ssAudit), (el) => el.child(
        div().px(9).py(6).rounded(6).bg(t.background).border_1().border_color(t.border).font_family(mono()).text_size(11.5).text_color(t.foreground).child(this.ssAudit)
      ))
      .child(v_flex().gap(4).pt(2)
        .child(div().text_size(11.5).font_semibold().text_color(t.muted).child("Synced targets"))
        .children(targets.length
          ? targets.map((tg) => {
            const ok = tg.status === "merged" || tg.status === "linked" || tg.status === "synced";
            return h_flex().id(`ss-tg-${tg.name}`).px(9).py(6).gap(8).items_center().justify_between().rounded(6).bg(t.background).border_1().border_color(t.border)
              .child(h_flex().gap(8).items_center().min_w(0)
                .child(div().size(6).rounded_full().bg(ok ? t.done : t.blocked))
                .child(div().truncate().text_size(12).font_medium().text_color(t.foreground).child(tg.name)))
              .child(div().flex_none().font_family(mono()).text_size(11).text_color(ok ? t.done : t.blocked)
                .child(`${tg.synced_count ?? 0} · ${tg.status || tg.mode || "unknown"}`));
          })
          : [div().text_size(12).text_color(t.muted).child("No targets configured in ~/.config/skillshare.")]));

    const facets = skillFacets(this.ssList);
    const items = filterSkills(this.ssList, {
      query: this.ssQuery,
      kind: this.ssKind,
      origin: this.ssOrigin,
      status: this.ssStatusFilter,
    });
    const skillsPager = paginate(items, this.skillsPage, PAGE_SIZE);
    this.skillsPage = skillsPager.page;
    const anyFilter = Boolean(this.ssQuery.trim() || this.ssKind !== "all" || this.ssOrigin !== "all" || this.ssStatusFilter !== "all");
    const clearSkillFilters = (cx) => {
      this.ssQuery = "";
      this.ssFilterInput.set_value("");
      this.ssKind = "all";
      this.ssOrigin = "all";
      this.ssStatusFilter = "all";
      this.skillsPage = 1;
      cx.notify();
    };
    const skillsPagerBar = renderPagination(t, "skills-pg", skillsPager, (nextPage, cx) => {
      this.skillsPage = nextPage;
      cx.notify();
    });

    const filterRow = h_flex().flex_wrap().gap(6).items_center()
      .child(h_flex().flex_wrap().gap(4).items_center()
        .child(chip(t, "sk-all", `All (${facets.total})`, this.ssKind === "all", (cx) => { this.ssKind = "all"; this.skillsPage = 1; cx.notify(); }))
        .child(chip(t, "sk-skill", `Skills (${facets.skills})`, this.ssKind === "skill", (cx) => { this.ssKind = "skill"; this.skillsPage = 1; cx.notify(); }))
        .child(chip(t, "sk-agent", `Agents (${facets.agents})`, this.ssKind === "agent", (cx) => { this.ssKind = "agent"; this.skillsPage = 1; cx.notify(); })))
      .when(facets.hasOrigins || this.ssOrigin !== "all", (el) => el.child(
        h_flex().flex_wrap().gap(4).items_center()
          .child(div().pl(4).text_size(11).text_color(t.dim).child("Source:"))
          .child(chip(t, "sk-org-all", "All", this.ssOrigin === "all", (cx) => { this.ssOrigin = "all"; this.skillsPage = 1; cx.notify(); }))
          .children(facets.origins.map((orig) => chip(t, `sk-org-${orig.id}`, `${orig.label} (${orig.count})`, this.ssOrigin === orig.id, (cx) => {
            this.ssOrigin = orig.id;
            this.skillsPage = 1;
            cx.notify();
          })))
      ))
      .when(facets.hasStatus || this.ssStatusFilter !== "all", (el) => el.child(
        h_flex().flex_wrap().gap(4).items_center()
          .child(div().pl(4).text_size(11).text_color(t.dim).child("Status:"))
          .child(chip(t, "sk-st-all", "All", this.ssStatusFilter === "all", (cx) => { this.ssStatusFilter = "all"; this.skillsPage = 1; cx.notify(); }))
          .child(chip(t, "sk-st-en", `Enabled (${facets.enabled})`, this.ssStatusFilter === "enabled", (cx) => { this.ssStatusFilter = "enabled"; this.skillsPage = 1; cx.notify(); }))
          .child(chip(t, "sk-st-dis", `Disabled (${facets.disabled})`, this.ssStatusFilter === "disabled", (cx) => { this.ssStatusFilter = "disabled"; this.skillsPage = 1; cx.notify(); }))
      ));

    const libraryTitle = anyFilter ? `Library (${items.length} of ${this.ssList.length})` : `Library (${this.ssList.length})`;

    const libraryCard = v_flex().id("skills-library-card").flex_none().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(sectionTitle(t, libraryTitle,
        div().font_family(mono()).text_size(11).text_color(t.muted).child(st.source?.path ? "~/.config/skillshare/skills" : "")))
      .child(h_flex().gap(6).items_center()
        .child(h_flex().flex_1().min_w(0).h(28).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
          .child(Input.new(this.ssInstallInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
        .child(btn(t, "ss-install-btn", "Install", (cx) => this.installSkill(cx), { primary: true, h: 28, px: 10, disabled: Boolean(this.busy) })))
      .child(h_flex().gap(6).items_center()
        .child(h_flex().flex_1().min_w(0).h(26).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
          .child(Input.new(this.ssFilterInput).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground)))
        .when(anyFilter, (el) => el.child(
          btn(t, "sk-clear", "Clear", (cx) => clearSkillFilters(cx), { h: 26, px: 8, size: 11.5, quiet: true, color: t.muted })
        )))
      .child(filterRow)
      .children(skillsPager.items.length
        ? skillsPager.items.map((item) => {
          const asking = this.confirmUninstall === item.name;
          const orig = skillOrigin(item);
          const repo = skillSourceRepo(item);
          const metaParts = [
            repo || skillOriginLabel(orig).toLowerCase(),
            item.installedAt ? `installed ${item.installedAt}` : "",
          ].filter(Boolean);
          return v_flex().id(`ss-item-${item.name}`).p(9).gap(4).rounded(7).bg(t.background).border_1().border_color(t.border)
            .child(h_flex().items_center().justify_between().gap(8)
              .child(h_flex().gap(8).items_center().min_w(0)
                .child(div().truncate().text_size(12.5).font_medium().text_color(item.disabled ? t.muted : t.foreground).child(item.name))
                .child(div().flex_none().font_family(mono()).text_size(10.5).text_color(t.accent).child(item.kind || "skill"))
                .when(Boolean(item.disabled), (e) => e.child(div().flex_none().font_family(mono()).text_size(10.5).text_color(t.blocked).child("disabled"))))
              .child(asking
                ? h_flex().gap(4)
                  .child(btn(t, `ss-rm-y-${item.name}`, "Confirm", (cx) => {
                    this.confirmUninstall = null;
                    this.runSkillshare(cx, `ss-rm-${item.name}`, ["uninstall", item.name, "--force"], "Uninstall failed", `Uninstalled ${item.name}`);
                  }, { danger: true, h: 22, px: 7, size: 11 }))
                  .child(btn(t, `ss-rm-n-${item.name}`, "Cancel", (cx) => { this.confirmUninstall = null; cx.notify(); }, { h: 22, px: 6, size: 11, quiet: true, color: t.muted }))
                : btn(t, `ss-rm-${item.name}`, "Remove", (cx) => { this.confirmUninstall = item.name; cx.notify(); }, { h: 22, px: 7, size: 11, quiet: true, color: t.muted })))
            .when(metaParts.length > 0, (el) => el.child(
              div().truncate().font_family(mono()).text_size(11).text_color(t.muted).child(metaParts.join(" · "))
            ));
        })
        : [anyFilter
          ? emptyState(t, "No skills match the active filters", "Change your search or filters to see installed skills and agents.",
            btn(t, "sk-empty-clear", "Clear filters", (cx) => clearSkillFilters(cx)))
          : emptyState(t, "No skills or agents installed yet", "Install one above with owner/repo or a GitHub URL.")])
      .when(Boolean(skillsPagerBar), (el) => el.child(skillsPagerBar));

    return v_flex().id("skills-scroll").flex_1().min_h(0).p(14).gap(12).overflow_y_scrollbar()
      .child(overviewCard).child(libraryCard);
  }

  // ---- Footer ----

  renderFooter(t) {
    const c = this.data?.cost ?? {};
    const gh = this.data?.github ?? {};
    return h_flex().flex_none().h(36).px(14).gap(8).items_center().justify_between().bg(t.chrome).border_t(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(11).text_color(t.muted)
        .child(`day ${money(c.today)} · wk ${money(c.week)} · mo ${money(c.month)} · ${gh.last_sync_ago || "unsynced"}`))
      .child(h_flex().flex_none().gap(5)
        .child(btn(t, "ft-sync", "Sync", (cx) => this.runSync(cx), { h: 24, px: 8, size: 11.5, disabled: Boolean(this.busy) }))
        .child(btn(t, "ft-refresh", "Refresh", (cx) => this.refresh(cx, true), { h: 24, px: 8, size: 11.5, disabled: Boolean(this.busy) })));
  }

  // ---- Keyboard ----

  onKey(e, cx) {
    if (e.key === "escape") {
      this.showAddCard = false; this.showAddProject = false; this.showJiraPicker = false; this.showSpawnForm = false; this.confirmDeleteCard = null; this.confirmPost = null; this.confirmUninstall = null; this.confirmStopWorker = null; this.confirmResetSettings = false;
      // Leaving an input hands the keyboard to the panel, so the shortcuts work again.
      if (this.typingIn) { this.typingIn = null; this.handle.focus(); }
      cx.notify(); cx.stop_propagation();
      return;
    }
    if (this.shortcut(e, cx)) cx.stop_propagation();
  }

  /** Runs a single-key shortcut and answers whether the key was one. The only place they are handled. */
  shortcut(e, cx) {
    const m = e.modifiers;
    if (this.typingIn || m.platform || m.control || m.alt) return false;
    const tab = TAB_KEYS[e.key];
    if (tab) {
      this.tab = tab;
      if (tab === "usage") this.usagePage.refresh(cx);
      if (tab === "skills" && !this.ssLoaded) this.loadSkillshare(cx);
      cx.notify();
    } else if (e.key === "a") {
      this.openApprovalsPopup();
    } else if (e.key === "r") {
      this.refresh(cx, true);
      if (this.tab === "usage") this.usagePage.refresh(cx, true);
      if (this.tab === "skills") this.loadSkillshare(cx);
    } else if (e.key === "s") {
      this.runSync(cx);
    } else return false;
    return true;
  }

  render(cx) {
    if (this.role === "toggle") return renderToggle();
    if (this.popup) return this.popup.render(cx);
    const t = theme();
    const node = findNode(layout(), PANEL);
    const shown = Boolean(node && !node.hidden);
    if (shown && this.wasHidden && !checking()) this.refresh(cx, false);
    this.wasHidden = !shown;

    const notice = this.renderNotice(t);
    const body = this.loading && !this.data
      ? v_flex().flex_1().items_center().justify_center().p(24).gap(6)
        .child(div().text_size(13).font_medium().text_color(t.foreground).child("Loading Crew HQ..."))
        .child(div().text_size(12).text_color(t.muted).child("Reading boards, inbox, reviews, spend, and GitHub activity."))
      : this.tab === "board" ? this.renderBoard(t)
      : this.tab === "agents" ? renderAgentsView(this, t, { btn, chip, sectionTitle, emptyState })
      : this.tab === "inbox" ? this.renderInbox(t)
      : this.tab === "reviews" ? this.renderReviews(t)
      : this.tab === "usage" ? this.renderUsage(t, cx)
      : this.tab === "settings" ? renderSettingsView(this, t, { btn, chip, sectionTitle })
      : this.renderSkills(t);

    return v_flex().id("crew-hq-root").size_full().bg(t.background).border_l(1).border_color(t.border)
      .track_focus(this.handle)
      .on_size_change((sz, cx) => {
        if (Math.abs(sz.width - this.panelW) >= 12) { this.panelW = sz.width; cx.notify(); }
      })
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(this.renderHeader(t))
      .when(Boolean(notice), (el) => el.child(notice))
      .child(body)
      .child(this.renderFooter(t));
  }
}
