"""Claude and Antigravity quota checks, plus automatic fallback to Gemini (agy) when Claude is empty."""
import datetime, json, os, subprocess

from . import osdep
from .config import load_config
from .util import connect, kv_get, kv_set, now, parse_ts


def fallback_pct():
    if "CREW_CLAUDE_FALLBACK_PCT" in os.environ:
        return float(os.environ["CREW_CLAUDE_FALLBACK_PCT"])
    return float(load_config().get("fallback_threshold_pct", 0))


def auto_fallback_enabled():
    return bool(load_config().get("auto_fallback", True))


def gemini_model():
    return os.environ.get("CREW_GEMINI_MODEL") or load_config().get("gemini_model") or "gemini-4-neon-high"


def claude_model():
    m = load_config().get("claude_model") or "default"
    return None if m == "default" else m


# Backwards-compatible constants for callers reading module attributes
FALLBACK_PCT = fallback_pct()
GEMINI_MODEL = gemini_model()


def probe_claude(timeout=30):
    """Return (summary_str, min_left_pct_or_None)."""
    probe, env = osdep.usagebar_cmd()
    try:
        r = subprocess.run([*probe, "collect", "--format", "v1", "--all", "--panes", "[]"],
                           capture_output=True, text=True, timeout=timeout, env=env, stdin=subprocess.DEVNULL,
                           creationflags=osdep.NO_WINDOW)
        payload = json.loads(r.stdout)
        claude = next(p for p in payload["providers"] if p["label"] == "Claude")
        used = payload.get("limitPercent") == "used"
        parts, lefts = [], []
        for w in claude.get("windows") or []:
            left = 100 - w["displayPercent"] if used else w["displayPercent"]
            lefts.append(left)
            parts.append(f"{w['tag']} {left:g}% left")
        if parts:
            return "claude: " + ", ".join(parts), min(lefts)
    except (OSError, ValueError, KeyError, TypeError, StopIteration, subprocess.TimeoutExpired):
        pass
    return "claude: unknown", None


def probe_agy(timeout=45):
    """Return list of summary lines for Antigravity (Gemini) buckets."""
    try:
        r = subprocess.run(osdep.resolve(["agy", "usage", "--json"]), capture_output=True, text=True, timeout=timeout,
                           stdin=subprocess.DEVNULL, creationflags=osdep.NO_WINDOW)
        groups = json.loads(r.stdout)["command"]["data"]["groups"]
        lines = []
        for g in groups:
            buckets = ", ".join(f"{b['window']} {round(b['remaining_fraction'] * 100)}% left" for b in g["buckets"])
            lines.append(f"agy, {g['name']}: {buckets}")
        if lines:
            return lines
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        pass
    return ["agy: unknown"]


def save_claude(summary, min_left, agy_lines=None):
    try:
        con = connect()
        kv_set(con, "limits", summary)
        kv_set(con, "limits_at", now())
        if min_left is not None:
            kv_set(con, "claude_min_pct", str(min_left))
        if agy_lines is not None:
            kv_set(con, "agy_limits", json.dumps(agy_lines))
        con.commit()
    except Exception:
        pass


def claude_min_left(max_age=120):
    """Cached Claude minimum remaining %, refreshing if stale. Returns float or None."""
    try:
        con = connect()
        ts = parse_ts(kv_get(con, "limits_at"))
        cached = kv_get(con, "claude_min_pct")
        if ts and cached is not None and (datetime.datetime.now().astimezone() - ts).total_seconds() < max_age:
            return float(cached)
    except (OSError, ValueError):
        pass
    summary, min_left = probe_claude(timeout=12)
    if min_left is not None:
        save_claude(summary, min_left)
    return min_left


def claude_empty(max_age=120):
    if not auto_fallback_enabled():
        return False
    pct = claude_min_left(max_age=max_age)
    return pct is not None and pct <= fallback_pct()
