// What the Coordinator sidebar shows, from Herdr's live lists. No Herdr imports, so node can test it.
const RANK = { error: 5, blocked: 4, done: 3, working: 2, starting: 1, idle: 0 };
export const rank = (s) => RANK[s] ?? 0;

export function age(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000), h = Math.floor(m / 60);
  return m < 1 ? "<1m" : m < 60 ? `${m}m` : h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

const base = (path) => (path ?? "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";
// Windows paths (C:\a) ignore case and may use either slash.
const norm = (path) => (/^[a-z]:/i.test(path ?? "") ? path.replace(/\\/g, "/").toLowerCase() : path);
const inside = (folder, root) => {
  if (!folder || !root) return false;
  const f = norm(folder), r = norm(root);
  return f === r || f.startsWith(r.endsWith("/") ? r : `${r}/`);
};
const said = (t) => (t.report?.msg ?? "").replace(/\s+/g, " ").trim();

// One worker (a terminal `crew` started) as a row.
function workerRow(t, agent) {
  const status = agent?.status ?? t.status ?? "starting";
  const lastSaid = said(t);
  return {
    address: t.address, name: t.name || t.address, program: t.program, status, worker: true, pane: agent?.pane ?? null,
    position: t.labels?.["crew.position"] || "builder",
    card: t.labels?.["crew.card"] || null,
    agentKind: t.labels?.["crew.agent"] || "",
    detail: (status === "working" || status === "blocked" || status === "error" ? lastSaid : "") || t.labels?.["crew.task"] || lastSaid,
    said: lastSaid,
    task: t.labels?.["crew.task"] ?? "", since: agent?.since ?? t.status_ms ?? null,
  };
}

// { lead, counts, projects }. A project is a space, or a folder that only has workers.
export function coordinate({ spaces, panes, agents, terminals }) {
  const live = terminals.filter((t) => t.state === "live"), byAddress = new Map(agents.map((a) => [a.address, a]));
  const role = (t) => t.labels?.["crew.role"];
  const leadTerminal = live.find((t) => role(t) === "orchestrator") ?? null;
  const leadAgent = leadTerminal && byAddress.get(leadTerminal.address);
  const lead = leadTerminal && {
    address: leadTerminal.address, program: leadTerminal.program, status: leadAgent?.status ?? leadTerminal.status ?? null,
    agentKind: leadTerminal.labels?.["crew.agent"] || "claude",
    running: Boolean(leadAgent ?? leadTerminal.status), detail: said(leadTerminal), since: leadAgent?.since ?? null,
    space: leadAgent?.space ?? panes.find((p) => p.terminal === leadTerminal.address)?.space ?? null,
  };

  const workers = live.filter((t) => role(t) === "worker"), taken = new Set(workers.map((t) => t.address));
  if (lead) taken.add(lead.address);
  const spaceOf = new Map(panes.filter((p) => p.terminal).map((p) => [p.terminal, p.space]));
  const leadSpace = lead ? lead.space ?? spaceOf.get(lead.address) ?? null : null;

  const projects = spaces.filter((s) => s.id !== leadSpace).map((s) => {
    const tabs = new Set(s.tabs.map((t) => t.id)), first = panes.find((p) => tabs.has(p.tab) && p.terminal && p.cwd);
    return { id: s.id, space: s.id, name: s.name, branch: s.branch, machine: s.machine, active: s.active, folder: first?.cwd || s.folder, rows: [] };
  });
  for (const t of workers) {
    const root = t.labels["crew.project"];
    let home = projects.find((p) => !p.machine && inside(p.folder, root));
    if (!home) projects.push(home = { id: `folder:${root}`, space: null, name: base(root), branch: null, machine: null, active: false, folder: root, rows: [] });
    home.rows.push(workerRow(t, byAddress.get(t.address)));
  }
  const helpers = (parent, depth) => live.filter((t) => t.parent === parent && !taken.has(t.address) && !byAddress.has(t.address) && t.program?.agent)
    .flatMap((t) => [{ address: t.address, name: t.name || t.program.name, program: t.program, status: t.status ?? "idle", worker: false, pane: null, detail: said(t), task: "", since: t.status_ms ?? null, depth }, ...(depth < 4 ? helpers(t.address, depth + 1) : [])]);
  for (const a of agents) {
    if (taken.has(a.address)) continue;
    const home = projects.find((p) => p.space === a.space);
    if (!home) continue;
    const t = live.find((x) => x.address === a.address) ?? {};
    home.rows.push({ address: a.address, name: a.title || a.program?.name || a.address, program: a.program, status: a.status, worker: false, pane: a.pane,
      detail: said(t), task: "", since: a.since, focused: a.focused }, ...helpers(a.address, 1));
  }
  const counts = {};
  for (const t of workers) { const s = byAddress.get(t.address)?.status ?? t.status ?? "starting"; counts[s] = (counts[s] ?? 0) + 1; }
  return { lead, counts, workers: workers.length, projects };
}

export const summary = (counts, total) => !total ? "No workers"
  : [["blocked", "needs you"], ["error", "failed"], ["working", "working"], ["starting", "starting"], ["done", "done"], ["idle", "idle"]]
    .filter(([k]) => counts[k]).map(([k, word]) => `${counts[k]} ${word}`).join(" · ");

// A free worker name such as claude-2.
export function freeName(agent, names) {
  for (let i = 1; ; i++) if (!names.has(`${agent}-${i}`)) return `${agent}-${i}`;
}
