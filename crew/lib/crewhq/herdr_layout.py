"""Puts the Crew HQ blocks into Herdr's coordinator layout."""

TOGGLE = {"id": "crew-hq-toggle", "type": "block", "content": {"mod": "crew-hq", "props": {"role": "toggle"}}, "size": {"px": 122}}
# The mod resizes this block to 0 while the open folder has nothing to run
RUN = {"id": "crew-hq-run", "type": "block", "content": {"mod": "crew-hq", "props": {"role": "run"}}, "size": {"px": 0}}
PANEL = {"id": "crew-hq-panel", "type": "column",
         "children": [{"id": "crew-hq", "type": "block", "content": {"mod": "crew-hq"}}],
         "size": {"px": 620}, "min": 440, "max": 1120, "hidden": False}


def find_node(node, nid):
    if node.get("id") == nid:
        return node
    for ch in node.get("children") or []:
        hit = find_node(ch, nid)
        if hit:
            return hit
    return None


def wired(doc):
    return all(find_node(doc, n["id"]) for n in (TOGGLE, RUN, PANEL))


def wire(doc):
    """Adds the blocks in place and drops the separate skillshare ones. False when the layout has no tab row to put them in."""
    tabs = find_node(doc, "tabs-row")
    if not tabs or not isinstance(tabs.get("children"), list) or not isinstance(doc.get("children"), list):
        return False
    tabs["children"] = [c for c in tabs["children"] if c.get("id") not in (TOGGLE["id"], RUN["id"], "skillshare-toggle")]
    at = next((i for i, c in enumerate(tabs["children"]) if c.get("id") == "tabs-end"), len(tabs["children"]))
    tabs["children"][at:at] = [dict(RUN), dict(TOGGLE)]
    doc["children"] = [c for c in doc["children"] if c.get("id") not in (PANEL["id"], "skillshare-panel")] + [dict(PANEL)]
    return True
