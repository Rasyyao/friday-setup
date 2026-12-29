// Pure list filtering, pagination, and display helpers for Crew HQ.
// Kept free of GPUI/Herdr imports so unit tests can run directly with `node --test`.

export const PAGE_SIZE = 10;

export function paginate(items, page = 1, pageSize = PAGE_SIZE) {
  const list = Array.isArray(items) ? items : [];
  const size = Math.max(1, Math.floor(Number(pageSize) || PAGE_SIZE));
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const requested = Math.floor(Number(page) || 1);
  const safePage = Math.min(Math.max(1, requested), totalPages);
  const offset = (safePage - 1) * size;
  const slice = list.slice(offset, offset + size);
  const start = total === 0 ? 0 : offset + 1;
  const end = total === 0 ? 0 : offset + slice.length;
  return {
    items: slice,
    page: safePage,
    totalPages,
    total,
    start,
    end,
    show: total > size,
    hasPrev: safePage > 1,
    hasNext: safePage < totalPages,
    rangeLabel: total === 0 ? "0 of 0" : `${start}-${end} of ${total}`,
  };
}

export function filterInbox(items, filter = "open") {
  const list = Array.isArray(items) ? items : [];
  return list.filter((item) => {
    if (filter === "open") return item.state === "open";
    if (filter === "idea") return item.kind === "idea" && item.state === "open";
    if (filter === "pr") return (item.kind === "pr" || item.kind === "review-request") && item.state === "open";
    if (filter === "ci") return item.kind === "ci-failed" && item.state === "open";
    return true;
  });
}

export function skillOrigin(item) {
  const type = String(item?.type ?? "").toLowerCase();
  const source = String(item?.source ?? "").toLowerCase();
  if (type === "tracked" || type.startsWith("tracked")) return "tracked";
  if (type.includes("github") || source.includes("github.com")) return "github";
  if (source) return "remote";
  return "local";
}

export function skillOriginLabel(origin) {
  if (origin === "github") return "GitHub";
  if (origin === "local") return "Local";
  if (origin === "tracked") return "Tracked";
  if (origin === "remote") return "Remote";
  return "All";
}

export function skillSourceRepo(item) {
  const src = String(item?.source ?? "").trim();
  if (!src) return "";
  const gh = /github\.com\/([^/\s]+\/[^/\s]+)/i.exec(src);
  if (gh) return gh[1];
  return src;
}

export function skillFacets(items) {
  const list = Array.isArray(items) ? items : [];
  let skills = 0;
  let agents = 0;
  let enabled = 0;
  let disabled = 0;
  const originCounts = new Map();
  for (const item of list) {
    if ((item?.kind || "skill") === "agent") agents += 1;
    else skills += 1;
    if (item?.disabled) disabled += 1;
    else enabled += 1;
    const orig = skillOrigin(item);
    originCounts.set(orig, (originCounts.get(orig) ?? 0) + 1);
  }
  const origins = ["local", "github", "tracked", "remote"]
    .filter((k) => (originCounts.get(k) ?? 0) > 0)
    .map((k) => ({ id: k, label: skillOriginLabel(k), count: originCounts.get(k) }));
  return {
    total: list.length,
    skills,
    agents,
    enabled,
    disabled,
    origins,
    hasKinds: skills > 0 && agents > 0,
    hasOrigins: origins.length > 1,
    hasStatus: disabled > 0,
  };
}

export function filterSkills(items, { query = "", kind = "all", origin = "all", status = "all" } = {}) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? "").trim().toLowerCase();
  return list.filter((item) => {
    const k = item?.kind || "skill";
    if (kind === "skill" && k !== "skill") return false;
    if (kind === "agent" && k !== "agent") return false;
    const orig = skillOrigin(item);
    if (origin !== "all" && orig !== origin) return false;
    const isDisabled = Boolean(item?.disabled);
    if (status === "enabled" && isDisabled) return false;
    if (status === "disabled" && !isDisabled) return false;
    if (!q) return true;
    const hay = [
      item?.name || "",
      item?.source || "",
      item?.relPath || "",
      item?.type || "",
      k,
      orig,
      isDisabled ? "disabled" : "enabled",
    ].join(" ").toLowerCase();
    return hay.includes(q);
  });
}

export function formatGitBranch(project) {
  const branch = String(project?.git_branch ?? "").trim();
  if (!branch) return "";
  return project?.git_detached ? `detached @${branch}` : branch;
}

export function compactFolder(folder, homeDir) {
  const raw = String(folder ?? "").trim();
  if (!raw) return "";
  if (homeDir && raw.startsWith(homeDir)) {
    return "~" + raw.slice(homeDir.length);
  }
  return raw;
}
