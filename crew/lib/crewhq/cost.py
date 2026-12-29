"""Token and money accounting from Claude Code transcripts, the Claude status line and crew cost."""
import calendar, datetime, json, os, sys

from .util import (BASE, c, connect, die, duration, kv_get, kv_set, money, parse, parse_ts, tok, clip)

PRICES_FILE = os.path.join(BASE, "prices.json")
# USD per million tokens [input, output]. Cache writes cost input x cache_write_5m / x cache_write_1h, cache reads input x cache_read.
# Edit prices.json to correct these; keys are model ids without the date suffix, then "family-major", then "family".
DEFAULT_PRICES = {
    "note": "USD per 1M tokens [input, output]. API list prices; on Pro/Max this is the API-equivalent value, not a bill.",
    "cache_write_5m": 1.25, "cache_write_1h": 2.0, "cache_read": 0.1,
    "models": {
        "claude-opus-4": [15, 75], "claude-opus-4-0": [15, 75], "claude-opus-4-1": [15, 75],
        "claude-opus-4-5": [5, 25], "claude-sonnet-4": [3, 15], "claude-sonnet-4-5": [3, 15],
        "claude-3-7-sonnet": [3, 15], "claude-3-5-sonnet": [3, 15], "claude-haiku-4-5": [1, 5],
        "claude-3-5-haiku": [0.8, 4], "claude-3-haiku": [0.25, 1.25],
        "opus-4": [5, 25], "sonnet-4": [3, 15], "haiku-4": [1, 5],
        "fable-5": [8, 40], "opus-5": [4, 20], "sonnet-5": [2, 10], "haiku-5": [0.5, 2.5],
        "fable": [8, 40], "opus": [4, 20], "sonnet": [2, 10], "haiku": [0.5, 2.5],
    },
}
DEFAULT = [3, 15]


def load_prices():
    if not os.path.exists(PRICES_FILE):
        try:
            with open(PRICES_FILE, "w") as f:
                json.dump(DEFAULT_PRICES, f, indent=2)
        except OSError:
            return DEFAULT_PRICES
    try:
        with open(PRICES_FILE) as f:
            p = json.load(f)
        p.setdefault("models", {})
        return p
    except (OSError, ValueError):
        return DEFAULT_PRICES


_price_cache = {}


def price_for(model, prices):
    if model in _price_cache:
        return _price_cache[model]
    import re
    table = prices["models"]
    mid = re.sub(r"-\d{8}$", "", (model or "").lower()).split("[")[0]
    found = table.get(mid)
    if not found:
        m = re.search(r"(fable|opus|sonnet|haiku)-(\d+)", mid) or re.search(r"(\d)-\d?-?(fable|opus|sonnet|haiku)", mid)
        if m:
            fam, major = (m.group(1), m.group(2)) if not m.group(1).isdigit() else (m.group(2), m.group(1))
            found = table.get(f"{fam}-{major}") or table.get(fam)
        else:
            fam = next((f for f in ("fable", "opus", "sonnet", "haiku") if f in mid), None)
            found = table.get(fam) if fam else None
    _price_cache[model] = found or DEFAULT
    return _price_cache[model]


def cost_of(model, inp, out, w5, w1, cr, prices):
    pin, pout = price_for(model, prices)
    return (inp * pin + out * pout + w5 * pin * prices.get("cache_write_5m", 1.25)
            + w1 * pin * prices.get("cache_write_1h", 2.0) + cr * pin * prices.get("cache_read", 0.1)) / 1e6


# ---- scanning

def roots():
    dirs = []
    for d in (os.environ.get("CLAUDE_CONFIG_DIR") or "").split(","):
        if d.strip():
            dirs.append(os.path.join(os.path.expanduser(d.strip()), "projects"))
    dirs += [os.path.expanduser("~/.claude/projects"), os.path.expanduser("~/.config/claude/projects")]
    seen, out = set(), []
    for d in dirs:
        r = os.path.realpath(d)
        if r not in seen and os.path.isdir(r):
            seen.add(r)
            out.append(r)
    return out


def is_prompt(obj):
    if obj.get("isSidechain") or obj.get("isMeta") or obj.get("toolUseResult") is not None:
        return False
    content = (obj.get("message") or {}).get("content")
    if isinstance(content, str):
        return not content.lstrip().startswith(("<local-command", "<command-", "Caveat:"))
    if isinstance(content, list):
        kinds = {b.get("type") for b in content if isinstance(b, dict)}
        return "text" in kinds and "tool_result" not in kinds
    return False


def scan_file(con, path, prices):
    try:
        st = os.stat(path)
    except OSError:
        return 0
    row = con.execute("SELECT offset,size FROM scan WHERE path=?", (path,)).fetchone()
    off = row["offset"] if row and row["offset"] <= st.st_size and row["size"] <= st.st_size else 0
    if off >= st.st_size:
        return 0
    with open(path, "rb") as f:
        f.seek(off)
        data = f.read()
    end = data.rfind(b"\n")
    if end < 0:
        return 0
    rows, prompts = [], {}
    for line in data[: end + 1].splitlines():
        if b'"usage"' not in line and b'"user"' not in line:
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        kind = obj.get("type")
        if kind == "user" and obj.get("sessionId") and is_prompt(obj):
            d = parse_ts(obj.get("timestamp"))
            if d:
                prompts[obj["sessionId"]] = max(prompts.get(obj["sessionId"], ""), d.strftime("%Y-%m-%d %H:%M:%S"))
        elif kind == "assistant":
            msg = obj.get("message") or {}
            u = msg.get("usage")
            model = msg.get("model") or ""
            if not u or model == "<synthetic>":
                continue
            d = parse_ts(obj.get("timestamp"))
            if not d:
                continue
            inp, out, cr = u.get("input_tokens") or 0, u.get("output_tokens") or 0, u.get("cache_read_input_tokens") or 0
            cc = u.get("cache_creation") or {}
            w5, w1 = cc.get("ephemeral_5m_input_tokens"), cc.get("ephemeral_1h_input_tokens")
            if w5 is None and w1 is None:
                w5, w1 = u.get("cache_creation_input_tokens") or 0, 0
            w5, w1 = w5 or 0, w1 or 0
            key = f"{msg['id']}:{obj.get('requestId') or ''}" if msg.get("id") else obj.get("uuid") or f"{path}:{off}:{len(rows)}"
            rows.append((key, obj.get("sessionId") or "", obj.get("cwd") or "", model, d.strftime("%Y-%m-%d %H:%M:%S"),
                         d.strftime("%Y-%m-%d"), inp, out, w5 + w1, cr, cost_of(model, inp, out, w5, w1, cr, prices)))
    con.executemany("INSERT OR IGNORE INTO usage(key,session,project,model,ts,day,input,output,cache_write,cache_read,cost) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?)", rows)
    for sid, ts in prompts.items():
        con.execute("INSERT INTO prompts(session,ts) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET ts=max(ts, excluded.ts)", (sid, ts))
    con.execute("INSERT INTO scan(path,offset,size) VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET offset=excluded.offset, size=excluded.size",
                (path, off + end + 1, st.st_size))
    return len(rows)


def scan_all(con, prices=None):
    prices = prices or load_prices()
    n = 0
    for root in roots():
        for dirpath, _, files in os.walk(root):
            for name in files:
                if name.endswith(".jsonl"):
                    n += scan_file(con, os.path.join(dirpath, name), prices)
    con.commit()
    return n


def scan_session(con, transcript, prices):
    n = scan_file(con, transcript, prices)
    sub = os.path.join(transcript[:-6], "subagents") if transcript.endswith(".jsonl") else None
    if sub and os.path.isdir(sub):
        for name in os.listdir(sub):
            if name.endswith(".jsonl"):
                n += scan_file(con, os.path.join(sub, name), prices)
    return n


def maybe_scan_all(con, every=60):
    last = parse_ts(kv_get(con, "scan_all_at"))
    if last and (datetime.datetime.now().astimezone() - last).total_seconds() < every:
        return
    kv_set(con, "scan_all_at", datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    con.commit()
    scan_all(con)


# ---- periods

def periods(con):
    nowd = datetime.datetime.now()
    today = nowd.date()
    frac = (nowd - datetime.datetime.combine(today, datetime.time())).total_seconds() / 86400
    week0 = today - datetime.timedelta(days=today.weekday())
    month0 = today.replace(day=1)
    days_in_month = calendar.monthrange(today.year, today.month)[1]

    def total(since, until=None):
        q, a = "SELECT COALESCE(sum(cost),0) AS c, COALESCE(sum(input+output+cache_write+cache_read),0) AS t FROM usage WHERE day>=?", [since.isoformat()]
        if until:
            q += " AND day<?"
            a.append(until.isoformat())
        r = con.execute(q, a).fetchone()
        return r["c"], r["t"]

    p = {"today": total(today), "yesterday": total(today - datetime.timedelta(days=1), today),
         "week": total(week0), "month": total(month0), "last7": total(today - datetime.timedelta(days=6)),
         "last30": total(today - datetime.timedelta(days=29))}
    week_elapsed = today.weekday() + frac
    month_elapsed = (today.day - 1) + frac
    p["week_proj"] = p["week"][0] / week_elapsed * 7 if week_elapsed >= 0.5 else p["last7"][0]
    p["month_proj"] = p["month"][0] / month_elapsed * days_in_month if month_elapsed >= 1 else p["last30"][0] / 30 * days_in_month
    p["day_avg"] = p["last7"][0] / 7
    return p


def session_totals(con, sid, since=None):
    q = ("SELECT COALESCE(sum(input),0) i, COALESCE(sum(output),0) o, COALESCE(sum(cache_write),0) w, "
         "COALESCE(sum(cache_read),0) r, COALESCE(sum(cost),0) c, count(*) n, min(ts) t0, max(ts) t1 FROM usage WHERE session=?")
    args = [sid]
    if since:
        q += " AND ts>=?"
        args.append(since)
    return con.execute(q, args).fetchone()


# ---- status line

def _git_branch(cwd):
    if not cwd or not os.path.isdir(cwd):
        return ""
    import subprocess
    try:
        r = subprocess.run(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"],
                           capture_output=True, text=True, timeout=2, stdin=subprocess.DEVNULL)
        return r.stdout.strip() if r.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""


def _forward_usagebar(raw):
    """Forward Claude Code's statusLine JSON to usagebar so Herdr's Claude usage cache stays fresh."""
    if not raw or not raw.strip():
        return
    import subprocess
    from . import osdep
    probe, env = osdep.usagebar_cmd()
    if not os.path.isfile(probe[0]):
        probe = [os.path.join(osdep.bin_dir(), "usagebar")]
    if not os.path.isfile(probe[0]):
        return
    try:
        subprocess.run([*probe, "statusline"], input=raw, capture_output=True, text=True, timeout=3, env=env,
                       creationflags=osdep.NO_WINDOW)
    except (OSError, subprocess.TimeoutExpired):
        pass


def _sync_rate_limits(con, data):
    """Update crew.db's live Claude quota directly from Claude Code's statusLine payload when present."""
    rl = data.get("rate_limits")
    if not isinstance(rl, dict):
        return
    parts, lefts = [], []
    for key, tag in (("five_hour", "5h"), ("seven_day", "7d")):
        w = rl.get(key)
        if isinstance(w, dict) and w.get("used_percentage") is not None:
            left = max(0, min(100, round(100 - float(w["used_percentage"]))))
            lefts.append(left)
            parts.append(f"{tag} {left}% left")
    if parts:
        kv_set(con, "limits", "claude: " + ", ".join(parts))
        kv_set(con, "limits_at", datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
        kv_set(con, "claude_min_pct", str(min(lefts)))
        con.commit()


def statusline(raw):
    _forward_usagebar(raw)
    try:
        data = json.loads(raw or "{}")
    except ValueError:
        data = {}
    con = connect()
    _sync_rate_limits(con, data)
    prices = load_prices()
    sid, transcript = data.get("session_id") or "", data.get("transcript_path") or ""
    if transcript and os.path.isfile(transcript):
        scan_session(con, transcript, prices)
        con.commit()
    try:
        maybe_scan_all(con)
    except Exception:
        pass
    s = session_totals(con, sid) if sid else None
    pts = con.execute("SELECT ts FROM prompts WHERE session=?", (sid,)).fetchone() if sid else None
    last = session_totals(con, sid, pts["ts"]) if pts else None
    p = periods(con)
    cost = data.get("cost") or {}
    ws = data.get("workspace") or {}
    cwd = ws.get("current_dir") or data.get("cwd") or ""
    branch = _git_branch(cwd)
    is_crew_home = cwd and os.path.realpath(cwd) == os.path.realpath(BASE)
    who_name = "friday" if is_crew_home or not cwd else os.path.basename(cwd)
    model = (data.get("model") or {}).get("display_name") or (data.get("model") or {}).get("id") or "Claude"
    sess_cost = cost.get("total_cost_usd")
    if sess_cost is None and s:
        sess_cost = s["c"]
    ctx_win = data.get("context_window") or {}
    ctx_pct = ctx_win.get("used_percentage")
    ver = data.get("version") or ""

    # Colors matching Friday status line style: cyan identity, yellow branch, magenta model, emerald money
    cyan = lambda t: f"\x1b[36;1m{t}\x1b[0m"
    yellow = lambda t: f"\x1b[33m{t}\x1b[0m"
    magenta = lambda t: f"\x1b[35;1m{t}\x1b[0m"
    green = lambda t: f"\x1b[32;1m{t}\x1b[0m"
    white = lambda t: f"\x1b[37m{t}\x1b[0m"
    dim = lambda t: f"\x1b[2m{t}\x1b[0m"
    sep = dim(" | ")

    head = cyan(who_name) + (f" {yellow('(' + branch + ')')}" if branch else "")
    in_tok = (s["i"] + s["w"] + s["r"]) if (s and s["n"]) else (ctx_win.get("total_input_tokens") or 0)
    out_tok = s["o"] if (s and s["n"]) else (ctx_win.get("total_output_tokens") or 0)
    pct_str = f" ({round(ctx_pct)}%)" if ctx_pct is not None else ""
    tok_part = white(f"in: {tok(in_tok)} out: {tok(out_tok)}{pct_str}")

    dur_ms = cost.get("total_duration_ms")
    if not dur_ms and s and s["t0"] and s["t1"]:
        t0, t1 = parse_ts(s["t0"]), parse_ts(s["t1"])
        if t0 and t1:
            dur_ms = (t1 - t0).total_seconds() * 1000
    tail_bits = [duration(dur_ms)] if dur_ms else []
    if ver:
        tail_bits.append(f"v{ver.lstrip('v')}")

    one = [head, magenta(model), tok_part, green(money(sess_cost or 0))]
    if last and last["n"]:
        one.append(dim("prompt ") + yellow(money(last["c"])))
    if tail_bits:
        one.append(dim(" ".join(tail_bits)))

    two = [f"day {green(money(p['today'][0]))} {dim('avg ' + money(p['day_avg']) + '/d')}",
           f"wk {white(money(p['week'][0]))} {dim('-> ' + money(p['week_proj']))}",
           f"mo {white(money(p['month'][0]))} {dim('-> ' + money(p['month_proj']))}"]
    lim, lim_at = kv_get(con, "limits"), parse_ts(kv_get(con, "limits_at"))
    if lim and lim_at and (datetime.datetime.now().astimezone() - lim_at).total_seconds() < 1800:
        min_pct = kv_get(con, "claude_min_pct")
        if min_pct is not None and float(min_pct) <= 0:
            two.append("\x1b[31;1mclaude 0% -> friday/gemini\x1b[0m")
        else:
            two.append(dim(lim))
    two.append(dim("API-equiv"))
    print(sep.join(one))
    print(sep.join(two))


# ---- CLI

def bar(v, vmax, n=30):
    full = int(round(n * v / vmax)) if vmax else 0
    return "█" * full + "·" * (n - full)


def cli_cost(args, who):
    o, pos = parse(args, flags=("--full", "--no-scan"))
    sub = pos[0] if pos else "summary"
    con = connect()
    prices = load_prices()
    if sub == "scan":
        if o.get("full"):
            con.execute("DELETE FROM usage")
            con.execute("DELETE FROM scan")
            con.execute("DELETE FROM prompts")
            con.commit()
        n = scan_all(con, prices)
        kv_set(con, "scan_all_at", datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
        con.commit()
        total = con.execute("SELECT count(*), COALESCE(sum(cost),0) FROM usage").fetchone()
        return print(f"scanned {n} new messages; {total[0]} messages, {money(total[1])} API-equivalent in total. Roots: {', '.join(roots()) or 'none found'}")
    if sub == "prices":
        return print(f"{PRICES_FILE}\n" + json.dumps(prices, indent=2))
    if not o.get("no-scan"):
        scan_all(con, prices)
    if sub in ("summary", "today", "week", "month"):
        p = periods(con)
        print(c("Claude Code spend (API-equivalent, from ~/.claude transcripts)", "1"))
        rows = [("today", p["today"], None), ("yesterday", p["yesterday"], None),
                ("this week", p["week"], p["week_proj"]), ("this month", p["month"], p["month_proj"]),
                ("last 7 days", p["last7"], None), ("last 30 days", p["last30"], None)]
        for label, (cst, t), proj in rows:
            extra = c(f"  → est. {money(proj)}", "2") if proj is not None else ""
            print(f"  {label:<13} {money(cst):>9}  {tok(t):>8} tokens{extra}")
        print(f"  {'daily avg':<13} {money(p['day_avg']):>9}  (last 7 days)")
        month0 = datetime.date.today().replace(day=1).isoformat()
        print(c("\nThis month by model", "1"))
        for r in con.execute("SELECT model, sum(cost) c, sum(input) i, sum(output) o FROM usage WHERE day>=? GROUP BY model ORDER BY c DESC LIMIT 8", (month0,)):
            print(f"  {clip(r['model'], 30):<30} {money(r['c']):>9}  in {tok(r['i'])} out {tok(r['o'])}")
        print(c("\nThis month by project", "1"))
        for r in con.execute("SELECT project, sum(cost) c FROM usage WHERE day>=? GROUP BY project ORDER BY c DESC LIMIT 8", (month0,)):
            print(f"  {clip(os.path.basename(r['project']) or '?', 30):<30} {money(r['c']):>9}")
        sub = "sessions"
        pos = ["sessions", "8"]
    if sub == "sessions":
        n = int(pos[1]) if len(pos) > 1 and pos[1].isdigit() else 15
        print(c(f"\nLatest {n} sessions", "1"))
        q = ("SELECT session, min(ts) t0, max(ts) t1, max(project) project, sum(input) i, sum(output) o, "
             "sum(cache_write+cache_read) k, sum(cost) c, count(*) n FROM usage GROUP BY session ORDER BY t1 DESC LIMIT ?")
        for r in con.execute(q, (n,)):
            t0, t1 = parse_ts(r["t0"]), parse_ts(r["t1"])
            dur = duration((t1 - t0).total_seconds() * 1000) if t0 and t1 else "?"
            print(f"  {r['t1'][:16]}  {clip(os.path.basename(r['project'] or '') or '?', 20):<20} {dur:>7}  "
                  f"in {tok(r['i']):>7} out {tok(r['o']):>7} cache {tok(r['k']):>7}  {money(r['c']):>8}  {r['session'][:8]}")
        return
    if sub == "daily":
        n = int(pos[1]) if len(pos) > 1 and pos[1].isdigit() else 30
        since = (datetime.date.today() - datetime.timedelta(days=n - 1)).isoformat()
        rows = {r["day"]: r for r in con.execute("SELECT day, sum(cost) c, sum(input+output+cache_write+cache_read) t FROM usage WHERE day>=? GROUP BY day", (since,))}
        vmax = max([r["c"] for r in rows.values()] + [0.01])
        for i in range(n):
            d = (datetime.date.today() - datetime.timedelta(days=n - 1 - i))
            r = rows.get(d.isoformat())
            v = r["c"] if r else 0
            print(f"  {d:%a %d %b}  {c(bar(v, vmax), '32')} {money(v):>8}  {tok(r['t'] if r else 0):>7}")
        return
    die("usage: crew cost [today|week|month|daily [N]|sessions [N]|scan [--full]|prices]", 2)


def cli_statusline(args, who):
    statusline(sys.stdin.read())
