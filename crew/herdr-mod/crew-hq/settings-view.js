// Crew HQ Settings View: configure Friday orchestrator, Claude Code, Antigravity (Gemini),
// auto-fallback threshold, worker limits, PR reviews, GitHub sync interval, status line, and Herdr theme.
import { div } from "gpui-kit";
import { v_flex, h_flex, Input } from "gpui-base";
import { home, run, settings, themes } from "herdr";
import { openText } from "./host.js";

const mono = () => settings().font_family ?? "Menlo";

const CLAUDE_MODELS = [
  ["default", "Default"],
  ["claude-opus-5-6", "Opus 5.6"],
  ["claude-opus-5-5", "Opus 5.5"],
  ["claude-sonnet-4-6", "Sonnet 4.6"],
  ["claude-haiku-5-5", "Haiku 5.5"],
];

const GEMINI_MODELS = [
  ["gemini-4-neon-high", "Neon High"],
  ["gemini-4-neon-xhigh", "Neon XHigh"],
  ["gemini-4-neon-medium", "Neon Med"],
  ["gemini-4-carbon-high", "Carbon High"],
  ["gemini-helium-high", "Helium High"],
  ["gemini-4-hydrogen-high", "Hydrogen High"],
];

function settingRow(t, title, subtitle, control) {
  return v_flex().py(8).gap(6).border_t(1).border_color(t.border)
    .child(v_flex().gap(2)
      .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(title))
      .when(Boolean(subtitle), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(subtitle))))
    .child(control);
}

export function renderSettingsView(host, t, { btn, chip, sectionTitle }) {
  const cfg = host.data?.config ?? {
    orchestrator_agent: "auto",
    auto_fallback: true,
    fallback_threshold_pct: 0,
    max_workers: 6,
    claude_model: "default",
    gemini_model: "gemini-4-neon-high",
    default_review_agent: "auto",
    cross_review_default: false,
    sync_interval_min: 5,
    statusline_enabled: true,
  };

  const setOpt = (cx, key, value, label) => {
    host.runCrew(cx, `cfg-${key}`, ["config", "set", key, String(value)], "Setting update failed", `Saved ${label || key}`);
  };

  const choiceGroup = (idPrefix, key, options, current, label) => h_flex().flex_wrap().gap(5)
    .children(options.map(([val, text]) => chip(t, `${idPrefix}-${val}`, text, String(current) === String(val), (cx) => setOpt(cx, key, val, `${label}: ${text}`))));

  const boolGroup = (idPrefix, key, current, onLabel, offLabel, label) => h_flex().gap(5)
    .child(chip(t, `${idPrefix}-on`, onLabel, Boolean(current), (cx) => setOpt(cx, key, "true", `${label}: ${onLabel}`)))
    .child(chip(t, `${idPrefix}-off`, offLabel, !current, (cx) => setOpt(cx, key, "false", `${label}: ${offLabel}`)));

  // 1. Agents & Routing
  const agentsCard = v_flex().flex_none().p(12).gap(2).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(sectionTitle(t, "Friday & Agent Routing",
      div().font_family(mono()).text_size(11).text_color(t.muted).child("~/.config/crew/config.json")))
    .child(settingRow(t, "Orchestrator engine", "Which CLI runs when you start Friday.",
      choiceGroup("set-orch", "orchestrator_agent", [["auto", "Auto (Claude -> Gemini)"], ["claude", "Claude Code"], ["agy", "Antigravity (Gemini)"]], cfg.orchestrator_agent, "Orchestrator")))
    .child(settingRow(t, "Automatic Gemini fallback", "Switch Claude spawns, reviews, and Friday to Antigravity Gemini when Claude hits the threshold.",
      boolGroup("set-fb", "auto_fallback", cfg.auto_fallback, "Enabled", "Disabled", "Auto-fallback")))
    .child(settingRow(t, "Fallback threshold (% left)", "Trigger Gemini fallback when Claude remaining quota drops to or below this percent.",
      choiceGroup("set-thr", "fallback_threshold_pct", [[0, "0%"], [5, "5%"], [10, "10%"], [20, "20%"]], cfg.fallback_threshold_pct, "Threshold")))
    .child(settingRow(t, "Max parallel workers", "Maximum concurrent sub-agents Friday can spawn across projects.",
      choiceGroup("set-mw", "max_workers", [[2, "2"], [4, "4"], [6, "6"], [8, "8"]], cfg.max_workers, "Max workers")));

  // 2. Claude Code & Antigravity Models
  const modelsCard = v_flex().flex_none().p(12).gap(2).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(sectionTitle(t, "Claude & Antigravity Models"))
    .child(settingRow(t, "Claude Code model", "Model passed to Claude orchestrator and Claude workers (Default uses Claude Code's own setting).",
      choiceGroup("set-cm", "claude_model", CLAUDE_MODELS, cfg.claude_model, "Claude model")))
    .child(settingRow(t, "Antigravity (Gemini) model", "Gemini model pinned when spawning agy workers or falling back from Claude.",
      choiceGroup("set-gm", "gemini_model", GEMINI_MODELS, cfg.gemini_model, "Gemini model")))
    .child(settingRow(t, "Default PR review engine", "Agent used by `friday review` and Inbox Review PR buttons.",
      choiceGroup("set-rv", "default_review_agent", [["auto", "Auto"], ["claude", "Claude"], ["agy", "Gemini"]], cfg.default_review_agent, "Review engine")))
    .child(settingRow(t, "Cross-review by default", "Automatically spawn a second opinion from the other agent on every PR review.",
      boolGroup("set-cr", "cross_review_default", cfg.cross_review_default, "Enabled", "Off", "Cross-review")));

  // 3. Jira & Slack Integrations
  const integ = host.data?.integrations ?? {};
  const projects = host.data?.projects ?? [];
  const jiraProjs = integ.jira_projects ?? [];

  const fieldBox = (inputState) => h_flex().flex_1().min_w(0).h(28).px(8).items_center().rounded(6)
    .border_1().border_color(t.border).bg(t.background)
    .child(Input.new(inputState).flex_1().min_w(0).h_full().text_size(12).text_color(t.foreground));

  const jiraCard = v_flex().flex_none().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(sectionTitle(t, "Jira Integration",
      div().font_family(mono()).text_size(11).text_color(integ.jira_configured ? t.done : t.muted)
        .child(integ.jira_configured ? (integ.jira_user ? `Connected: ${integ.jira_user}` : "Configured") : "Not configured")))
    .child(v_flex().gap(6)
      .child(fieldBox(host.jiraUrlInput))
      .child(fieldBox(host.jiraEmailInput))
      .child(fieldBox(host.jiraTokenInput))
      .child(h_flex().flex_wrap().gap(6).items_center()
        .child(btn(t, "jira-save", "Save Jira", (cx) => host.saveJira(cx), { primary: true, h: 26, px: 10, disabled: Boolean(host.busy) }))
        .child(btn(t, "jira-test", "Test & Load Projects", (cx) => host.runCrew(cx, "jira-test", ["jira", "test"], "Jira connection failed", (out) => out || "Connected to Jira"), { h: 26, px: 10, disabled: Boolean(host.busy) }))))
    .child(settingRow(t, "Sync card moves back to Jira", "Automatically transition linked Jira issues when you move or drag cards across columns.",
      h_flex().gap(5)
        .child(chip(t, "jp-on", "Enabled", Boolean(integ.jira_push_status), (cx) => host.runCrew(cx, "jp-on", ["jira", "config", "--push-status", "true"], "Update failed", "Jira status sync enabled")))
        .child(chip(t, "jp-off", "Disabled", !integ.jira_push_status, (cx) => host.runCrew(cx, "jp-off", ["jira", "config", "--push-status", "false"], "Update failed", "Jira status sync disabled")))))
    .when(projects.length > 0, (el) => el.child(
      v_flex().pt(4).gap(6).border_t(1).border_color(t.border)
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Project -> Jira Board Mapping"))
        .children(projects.map((p) => v_flex().p(8).gap(6).rounded(6).bg(t.background).border_1().border_color(t.border)
          .child(h_flex().items_center().justify_between().gap(8)
            .child(div().text_size(12).font_medium().text_color(t.foreground).child(p.name))
            .child(h_flex().gap(6).items_center()
              .child(div().font_family(mono()).text_size(11).text_color(p.jira_project ? t.accent : t.muted)
                .child(p.jira_project ? `Jira: ${p.jira_project}` : "Not linked"))
              .when(Boolean(p.jira_project), (e) => e.child(
                btn(t, `jm-imp-${p.id}`, "Import", (cx) => host.runCrew(cx, `jimp-${p.id}`, ["jira", "import", p.name], "Jira import failed", (out) => out || "Imported Jira issues"), { h: 21, px: 7, size: 11 })
              ))))
          .when(jiraProjs.length > 0, (e) => e.child(
            h_flex().flex_wrap().gap(4)
              .children(jiraProjs.slice(0, 12).map((jp) => chip(t, `jm-${p.id}-${jp.key}`, `${jp.key}`, p.jira_project === jp.key,
                (cx) => host.runCrew(cx, `jlink-${p.id}`, ["jira", "link", p.name, jp.key], "Link failed", `Linked ${p.name} to Jira ${jp.key}`))))
              .when(Boolean(p.jira_project), (x) => x.child(
                btn(t, `jm-clr-${p.id}`, "Unlink", (cx) => host.runCrew(cx, `junlink-${p.id}`, ["jira", "link", p.name, "-"], "Unlink failed", `Unlinked Jira from ${p.name}`), { h: 24, px: 7, size: 11, quiet: true, color: t.muted })
              ))
          ))
          .when(!jiraProjs.length, (e) => e.child(
            div().text_size(11).text_color(t.muted).child("Click Test & Load Projects above (or link a key from the Board tab).")
          ))))
    ));

  const slackCard = v_flex().flex_none().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(sectionTitle(t, "Slack Integration",
      div().font_family(mono()).text_size(11).text_color(integ.slack_configured ? t.done : t.muted)
        .child(integ.slack_configured ? (integ.slack_team ? `Connected: ${integ.slack_team}` : "Configured") : "Not configured")))
    .child(v_flex().gap(6)
      .child(fieldBox(host.slackWebhookInput))
      .child(h_flex().gap(6)
        .child(fieldBox(host.slackTokenInput))
        .child(fieldBox(host.slackChannelInput)))
      .child(h_flex().flex_wrap().gap(6).items_center()
        .child(btn(t, "slack-save", "Save Slack", (cx) => host.saveSlack(cx), { primary: true, h: 26, px: 10, disabled: Boolean(host.busy) }))
        .child(btn(t, "slack-test", "Send test message", (cx) => host.runCrew(cx, "slack-test", ["slack", "test"], "Slack test failed", (out) => out || "Test message sent to Slack"), { h: 26, px: 10, disabled: Boolean(host.busy) }))))
    .child(settingRow(t, "Auto-post card progress to Slack", "Notify Slack whenever cards move into Doing, Review, or Done.",
      h_flex().gap(5)
        .child(chip(t, "sa-on", "Enabled", Boolean(integ.slack_auto_notify), (cx) => host.runCrew(cx, "sa-on", ["slack", "config", "--auto-notify", "true"], "Update failed", "Slack auto-notify enabled")))
        .child(chip(t, "sa-off", "Disabled", !integ.slack_auto_notify, (cx) => host.runCrew(cx, "sa-off", ["slack", "config", "--auto-notify", "false"], "Update failed", "Slack auto-notify disabled")))));

  // 4. Automation & Status Line
  const autoCard = v_flex().flex_none().p(12).gap(2).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(sectionTitle(t, "GitHub Sync & Status Line"))
    .child(settingRow(t, "Background GitHub sync interval", "How often launchd runs `crew sync` for PRs, review requests, CI, and contribution calendar.",
      choiceGroup("set-sync", "sync_interval_min", [[5, "5 min"], [10, "10 min"], [15, "15 min"], [30, "30 min"]], cfg.sync_interval_min, "Sync interval")))
    .child(settingRow(t, "Claude Code bottom status line", "Shows Friday identity, git branch, model, tokens, context %, session $, and daily/weekly/monthly spend.",
      boolGroup("set-sl", "statusline_enabled", cfg.statusline_enabled, "Enabled", "Disabled", "Status line")));

  // 4. Herdr Theme Switcher
  const allThemes = (themes?.() ?? []).filter((th) => !th.light);
  const lightThemes = (themes?.() ?? []).filter((th) => th.light);
  const currentTheme = settings().theme ?? "";
  const themeCard = v_flex().flex_none().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(sectionTitle(t, "Herdr Theme",
      div().font_family(mono()).text_size(11).text_color(t.muted).child(currentTheme || "active")))
    .child(v_flex().gap(6)
      .child(div().text_size(11.5).text_color(t.muted).child("Dark themes"))
      .child(h_flex().flex_wrap().gap(5)
        .children(allThemes.map((th) => chip(t, `th-${th.name}`, th.name, currentTheme === th.name, (cx) => {
          run("app.theme", { name: th.name });
          host.say("ok", `Switched Herdr theme to ${th.name}`, cx);
        }))))
      .when(lightThemes.length > 0, (el) => el.child(
        v_flex().pt(4).gap(5)
          .child(div().text_size(11.5).text_color(t.muted).child("Light themes"))
          .child(h_flex().flex_wrap().gap(5)
            .children(lightThemes.map((th) => chip(t, `th-${th.name}`, th.name, currentTheme === th.name, (cx) => {
              run("app.theme", { name: th.name });
              host.say("ok", `Switched Herdr theme to ${th.name}`, cx);
            }))))
      )));

  // 5. Files & Reset
  const h = home();
  const filesCard = v_flex().flex_none().p(12).gap(8).rounded(8).border_1().border_color(t.border).bg(t.chrome)
    .child(sectionTitle(t, "Workflow Files & Reset"))
    .child(h_flex().flex_wrap().gap(6)
      .child(btn(t, "open-crew-md", "Edit CREW.md", (cx) => openText(cx, `${h}/.config/crew/CREW.md`), { h: 26, px: 9, size: 11.5 }))
      .child(btn(t, "open-global-claude", "Edit ~/.claude/CLAUDE.md", (cx) => openText(cx, `${h}/.claude/CLAUDE.md`), { h: 26, px: 9, size: 11.5 }))
      .child(btn(t, "open-prices", "Edit prices.json", (cx) => openText(cx, `${h}/.config/crew/prices.json`), { h: 26, px: 9, size: 11.5 }))
      .child(btn(t, "open-theme-json", "Edit friday-dark.json", (cx) => openText(cx, `${h}/.config/herdr-app/themes/friday-dark.json`), { h: 26, px: 9, size: 11.5 })))
    .child(h_flex().pt(4).items_center().justify_between().border_t(1).border_color(t.border)
      .child(div().text_size(11.5).text_color(t.muted).child("Restore all Crew HQ settings to default values."))
      .child(host.confirmResetSettings
        ? h_flex().gap(5)
          .child(btn(t, "set-reset-y", "Confirm reset", (cx) => {
            host.confirmResetSettings = false;
            host.runCrew(cx, "cfg-reset", ["config", "reset"], "Reset failed", "Restored default settings");
          }, { danger: true, h: 24, px: 8, size: 11.5 }))
          .child(btn(t, "set-reset-n", "Cancel", (cx) => { host.confirmResetSettings = false; cx.notify(); }, { h: 24, px: 8, size: 11.5 }))
        : btn(t, "set-reset-ask", "Reset defaults", (cx) => { host.confirmResetSettings = true; cx.notify(); }, { h: 24, px: 9, size: 11.5 })));

  return v_flex().id("settings-scroll").flex_1().min_h(0).p(14).gap(12).overflow_y_scrollbar()
    .child(agentsCard).child(modelsCard).child(jiraCard).child(slackCard).child(autoCard).child(themeCard).child(filesCard);
}
