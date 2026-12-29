"""Jira Cloud REST v3 + Slack Webhook/Bot API integrations for per-project card import and progress tracking."""
import base64, json, os, urllib.error, urllib.parse, urllib.request

from .board import add_card, find_project, move_card
from .util import BASE, CrewError, connect, die, event, kv_get, kv_set, now, parse

SECRETS_PATH = os.path.join(BASE, "integrations.json")

DEFAULT_SECRETS = {
    "jira_url": "",
    "jira_email": "",
    "jira_token": "",
    "jira_push_status": True,
    "slack_webhook": "",
    "slack_token": "",
    "slack_channel": "",
    "slack_auto_notify": True,
}


def load_integrations():
    cfg = dict(DEFAULT_SECRETS)
    if os.path.isfile(SECRETS_PATH):
        try:
            with open(SECRETS_PATH, encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                for k in DEFAULT_SECRETS:
                    if k in raw:
                        cfg[k] = raw[k]
        except (OSError, ValueError):
            pass
    return cfg


def save_integrations(updates):
    cfg = load_integrations()
    for k, v in updates.items():
        if k not in DEFAULT_SECRETS:
            raise CrewError(f"unknown integration setting: {k}")
        if isinstance(DEFAULT_SECRETS[k], bool):
            cfg[k] = v if isinstance(v, bool) else str(v).strip().lower() in ("true", "1", "yes", "on")
        else:
            s = str(v).strip()
            if k == "jira_url":
                s = s.rstrip("/")
                if s and not s.startswith(("http://", "https://")):
                    s = "https://" + s
            cfg[k] = s
    os.makedirs(BASE, mode=0o700, exist_ok=True)
    fd = os.open(SECRETS_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")
    return cfg


def public_status(con=None):
    """Safe summary for UI snapshot (never exposes raw API tokens or webhook URLs)."""
    cfg = load_integrations()
    con = con or connect()
    cached_projects = json.loads(kv_get(con, "jira_projects_cache") or "[]")
    jira_user = kv_get(con, "jira_user") or ""
    slack_team = kv_get(con, "slack_team") or ""
    return {
        "jira_configured": bool(cfg["jira_url"] and cfg["jira_email"] and cfg["jira_token"]),
        "jira_url": cfg["jira_url"],
        "jira_email": cfg["jira_email"],
        "jira_has_token": bool(cfg["jira_token"]),
        "jira_push_status": bool(cfg["jira_push_status"]),
        "jira_user": jira_user,
        "jira_projects": cached_projects,
        "slack_configured": bool(cfg["slack_webhook"] or (cfg["slack_token"] and cfg["slack_channel"])),
        "slack_has_webhook": bool(cfg["slack_webhook"]),
        "slack_has_token": bool(cfg["slack_token"]),
        "slack_channel": cfg["slack_channel"],
        "slack_auto_notify": bool(cfg["slack_auto_notify"]),
        "slack_team": slack_team,
    }


def _http_json(url, method="GET", headers=None, payload=None, timeout=25):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    hdrs = {"Accept": "application/json", **(headers or {})}
    if data is not None:
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace").strip()
            return json.loads(raw) if raw and raw[:1] in ("{", "[") else {"ok": True, "text": raw}
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace").strip()
        try:
            err = json.loads(body)
            msg = "; ".join(err.get("errorMessages") or []) or err.get("error") or err.get("message") or body[:220]
        except ValueError:
            msg = body[:220] or str(e.reason)
        raise CrewError(f"HTTP {e.code}: {msg}")
    except urllib.error.URLError as e:
        raise CrewError(f"network error: {e.reason}")


# ---- Jira Cloud REST v3 ----

def _jira_headers(cfg):
    if not (cfg["jira_url"] and cfg["jira_email"] and cfg["jira_token"]):
        raise CrewError("Jira is not configured yet (open Settings -> Jira Integration)")
    token = base64.b64encode(f"{cfg['jira_email']}:{cfg['jira_token']}".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def jira_test():
    cfg = load_integrations()
    hdrs = _jira_headers(cfg)
    me = _http_json(f"{cfg['jira_url']}/rest/api/3/myself", headers=hdrs)
    name = me.get("displayName") or me.get("emailAddress") or cfg["jira_email"]
    projects = jira_list_projects(cfg, hdrs)
    con = connect()
    kv_set(con, "jira_user", name)
    kv_set(con, "jira_projects_cache", json.dumps(projects))
    con.commit()
    return name, projects


def jira_list_projects(cfg=None, hdrs=None):
    cfg = cfg or load_integrations()
    hdrs = hdrs or _jira_headers(cfg)
    try:
        res = _http_json(f"{cfg['jira_url']}/rest/api/3/project/search?maxResults=100", headers=hdrs)
        vals = res.get("values") or []
    except CrewError:
        vals = _http_json(f"{cfg['jira_url']}/rest/api/3/project", headers=hdrs)
        if not isinstance(vals, list):
            vals = []
    projects = [{"key": p.get("key", ""), "name": p.get("name", "")} for p in vals if p.get("key")]
    projects.sort(key=lambda x: x["key"])
    con = connect()
    kv_set(con, "jira_projects_cache", json.dumps(projects))
    con.commit()
    return projects


def _jira_col(status_obj):
    name = ((status_obj or {}).get("name") or "").lower()
    cat = (((status_obj or {}).get("statusCategory") or {}).get("key") or "").lower()
    if cat == "done" or any(k in name for k in ("done", "closed", "resolved", "complete")):
        return "done"
    if any(k in name for k in ("review", "qa", "verify", "testing", "pr")):
        return "review"
    if cat == "indeterminate" or any(k in name for k in ("progress", "doing", "active", "dev")):
        return "doing"
    if "backlog" in name:
        return "backlog"
    return "todo"


def _jira_prio(prio_obj):
    name = ((prio_obj or {}).get("name") or "").lower()
    if any(k in name for k in ("highest", "high", "critical", "blocker", "urgent", "p1")):
        return 1
    if any(k in name for k in ("low", "lowest", "minor", "trivial", "p3")):
        return 3
    return 2


def _adf_text(desc):
    if not desc:
        return ""
    if isinstance(desc, str):
        return desc[:2000]
    out = []
    def walk(node):
        if isinstance(node, dict):
            if node.get("type") == "text" and node.get("text"):
                out.append(node["text"])
            for ch in node.get("content") or []:
                walk(ch)
            if node.get("type") in ("paragraph", "heading", "listItem"):
                out.append("\n")
        elif isinstance(node, list):
            for x in node:
                walk(x)
    walk(desc)
    return "".join(out).strip()[:2000]


def jira_link_project(project_ref, jira_key):
    con = connect()
    p = find_project(con, project_ref, create=False)
    key = (jira_key or "").strip().upper()
    con.execute("UPDATE projects SET jira_project=? WHERE id=?", (key, p["id"]))
    event(con, "person", f"linked {p['name']} to Jira project {key or '(none)'}", None, p["id"])
    con.commit()
    return p["name"], key


def jira_import(project_ref, jira_key=None, limit=50):
    con = connect()
    p = find_project(con, project_ref, create=False)
    key = (jira_key or p["jira_project"] or "").strip().upper()
    if not key:
        raise CrewError(f"{p['name']} has no Jira project linked yet. Select a Jira project first.")
    if jira_key and key != (p["jira_project"] or ""):
        con.execute("UPDATE projects SET jira_project=? WHERE id=?", (key, p["id"]))
        con.commit()

    cfg = load_integrations()
    hdrs = _jira_headers(cfg)
    jql = f'project = "{key}" ORDER BY updated DESC'
    fields = ["summary", "status", "priority", "description", "assignee"]
    try:
        res = _http_json(
            f"{cfg['jira_url']}/rest/api/3/search/jql",
            method="POST", headers=hdrs,
            payload={"jql": jql, "maxResults": limit, "fields": fields},
        )
    except CrewError:
        qs = urllib.parse.urlencode({"jql": jql, "maxResults": limit, "fields": ",".join(fields)})
        res = _http_json(f"{cfg['jira_url']}/rest/api/3/search?{qs}", headers=hdrs)

    issues = res.get("issues") or []
    added, updated = 0, 0
    for it in issues:
        ikey = it.get("key") or ""
        f = it.get("fields") or {}
        summary = (f.get("summary") or "").strip()
        if not ikey or not summary:
            continue
        col = _jira_col(f.get("status"))
        prio = _jira_prio(f.get("priority"))
        body = _adf_text(f.get("description"))
        url = f"{cfg['jira_url']}/browse/{ikey}"
        title = f"[{ikey}] {summary}"
        existing = con.execute("SELECT * FROM cards WHERE project_id=? AND jira_key=?", (p["id"], ikey)).fetchone()
        if existing:
            if existing["title"] != title or existing["prio"] != prio:
                con.execute("UPDATE cards SET title=?, prio=?, jira_url=?, updated=? WHERE id=?",
                            (title, prio, url, now(), existing["id"]))
                updated += 1
            if existing["col"] != col:
                move_card(con, existing["id"], col, "jira", f"{ikey} -> {col}")
                updated += 1
        else:
            cid = add_card(con, p["id"], title, col, body, prio, None, "jira")
            con.execute("UPDATE cards SET jira_key=?, jira_url=? WHERE id=?", (ikey, url, cid))
            added += 1
    con.commit()
    return p["name"], key, added, updated, len(issues)


def jira_transition_card(card, target_col):
    """Best-effort transition of a Jira-linked card when moved on the local board."""
    jkey = card["jira_key"] if "jira_key" in card.keys() else ""
    if not jkey:
        return None
    cfg = load_integrations()
    if not (cfg["jira_push_status"] and cfg["jira_url"] and cfg["jira_email"] and cfg["jira_token"]):
        return None
    hdrs = _jira_headers(cfg)
    data = _http_json(f"{cfg['jira_url']}/rest/api/3/issue/{jkey}/transitions", headers=hdrs, timeout=12)
    want = {
        "backlog": ("backlog", "to do", "open"),
        "todo": ("to do", "todo", "selected", "open", "backlog"),
        "doing": ("in progress", "doing", "progress", "start"),
        "review": ("review", "in review", "qa", "testing"),
        "done": ("done", "closed", "resolved", "complete"),
    }.get(target_col, ())
    chosen = None
    for tr in data.get("transitions") or []:
        tname = (tr.get("name") or "").lower()
        to_name = ((tr.get("to") or {}).get("name") or "").lower()
        to_cat = (((tr.get("to") or {}).get("statusCategory") or {}).get("key") or "").lower()
        if any(w in tname or w in to_name for w in want):
            chosen = tr
            break
        if target_col == "done" and to_cat == "done":
            chosen = tr
        elif target_col == "doing" and to_cat == "indeterminate" and not chosen:
            chosen = tr
        elif target_col in ("todo", "backlog") and to_cat == "new" and not chosen:
            chosen = tr
    if not chosen:
        return None
    _http_json(f"{cfg['jira_url']}/rest/api/3/issue/{jkey}/transitions", method="POST", headers=hdrs,
               payload={"transition": {"id": chosen["id"]}}, timeout=12)
    return chosen.get("name")


# ---- Slack (Incoming Webhook or Bot API) ----

def slack_send(text, channel_override=None):
    cfg = load_integrations()
    webhook = cfg.get("slack_webhook") or ""
    token = cfg.get("slack_token") or ""
    channel = (channel_override or cfg.get("slack_channel") or "").strip()
    if webhook:
        _http_json(webhook, method="POST", payload={"text": text}, timeout=12)
        return "webhook"
    if token and channel:
        res = _http_json("https://slack.com/api/chat.postMessage", method="POST",
                         headers={"Authorization": f"Bearer {token}"},
                         payload={"channel": channel, "text": text}, timeout=12)
        if not res.get("ok"):
            raise CrewError(f"Slack API: {res.get('error', 'unknown error')}")
        return channel
    raise CrewError("Slack is not configured yet (open Settings -> Slack Integration)")


def slack_test():
    cfg = load_integrations()
    if cfg.get("slack_token") and not cfg.get("slack_webhook"):
        auth = _http_json("https://slack.com/api/auth.test", method="POST",
                          headers={"Authorization": f"Bearer {cfg['slack_token']}"}, payload={}, timeout=12)
        if not auth.get("ok"):
            raise CrewError(f"Slack auth failed: {auth.get('error', 'unknown')}")
        team = auth.get("team") or "Slack"
        con = connect()
        kv_set(con, "slack_team", team)
        con.commit()
    target = slack_send("Friday (Crew HQ) connected to Slack for project progress updates.")
    return target


def slack_notify_safe(text, project_id=None):
    cfg = load_integrations()
    if not cfg.get("slack_auto_notify"):
        return
    if not (cfg.get("slack_webhook") or (cfg.get("slack_token") and cfg.get("slack_channel"))):
        return
    chan = None
    if project_id:
        try:
            row = connect().execute("SELECT slack_channel FROM projects WHERE id=?", (project_id,)).fetchone()
            if row and row["slack_channel"]:
                chan = row["slack_channel"]
        except Exception:
            pass
    try:
        slack_send(text, chan)
    except Exception:
        pass


def slack_post_board_summary(project_ref):
    con = connect()
    p = find_project(con, project_ref, create=False)
    cards = con.execute("SELECT * FROM cards WHERE project_id=? ORDER BY prio, updated DESC", (p["id"],)).fetchall()
    by_col = {c: [x for x in cards if x["col"] == c] for c in ("backlog", "todo", "doing", "review", "done")}
    lines = [f"*Project update: {p['name']}*" + (f" (`Jira: {p['jira_project']}`)" if p["jira_project"] else "")]
    lines.append(f"Backlog {len(by_col['backlog'])} | Todo {len(by_col['todo'])} | Doing {len(by_col['doing'])} | Review {len(by_col['review'])} | Done {len(by_col['done'])}")
    for col, label in (("doing", "In progress"), ("review", "Needs review")):
        if by_col[col]:
            lines.append(f"\n*{label}:*")
            for c in by_col[col][:6]:
                ref = f"<{c['jira_url']}|{c['jira_key']}> " if c["jira_key"] and c["jira_url"] else f"#{c['id']} "
                lines.append(f"- {ref}{c['title']}" + (f" (@{c['worker']})" if c["worker"] else ""))
    target = slack_send("\n".join(lines), p["slack_channel"] or None)
    event(con, "person", f"shared {p['name']} progress to Slack ({target})", None, p["id"])
    con.commit()
    return target


# ---- CLI ----

def cli_jira(args, who):
    sub = args[0] if args else "status"
    rest = args[1:]
    if sub == "status":
        print(json.dumps(public_status(), indent=2))
    elif sub == "config":
        o, _ = parse(rest, values=("--url", "--email", "--token", "--push-status"))
        updates = {}
        if "url" in o: updates["jira_url"] = o["url"]
        if "email" in o: updates["jira_email"] = o["email"]
        if "token" in o: updates["jira_token"] = o["token"]
        if "push-status" in o: updates["jira_push_status"] = o["push-status"]
        if not updates:
            die("usage: crew jira config [--url URL] [--email EMAIL] [--token TOKEN] [--push-status true|false]", 2)
        save_integrations(updates)
        print("Jira settings saved")
    elif sub == "test":
        name, projects = jira_test()
        print(f"connected to Jira as {name} ({len(projects)} projects found)")
    elif sub == "projects":
        projects = jira_list_projects()
        if "--json" in rest:
            print(json.dumps(projects))
        else:
            for p in projects:
                print(f"{p['key']:<12} {p['name']}")
    elif sub == "link":
        if len(rest) < 2:
            die("usage: crew jira link <project> <JIRA_KEY|->", 2)
        pname, key = jira_link_project(rest[0], "" if rest[1] == "-" else rest[1])
        print(f"{pname} -> Jira {key or '(unlinked)'}")
    elif sub == "import":
        if not rest:
            die("usage: crew jira import <project> [JIRA_KEY]", 2)
        pname, key, added, updated, total = jira_import(rest[0], rest[1] if len(rest) > 1 else None)
        print(f"Jira {key} -> {pname}: {added} imported, {updated} updated ({total} fetched)")
    else:
        die("usage: crew jira status|config|test|projects|link|import", 2)


def cli_slack(args, who):
    sub = args[0] if args else "status"
    rest = args[1:]
    if sub == "status":
        print(json.dumps(public_status(), indent=2))
    elif sub == "config":
        o, _ = parse(rest, values=("--webhook", "--token", "--channel", "--auto-notify"))
        updates = {}
        if "webhook" in o: updates["slack_webhook"] = o["webhook"]
        if "token" in o: updates["slack_token"] = o["token"]
        if "channel" in o: updates["slack_channel"] = o["channel"]
        if "auto-notify" in o: updates["slack_auto_notify"] = o["auto-notify"]
        if not updates:
            die("usage: crew slack config [--webhook URL] [--token xoxb-...] [--channel C...] [--auto-notify true|false]", 2)
        save_integrations(updates)
        print("Slack settings saved")
    elif sub == "link":
        if len(rest) < 2:
            die("usage: crew slack link <project> <CHANNEL_ID|->", 2)
        con = connect()
        p = find_project(con, rest[0], create=False)
        ch = "" if rest[1] == "-" else rest[1].strip()
        con.execute("UPDATE projects SET slack_channel=? WHERE id=?", (ch, p["id"]))
        con.commit()
        print(f"{p['name']} -> Slack channel {ch or '(default)'}")
    elif sub == "test":
        target = slack_test()
        print(f"test message posted to Slack ({target})")
    elif sub == "post":
        if not rest:
            die("usage: crew slack post <project>", 2)
        target = slack_post_board_summary(rest[0])
        print(f"posted {rest[0]} progress to Slack ({target})")
    else:
        die("usage: crew slack status|config|link|test|post", 2)
