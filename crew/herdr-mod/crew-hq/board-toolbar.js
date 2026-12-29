// Board tab toolbar: dedicated project switcher + aligned selected-project context and actions.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { home, settings } from "herdr";
import { compactFolder, formatGitBranch } from "./list-model.js";

const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";

function projectChip(t, project, active, maxW, onClick) {
  const tip = project.open_prs
    ? `${project.name} (${project.open_prs} open PR${project.open_prs === 1 ? "" : "s"})\n${project.folder}`
    : `${project.name}\n${project.folder}`;
  return h_flex().id(`proj-${project.id}`).h(24).max_w(maxW).px(8).gap(5).flex_none().items_center().rounded(6)
    .bg(active ? t.selected : t.chrome)
    .border_1().border_color(active ? t.accent : t.border)
    .text_size(11.5).text_color(active ? t.foreground : t.muted)
    .when(active, (el) => el.font_semibold())
    .tooltip(tip)
    .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_mouse_down("left", stop)
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
    .child(div().min_w(0).truncate().child(project.name))
    .when(Boolean(project.open_prs), (el) => el.child(
      div().flex_none().font_family(mono()).text_size(10).text_color(active ? t.accent : t.dim).child(`${project.open_prs}`)
    ));
}

export function renderBoardToolbar(view, t, { btn }) {
  const projects = view.data?.projects ?? [];
  const active = view.activeProject();
  const integ = view.data?.integrations ?? {};
  const narrow = view.panelW < 540;
  const wide = view.panelW >= 780;
  const chipMaxW = narrow ? 148 : wide ? 210 : 176;

  // Tier 1: Project selection in one dedicated strip, with "+ Project" anchored top-right.
  const projectStrip = h_flex().id("board-projects-row").flex_none().gap(6).items_start().justify_between()
    .child(h_flex().id("proj-chips-wrap").flex_1().min_w(0).flex_wrap().gap(5).items_center().max_h(60).overflow_y_scrollbar()
      .children(projects.map((p) => projectChip(t, p, p.id === active?.id, chipMaxW, (cx) => {
        if (view.projectId !== p.id) {
          view.projectId = p.id;
          view.inboxPage = 1;
          view.sessionsPage = 1;
          view.skillsPage = 1;
        }
        view.confirmDeleteCard = null;
        view.showJiraPicker = false;
        cx.notify();
      }))))
    .child(btn(t, "proj-add-toggle", view.showAddProject ? "Cancel" : "+ Project", (cx) => {
      view.showAddProject = !view.showAddProject;
      if (view.showAddProject) view.projectInput.focus(); else view.projectInput.blur();
      cx.notify();
    }, { h: 24, px: 8, size: 11.5, quiet: !view.showAddProject, color: view.showAddProject ? t.foreground : t.muted }));

  if (!active) return projectStrip;

  // Tier 2: Selected project context (name, optional git branch, repo/folder) + grouped aligned actions.
  const branchText = formatGitBranch(active);
  const detached = Boolean(active.git_detached);
  const folderShort = compactFolder(active.folder, home());
  const locationLine = active.repo
    ? (wide ? `${active.repo} · ${folderShort}` : active.repo)
    : folderShort;

  const contextBlock = v_flex().flex_1().min_w(0).gap(2)
    .child(h_flex().min_w(0).gap(6).items_center()
      .child(div().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(active.name))
      .when(Boolean(branchText), (el) => el.child(
        h_flex().id("board-git-branch").h(19).max_w(narrow ? 140 : 190).px(6).flex_none().items_center().rounded(4)
          .bg(t.background).border_1().border_color(detached ? t.blocked : t.border)
          .font_family(mono()).text_size(10.5).text_color(detached ? t.blocked : t.accent)
          .tooltip(detached ? `Detached HEAD (${active.git_branch})` : `Git branch: ${active.git_branch}`)
          .child(div().min_w(0).truncate().child(branchText))
      )))
    .when(Boolean(locationLine), (el) => el.child(
      div().min_w(0).truncate().font_family(mono()).text_size(10.5).text_color(t.muted)
        .tooltip(active.folder).child(locationLine)
    ));

  // Actions: one primary button (+ New card), one secondary (Board & Git), minor integrations quieter.
  // All share height 26px so rows align cleanly at 440, 620, and 1120px.
  const minorActions = h_flex().flex_wrap().gap(4).items_center()
    .child(btn(t, "board-jira-pick", active.jira_project ? `Jira: ${active.jira_project}` : "Link Jira", (cx) => {
      view.showJiraPicker = !view.showJiraPicker;
      if (view.showJiraPicker) view.jiraKeyInput.focus(); else view.jiraKeyInput.blur();
      cx.notify();
    }, { h: 26, px: 7, size: 11.5, quiet: true, color: active.jira_project ? t.accent : t.muted, tooltip: "Connect a Jira project to this board" }))
    .when(Boolean(active.jira_project), (el) => el.child(
      btn(t, "board-jira-import", "Import Jira", (cx) => view.runCrew(cx, `jimp-${active.id}`, ["jira", "import", active.name],
        "Jira import failed", (out) => out || `Imported Jira ${active.jira_project}`),
      { h: 26, px: 7, size: 11.5, quiet: true, color: t.muted, disabled: Boolean(view.busy) })
    ))
    .when(Boolean(integ.slack_configured), (el) => el.child(
      btn(t, "board-slack-post", "Post to Slack", (cx) => view.runCrew(cx, `slk-${active.id}`, ["slack", "post", active.name],
        "Slack post failed", (out) => out || "Posted progress to Slack"),
      { h: 26, px: 7, size: 11.5, quiet: true, color: t.muted, disabled: Boolean(view.busy) })
    ));

  const mainActions = h_flex().gap(5).items_center().flex_none()
    .child(btn(t, "board-popout-btn", "Board & Git", () => view.openBoardPopup(), {
      h: 26, px: 8, size: 11.5,
      tooltip: "Open draggable Kanban board with Git status, commit, and branch merge",
    }))
    .child(btn(t, "card-add-toggle", view.showAddCard ? "Cancel" : "+ New card", (cx) => {
      view.showAddCard = !view.showAddCard;
      if (view.showAddCard) view.cardInput.focus(); else view.cardInput.blur();
      cx.notify();
    }, { primary: !view.showAddCard, h: 26, px: 10, size: 11.5 }));

  const actionGroup = wide
    ? h_flex().flex_none().gap(6).items_center().child(minorActions).child(mainActions)
    : h_flex().flex_wrap().gap(6).items_center().justify_between().pt(6).border_t(1).border_color(t.border)
      .child(mainActions)
      .child(minorActions);

  const selectedBar = wide
    ? h_flex().id("board-active-bar").flex_none().px(10).py(8).gap(10).items_center().justify_between()
      .rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(contextBlock)
      .child(actionGroup)
    : v_flex().id("board-active-bar").flex_none().px(10).py(8).gap(6)
      .rounded(8).border_1().border_color(t.border).bg(t.chrome)
      .child(contextBlock)
      .child(actionGroup);

  return v_flex().id("board-toolbar").flex_none().gap(8)
    .child(projectStrip)
    .child(selectedBar);
}
