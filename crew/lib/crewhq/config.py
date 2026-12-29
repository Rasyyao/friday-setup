"""crew config: persistent settings for Friday, Claude Code, Antigravity (Gemini), reviews and sync."""
import json, os

from . import osdep
from .util import BASE, HOME, CrewError, die

CONFIG_PATH = os.path.join(BASE, "config.json")

DEFAULTS = {
    "orchestrator_agent": "auto",        # auto | claude | agy
    "auto_fallback": True,               # switch Claude -> Gemini when Claude hits threshold
    "fallback_threshold_pct": 0,         # 0 | 5 | 10 | 20
    "max_workers": 6,                    # 2 | 4 | 6 | 8
    "claude_model": "default",           # default | claude-opus-5-6 | claude-opus-5-5 | claude-sonnet-4-6 | claude-haiku-5-5
    "gemini_model": "gemini-4-neon-high",# gemini-4-neon-high | gemini-4-neon-xhigh | gemini-4-neon-medium | gemini-4-carbon-high | gemini-helium-high | gemini-4-hydrogen-high
    "default_review_agent": "auto",      # auto | claude | agy
    "cross_review_default": False,       # bool
    "sync_interval_min": 5,              # 5 | 10 | 15 | 30
    "statusline_enabled": True,          # bool (synced with ~/.claude/settings.json)
}

ALLOWED = {
    "orchestrator_agent": {"auto", "claude", "agy"},
    "default_review_agent": {"auto", "claude", "agy"},
    "fallback_threshold_pct": {0, 5, 10, 20},
    "max_workers": {2, 4, 6, 8},
    "sync_interval_min": {5, 10, 15, 30},
}


def load_config():
    cfg = dict(DEFAULTS)
    if os.path.isfile(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                for k in DEFAULTS:
                    if k in raw:
                        cfg[k] = raw[k]
        except (OSError, ValueError):
            pass
    return cfg


def _coerce(key, value):
    if key not in DEFAULTS:
        raise CrewError(f"unknown setting: {key}")
    tmpl = DEFAULTS[key]
    if isinstance(tmpl, bool):
        if isinstance(value, bool):
            return value
        s = str(value).strip().lower()
        if s in ("true", "1", "yes", "on"):
            return True
        if s in ("false", "0", "no", "off"):
            return False
        raise CrewError(f"{key} expects true or false")
    if isinstance(tmpl, int):
        try:
            v = int(value)
        except (TypeError, ValueError):
            raise CrewError(f"{key} expects an integer")
        if key in ALLOWED and v not in ALLOWED[key]:
            raise CrewError(f"{key} must be one of {sorted(ALLOWED[key])}")
        return v
    v = str(value).strip()
    if not v:
        raise CrewError(f"{key} cannot be empty")
    if key in ALLOWED and v not in ALLOWED[key]:
        raise CrewError(f"{key} must be one of {sorted(ALLOWED[key])}")
    return v


def _apply_statusline(enabled):
    settings_path = os.path.join(HOME, ".claude", "settings.json")
    try:
        data = {}
        if os.path.isfile(settings_path):
            with open(settings_path, encoding="utf-8") as f:
                data = json.load(f)
        data["statusLine"] = {"type": "command", "command": osdep.statusline_command(enabled)}
        os.makedirs(os.path.dirname(settings_path), exist_ok=True)
        with open(settings_path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
    except OSError:
        pass


def _apply_sync_interval(minutes):
    if osdep.sync_installed():
        worked, said = osdep.install_sync(minutes, BASE)
        if not worked:
            raise CrewError(f"saved, but the sync job was not changed: {said}")


def save_config(updates):
    cfg = load_config()
    changed = {}
    for k, v in updates.items():
        nv = _coerce(k, v)
        if cfg.get(k) != nv:
            cfg[k] = nv
            changed[k] = nv
    os.makedirs(BASE, mode=0o700, exist_ok=True)
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")
    if "statusline_enabled" in changed:
        _apply_statusline(changed["statusline_enabled"])
    if "sync_interval_min" in changed:
        _apply_sync_interval(changed["sync_interval_min"])
    return cfg


def cli_config(args, who):
    sub = args[0] if args else "get"
    if sub == "get":
        print(json.dumps(load_config(), indent=2))
        return
    if sub == "set":
        if len(args) < 3:
            die("usage: crew config set <key> <value>", 2)
        cfg = save_config({args[1]: args[2]})
        print(f"{args[1]} = {cfg[args[1]]}")
        return
    if sub == "reset":
        cfg = save_config(DEFAULTS)
        print("settings reset to defaults")
        return
    die("usage: crew config [get | set <key> <value> | reset]", 2)
