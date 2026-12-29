// Reads agent prompts for the approvals popup and sends an answer only to the prompt that was shown.
// No Herdr or UI imports, so test/approvals.test.mjs can run it in Node.

const HISTORY_LINES = 300;
const FALLBACK_LINES = 120;

const RULE = /^[─━═]{20,}/;
const OPTION = /^(\s*)(?:([❯›>])\s+)?(?:(\d+)\.\s+)?(\S.*)$/;
const HINT = /\b(esc|enter|tab|ctrl\+\w)\b|[↑↓]/i;
const HIDDEN = /(\d+) (?:more )?lines hidden|\+(\d+) (?:more )?lines|ctrl\+\w to expand/i;

const indent = (line) => line.length - line.trimStart().length;

/**
 * The menu at the very bottom of the screen, or null when it cannot be read with certainty.
 * It must end in a key hint that mentions Esc, have two or more options, and one highlighted option.
 */
export function readMenu(lines) {
  let i = lines.length - 1;
  while (i >= 0 && !lines[i].trim()) i -= 1;
  const footer = [];
  while (i >= 0 && lines[i].trim() && HINT.test(lines[i]) && !/^\s*[❯›>]?\s*\d+\.\s/.test(lines[i])) footer.unshift(lines[i--].trim());
  const esc = footer.join(" ").match(/\besc to ([a-z]+(?: [a-z]+)*)/i);
  if (!esc) return null;
  while (i >= 0 && !lines[i].trim()) i -= 1;
  const end = i;
  while (i >= 0 && lines[i].trim() && !RULE.test(lines[i])) i -= 1;
  const block = lines.slice(i + 1, end + 1).map((line) => {
    const [, space, mark, number, label] = line.match(OPTION);
    return { line, mark, number: number ? Number(number) : null, label: label.trim(), col: line.length - label.length, space: space.length };
  });

  const marked = block.filter((row) => row.mark);
  if (marked.length !== 1) return null;
  const cursor = marked[0];
  const options = [];
  if (cursor.number !== null) {
    const first = block.findIndex((row) => row.number === 1);
    if (first < 0) return null;
    for (const row of block.slice(first)) {
      if (row.number === options.length + 1 && row.col === cursor.col) options.push({ label: row.label, highlighted: row === cursor });
      else if (row.number === null && indent(row.line) >= cursor.col) options[options.length - 1].label += ` ${row.label}`;
      else return null;
    }
  } else {
    let first = block.indexOf(cursor);
    while (first > 0 && indent(block[first - 1].line) >= cursor.col) first -= 1;
    for (const row of block.slice(first)) {
      if (row === cursor || indent(row.line) === cursor.col) options.push({ label: row.line.slice(cursor.col).trim(), highlighted: row === cursor });
      else if (indent(row.line) > cursor.col && options.length) options[options.length - 1].label += ` ${row.line.trim()}`;
      else return null;
    }
  }
  const highlighted = options.find((o) => o.highlighted);
  if (options.length < 2 || !highlighted) return null;
  return { options, highlighted: highlighted.label, esc: esc[1].toLowerCase() };
}

/** What to show of a terminal, and whether the terminal or this popup leaves part of the prompt out. */
export function describeScreen(text, complete = true) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n").map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const menu = readMenu(lines);
  let start = -1;
  if (menu) for (let i = lines.length - 1; i >= 0 && start < 0; i -= 1) if (RULE.test(lines[i])) start = i;
  const from = start >= 0 ? Math.max(0, start - 1) : Math.max(0, lines.length - FALLBACK_LINES);
  const prompt = (start >= 0 ? lines.slice(start) : lines).join("\n");
  const collapsed = menu ? prompt.match(HIDDEN) : null;
  let hidden = "";
  const count = collapsed?.[1] ?? collapsed?.[2];
  if (collapsed) hidden = count ? `The agent hides ${count} lines of this prompt.` : "The agent shows this prompt shortened.";
  else if (start < 0 && (!complete || from > 0)) hidden = "The start may be cut off.";
  return {
    menu, prompt, hidden,
    text: lines.slice(from).map((l) => l.replace(/[─━═╌]{60,}/g, (rule) => rule.slice(0, 60))).join("\n"),
  };
}

/** Reads the screen first and the status last, so the status is never older than the screen. */
export async function readAgent(hc, address) {
  const screen = JSON.parse(await hc(["read", "--json", "--lines", String(HISTORY_LINES), address]));
  const info = JSON.parse(await hc(["get", "--json", address]));
  return {
    address,
    state: info.state === "live" ? (info.status?.state ?? "unknown") : "finished",
    since: info.status_ms ?? null,
    msg: info.status?.msg ?? "",
    ...describeScreen(screen.text, screen.complete !== false),
  };
}

export function samePrompt(a, b) {
  return Boolean(a && b) && ["address", "state", "since", "msg", "prompt"].every((k) => a[k] === b[k]);
}

/**
 * Runs `args` against the agent in `shown` only when it still shows that prompt in the wanted state.
 * Answers { sent, reason }.
 */
export async function sendIfUnchanged(hc, shown, wanted, args) {
  const now = await readAgent(hc, shown.address);
  if (now.state !== wanted) return { sent: false, reason: wanted === "blocked" ? "it no longer waits for approval" : "its status changed" };
  if (!samePrompt(shown, now)) return { sent: false, reason: "its screen changed" };
  await hc(args);
  return { sent: true, reason: "" };
}

/** A short word for an agent that stopped with an error. */
export function errorLabel(text) {
  return /\b(limit|quota|credits?)\b/i.test(text ?? "") ? "USAGE LIMIT" : "ERROR";
}

export function shorten(text, max) {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
