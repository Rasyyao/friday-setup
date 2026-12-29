// Run popup for Crew HQ: a project's commands and containers on the left, the log of the selected one on the right.
// Closing it only closes the view; the programs keep running in background terminals.
import { div } from "gpui-kit";
import { v_flex, h_flex, v_virtual_list, Scrollbar, VirtualListScrollHandle } from "gpui-base";
import { checking, closeOverlay, hc, run, settings, theme, window as herdrWindow } from "herdr";
import { baseName } from "./host.js";
import { STATE_WORD, crewRun, isLive, stateColor } from "./run-manager.js";

const LOG_LINES = 2000;
const LOG_MS = 1000;
const RUNS_MS = 2500;
const DOCKER_MS = 10000;
const LOG_SIZE = 12;
const ROW_H = 18;
const LIST_W = 340;

const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";
const upOption = (sel) => `compose:${sel.file}:${sel.service ?? ""}`;
const message = (e) => String(e?.message ?? e);

function btn(t, id, label, onClick, { primary, danger, disabled, tooltip } = {}) {
  const color = disabled ? t.muted : primary ? (t.solid_foreground ?? t.accent_foreground) : danger ? (t.ansi1 ?? t.blocked) : t.foreground;
  const el = h_flex().id(id).h(26).px(10).flex_none().items_center().justify_center().rounded(6)
    .text_size(12).font_medium().text_color(color)
    .bg(primary && !disabled ? (t.solid ?? t.accent) : t.background)
    .border_1().border_color(primary && !disabled ? (t.solid ?? t.accent) : t.border)
    .on_mouse_down("left", stop)
    .when(Boolean(tooltip), (e) => e.tooltip(tooltip))
    .child(label);
  if (disabled) return el.on_click(stop);
  return el.cursor_pointer().hover((s) => (primary ? s.opacity(0.88) : s.bg(t.hover))).active((s) => s.opacity(0.74))
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); });
}

/** How many of the old lines have left the log. `lines` keeps only the newest ones, so a full log slides. */
export function slid(before, after) {
  if (before.length < LOG_LINES) return 0;
  const head = after.slice(0, 40);
  for (let s = 0; s < before.length; s++) {
    if (head.every((line, i) => s + i >= before.length || before[s + i] === line)) return s;
  }
  return before.length;
}

/** Cuts lines into rows of at most `cols` columns, because list rows have one fixed height. */
export function wrapRows(lines, cols) {
  const rows = [];
  for (const raw of lines) {
    const line = raw.replace(/\t/g, "    ");
    let from = 0, used = 0, at = 0;
    for (const ch of line) {
      const w = ch.codePointAt(0) >= 0x1100 ? 2 : 1;
      if (used + w > cols) { rows.push(line.slice(from, at)); from = at; used = 0; }
      used += w; at += ch.length;
    }
    rows.push(line.slice(from));
  }
  return rows;
}

export default class RunPopup {
  constructor(cx, initialProps) {
    this.overlayId = initialProps?.overlay ?? null;
    this.folder = initialProps?.folder ?? null;
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.projects = [];
    this.runs = [];
    this.docker = null;
    this.loaded = false;
    this.error = null;
    this.notice = null;
    this.busy = {};
    this.selected = null; // { kind: "option" | "run" | "service" | "container", ... }
    this.showMore = false;
    this.showOthers = false;
    this.logWidth = 700;
    this.resetLog();
    if (checking()) return;
    this.handle.focus();
    this.refresh(cx);
    this.refreshDocker(cx);
    const visible = () => herdrWindow()?.visible !== false;
    cx.timer.every(RUNS_MS, (cx) => { if (visible()) this.refresh(cx); });
    cx.timer.every(LOG_MS, (cx) => { if (visible()) this.pollLog(cx); });
    cx.timer.every(DOCKER_MS, (cx) => { if (visible() && this.docker && !this.docker.error) this.refreshDocker(cx); });
  }

  close() {
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  // ---- Data ----

  refresh(cx) {
    if (this.fetching) return;
    this.fetching = true;
    cx.spawn(async (cx) => {
      try {
        const got = await crewRun(this.folder ? ["ls", this.folder] : ["ls"]);
        this.projects = got.projects;
        this.runs = got.runs;
        this.error = null;
        if (!this.selected) this.selectFirst();
      } catch (e) {
        this.error = message(e);
      } finally {
        this.fetching = false;
        this.loaded = true;
        cx.notify();
      }
    });
  }

  refreshDocker(cx) {
    if (this.fetchingDocker) return;
    this.fetchingDocker = true;
    cx.spawn(async (cx) => {
      try {
        this.docker = await crewRun(this.folder ? ["docker", this.folder] : ["docker"], 60000);
      } catch (e) {
        this.docker = { error: message(e), groups: [], others: [] };
      } finally {
        this.fetchingDocker = false;
        cx.notify();
      }
    });
  }

  selectFirst() {
    const folders = new Set(this.projects.map((p) => p.folder));
    const mine = this.runs.filter((r) => folders.has(r.folder) && !r.option.startsWith("compose:"));
    const pick = mine.find((r) => r.state === "failed") ?? mine.find(isLive);
    if (pick) { this.selected = { kind: "option", folder: pick.folder, option: pick.option }; return; }
    const project = this.projects.find((p) => p.options.length);
    if (project) this.selected = { kind: "option", folder: project.folder, option: project.options[0].id };
  }

  select(selected, cx) {
    this.selected = selected;
    this.resetLog();
    this.pollLog(cx);
    cx.notify();
  }

  runOf(folder, option) {
    return this.runs.find((r) => r.folder === folder && r.option === option) ?? null;
  }

  /** The selected thing with what is known about it now. */
  current() {
    const s = this.selected;
    if (!s) return null;
    if (s.kind === "option") {
      const option = this.projects.find((p) => p.folder === s.folder)?.options.find((o) => o.id === s.option) ?? null;
      const it = this.runOf(s.folder, s.option);
      return { title: option?.command ?? it?.command ?? s.option, option, run: it, state: it?.state ?? "stopped" };
    }
    if (s.kind === "run") {
      const it = this.runs.find((r) => r.id === s.id) ?? null;
      return { title: it?.command ?? "This run is gone", run: it, state: it?.state ?? "stopped" };
    }
    if (s.kind === "service") {
      const group = this.docker?.groups.find((g) => g.folder === s.folder && g.file === s.file);
      const service = group?.services.find((x) => x.name === s.service) ?? null;
      const up = this.runOf(s.folder, upOption(s)) ?? this.runOf(s.folder, upOption({ file: s.file }));
      // While `up` works or after it failed, its own output matters more than the container's.
      const showUp = up && (isLive(up) || up.state === "failed" || !service?.container);
      return { title: s.service, service, up: showUp ? up : null, state: showUp && isLive(up) ? "starting" : showUp && up.state === "failed" ? "failed" : service?.state ?? "unknown" };
    }
    const box = this.docker?.others.find((c) => c.id === s.id) ?? null;
    return { title: box?.name ?? "This container is gone", box, state: box?.state ?? "unknown" };
  }

  act(cx, key, args, after) {
    if (this.busy[key]) return;
    this.busy[key] = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const out = await crewRun(args, 120000);
        if (out?.already) this.notice = "Already running, so it was not started again.";
      } catch (e) {
        this.notice = message(e);
      } finally {
        delete this.busy[key];
        this.fetching = false;
        this.refresh(cx);
        if (after === "docker") this.refreshDocker(cx);
        cx.notify();
      }
    });
  }

  // ---- Log ----

  resetLog() {
    this.logKey = null;
    this.lines = [];
    this.gone = 0; // lines that slid out of the kept window since this log was opened
    this.clearedAt = 0;
    this.rows = [];
    this.follow = true;
    this.logError = null;
    this.copied = false;
  }

  logSource() {
    const now = this.current();
    if (!now) return null;
    const it = now.run ?? now.up;
    if (it) return { key: `run ${it.id}`, terminal: it.terminal };
    const id = now.service?.container || now.box?.id;
    return id ? { key: `container ${id}`, container: id } : null;
  }

  pollLog(cx) {
    const source = this.logSource();
    if (!source) {
      if (this.logKey) { this.resetLog(); cx.notify(); }
      return;
    }
    if (this.reading) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      let text = null, error = null;
      try {
        if (source.terminal) {
          const r = await hc(["read", source.terminal, "--json", "--lines", String(LOG_LINES)]);
          if (r.code !== 0) throw new Error("The log could not be read.");
          text = JSON.parse(r.stdout).text;
        } else {
          text = (await crewRun(["container", source.container, "logs"])).text;
        }
      } catch (e) {
        error = message(e);
      } finally {
        this.reading = false;
      }
      if (this.logSource()?.key !== source.key) return;
      if (this.logKey !== source.key) { this.resetLog(); this.logKey = source.key; }
      this.takeLog(text, error, cx);
    });
  }

  takeLog(text, error, cx) {
    this.watchScroll();
    this.logError = error;
    if (text !== null) {
      const next = text.replace(/\s+$/, "") === "" ? [] : text.replace(/\s+$/, "").split("\n").slice(-LOG_LINES);
      const same = next.length === this.lines.length && next.every((l, i) => l === this.lines[i]);
      if (same) { cx.notify(); return; }
      const away = slid(this.lines, next);
      this.gone += away;
      this.lines = next;
      if (this.clearedAt > this.gone + next.length) this.clearedAt = 0; // the program cleared its screen
      this.layoutLog(away);
    }
    cx.notify();
  }

  shownLines() {
    return this.lines.slice(Math.max(0, this.clearedAt - this.gone));
  }

  layoutLog(away = 0) {
    const cols = Math.max(20, Math.floor((this.logWidth - 40) / (LOG_SIZE * 0.605)));
    const before = this.rows.length;
    const top = Math.round(this.scroll.offset().y / ROW_H);
    this.rows = wrapRows(this.shownLines(), cols);
    if (this.follow) this.scroll.scroll_to_bottom();
    else if (away && before) this.scroll.scroll_to_item(Math.max(0, top - away), "top");
  }

  /** Follow the end only while the owner is at the end. */
  watchScroll() {
    const seen = this.scroll.viewport_size().height;
    if (!seen || !this.rows.length) return;
    const left = this.scroll.content_size().height - this.scroll.offset().y - seen;
    this.follow = left < ROW_H * 2;
  }

  // ---- Left side ----

  row(t, key, { selected, state, title, code, detail, onSelect, action }) {
    return h_flex().id(key).flex_none().px(10).py(7).gap(9).items_center().rounded(7)
      .bg(selected ? t.selected : t.chrome).cursor_pointer().hover((s) => s.bg(selected ? t.selected : t.hover))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); onSelect(cx); })
      .child(div().size(7).flex_none().rounded_full().bg(stateColor(t, state)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(12).text_color(t.foreground).when(Boolean(code), (e) => e.font_family(mono())).child(title))
        .when(Boolean(detail), (e) => e.child(div().truncate().text_size(11.5).text_color(t.muted).child(detail))))
      .when(Boolean(action), (e) => e.child(action));
  }

  heading(t, label, right) {
    return h_flex().flex_none().px(10).pt(10).pb(2).gap(8).items_center().justify_between()
      .child(div().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(label))
      .when(Boolean(right), (e) => e.child(right));
  }

  note(t, text, color) {
    return div().flex_none().px(10).py(4).text_size(12).line_height("17px").text_color(color ?? t.muted).child(text);
  }

  runButton(t, id, option, folder, it) {
    const key = `${folder} ${option.id}`;
    if (isLive(it) || it?.leftover) {
      return btn(t, `${id}-stop`, this.busy[key] ? "Stopping" : "Stop", (cx) => this.act(cx, key, ["stop", it.id]), { danger: true, disabled: this.busy[key] });
    }
    return btn(t, `${id}-start`, this.busy[key] ? "Starting" : "Start", (cx) => {
      this.select({ kind: "option", folder, option: option.id }, cx);
      this.act(cx, key, ["start", folder, option.id, option.token]);
    }, { disabled: this.busy[key] || Boolean(option.missing), tooltip: option.missing || option.command });
  }

  optionRow(t, project, option) {
    const it = this.runOf(project.folder, option.id);
    const s = this.selected;
    const id = `opt-${project.folder}-${option.id}`;
    const ports = it?.ports?.length ? ` on :${it.ports.join(", :")}` : "";
    return this.row(t, id, {
      selected: s?.kind === "option" && s.folder === project.folder && s.option === option.id,
      state: it?.state ?? "stopped", title: option.command, code: true,
      detail: option.missing || (it ? `${STATE_WORD[it.state]}${ports}` : option.detail),
      onSelect: (cx) => this.select({ kind: "option", folder: project.folder, option: option.id }, cx),
      action: this.runButton(t, id, option, project.folder, it),
    });
  }

  serviceRow(t, group, service) {
    const s = this.selected, key = `${group.folder} ${group.file} ${service.name}`;
    const up = ["running", "restarting", "paused"].includes(service.state);
    const args = (action) => ["compose", group.folder, group.file, action, service.name];
    const pick = { kind: "service", folder: group.folder, file: group.file, service: service.name };
    const ports = service.ports.length ? ` on :${service.ports.join(", :")}` : "";
    return this.row(t, `svc-${key}`, {
      selected: s?.kind === "service" && s.folder === group.folder && s.file === group.file && s.service === service.name,
      state: service.state, title: service.name, detail: `${service.status || service.state}${ports}`,
      onSelect: (cx) => this.select(pick, cx),
      action: btn(t, `svc-act-${key}`, up ? "Stop" : "Start", (cx) => { this.select(pick, cx); this.act(cx, key, args(up ? "stop" : "up"), "docker"); },
        { danger: up, disabled: this.busy[key] || Boolean(this.docker.error), tooltip: up ? "docker compose stop" : `${group.command} ${service.name}` }),
    });
  }

  containerRow(t, box) {
    const up = ["running", "restarting", "paused"].includes(box.state), key = `box ${box.id}`;
    return this.row(t, key, {
      selected: this.selected?.kind === "container" && this.selected.id === box.id,
      state: box.state, title: box.name, detail: `${box.status || box.state}${box.ports.length ? ` on :${box.ports.join(", :")}` : ""}`,
      onSelect: (cx) => this.select({ kind: "container", id: box.id }, cx),
      action: btn(t, `act-${key}`, up ? "Stop" : "Start", (cx) => this.act(cx, key, ["container", box.id, up ? "stop" : "start"], "docker"),
        { danger: up, disabled: this.busy[key], tooltip: `docker ${up ? "stop" : "start"} ${box.name}` }),
    });
  }

  renderList(t) {
    const folders = new Set(this.projects.map((p) => p.folder));
    const elsewhere = this.runs.filter((r) => !folders.has(r.folder));
    const extra = this.projects.reduce((n, p) => n + p.options.filter((o) => !o.common).length, 0);
    const docker = this.docker, others = docker?.others ?? [];
    const list = [];
    if (this.loaded && !this.projects.length) {
      list.push(this.note(t, this.folder ? "Nothing to run was found in this folder." : "Open a project to see its commands."));
    }
    for (const p of this.projects) {
      if (!p.options.length) continue;
      list.push(this.heading(t, p.name));
      for (const w of p.warnings) list.push(this.note(t, w, t.blocked));
      const shown = p.options.filter((o) => o.common || this.showMore || this.runOf(p.folder, o.id));
      if (!shown.length) list.push(this.note(t, "No dev server command was found."));
      list.push(...shown.map((o) => this.optionRow(t, p, o)));
    }
    if (extra) {
      list.push(h_flex().px(10).py(4).child(btn(t, "run-more", this.showMore ? "Show fewer scripts" : `Show ${extra} more ${extra === 1 ? "script" : "scripts"}`,
        (cx) => { this.showMore = !this.showMore; cx.notify(); })));
    }

    list.push(this.heading(t, "Docker", btn(t, "docker-refresh", this.fetchingDocker ? "Checking" : "Refresh",
      (cx) => this.refreshDocker(cx), { disabled: this.fetchingDocker })));
    if (!docker) list.push(this.note(t, "Checking Docker."));
    else if (docker.error) list.push(this.note(t, docker.error, t.blocked));
    for (const g of docker?.groups ?? []) {
      const key = `${g.folder} ${g.file}`, up = g.services.some((s) => s.state === "running");
      const all = (action) => ["compose", g.folder, g.file, action];
      list.push(this.heading(t, g.file, g.services.length < 2 ? null : h_flex().gap(6)
        .child(btn(t, `all-up-${key}`, "Start all", (cx) => { this.select({ kind: "service", folder: g.folder, file: g.file, service: g.services[0].name }, cx); this.act(cx, key, all("up"), "docker"); },
          { disabled: this.busy[key] || Boolean(docker.error), tooltip: g.command }))
        .when(up, (e) => e.child(btn(t, `all-stop-${key}`, "Stop all", (cx) => this.act(cx, key, all("stop"), "docker"), { danger: true, disabled: this.busy[key] })))));
      if (g.error) list.push(this.note(t, g.error, t.blocked));
      list.push(...g.services.map((s) => this.serviceRow(t, g, s)));
    }
    if (docker && !docker.error) {
      if (!docker.groups.length && !others.length) list.push(this.note(t, "No containers yet."));
      if (others.length) {
        list.push(h_flex().px(10).py(4).child(btn(t, "run-others", this.showOthers ? "Show fewer containers" : `Show ${others.length} more ${others.length === 1 ? "container" : "containers"}`,
          (cx) => { this.showOthers = !this.showOthers; cx.notify(); })));
        if (this.showOthers) list.push(...others.map((c) => this.containerRow(t, c)));
      }
    }

    if (elsewhere.length) {
      list.push(this.heading(t, "Other projects"));
      list.push(...elsewhere.map((r) => this.row(t, `run-${r.id}`, {
        selected: this.selected?.kind === "run" && this.selected.id === r.id,
        state: r.state, title: r.command, code: true,
        detail: `${baseName(r.folder)}, ${STATE_WORD[r.state].toLowerCase()}${r.ports.length ? ` on :${r.ports.join(", :")}` : ""}`,
        onSelect: (cx) => this.select({ kind: "run", id: r.id }, cx),
        action: isLive(r) || r.leftover ? btn(t, `stop-${r.id}`, "Stop", (cx) => this.act(cx, r.id, ["stop", r.id]), { danger: true, disabled: this.busy[r.id] }) : null,
      })));
    }
    return v_flex().id("run-list").w(LIST_W).flex_none().h_full().min_h(0).p(8).gap(3).bg(t.chrome).border_r(1).border_color(t.border)
      .overflow_y_scrollbar().children(list);
  }

  // ---- Right side ----

  renderActions(t, now) {
    const s = this.selected, bar = h_flex().flex_none().gap(6).items_center();
    const it = now.run ?? now.up;
    const urls = it?.urls?.length ? it.urls : (now.service ?? now.box)?.state === "running" ? (now.service ?? now.box).ports.map((p) => `http://localhost:${p}`) : [];
    let el = bar.children(urls.slice(0, 3).map((url, i) => btn(t, `open-${i}`, `Open :${/:(\d+)/.exec(url.slice(6))?.[1] ?? ""}`, (cx) => cx.open_url(url), { tooltip: url })));
    if (now.run) {
      const key = s.kind === "option" ? `${s.folder} ${s.option}` : now.run.id, live = isLive(now.run);
      if (now.option && live) {
        el = el.child(btn(t, "log-restart", "Restart", (cx) => this.act(cx, key, ["restart", now.run.id, now.option.token]), { disabled: this.busy[key], tooltip: now.option.command }));
      }
      if (live) el = el.child(btn(t, "log-terminal", "Terminal", (cx) => { this.close(); run("terminal.peek", { terminal: now.run.terminal }); }, { tooltip: "Open its terminal, for programs that ask a question" }));
      if (!live) el = el.child(btn(t, "log-dismiss", "Dismiss", (cx) => this.act(cx, key, ["clear", now.run.id]), { disabled: this.busy[key], tooltip: "Forget this run and its log" }));
      if (live || now.run.leftover) el = el.child(btn(t, "log-stop", this.busy[key] ? "Working" : "Stop", (cx) => this.act(cx, key, ["stop", now.run.id]), { danger: true, disabled: this.busy[key] }));
    }
    if (now.option && !isLive(now.run) && !now.run?.leftover) {
      const key = `${s.folder} ${s.option}`;
      el = el.child(btn(t, "log-start", this.busy[key] ? "Starting" : "Start", (cx) => this.act(cx, key, ["start", s.folder, s.option, now.option.token]),
        { primary: true, disabled: this.busy[key] || Boolean(now.option.missing), tooltip: now.option.missing || now.option.command }));
    }
    if (now.service?.state === "running" || now.box?.state === "running") {
      const key = now.box ? `box ${now.box.id}` : `${s.folder} ${s.file} ${s.service}`;
      const args = (a) => (now.box ? ["container", now.box.id, a] : ["compose", s.folder, s.file, a, s.service]);
      el = el.child(btn(t, "box-restart", "Restart", (cx) => this.act(cx, key, args("restart"), "docker"), { disabled: this.busy[key] }))
        .child(btn(t, "box-stop", this.busy[key] ? "Working" : "Stop", (cx) => this.act(cx, key, args("stop"), "docker"), { danger: true, disabled: this.busy[key] }));
    }
    return el;
  }

  stateLine(now) {
    const it = now.run ?? now.up;
    if (!it) return now.service?.status || now.box?.status || STATE_WORD[now.state] || (now.state === "unknown" ? "State unknown while Docker is off" : now.state);
    if (it.state === "failed") return `Failed, ${it.exit_code !== null ? `exit code ${it.exit_code}` : `ended by signal ${it.signal}`}${it.leftover ? `; ${it.leftover} of its processes still run` : ""}`;
    return `${STATE_WORD[it.state]}${it.ports.length ? ` on :${it.ports.join(", :")}` : ""}`;
  }

  renderLog(t) {
    const now = this.current();
    if (!now) {
      return v_flex().flex_1().min_w(0).items_center().justify_center()
        .child(div().text_size(13).text_color(t.muted).child(this.loaded ? "Select something on the left." : "Loading."));
    }
    const has = Boolean(this.logSource()), rows = this.rows;
    const empty = !has ? (now.option ? "Not started. Its output will appear here." : "No log yet.")
      : this.logError ?? (rows.length ? null : this.clearedAt ? "Cleared. New output will appear here." : "No output yet.");
    return v_flex().flex_1().min_w(0).h_full()
      .child(v_flex().flex_none().px(14).py(10).gap(8).border_b(1).border_color(t.border)
        .child(h_flex().gap(10).items_center().justify_between()
          .child(h_flex().flex_1().min_w(0).gap(8).items_center()
            .child(div().size(8).flex_none().rounded_full().bg(stateColor(t, now.state)))
            .child(div().min_w(0).truncate().text_size(12.5).text_color(now.state === "failed" ? stateColor(t, "failed") : t.muted).child(this.stateLine(now))))
          .child(this.renderActions(t, now)))
        .child(div().font_family(mono()).text_size(12).line_height("17px").text_color(t.foreground).child(now.title))
        .when(Boolean(now.option?.detail), (e) => e.child(div().font_family(mono()).text_size(11.5).line_height("16px").text_color(t.muted).child(now.option.detail))))
      .child(v_flex().id("run-log-box").flex_1().min_h(0).relative().bg(t.background)
        .on_size_change((size, cx) => {
          const width = size.width / (settings().zoom ?? 1);
          if (Math.abs(width - this.logWidth) < 4) return;
          this.watchScroll();
          this.logWidth = width;
          this.layoutLog();
          cx.notify();
        })
        .child(empty !== null
          ? v_flex().size_full().p(14).child(div().text_size(12.5).text_color(t.muted).child(empty))
          : v_flex().size_full().px(14).py(8)
            .child(v_virtual_list("run-log", rows.length, ROW_H, (i) => String(i),
              (range) => rows.slice(range.start, range.end).map((row) =>
                div().h(ROW_H).whitespace_nowrap().font_family(mono()).text_size(LOG_SIZE).line_height(`${ROW_H}px`).text_color(t.foreground).child(row || " ")))
              .track_scroll(this.scroll).size_full()))
        .child(Scrollbar.vertical("run-log").absolute().inset_0()))
      .child(h_flex().flex_none().h(40).px(14).gap(8).items_center().justify_between().bg(t.chrome).border_t(1).border_color(t.border)
        .child(div().min_w(0).truncate().text_size(12).text_color(t.muted)
          .child(!rows.length ? "" : this.lines.length >= LOG_LINES ? `Newest ${LOG_LINES.toLocaleString("en-US")} lines` : `${this.shownLines().length} lines`))
        .child(h_flex().flex_none().gap(6)
          .when(!this.follow && rows.length > 0, (e) => e.child(btn(t, "log-end", "Go to newest", (cx) => { this.follow = true; this.scroll.scroll_to_bottom(); cx.notify(); })))
          .child(btn(t, "log-copy", this.copied ? "Copied" : "Copy log", (cx) => { cx.write_to_clipboard(this.shownLines().join("\n")); this.copied = true; cx.notify(); }, { disabled: !rows.length }))
          .child(btn(t, "log-clear", "Clear view", (cx) => { this.clearedAt = this.gone + this.lines.length; this.follow = true; this.layoutLog(); cx.notify(); }, { disabled: !rows.length, tooltip: "Hides the lines so far; the program is not affected" }))));
  }

  render() {
    const t = theme(), notice = this.notice ?? this.error;
    const name = this.projects[0]?.name ?? baseName(this.folder);
    return v_flex().id("crew-run-popup").size_full().rounded(12).overflow_hidden()
      .bg(t.background).border_1().border_color(t.border).shadow_lg()
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { this.close(); cx.stop_propagation(); } })
      .child(h_flex().flex_none().h(46).pl(18).pr(12).gap(12).items_center().justify_between().bg(t.chrome).border_b(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).gap(10).items_center()
          .child(div().flex_none().text_size(14).font_semibold().text_color(t.foreground).child(name ? `Run ${name}` : "Run"))
          .child(div().min_w(0).truncate().text_size(12).text_color(t.muted).child("Programs keep running when you close this.")))
        .child(btn(t, "run-close", "Close", () => this.close(), { tooltip: "Close (Esc)" })))
      .when(Boolean(notice), (el) => el.child(h_flex().flex_none().px(18).py(7).gap(12).items_center().justify_between().bg(t.selected).border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).text_size(12).line_height("17px").text_color(t.foreground).child(notice))
        .when(Boolean(this.notice), (e) => e.child(btn(t, "run-notice-x", "Dismiss", (cx) => { this.notice = null; cx.notify(); })))))
      .child(h_flex().flex_1().min_h(0).items_stretch().child(this.renderList(t)).child(this.renderLog(t)));
  }
}
