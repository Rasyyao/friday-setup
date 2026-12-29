// Runs the real approvals popup in Node with drawing stubbed: buttons can be found by id and clicked.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve as absolute } from "node:path";

export const world = { terminals: [], agents: [], exec: null, runs: [], timers: [], pending: new Set() };
globalThis.__approvalsWorld = world;

const STUB = `
const w = globalThis.__approvalsWorld;
const el = () => {
  const node = { id: null, kids: [], click: null, texts: [] };
  const p = new Proxy(node, { get(t, k) {
    if (k === "node") return t;
    if (k === "id") return (v) => { t.id = v; return p; };
    if (k === "child") return (c) => { t.kids.push(c); return p; };
    if (k === "children") return (c) => { t.kids.push(...c); return p; };
    if (k === "when") return (c, f) => (c ? f(p) : p);
    if (k === "on_click") return (f) => { t.click = f; return p; };
    if (typeof k === "symbol" || k === "then") return undefined;
    return () => p;
  } });
  return p;
};
export const div = el, v_flex = el, h_flex = el, image = el, svg = el;
export const Input = { new: el };
export const InputState = { new: () => ({ v: "", on() {}, value() { return this.v; }, set_value(v) { this.v = v; }, blur() {}, focus() {} }) };
export const agents = () => w.agents, terminals = () => w.terminals, panes = () => [], spaces = () => [];
export const window = () => ({ platform: w.platform ?? "macos", visible: true }), readTextFile = async (path) => w.files?.[path] ?? null;
export const checking = () => false, home = () => process.env.HOME, settings = () => ({}), theme = () => ({ solid: "#fff" });
export const notify = () => {}, openOverlay = () => {}, closeOverlay = () => {};
export const run = (...a) => { w.runs.push(a); w.onRun?.(...a); };
export const exec = (...a) => w.exec(...a);
`;
registerHooks({
  resolve: (name, ctx, next) => (["herdr", "gpui-kit", "gpui-base"].includes(name)
    ? { url: "data:text/javascript," + encodeURIComponent(STUB), shortCircuit: true } : next(name, ctx)),
});

const file = absolute(process.env.APPROVALS_POPUP ?? new URL("../approvals-popup.js", import.meta.url).pathname);
export const { default: ApprovalsPopup } = await import(pathToFileURL(file).href);

export const cx = {
  notify() {}, stop_propagation() {}, focus_handle: () => ({ focus() {} }),
  timer: { every: (_ms, f) => { world.timers.push(f); } },
  spawn: (f) => { const p = Promise.resolve(f(cx)).finally(() => world.pending.delete(p)); world.pending.add(p); },
};
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function settle() { while (world.pending.size) await Promise.all([...world.pending]); }
export async function tick() { for (const f of world.timers) f(cx); await settle(); }

const flat = (x) => (x?.node ? [x.node, ...x.node.kids.flatMap(flat)] : []);
export const words = (x) => (x?.node ? x.node.kids.map(words).join(" ") : typeof x === "string" ? x : "");
export function view(popup) {
  const root = popup.render(cx);
  const nodes = flat(root);
  const find = (id) => nodes.find((n) => n.id === id && n.click);
  return {
    text: words(root),
    label: (id) => { const n = nodes.find((x) => x.id === id); return n ? n.kids.map(words).join(" ") || n.kids.join(" ") : null; },
    has: (id) => Boolean(find(id)),
    click: (id) => { const n = find(id); if (!n) throw new Error(`no button ${id}`); n.click({}, cx); },
  };
}
export async function open() {
  world.timers.length = 0; world.runs.length = 0;
  const popup = new ApprovalsPopup(cx, { overlay: "o1" });
  await settle();
  return popup;
}
