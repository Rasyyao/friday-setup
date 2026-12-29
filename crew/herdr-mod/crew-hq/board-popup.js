// Draggable Slack-style Kanban Board & Git Popup for Crew HQ.
// Opened as a Herdr `window` overlay: dragging the header bar moves the popup itself;
// dragging any card moves it across Backlog / Todo / Doing / Review / Done.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { checking, closeOverlay, home, notify, props as blockProps, run, settings, theme } from "herdr";
import { crewExec, openLink, samePath } from "./host.js";

const COLS = ["backlog", "todo", "doing", "review", "done"];
const COL_LABEL = { backlog: "Backlog", todo: "Todo", doing: "Doing", review: "Review", done: "Done" };
const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";

function colDotColor(t, col) {
  if (col === "todo") return t.accent;
  if (col === "doing") return t.working ?? t.accent;
  if (col === "review") return t.blocked;
  if (col === "done") return t.done;
  return t.muted;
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
  return h_flex().id(id).h(26).px(10).flex_none().items_center().rounded(6)
    .bg(active ? t.selected : t.chrome)
    .border_1().border_color(active ? t.accent : t.border)
    .text_size(12).text_color(active ? t.foreground : t.muted)
    .when(active, (el) => el.font_semibold())
    .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_mouse_down("left", stop)
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
    .child(label);
}

export default class BoardPopup {
  constructor(cx, initialProps) {
    this.overlayId = initialProps?.overlay ?? null;
    this.projectId = initialProps?.projectId ?? null;
    this.initialFolder = initialProps?.folder ?? null;
    this.handle = cx.focus_handle();
    this.data = null;
    this.loading = true;
    this.error = null;
    this.busy = null;
    this.notice = null;

    // Kanban drag state
    this.dragCard = null;
    this.dragStart = null;
    this.dragging = false;
    this.dragOverCol = null;

    // Inline forms & confirmations
    this.showAddCard = false;
    this.newCardCol = "todo";
    this.newCardPrio = 2;
    this.showAddProject = false;
    this.showJiraPicker = false;
    this.confirmDeleteCard = null;

    // Per-project Git rail state
    this.showGit = true;
    this.git = null;
    this.gitLoading = false;
    this.gitError = null;
    this.confirmMerge = null; // branch name
    this.confirmPush = false;

    this.cardInput = InputState.new({ placeholder: "Card title (Enter to add)" });
    this.cardInput.on("submit", (_e, cx) => this.submitCard(cx));
    this.projectInput = InputState.new({ placeholder: "Local folder path (e.g. ~/Documents/code/app)" });
    this.projectInput.on("submit", (_e, cx) => this.submitProject(cx));
    this.commitInput = InputState.new({ placeholder: "Commit message..." });
    this.commitInput.on("submit", (_e, cx) => this.submitCommit(cx));
    this.branchInput = InputState.new({ placeholder: "New branch (e.g. feat/ui)" });
    this.branchInput.on("submit", (_e, cx) => this.submitBranch(cx));
    this.jiraKeyInput = InputState.new({ placeholder: "Jira project key (e.g. KAN)" });
    this.jiraKeyInput.on("submit", (_e, cx) => this.submitJiraLink(cx));

    if (checking()) {
      this.loading = false;
      this.data = { projects: [], cards: [], limits: { claude_empty: false } };
      return;
    }
    this.handle.focus();
    this.refresh(cx, true);
  }

  activeProject() {
    const ps = this.data?.projects ?? [];
    return ps.find((p) => p.id === this.projectId) ?? ps[0] ?? null;
  }

  say(kind, text, cx) {
    this.notice = { kind, text, at: Date.now() };
    cx.notify();
  }

  close() {
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  endDrag(cx) {
    this.dragCard = null;
    this.dragStart = null;
    this.dragging = false;
    this.dragOverCol = null;
    cx?.notify();
  }

  refresh(cx, loadGit = true) {
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(["snapshot", "--no-scan"], { timeout: 20000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `exit ${r.code}`);
        this.data = JSON.parse(r.stdout);
        this.error = null;
        if (this.initialFolder && !this.projectId) {
          const hit = this.data.projects.find((p) => samePath(p.folder, this.initialFolder));
          if (hit) {
            this.projectId = hit.id;
          } else if (!samePath(this.initialFolder, home()) && !this._autoAdded) {
            this._autoAdded = true;
            const addR = await crewExec(["project", "add", this.initialFolder], { timeout: 15000 });
            if (addR.code === 0) {
              const r2 = await crewExec(["snapshot", "--no-scan"], { timeout: 15000 });
              if (r2.code === 0) {
                this.data = JSON.parse(r2.stdout);
                const hit2 = this.data.projects.find((p) => samePath(p.folder, this.initialFolder));
                if (hit2) this.projectId = hit2.id;
              }
            }
          }
        }
        if (!this.projectId && this.data.projects.length) this.projectId = this.data.projects[0].id;
        if (this.projectId && !this.data.projects.some((p) => p.id === this.projectId)) {
          this.projectId = this.data.projects[0]?.id ?? null;
        }
        if (loadGit && this.activeProject()) this.loadGit(cx);
      } catch (e) {
        this.error = String(e?.message ?? e).slice(0, 240);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  loadGit(cx) {
    const p = this.activeProject();
    if (!p) { this.git = null; return; }
    this.gitLoading = true;
    this.gitError = null;
    cx.notify();
    const pid = p.id;
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(["git", "status", p.name], { timeout: 20000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().replace(/^crew:\s*/, "") || `exit ${r.code}`);
        if (this.activeProject()?.id === pid) {
          this.git = JSON.parse(r.stdout);
          this.gitError = null;
        }
      } catch (e) {
        if (this.activeProject()?.id === pid) this.gitError = String(e?.message ?? e).slice(0, 240);
      } finally {
        this.gitLoading = false;
        cx.notify();
      }
    });
  }

  runCrew(cx, key, args, failTitle, okMessage, opts = {}) {
    if (this.busy) return;
    this.busy = key;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await crewExec(args, { timeout: 90000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().replace(/^crew:\s*/, "") || `exit ${r.code}`);
        if (okMessage) this.say("ok", typeof okMessage === "function" ? okMessage(r.stdout.trim()) : okMessage, cx);
        opts.after?.(r.stdout);
        this.busy = null;
        this.refresh(cx, Boolean(opts.reloadGit));
        run("crew-hq.refresh");
      } catch (e) {
        const msg = String(e?.message ?? e).slice(0, 280);
        this.busy = null;
        this.say("error", `${failTitle}: ${msg}`, cx);
        notify({ title: failTitle, body: msg, level: "error" });
        if (opts.reloadGit) this.loadGit(cx);
      }
    });
  }

  moveCard(cx, cardId, targetCol) {
    const c = (this.data?.cards ?? []).find((x) => x.id === cardId);
    if (!c || c.col === targetCol) return;
    // Optimistic update for snappy drag-and-drop feel
    c.col = targetCol;
    cx.notify();
    this.runCrew(cx, `mv-${cardId}`, ["card", "move", String(cardId), targetCol],
      "Could not move card", `Moved #${cardId} to ${COL_LABEL[targetCol]}`);
  }

  submitCard(cx) {
    const title = this.cardInput.value().trim();
    const p = this.activeProject();
    if (!p) return this.say("error", "Add a project first", cx);
    if (!title) return this.say("error", "Enter a card title", cx);
    this.cardInput.set_value("");
    this.showAddCard = false;
    this.runCrew(cx, "card-add", ["card", "add", title, "--project", p.name, "--col", this.newCardCol, "--prio", String(this.newCardPrio)],
      "Could not add card", `Added card to ${COL_LABEL[this.newCardCol]}`);
  }

  submitProject(cx) {
    const folder = this.projectInput.value().trim();
    if (!folder) return this.say("error", "Enter a local folder path", cx);
    this.projectInput.set_value("");
    this.showAddProject = false;
    this.runCrew(cx, "proj-add", ["project", "add", folder], "Could not add project", (out) => out.split("\n")[0] || "Project added", { reloadGit: true });
  }

  spawnCard(cx, card) {
    const p = this.activeProject();
    if (!p) return;
    const name = `c${card.id}-${p.name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 12) || "work"}`;
    const task = `Card #${card.id}: ${card.title}${card.body ? "\n\n" + card.body : ""}`;
    this.runCrew(cx, `spawn-${card.id}`, ["spawn", "auto", p.folder, name, task, "--card", String(card.id)],
      "Could not start worker", `Started worker ${name} on #${card.id}`, {
        after: (out) => { const at = / is (\S+) on /.exec(out)?.[1]; if (at) run("terminal.peek", { terminal: at }); },
      });
  }

  submitCommit(cx) {
    const p = this.activeProject();
    const msg = this.commitInput.value().trim();
    if (!p) return;
    if (!msg) return this.say("error", "Type a commit message first", cx);
    this.commitInput.set_value("");
    this.runCrew(cx, "git-commit", ["git", "commit", p.name, "-m", msg], "Commit failed", (out) => out || "Committed", { reloadGit: true });
  }

  submitBranch(cx) {
    const p = this.activeProject();
    const name = this.branchInput.value().trim();
    if (!p) return;
    if (!name) return this.say("error", "Type a branch name first", cx);
    this.branchInput.set_value("");
    this.runCrew(cx, "git-branch", ["git", "branch", p.name, name], "Branch creation failed", `Created branch ${name}`, { reloadGit: true });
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

  openUrl(cx, url) {
    openLink(cx, url);
  }

  renderHeader(t) {
    const projects = this.data?.projects ?? [];
    const active = this.activeProject();
    const changeCount = this.git?.changes?.length ?? 0;
    const lim = this.data?.limits;

    // Header bar intentionally does NOT stop_propagation on mouse_down so dragging it moves the popup window.
    return h_flex().id("bp-header").h(46).flex_none().px(14).gap(10).items_center().justify_between()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center().min_w(0)
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Kanban Board"))
        .child(h_flex().gap(5).items_center()
          .children(projects.map((p) => chip(t, `bp-proj-${p.id}`, p.name, p.id === active?.id, (cx) => {
            this.projectId = p.id;
            this.confirmDeleteCard = null;
            this.confirmMerge = null;
            this.confirmPush = false;
            this.loadGit(cx);
            cx.notify();
          })))
          .child(btn(t, "bp-add-proj", this.showAddProject ? "Cancel" : "+ Project", (cx) => {
            this.showAddProject = !this.showAddProject;
            if (this.showAddProject) this.projectInput.focus(); else this.projectInput.blur();
            cx.notify();
          }, { h: 26, px: 8, size: 11.5 })))
        .when(Boolean(lim?.claude_empty), (el) => el.child(
          h_flex().h(20).px(7).gap(5).items_center().rounded(5).bg(t.selected).border_1().border_color(t.blocked)
            .child(div().size(6).rounded_full().bg(t.blocked))
            .child(div().text_size(11).font_medium().text_color(t.blocked).child("Gemini fallback"))
        )))
      .child(h_flex().gap(6).items_center().flex_none()
        .when(Boolean(active), (el) => el.child(
          btn(t, "bp-jira-pick", active.jira_project ? `Jira: ${active.jira_project}` : "Link Jira", (cx) => {
            this.showJiraPicker = !this.showJiraPicker;
            if (this.showJiraPicker) this.jiraKeyInput.focus(); else this.jiraKeyInput.blur();
            cx.notify();
          }, { h: 26, px: 8, size: 11.5, color: active.jira_project ? t.accent : t.foreground, tooltip: "Select Jira project for this board" })
        ))
        .when(Boolean(active?.jira_project), (el) => el.child(
          btn(t, "bp-jira-imp", "Import Jira", (cx) => this.runCrew(cx, `jimp-${active.id}`, ["jira", "import", active.name],
            "Jira import failed", (out) => out || `Imported Jira ${active.jira_project}`), { h: 26, px: 9, size: 11.5, disabled: Boolean(this.busy) })
        ))
        .when(Boolean(active && this.data?.integrations?.slack_configured), (el) => el.child(
          btn(t, "bp-slack", "Slack", (cx) => this.runCrew(cx, `slk-${active.id}`, ["slack", "post", active.name],
            "Slack post failed", (out) => out || "Posted progress to Slack"), { h: 26, px: 8, size: 11.5, disabled: Boolean(this.busy), tooltip: "Post board progress summary to Slack" })
        ))
        .when(Boolean(active), (el) => el.child(
          btn(t, "bp-new-card", this.showAddCard ? "Cancel" : "+ New card", (cx) => {
            this.showAddCard = !this.showAddCard;
            if (this.showAddCard) this.cardInput.focus(); else this.cardInput.blur();
            cx.notify();
          }, { primary: !this.showAddCard, h: 26, px: 10 })
        ))
        .child(btn(t, "bp-git-toggle", changeCount ? `Git (${changeCount})` : "Git", (cx) => {
          this.showGit = !this.showGit;
          if (this.showGit && !this.git) this.loadGit(cx);
          cx.notify();
        }, { h: 26, px: 9, color: this.showGit ? t.accent : t.foreground }))
        .child(btn(t, "bp-refresh", "Refresh", (cx) => this.refresh(cx, true), { h: 26, px: 9, disabled: Boolean(this.busy) }))
        .child(btn(t, "bp-close", "Close", () => this.close(), { h: 26, px: 9, quiet: true, color: t.muted })));
  }

  renderCard(t, card) {
    const idx = COLS.indexOf(card.col);
    const isDragged = this.dragging && this.dragCard?.id === card.id;
    const askingDel = this.confirmDeleteCard === card.id;

    return v_flex().id(`bp-card-${card.id}`).flex_none().p(10).gap(6).rounded(8)
      .border_1().border_color(isDragged ? t.accent : card.prio === 1 ? t.blocked : t.border)
      .bg(t.background)
      .when(isDragged, (el) => el.opacity(0.45))
      .cursor_pointer()
      .hover((s) => s.border_color(t.accent))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.dragCard = card;
        this.dragStart = e.position;
        this.dragging = false;
        this.dragOverCol = null;
        cx.notify();
      })
      .child(h_flex().items_center().justify_between().gap(6)
        .child(h_flex().items_center().gap(6)
          .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(`#${card.id}`))
          .when(Boolean(card.jira_key), (el) => el.child(
            btn(t, `bp-jk-${card.id}`, card.jira_key, (cx) => this.openUrl(cx, card.jira_url), { h: 18, px: 5, size: 10, color: t.accent, tooltip: "Open in Jira" })
          ))
          .when(card.prio === 1, (el) => el.child(div().text_size(10.5).font_semibold().text_color(t.blocked).child("P1"))))
        .child(div().text_size(10.5).text_color(t.muted).child(card.ago)))
      .child(div().text_size(12.5).line_height("17px").text_color(t.foreground).child(card.title))
      .when(Boolean(card.worker || card.pr_url), (el) => el.child(
        h_flex().flex_wrap().gap(6).items_center()
          .when(Boolean(card.worker), (e) => e.child(div().font_family(mono()).text_size(11).text_color(t.accent).child(`@${card.worker}`)))
          .when(Boolean(card.pr_url), (e) => e.child(btn(t, `bp-pr-${card.id}`, "PR", (cx) => this.openUrl(cx, card.pr_url), { h: 20, px: 6, size: 11 })))
      ))
      .child(h_flex().flex_wrap().gap(4).items_center().justify_between().pt(2)
        .child(h_flex().gap(4).items_center()
          .when(idx > 0, (e) => e.child(btn(t, `bp-l-${card.id}`, "<", (cx) => this.moveCard(cx, card.id, COLS[idx - 1]),
            { h: 22, px: 6, size: 11, tooltip: `Move to ${COL_LABEL[COLS[idx - 1]]}` })))
          .when(idx < COLS.length - 1, (e) => e.child(btn(t, `bp-r-${card.id}`, ">", (cx) => this.moveCard(cx, card.id, COLS[idx + 1]),
            { h: 22, px: 6, size: 11, tooltip: `Move to ${COL_LABEL[COLS[idx + 1]]}` })))
          .when(card.col !== "done", (e) => e.child(btn(t, `bp-sp-${card.id}`, "Spawn", (cx) => this.spawnCard(cx, card),
            { h: 22, px: 7, size: 11, tooltip: "Start worker on this card (uses Gemini if Claude is empty)" }))))
        .child(askingDel
          ? h_flex().gap(4)
            .child(btn(t, `bp-dy-${card.id}`, "Confirm", (cx) => {
              this.confirmDeleteCard = null;
              this.runCrew(cx, `del-${card.id}`, ["card", "rm", String(card.id)], "Delete failed", `Deleted #${card.id}`);
            }, { danger: true, h: 22, px: 6, size: 11 }))
            .child(btn(t, `bp-dn-${card.id}`, "No", (cx) => { this.confirmDeleteCard = null; cx.notify(); }, { h: 22, px: 6, size: 11, quiet: true, color: t.muted }))
          : btn(t, `bp-del-${card.id}`, "Del", (cx) => { this.confirmDeleteCard = card.id; cx.notify(); }, { h: 22, px: 6, size: 11, quiet: true, color: t.muted })));
  }

  renderKanban(t) {
    const active = this.activeProject();
    if (!active) {
      return v_flex().flex_1().items_center().justify_center().p(24).gap(8)
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child("No projects registered yet"))
        .child(div().text_size(12.5).text_color(t.muted).child("Click + Project above to add a local git repository."));
    }
    const cards = (this.data?.cards ?? []).filter((c) => c.project_id === active.id);

    return h_flex().id("bp-columns").flex_1().min_w(0).h_full().min_h(0).p(12).gap(10).items_stretch()
      .on_mouse_down("left", stop)
      .children(COLS.map((col) => {
        const list = cards.filter((c) => c.col === col);
        const isTarget = this.dragging && this.dragOverCol === col && this.dragCard?.col !== col;
        return v_flex().id(`bp-col-${col}`).flex_1().min_w(0).h_full().p(10).gap(8).rounded(10)
          .bg(isTarget ? t.selected : t.chrome)
          .border_1().border_color(isTarget ? t.accent : t.border)
          .on_mouse_move((e, cx) => {
            if (!this.dragCard) return;
            if (!this.dragging && Math.hypot(e.position.x - this.dragStart.x, e.position.y - this.dragStart.y) < 6) return;
            this.dragging = true;
            if (this.dragOverCol !== col) { this.dragOverCol = col; cx.notify(); }
          })
          .on_mouse_up("left", (_e, cx) => {
            if (this.dragCard && this.dragging && this.dragCard.col !== col) {
              const cid = this.dragCard.id;
              this.endDrag(cx);
              this.moveCard(cx, cid, col);
              return;
            }
            if (this.dragCard) this.endDrag(cx);
          })
          .child(h_flex().flex_none().items_center().justify_between().gap(6)
            .child(h_flex().items_center().gap(7)
              .child(div().size(7).rounded_full().bg(colDotColor(t, col)))
              .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(COL_LABEL[col]))
              .child(div().font_family(mono()).text_size(11).text_color(t.muted).child(String(list.length))))
            .child(btn(t, `bp-col-add-${col}`, "+", (cx) => {
              this.newCardCol = col;
              this.showAddCard = true;
              this.cardInput.focus();
              cx.notify();
            }, { h: 22, px: 7, size: 12, quiet: true, color: t.muted, tooltip: `Add card to ${COL_LABEL[col]}` })))
          .when(isTarget, (el) => el.child(
            h_flex().flex_none().h(28).px(8).items_center().justify_center().rounded(6)
              .border_1().border_color(t.accent).bg(t.background)
              .text_size(11.5).font_semibold().text_color(t.accent)
              .child(`Drop into ${COL_LABEL[col]}`)
          ))
          .child(v_flex().id(`bp-scroll-${col}`).flex_1().min_h(0).gap(8).overflow_y_scrollbar()
            .children(list.length
              ? list.map((c) => this.renderCard(t, c))
              : [div().py(10).text_size(11.5).text_color(t.muted).child("Drop a card here or click +")]));
      }));
  }

  renderGitRail(t) {
    const active = this.activeProject();
    if (!active) return null;
    const g = this.git;

    return v_flex().id("bp-git-rail").w(320).flex_none().h_full().bg(t.chrome).border_l(1).border_color(t.border)
      .on_mouse_down("left", stop)
      .child(h_flex().flex_none().px(12).py(10).items_center().justify_between().border_b(1).border_color(t.border)
        .child(v_flex().min_w(0).gap(2)
          .child(h_flex().gap(6).items_center()
            .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("Git"))
            .when(Boolean(g?.branch), (e) => e.child(div().font_family(mono()).text_size(11.5).font_semibold().text_color(t.accent).child(g.branch))))
          .when(Boolean(g?.is_git), (e) => e.child(
            div().font_family(mono()).text_size(10.5).text_color(t.muted)
              .child(`${g.changes.length} changed · up ${g.ahead} · down ${g.behind}`)
          )))
        .child(h_flex().gap(5)
          .when(Boolean(g?.ahead > 0) && !this.confirmPush, (e) => e.child(
            btn(t, "git-push-ask", `Push (${g.ahead})`, (cx) => { this.confirmPush = true; cx.notify(); }, { h: 24, px: 8, size: 11 })
          ))
          .child(btn(t, "git-reload", "Refresh", (cx) => this.loadGit(cx), { h: 24, px: 8, size: 11, disabled: this.gitLoading }))))
      .when(this.confirmPush, (el) => el.child(
        h_flex().flex_none().px(12).py(8).gap(6).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.blocked)
          .child(div().text_size(11.5).text_color(t.foreground).child(`Push ${g?.branch} to origin?`))
          .child(h_flex().gap(5)
            .child(btn(t, "git-push-y", "Push", (cx) => {
              this.confirmPush = false;
              this.runCrew(cx, "git-push", ["git", "push", active.name], "Push failed", (out) => out || "Pushed", { reloadGit: true });
            }, { primary: true, h: 22, px: 8, size: 11 }))
            .child(btn(t, "git-push-n", "Cancel", (cx) => { this.confirmPush = false; cx.notify(); }, { h: 22, px: 7, size: 11 })))
      ))
      .when(Boolean(g?.merging), (el) => el.child(
        h_flex().flex_none().px(12).py(8).gap(6).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.blocked)
          .child(div().text_size(11.5).font_medium().text_color(t.blocked).child("Merge in progress"))
          .child(btn(t, "git-abort", "Abort merge", (cx) => this.runCrew(cx, "git-abort", ["git", "merge-abort", active.name], "Abort failed", "Merge aborted", { reloadGit: true }), { danger: true, h: 22, px: 8, size: 11 }))
      ))
      .child(this.gitLoading && !g
        ? div().p(14).text_size(12).text_color(t.muted).child("Loading git status...")
        : this.gitError
          ? v_flex().p(12).gap(8)
            .child(div().text_size(12).text_color(t.blocked).child(this.gitError))
            .child(btn(t, "git-err-retry", "Retry", (cx) => this.loadGit(cx), { h: 24, px: 9 }))
          : !g?.is_git
            ? div().p(14).text_size(12).text_color(t.muted).child("This project folder is not a git repository.")
            : v_flex().id("bp-git-scroll").flex_1().min_h(0).p(12).gap(12).overflow_y_scrollbar()
              // 1. Working tree status + Commit box
              .child(v_flex().gap(6)
                .child(h_flex().items_center().justify_between()
                  .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`Changes (${g.changes.length})`))
                  .when(g.changes.length > 0, (e) => e.child(
                    btn(t, "git-stage-all", "Stage all", (cx) => this.runCrew(cx, "git-stage", ["git", "stage", active.name, "--all"], "Stage failed", "Staged all files", { reloadGit: true }), { h: 22, px: 7, size: 11 })
                  )))
                .children(g.changes.length
                  ? g.changes.slice(0, 14).map((ch, idx) => h_flex().id(`git-f-${idx}`).px(8).py(5).gap(6).items_center().justify_between().rounded(6).bg(t.background).border_1().border_color(t.border)
                    .child(h_flex().flex_1().min_w(0).gap(6).items_center()
                      .child(div().font_family(mono()).text_size(11).font_semibold().text_color(ch.staged ? t.done : t.blocked).child(ch.code))
                      .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(11).text_color(t.foreground).child(ch.path)))
                    .child(btn(t, `git-st-${idx}`, ch.staged ? "Unstage" : "Stage", (cx) => this.runCrew(
                      cx, `git-st-${idx}`, ["git", ch.staged ? "unstage" : "stage", active.name, ch.path],
                      "Git update failed", `${ch.staged ? "Unstaged" : "Staged"} ${ch.path}`, { reloadGit: true }
                    ), { h: 20, px: 6, size: 10.5 })))
                  : [div().p(8).rounded(6).bg(t.background).border_1().border_color(t.border).text_size(11.5).text_color(t.done).child("Working tree clean")])
                .when(g.changes.length > 0, (el) => el.child(
                  v_flex().pt(4).gap(6)
                    .child(h_flex().h(28).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
                      .child(Input.new(this.commitInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
                    .child(btn(t, "git-commit-btn", "Commit changes", (cx) => this.submitCommit(cx), { primary: true, h: 26, disabled: Boolean(this.busy) }))
                )))
              // 2. Branches (Switch, Create, Merge)
              .child(v_flex().gap(6)
                .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`Branches (${g.branches.length})`))
                .child(h_flex().gap(5).items_center()
                  .child(h_flex().flex_1().min_w(0).h(26).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
                    .child(Input.new(this.branchInput).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground)))
                  .child(btn(t, "git-br-create", "New", (cx) => this.submitBranch(cx), { h: 26, px: 8, size: 11.5, disabled: Boolean(this.busy) })))
                .when(Boolean(this.confirmMerge), (el) => el.child(
                  v_flex().p(8).gap(6).rounded(6).bg(t.selected).border_1().border_color(t.blocked)
                    .child(div().text_size(11.5).text_color(t.foreground).child(`Merge ${this.confirmMerge} into ${g.branch}?`))
                    .child(h_flex().gap(6)
                      .child(btn(t, "git-merge-y", "Confirm merge", (cx) => {
                        const src = this.confirmMerge;
                        this.confirmMerge = null;
                        this.runCrew(cx, "git-merge", ["git", "merge", active.name, src], "Merge failed", `Merged ${src} into ${g.branch}`, { reloadGit: true });
                      }, { primary: true, h: 24, px: 8, size: 11 }))
                      .child(btn(t, "git-merge-n", "Cancel", (cx) => { this.confirmMerge = null; cx.notify(); }, { h: 24, px: 8, size: 11 })))
                ))
                .children(g.branches.map((br) => h_flex().id(`git-br-${br.name}`).px(8).py(5).gap(6).items_center().justify_between().rounded(6)
                  .bg(br.current ? t.selected : t.background).border_1().border_color(br.current ? t.accent : t.border)
                  .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(11.5).text_color(br.current ? t.foreground : t.muted).child(br.name))
                  .child(br.current
                    ? div().font_family(mono()).text_size(10.5).text_color(t.accent).child("current")
                    : h_flex().gap(4).flex_none()
                      .child(btn(t, `git-co-${br.name}`, "Switch", (cx) => this.runCrew(cx, `co-${br.name}`, ["git", "checkout", active.name, br.name],
                        "Checkout failed", `Switched to ${br.name}`, { reloadGit: true }), { h: 20, px: 6, size: 10.5 }))
                      .child(btn(t, `git-mg-${br.name}`, "Merge", (cx) => { this.confirmMerge = br.name; cx.notify(); }, { h: 20, px: 6, size: 10.5 }))))))
              // 3. Recent Commits
              .child(v_flex().gap(5)
                .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Recent commits"))
                .children(g.commits.length
                  ? g.commits.slice(0, 6).map((cm) => v_flex().px(8).py(5).gap(2).rounded(6).bg(t.background).border_1().border_color(t.border)
                    .child(div().truncate().text_size(11.5).text_color(t.foreground).child(cm.subject))
                    .child(div().font_family(mono()).text_size(10.5).text_color(t.muted).child(`${cm.hash} · ${cm.ago}`)))
                  : [div().text_size(11.5).text_color(t.muted).child("No commits yet.")])));
  }

  render(cx) {
    const t = theme();
    const active = this.activeProject();

    const addProjectBar = this.showAddProject ? h_flex().flex_none().px(14).py(8).gap(8).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_down("left", stop)
      .child(h_flex().flex_1().min_w(0).h(28).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.projectInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
      .child(btn(t, "bp-proj-save", "Add project", (cx) => this.submitProject(cx), { primary: true, h: 28 })) : null;

    const jiraProjs = this.data?.integrations?.jira_projects ?? [];
    const jiraPickerBar = this.showJiraPicker && active ? h_flex().flex_none().flex_wrap().px(14).py(8).gap(6).items_center().bg(t.chrome).border_b(1).border_color(t.accent)
      .on_mouse_down("left", stop)
      .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(`Jira for ${active.name}:`))
      .children(jiraProjs.slice(0, 10).map((jp) => chip(t, `bp-jp-${jp.key}`, `${jp.key} (${jp.name})`, active.jira_project === jp.key, (cx) => {
        this.showJiraPicker = false;
        this.runCrew(cx, `jlink-${active.id}`, ["jira", "link", active.name, jp.key], "Jira link failed", `Linked ${active.name} to Jira ${jp.key}`);
      })))
      .child(h_flex().w(180).h(26).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.jiraKeyInput).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground)))
      .child(btn(t, "bp-jp-save", "Link key", (cx) => this.submitJiraLink(cx), { primary: true, h: 26, px: 8, size: 11.5 }))
      .when(Boolean(active.jira_project), (el) => el.child(
        btn(t, "bp-jp-unlink", "Unlink", (cx) => {
          this.showJiraPicker = false;
          this.runCrew(cx, `junlink-${active.id}`, ["jira", "link", active.name, "-"], "Unlink failed", `Unlinked Jira from ${active.name}`);
        }, { h: 26, px: 7, size: 11, quiet: true, color: t.muted })
      )) : null;

    const addCardBar = this.showAddCard && active ? h_flex().flex_none().flex_wrap().px(14).py(8).gap(8).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_down("left", stop)
      .child(h_flex().flex_1().min_w(220).h(28).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(Input.new(this.cardInput).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground)))
      .children(COLS.slice(0, 4).map((col) => chip(t, `bp-nc-${col}`, COL_LABEL[col], this.newCardCol === col, (cx) => { this.newCardCol = col; cx.notify(); })))
      .children([1, 2, 3].map((pr) => chip(t, `bp-np-${pr}`, `P${pr}`, this.newCardPrio === pr, (cx) => { this.newCardPrio = pr; cx.notify(); })))
      .child(btn(t, "bp-card-save", "Add card", (cx) => this.submitCard(cx), { primary: true, h: 28 })) : null;

    const noticeBar = this.error
      ? h_flex().flex_none().px(14).py(7).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.blocked)
        .child(div().text_size(12).text_color(t.blocked).child(`Error: ${this.error}`))
        .child(btn(t, "bp-err-retry", "Retry", (cx) => this.refresh(cx, true), { h: 22, px: 8, size: 11 }))
      : this.dragging && this.dragCard
        ? h_flex().flex_none().px(14).py(6).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.accent)
          .child(div().text_size(12).font_medium().text_color(t.foreground).child(`Moving #${this.dragCard.id} "${this.dragCard.title}": drop over a column (Esc to cancel)`))
          .child(btn(t, "bp-drag-x", "Cancel", (cx) => this.endDrag(cx), { h: 22, px: 8, size: 11 }))
        : this.notice && Date.now() - this.notice.at < 7000
          ? h_flex().flex_none().px(14).py(6).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.border)
            .child(div().text_size(12).text_color(this.notice.kind === "error" ? t.blocked : t.done).child(this.notice.text))
            .child(btn(t, "bp-not-x", "Dismiss", (cx) => { this.notice = null; cx.notify(); }, { h: 20, px: 6, size: 11, quiet: true, color: t.muted }))
          : null;

    return v_flex().id("crew-board-popup").size_full().rounded(12).overflow_hidden()
      .bg(t.background).border_1().border_color(t.border).shadow_lg()
      .track_focus(this.handle)
      .on_window_mouse_up("left", (_e, cx) => { if (this.dragCard) this.endDrag(cx); })
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.dragCard) { this.endDrag(cx); cx.stop_propagation(); return; }
          if (this.showAddCard || this.showAddProject || this.confirmDeleteCard || this.confirmMerge || this.confirmPush) {
            this.showAddCard = false; this.showAddProject = false; this.confirmDeleteCard = null; this.confirmMerge = null; this.confirmPush = false;
            this.cardInput.blur(); this.projectInput.blur(); this.commitInput.blur(); this.branchInput.blur();
            cx.notify(); cx.stop_propagation(); return;
          }
          this.close();
          cx.stop_propagation();
        }
      })
      .child(this.renderHeader(t))
      .when(Boolean(noticeBar), (el) => el.child(noticeBar))
      .when(Boolean(jiraPickerBar), (el) => el.child(jiraPickerBar))
      .when(Boolean(addProjectBar), (el) => el.child(addProjectBar))
      .when(Boolean(addCardBar), (el) => el.child(addCardBar))
      .child(this.loading && !this.data
        ? v_flex().flex_1().items_center().justify_center().child(div().text_size(13).text_color(t.muted).child("Loading Kanban Board..."))
        : h_flex().flex_1().w_full().min_h(0).items_stretch()
          .child(this.renderKanban(t))
          .when(this.showGit, (el) => el.child(this.renderGitRail(t))));
  }
}
