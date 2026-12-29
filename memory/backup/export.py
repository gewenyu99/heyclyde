"""Write every memory table to stdout as NDJSON, one {table, row} per line, page by page through /export.

  MEMORY_BACKUP_TOKEN=... python memory/backup/export.py | gzip -9 > memory.ndjson.gz

The token comes from MEMORY_BACKUP_TOKEN or ~/.config/memory/backup-token. A step that fails is tried again, 4 times in all
with a short wait between. Nothing goes to stdout until every table is in, so an export that fails exits non-zero with no
output, and never passes for a backup. It also fails when a table comes back with fewer rows than the function counted both
before and after. Rows written during the export may add to a table.
"""
import http.client
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

URL = os.environ.get("MEMORY_URL", "https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory") + "/export"
TOKEN = os.environ.get("MEMORY_BACKUP_TOKEN") or (Path.home() / ".config/memory/backup-token").read_text().strip()
TRIES = 4
# Seconds before the second try. Each later wait is twice the last.
WAIT = float(os.environ.get("MEMORY_BACKUP_WAIT", "2"))


def ask(query):
    req = urllib.request.Request(URL + query, headers={"Authorization": f"Bearer {TOKEN}"})
    with urllib.request.urlopen(req, timeout=120) as r:
        body, rows = r.read().decode("utf-8"), r.headers.get("x-rows")
        # A row that tells only of a note being erased is counted and left out.
        withheld = int(r.headers.get("x-withheld") or 0)
        if query and (rows is None or body.count("\n") + withheld != int(rows)):
            raise ValueError(f"it said {rows} rows and carried {body.count(chr(10))}")
        return body, r.headers


def get(query=""):
    for n in range(1, TRIES + 1):
        try:
            return ask(query)
        except (OSError, http.client.HTTPException, ValueError) as e:
            what = f"export{query}: {e}"
            # A refusal (a wrong token, a table it doesn't know) is the same however often it's asked.
            refused = isinstance(e, urllib.error.HTTPError) and e.code < 500 and e.code not in (408, 429)
            if refused or n == TRIES:
                sys.exit(f"{what}. No export was written.")
            print(f"{what}. Trying again.", file=sys.stderr)
            time.sleep(WAIT * 2 ** (n - 1))


def tables():
    return json.loads(get()[0])["tables"]


def main(out):
    counts = {}
    listed = tables()
    for t in listed:
        got, at = 0, "offset=0"
        while True:
            body, headers = get(f"?table={t['table']}&{at}")
            n = int(headers["x-rows"])
            out.write(body.encode("utf-8"))
            got += n
            # A page is cut by bytes as well as rows, so a short page only ends the table when it wasn't cut.
            if not n or (n < t["page"] and not headers.get("x-truncated")):
                break
            # After the last row's key, so rows deleted meanwhile don't move the rest. An older function only counts.
            at = f"after={headers['x-next']}" if headers.get("x-next") else f"offset={got}"
        counts[t["table"]] = got
    if any(counts[t["table"]] < t["rows"] for t in listed):
        # Rows deleted since the first count aren't missing.
        now = {t["table"]: t["rows"] for t in tables()}
        for t in listed:
            want = min(t["rows"], now.get(t["table"], 0))
            if counts[t["table"]] < want:
                sys.exit(f"{t['table']}: exported {counts[t['table']]} of {want} rows. No export was written.")
    return sum(counts.values())


if __name__ == "__main__":
    with tempfile.TemporaryFile() as whole:
        total = main(whole)
        whole.seek(0)
        shutil.copyfileobj(whole, sys.stdout.buffer)
        sys.stdout.buffer.flush()
    print(f"exported {total} rows", file=sys.stderr)
