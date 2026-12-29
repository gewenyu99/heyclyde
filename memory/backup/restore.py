"""Load a nightly backup back into memory, through the console API's import. No database credentials needed.

  gh run download <run-id> -n memory-<run-id>
  python memory/backup/restore.py memory.ndjson.gz.enc --to <address of the memory function>

It goes only where --to says: without it, nothing is sent. The live project also takes --live. The key comes from
MEMORY_BACKUP_KEY or ~/.config/memory/backup-key, the admin token from MEMORY_ADMIN_TOKEN or ~/.config/memory/admin-token.
The file is read as a stream, twice: once to check all of it, so a damaged one sends nothing, then to send it. Rows go in the
order the export wrote them, parents first, under 4 MB a request. A row whose key already exists is skipped, so a restore can
run over a partly filled store. The nightly copy has no embeddings, so the next embed sync rebuilds them.
"""
import argparse
import gzip
import json
import os
import subprocess
import sys
import urllib.parse
import urllib.request
import zlib
from pathlib import Path

LIVE_PROJECT = "wlhlncmgjqyidosunugv"
LIVE_DOMAIN = "heyclyde.me"
CAP = 4 * 1024 * 1024


def secret(env, name):
    return os.environ.get(env) or (Path.home() / ".config/memory" / name).read_text().strip()


def target(args):
    """The file and the address to restore it to, or an exit that says what to pass. Sends nothing."""
    p = argparse.ArgumentParser(prog="restore.py", description="Load a backup into a memory function.")
    p.add_argument("file")
    p.add_argument("--to", metavar="ADDRESS", help="the memory function to restore into, such as http://127.0.0.1:8000")
    p.add_argument("--live", action="store_true", help="allow the live project as the address")
    a = p.parse_args(args)
    if not a.to:
        sys.exit("Nothing was sent. Say where to restore: --to <address of the memory function>.")
    url = urllib.parse.urlsplit(a.to)
    host = (url.hostname or "").rstrip(".")
    if url.scheme not in ("http", "https") or not host:
        sys.exit(f"Nothing was sent. --to takes an http or https address, not {a.to}.")
    live = LIVE_PROJECT in host.split(".") or host == LIVE_DOMAIN or host.endswith("." + LIVE_DOMAIN)
    if live and not a.live:
        sys.exit("Nothing was sent. That address is the live project. To restore into it, add --live.")
    return a.file, a.to.rstrip("/")


def lines(path):
    """The backup's lines, one at a time. Exits when the file doesn't decrypt and unpack to its end."""
    p = subprocess.Popen(["openssl", "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "600000", "-pass", "env:KEY", "-in", path],
                         env={**os.environ, "KEY": secret("MEMORY_BACKUP_KEY", "backup-key")},
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        with gzip.GzipFile(fileobj=p.stdout) as plain:
            yield from plain
        whole = p.wait() == 0
    except (OSError, EOFError, zlib.error):
        whole = False
    finally:
        p.stdout.close()
        p.wait()
    if not whole:
        sys.exit(f"{path} is damaged, or MEMORY_BACKUP_KEY isn't its key.")


def check(path):
    n = 0
    for n, line in enumerate(lines(path), 1):
        try:
            json.loads(line)["table"]
        except (ValueError, KeyError, TypeError):
            sys.exit(f"Nothing was sent. Line {n} of {path} isn't a row of a backup.")
    if not n:
        sys.exit(f"Nothing was sent. {path} has no rows.")


def send(url, chunk, token, totals):
    req = urllib.request.Request(f"{url}/api/v1/import", data=b"".join(chunk), method="POST",
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/x-ndjson"})
    with urllib.request.urlopen(req, timeout=120) as r:
        answer = json.load(r)
    for kind in ("imported", "skipped"):
        for table, n in answer.get(kind, {}).items():
            totals[kind][table] = totals[kind].get(table, 0) + n
    # Rows of what the owner has erased or scrubbed since the backup, which the server leaves out.
    if answer.get("withheld"):
        totals["withheld"] = totals.get("withheld", 0) + answer["withheld"]


def main(args):
    path, url = target(args)
    token = secret("MEMORY_ADMIN_TOKEN", "admin-token")
    check(path)
    totals, chunk, size = {"imported": {}, "skipped": {}}, [], 0
    for line in lines(path):
        if chunk and size + len(line) > CAP:
            send(url, chunk, token, totals)
            chunk, size = [], 0
        chunk.append(line)
        size += len(line)
    if chunk:
        send(url, chunk, token, totals)
    print(json.dumps(totals))


if __name__ == "__main__":
    main(sys.argv[1:])
