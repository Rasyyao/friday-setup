// Antigravity's limits, read from `agy usage --json`, as a row of the Usage page. Its
// "Gemini Models" group is the account's Gemini quota. No Herdr imports, so node can test it.
export const AGY_EVERY_MS = 60000; // the command asks Google and takes a few seconds

const DURATION = { "5h": ["5h", 0], weekly: ["7d", 1] };
const SHORT = { "Gemini Models": "Gemini", "Claude and GPT models": "Claude/GPT" };

export function until(iso, now) {
  const at = Date.parse(iso ?? "");
  if (!Number.isFinite(at) || at <= now) return "";
  const m = Math.ceil((at - now) / 60000), h = Math.floor(m / 60);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}

// The command's output → its quota groups. Throws when there are none.
export function parseAgy(text) {
  const groups = JSON.parse(text)?.command?.data?.groups;
  if (!Array.isArray(groups) || !groups.length) throw new Error("agy usage returned no limits");
  return groups;
}

// state: { groups, at, error }. used: the report shows consumption instead of what is left.
export function agyProvider(state, now, used = false) {
  const windows = (state.groups ?? []).flatMap((g) => (g.buckets ?? [])
    .filter((b) => Number.isFinite(b.remaining_fraction))
    .map((b) => {
      const left = Math.max(0, Math.min(1, b.remaining_fraction)), shown = used ? 1 - left : left;
      const [durationTag, order] = DURATION[b.window] ?? [b.window ?? "", 2];
      return { order, tag: `${SHORT[g.name] ?? g.name} ${durationTag}`, durationTag, scope: { id: g.name, label: g.name },
        band: left >= 0.5 ? "high" : left >= 0.2 ? "mid" : "low", barFill: shown, displayPercent: Math.round(shown * 100), resetIn: until(b.reset_time, now) };
    }).sort((a, b) => a.order - b.order));
  return { providerId: "agy", family: "agy", label: "Antigravity", inUse: true, status: windows.length ? "ok" : "unavailable",
    source: "agy usage", fetchedAtMs: state.at, windows, note: state.error ? `agy usage failed: ${state.error}` : undefined };
}

// The report with Antigravity's row in place of usagebar's own, which needs a status line in agy.
export function withAgy(report, state, now) {
  if (!report || !(state?.groups || state?.error)) return report;
  const providers = [...(report.providers ?? []), agyProvider(state, now, report.limitPercent === "used")];
  const row = { family: "agy", label: "Antigravity", members: [{ index: providers.length - 1, alsoIn: [] }] };
  return { ...report, providers, displayGroups: [...(report.displayGroups ?? []).filter((g) => g.family !== "agy"), row] };
}
