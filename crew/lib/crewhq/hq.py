"""crew hq: one terminal screen with spend, inbox, the board, workers and the GitHub contribution heatmap."""
import datetime, json, os, subprocess, sys, time

from . import osdep
from .board import board_lines, inbox_lines, inbox_rows
from .cost import periods, maybe_scan_all
from .util import BASE, ago, c, clip, connect, kv_get, money, parse, run, width, COLOR

LEVELS = {"NONE": (22, 27, 34), "FIRST_QUARTILE": (14, 68, 41), "SECOND_QUARTILE": (0, 109, 50),
          "THIRD_QUARTILE": (38, 166, 65), "FOURTH_QUARTILE": (57, 211, 83)}
LEVEL_256 = {"NONE": 236, "FIRST_QUARTILE": 22, "SECOND_QUARTILE": 28, "THIRD_QUARTILE": 34, "FOURTH_QUARTILE": 40}


def cell(level):
    if not COLOR:
        return {"NONE": "·", "FIRST_QUARTILE": "░", "SECOND_QUARTILE": "▒", "THIRD_QUARTILE": "▓"}.get(level, "█") + " "
    if os.environ.get("COLORTERM") in ("truecolor", "24bit"):
        r, g, b = LEVELS.get(level, LEVELS["NONE"])
        return f"\x1b[38;2;{r};{g};{b}m■\x1b[0m "
    return f"\x1b[38;5;{LEVEL_256.get(level, 236)}m■\x1b[0m "


def heatmap_lines(con, w):
    raw = kv_get(con, "contrib")
    if not raw:
        return [c("  no GitHub data yet: crew sync", "2")]
    cal = json.loads(raw)
    weeks = cal["weeks"]
    fit = max(4, (w - 6) // 2)
    weeks = weeks[-fit:]
    shown = sum(d["contributionCount"] for wk in weeks for d in wk["contributionDays"])
    months, last = "", None
    for i, wk in enumerate(weeks):
        m = datetime.date.fromisoformat(wk["contributionDays"][0]["date"]).strftime("%b")
        if m != last and len(months) <= i * 2:
            months += " " * (i * 2 - len(months)) + m
            last = m
    lines = [c(f"  GitHub · {cal['totalContributions']:,} contributions in the last year"
               + (f" ({shown:,} shown)" if len(weeks) < len(cal["weeks"]) else "")
               + f" · synced {ago(kv_get(con, 'contrib_at'))}", "1"),
             "      " + c(months, "2")]
    names = ["Sun", "Mon", "", "Wed", "", "Fri", ""]
    for wd in range(7):
        row = f"  {names[wd]:<4}"
        for wk in weeks:
            day = next((d for d in wk["contributionDays"] if d["weekday"] == wd), None)
            row += cell(day["contributionLevel"]) if day else "  "
        lines.append(row)
    streak = 0
    for wk in reversed(cal["weeks"]):
        for d in reversed(wk["contributionDays"]):
            if d["date"] > datetime.date.today().isoformat():
                continue
            if d["contributionCount"]:
                streak += 1
            elif d["date"] != datetime.date.today().isoformat():
                break
        else:
            continue
        break
    legend = "".join(cell(k) for k in LEVELS)
    lines.append(f"      {c('less', '2')} {legend}{c('more', '2')}   current streak: {streak} day{'s' if streak != 1 else ''}")
    return lines


def workers():
    from .review import crew_cmd
    try:
        r = subprocess.run([*crew_cmd(), "ls", "--json"], capture_output=True, text=True, timeout=15)
        return json.loads(r.stdout) if r.returncode == 0 else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def section(title, w):
    t = f"─ {title} "
    return c(t + "─" * max(0, w - len(t)), "2;37") if COLOR else t + "-" * max(0, w - len(t))


def render(con, project_index=0):
    w = width()
    try:
        maybe_scan_all(con, every=120)
    except Exception:
        pass
    p = periods(con)
    projects = con.execute("SELECT * FROM projects ORDER BY name").fetchall()
    out = []
    left = c(" CREW HQ ", "1;30;42") + c(f"  {datetime.datetime.now():%a %d %b %H:%M}  ·  GitHub synced {ago(kv_get(con, 'last_sync'))}", "2")
    right = (f"day {c(money(p['today'][0]), '33')} (avg {money(p['day_avg'])}/d) · "
             f"wk {c(money(p['week'][0]), '33')} → {money(p['week_proj'])} · "
             f"mo {c(money(p['month'][0]), '33')} → {money(p['month_proj'])}")
    lim = kv_get(con, "limits")
    min_pct = kv_get(con, "claude_min_pct")
    if min_pct is not None and float(min_pct) <= 0:
        left += "  " + c(" Claude empty → Gemini ", "1;30;43")
    out.append(left)
    out.append("  " + right + (c(f"  ·  {lim}", "2") if lim else "") + c("  (API-equiv)", "2"))
    errs = json.loads(kv_get(con, "last_sync_errors") or "[]")
    if errs:
        out.append(c(f"  ! last sync: {errs[0]}" + (f" (+{len(errs) - 1} more)" if len(errs) > 1 else ""), "31"))
    out.append("")

    rows = inbox_rows(con)
    out.append(section(f"INBOX ({len(rows)})  crew inbox · triage ID · review ID", w))
    out += inbox_lines(rows[:6], w) or [c("  empty", "2")]
    if len(rows) > 6:
        out.append(c(f"  … {len(rows) - 6} more", "2"))
    out.append("")

    ws = workers()
    if ws is None:
        out.append(section("WORKERS  (Herdr not reachable)", w))
    else:
        out.append(section(f"WORKERS ({len(ws)}/6)", w))
        color = {"working": "33", "blocked": "31", "done": "32", "idle": "36"}
        for x in ws:
            st = "%-8s" % x["status"]
            out.append(f"  {x['name']:<20} {x['agent'] or '':<6} {c(st, color.get(x['status'], '37'))} "
                       f"{clip(os.path.basename(x['project'] or ''), 18):<18} {clip(x['message'] or x['task'] or '', w - 60)}")
        if not ws:
            out.append(c("  none running", "2"))
    revs = con.execute("SELECT * FROM reviews WHERE state IN ('running','ready') ORDER BY id DESC LIMIT 4").fetchall()
    for r in revs:
        out.append(f"  review {r['id']:<3} {r['state']:<8} {r['verdict'] or '':<15} {r['repo']}#{r['number']} {clip(r['title'], w - 60)}")
    out.append("")

    if projects:
        pr = projects[project_index % len(projects)]
        open_prs = con.execute("SELECT count(*) FROM gh_items WHERE kind='pr' AND state='OPEN' AND lower(repo)=lower(?)",
                               (pr["repo"] or "",)).fetchone()[0]
        out.append(section(f"BOARD {project_index % len(projects) + 1}/{len(projects)}: {pr['name']}"
                           + (f" · {pr['repo']} · {open_prs} open PRs" if pr["repo"] else "") + "   [n]ext [p]rev", w))
        out += board_lines(con, pr, w, done_limit=3, max_rows=8)
    else:
        out.append(section("BOARD", w))
        out.append(c("  no projects yet: crew project add <folder>", "2"))
    out.append("")
    out += heatmap_lines(con, w)
    return out


class Keys:
    """Single key presses without Enter."""

    def __init__(self):
        self.saved = None
        if not osdep.WINDOWS:
            import termios, tty
            self.saved = termios.tcgetattr(sys.stdin.fileno())
            tty.setcbreak(sys.stdin.fileno())

    def wait(self, seconds):
        """The next key, or "" when none came in time."""
        if not osdep.WINDOWS:
            import select
            return sys.stdin.read(1) if select.select([sys.stdin], [], [], seconds)[0] else ""
        import msvcrt
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            if msvcrt.kbhit():
                key = msvcrt.getwch()
                if key == "\x03":
                    raise KeyboardInterrupt
                if key in ("\x00", "\xe0"):  # an arrow or function key comes as two codes
                    msvcrt.getwch()
                    continue
                return key
            time.sleep(0.05)
        return ""

    def close(self):
        if self.saved is not None:
            import termios
            termios.tcsetattr(sys.stdin.fileno(), termios.TCSADRAIN, self.saved)


def cli_hq(args, who):
    o, _ = parse(args, values=("--every",), flags=("--once", "--pane"))
    if o.get("pane"):
        from .review import crew_cmd
        r = run(["herdr-app", "do", "space.new", "--name", "HQ", "--folder", BASE, "--argv", json.dumps([*crew_cmd(), "hq"])])
        return print((r.stdout or r.stderr).strip() or "opened HQ")
    con = connect()
    if o.get("once") or not sys.stdin.isatty():
        return print("\n".join(render(con)))
    every = int(o.get("every", 15))
    keys = Keys()
    idx, msg = 0, ""
    sys.stdout.write("\x1b[?1049h\x1b[?25l")
    try:
        while True:
            lines = render(con, idx)
            lines.append(c(f"  [q]uit  [r]efresh  [s]ync GitHub  [n/p] board   {msg}", "2"))
            sys.stdout.write("\x1b[H\x1b[2J" + "\n".join(lines))
            sys.stdout.flush()
            msg = ""
            key = keys.wait(every)
            if not key:
                continue
            if key in ("q", "\x1b"):
                break
            if key == "n":
                idx += 1
            elif key == "p":
                idx -= 1
            elif key == "s":
                sys.stdout.write("\n  syncing…")
                sys.stdout.flush()
                from .github import sync
                from .util import CrewError
                try:
                    stats, errs = sync(quiet=True)
                    msg = f"synced: {stats['inbox']} new, {stats['moved']} moved" + (f", {len(errs)} errors" if errs else "")
                except CrewError as e:
                    msg = f"sync failed: {e}"
    except KeyboardInterrupt:
        pass
    finally:
        keys.close()
        sys.stdout.write("\x1b[?25h\x1b[?1049l")
        sys.stdout.flush()
