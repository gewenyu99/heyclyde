"""Write a snapshot of memory as JSON documents for the Memory Console page's database.

  python memory/console/snapshot.py <out_dir>

Reads through the function with the admin and backup tokens in ~/.config/memory. Writes one file per document:
stats.json, entries_<n>.json (100 entries each), links_<n>.json (300 each), recalls.json, activity.json, sessions.json,
events.json (the newest 300) and messages.json.
"""
import json, os, sys, urllib.request
from pathlib import Path

URL = os.environ.get("MEMORY_URL", "https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory")
CFG = Path.home() / ".config/memory"


def get(path, token_file):
    return fetch(path, token_file)[0]


def fetch(path, token_file):
    req = urllib.request.Request(URL + path, headers={"Authorization": "Bearer " + (CFG / token_file).read_text().strip()})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode(), r.headers


def table(name):
    rows, passed, at = [], 0, "offset=0"
    while True:
        body, headers = fetch(f"/export?table={name}&{at}", "backup-token")
        page = [json.loads(l)["row"] for l in body.split("\n") if l]
        rows += page
        # Rows a redact left out still count, so a page that is short of them isn't the last.
        n = int(headers.get("x-rows") or len(page))
        passed += n
        # A page is cut by bytes as well as rows, so a short page only ends the table when it wasn't cut.
        if not n or (n < 2000 and not headers.get("x-truncated")):
            return rows
        at = f"after={headers['x-next']}" if headers.get("x-next") else f"offset={passed}"


def main(out):
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    entries, links = table("entry"), table("link")
    title = {e["id"]: e["title"] for e in entries}
    replaced = {}
    for l in links:
        if l["type"] == "supersedes":
            replaced.setdefault(l["dst"], []).append(l["src"])
    served = {}
    for r in table("retrieval"):
        for eid in r["delivered"]:
            served[eid] = served.get(eid, 0) + 1
    nlinks = {}
    for l in links:
        for eid in (l["src"], l["dst"]):
            nlinks[eid] = nlinks.get(eid, 0) + 1
    rows = sorted(({"id": e["id"], "title": e["title"], "pattern": e["pattern"], "authority": e["authority"], "scope": e["scope"],
                    "sensitivity": e["sensitivity"], "valid_from": e["valid_from"], "project": title.get(e["project"], e["project"]),
                    "body": e["body"], "evidence_kind": e["evidence_kind"], "evidence": (e["evidence"] or "")[:2000],
                    "links": nlinks.get(e["id"], 0), "times_delivered": served.get(e["id"], 0),
                    "replaced_by": ", ".join(replaced.get(e["id"], [])) or None,
                    "confidence": e.get("confidence"), "origin": e.get("origin")} for e in entries),
                  key=lambda r: (-r["times_delivered"], -r["links"], r["id"]))
    for i in range(0, len(rows), 100):
        (out / f"entries_{i // 100}.json").write_text(json.dumps({"rows": rows[i:i + 100]}, ensure_ascii=False))
    lrows = [{"src": l["src"], "src_title": title.get(l["src"], l["src"]), "type": l["type"], "dst": l["dst"],
              "dst_title": title.get(l["dst"], l["dst"])} for l in links]
    for i in range(0, len(lrows), 300):
        (out / f"links_{i // 300}.json").write_text(json.dumps({"rows": lrows[i:i + 300]}, ensure_ascii=False))
    rec = json.loads(get("/api/v1/retrievals?limit=100", "admin-token"))["items"]
    full = {}
    for r in rec[:100]:
        full[r["id"]] = r
    (out / "recalls.json").write_text(json.dumps({"rows": [{"created_at": r["created_at"], "arm": r["arm"], "client": r["client"],
        "query": r["query"], "latency_ms": r["latency_ms"], "degraded": r["degraded"], "delivered": r["delivered_count"]} for r in rec]}, ensure_ascii=False))
    # Each session keeps the times of its recalls, so the page can find them among the recalls above.
    times = {}
    for r in rec:
        if r.get("mcp_session"):
            times.setdefault(r["mcp_session"], []).append(r["created_at"])
    sess = json.loads(get("/api/v1/sessions?limit=200", "admin-token"))["items"]
    (out / "sessions.json").write_text(json.dumps({"rows": [{"id": s["id"], "arm": s["arm"], "client": s["client"],
        "claude_session_id": s["claude_session_id"], "created_at": s["created_at"], "recalls": int(s["recalls"] or 0),
        "recall_times": times.get(s["id"], [])} for s in sess]}, ensure_ascii=False))
    ev = []
    while len(ev) < 300:
        got = json.loads(get(f"/api/v1/events?limit=200&offset={len(ev)}", "admin-token"))["items"]
        ev += got
        if len(got) < 200:
            break
    (out / "events.json").write_text(json.dumps({"rows": [{"received_at": e["received_at"], "agent": e["agent"], "event": e["event"],
        "session_id": e["session_id"], "summary": e["summary"], "cwd": e["cwd"]} for e in ev[:300]]}, ensure_ascii=False))
    msgs = json.loads(get("/api/v1/messages?limit=200", "admin-token"))["items"]
    (out / "messages.json").write_text(json.dumps({"rows": [{"id": m["id"], "created_at": m["created_at"], "sender": m["sender"],
        "recipient": m["recipient"], "body": (m["body"] or "")[:4000], "read_by": m["read_by"] or []} for m in msgs]}, ensure_ascii=False))
    act = json.loads(get("/api/v1/activity?days=30", "admin-token"))
    (out / "activity.json").write_text(json.dumps({"rows": [{"day": d["day"], "hooks": d["events"], "recalls": d["recalls"]} for d in act["days"]]}))
    ov = json.loads(get("/api/v1/overview", "admin-token"))
    c = ov["counts"]
    stats = {"entries": c["entries"], "links": c["links"], "recalls": c["recalls"], "events": c["events"], "computers": c["devices"],
             "embedded": ov["embeddings"]["embedded"], "tokens": ov["health"]["budget"]["used"], "last_hook": ov["last"]["hook"],
             "last_recall": ov["last"]["recall"], "taken_at": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(), "entry_docs": (len(rows) + 99) // 100, "link_docs": (len(lrows) + 299) // 300,
             "session_doc": "sessions", "event_doc": "events", "message_doc": "messages"}
    (out / "stats.json").write_text(json.dumps(stats))
    print(json.dumps(stats))


if __name__ == "__main__":
    main(sys.argv[1])
