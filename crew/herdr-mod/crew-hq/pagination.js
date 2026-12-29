// Shared pagination bar for Crew HQ lists (Library, Inbox, Latest sessions).
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { settings } from "herdr";

const stop = (_e, cx) => cx.stop_propagation();
const mono = () => settings().font_family ?? "Menlo";

function pageBtn(t, id, label, disabled, onClick) {
  const el = h_flex().id(id).h(24).px(9).flex_none().items_center().justify_center().rounded(6)
    .border_1().border_color(t.border).bg(t.chrome)
    .text_size(11.5).font_medium().text_color(disabled ? t.dim : t.foreground);
  if (disabled) {
    return el.opacity(0.6).on_mouse_down("left", stop).child(label);
  }
  return el.cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .active((s) => s.bg(t.selected))
    .on_mouse_down("left", stop)
    .on_click((e, cx) => {
      cx.stop_propagation();
      onClick(cx, e);
    })
    .child(label);
}

/**
 * Renders Previous / Next pagination with range label (e.g. "11-14 of 14").
 * Returns null when a single page is enough so short lists stay uncluttered.
 * Buttons stop mouse/click propagation and never wire typing shortcuts.
 */
export function renderPagination(t, idPrefix, pager, onPage) {
  if (!pager || !pager.show) return null;
  return h_flex().id(`${idPrefix}-bar`).flex_none().pt(6).gap(8).items_center().justify_between()
    .border_t(1).border_color(t.border)
    .child(div().id(`${idPrefix}-range`).font_family(mono()).text_size(11).text_color(t.muted).child(pager.rangeLabel))
    .child(h_flex().gap(5).items_center().flex_none()
      .child(pageBtn(t, `${idPrefix}-prev`, "Previous", !pager.hasPrev, (cx) => onPage(pager.page - 1, cx)))
      .child(pageBtn(t, `${idPrefix}-next`, "Next", !pager.hasNext, (cx) => onPage(pager.page + 1, cx))));
}
