// Clyde's uninstaller, for `curl -fsSL https://heyclyde.me/uninstall | sh`. It undoes memory/supabase/functions/memory/client/install.sh:
// when that writes a new file, hook or setting, this has to learn it too. harness/test/memory/uninstall.test.ts runs one after
// the other. It is not one of the signed client files, so a change here needs no CLIENT_VERSION bump. Backslashes, backticks and
// ${ are escaped for the template.
export const UNINSTALL_SH = `#!/bin/sh
# Clyde's uninstaller. It takes off this computer what \`curl -fsSL https://heyclyde.me/install | sh\` put on it, and nothing else:
#   curl -fsSL https://heyclyde.me/uninstall | sh
# It asks nothing, needs no sign-in, and once downloaded makes no network call. Run it as often as you like. In order:
#   1. It takes the lock Clyde's own updater uses, so an update running in the background can't put the hooks back.
#   2. In Claude Code, Codex, Gemini CLI and Antigravity it removes Clyde's hooks, its MCP server and the rule between the
#      clyde:begin and clyde:end markers, and puts the app's own memory setting back to what it was before Clyde
#      (~/.config/memory/install-prior.json has it). A file it can't read is left exactly as it is, and named at the end.
#   3. Then it deletes Clyde's own files from ~/.config/memory, each by its name, so any other file there stays.
# Your Clyde account and its notes are not on this computer, and stay as they are.
set -eu
umask 077

die() { printf '%s\\n' "$* Nothing was changed." >&2; exit 1; }

# All of it is read before any of it runs, so a download cut short does nothing.
main() {
case \${HOME:-} in /*) ;; *) die "HOME doesn't name your home folder." ;; esac
# macOS has a python3 that only offers Apple's developer tools until they're installed.
command -v python3 >/dev/null 2>&1 || die "This needs python3, which isn't on this computer. Install it, then run this again."
if [ "$(command -v python3)" = /usr/bin/python3 ] && [ "$(uname)" = Darwin ] && ! xcode-select -p >/dev/null 2>&1; then
  die "This needs python3, which comes with Apple's developer tools: run xcode-select --install, then run this again."
fi
python3 -IB -c 'import json' >/dev/null 2>&1 </dev/null || die "This needs python3, and the python3 on this computer doesn't start. Fix it, then run this again."

# -I: nothing in the folder this runs from, or in PYTHONPATH, is loaded. -B: Python leaves no cache of its own behind. exec: the
# shell becomes Python, so a closed terminal or a kill reaches the one process that holds the lock.
exec python3 -IB - <<'PY'
import errno, fcntl, json, os, re, signal, stat, subprocess, sys, tempfile, time
from pathlib import Path

HOME = Path(os.environ["HOME"])
DIR = HOME / ".config/memory"
sys.stdout.reconfigure(errors="backslashreplace")
sys.stderr.reconfigure(errors="backslashreplace")

# A hook is Clyde's when it runs one of Clyde's scripts from where the installer puts them, now or before, in this home folder.
# A script of the user's own can have a name like memory-hook too, so a name alone says nothing.
OURS = re.compile(r"(?:~|\\$HOME|\\$\\{HOME\\}|" + "|".join(re.escape(h) for h in sorted({str(HOME), os.path.realpath(HOME)})) + r")[\\x22\\x27]?/+\\.config/+"
    r"(?:memory/+(?:memory-hook|gemini-hook|clyde-hook\\.sh|clyde-gate\\.sh|clyde-guard\\.sh)|kb/+kb-hook)(?![\\w.-])"
    r"|curl[^\\n]*https?://(?:(?:[\\w-]+\\.)*heyclyde\\.me|wlhlncmgjqyidosunugv\\.supabase\\.co/functions/v1/memory)/messages/codex")
CLYDE = re.compile(r"https?://([\\w-]+\\.)*heyclyde\\.me(?![\\w.-])|/functions/v1/memory(?![\\w-])")
NAMES = ("clyde", "memory", "kb")  # what the installer has named Clyde's MCP server, now and before
BEGIN, END = "<!-- clyde:begin -->", "<!-- clyde:end -->"

done, left, told, failed = [], [], [], []
stuck = []  # the hook configs that may still run clyde-hook.sh, since they couldn't be changed

class Leave(Exception):
    """Why a file stays exactly as it is."""

class Stopped(BaseException):
    """Ctrl-C, a kill, or a closed terminal."""

SIGNALS = {signal.SIGINT, signal.SIGTERM, signal.SIGHUP}
def on_signal(number, frame):
    for s in SIGNALS:
        signal.signal(s, signal.SIG_IGN)  # one is enough, and the lock still has to go
    raise Stopped(number)
for s in SIGNALS:
    if signal.getsignal(s) != signal.SIG_IGN:  # nohup, for one, asks for that
        signal.signal(s, on_signal)

def show(path):
    text = str(path)
    return "~" + text[len(str(HOME)):] if text.startswith(str(HOME) + "/") else text

# The lock that memory-hook --update takes: the kernel's on the folder, and the folder update.lock for updaters that know only
# that one, which is dead after 10 minutes. An update that has it is waited for.
LOCKED = False
def take_lock():
    global LOCKED
    try:
        fd = os.open(DIR, os.O_RDONLY)
    except (FileNotFoundError, NotADirectoryError):
        return  # no folder, so no updater
    except OSError as e:
        sys.exit(f"{show(DIR)} could not be opened ({e.strerror}). Nothing was changed.")
    lock = DIR / "update.lock"
    try:
        wait = float(os.environ.get("CLYDE_UNINSTALL_WAIT") or 180)
    except ValueError:
        wait = 180.0
    until, said, held = time.monotonic() + wait, False, False
    while True:
        try:
            if not held:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise FileExistsError
                except OSError:
                    pass  # some network disks have no such lock, and the folder is all there is
                held = True
            try:
                if time.time() - os.lstat(lock).st_mtime > 600:
                    os.rmdir(lock)
            except OSError:
                pass
            # A signal waits until it is written down that the folder is ours to remove.
            signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
            try:
                os.mkdir(lock)
                LOCKED = True
            finally:
                signal.pthread_sigmask(signal.SIG_UNBLOCK, SIGNALS)
            return
        except FileExistsError:
            pass
        except OSError as e:
            sys.exit(f"{show(DIR)} could not be locked ({e.strerror}). Nothing was changed.")
        if time.monotonic() >= until:
            sys.exit("Clyde is still updating itself on this computer. Nothing was changed. Run this again in 10 minutes.")
        if not said:
            print("Clyde is updating itself. Waiting for that to finish...", flush=True)
            said = True
        time.sleep(0.2)

def drop_lock():
    global LOCKED
    signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    try:
        if LOCKED:
            os.rmdir(DIR / "update.lock")
        LOCKED = False
    except OSError:
        pass
    finally:
        signal.pthread_sigmask(signal.SIG_UNBLOCK, SIGNALS)

# --- Reading and writing the apps' files ---

def read(path):
    try:
        with open(path, encoding="utf-8", newline="") as f:
            return f.read()
    except ValueError:
        raise Leave("is not UTF-8 text")

def swap(path, was, text):
    """Moves a whole new file over the old one, unless an app has written to it since it was read. A link stays a link, and the
    file keeps its mode and owner."""
    real = Path(os.path.realpath(path))
    st = real.stat()
    fd, tmp = tempfile.mkstemp(dir=real.parent, prefix=f".{real.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as out:
            out.write(text)
        if st.st_uid != os.geteuid():
            os.chown(tmp, st.st_uid, st.st_gid)
        os.chmod(tmp, stat.S_IMODE(st.st_mode))
        if read(path) != was:
            return False
        os.replace(tmp, real)
        return True
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

def was_here(path):
    """Whether the file was there before Clyde: True, False, or None when no one wrote it down."""
    return None if CREATED is None else str(path.relative_to(HOME)) not in CREATED

def edit(path, change):
    """change(text) is the new text, or None when nothing in it is Clyde's. A file that held only what the installer wrote
    goes, unless it was there before."""
    for _ in range(20):
        if not path.exists():
            return False
        text = read(path)
        new = change(text)
        if new is None or new == text:
            return False
        if new.strip() in ("", "{}") and not path.is_symlink() and not was_here(path):
            if read(path) == text:
                path.unlink()
                return True
        elif swap(path, text, new):
            return True
        time.sleep(0.05)
    raise OSError(errno.EBUSY, "it kept changing while this ran")

def edit_json(path, change):
    """change(doc) edits the parsed file and says whether it did."""
    def text_change(text):
        try:
            doc = json.loads(text) if text.strip() else {}
        except (ValueError, RecursionError):
            raise Leave("is not valid JSON")
        if not isinstance(doc, dict):
            raise Leave("is not a JSON object")
        if not change(doc):
            return None
        out = json.dumps(doc, indent=2, ensure_ascii=False) + "\\n"
        try:
            out.encode("utf-8")
        except UnicodeEncodeError:
            out = json.dumps(doc, indent=2) + "\\n"
        return out
    return edit(path, text_change)

def step(path, what, run, hooks=False, comments=False):
    """One file on its own, so one that can't be edited stops nothing else. True when it is as it should be. hooks: it is a
    hook config. comments: its app reads it with comments in it, which this can't."""
    try:
        if run():
            done.append(f"{show(path)}: {what}")
        return True
    except Leave as e:
        left.append(f"{show(path)} {e}.")
        if comments:
            stuck.append(path)
    except OSError as e:
        left.append(f"{show(path)} could not be changed ({e.strerror}).")
        failed.append(path)
        if hooks:
            stuck.append(path)
    return False

# --- What the installer saved ---

def load_prior():
    try:
        doc = json.loads(read(DIR / "install-prior.json"))
        return doc if isinstance(doc, dict) else {}
    except (Leave, OSError, ValueError):
        return {}

def prior(app, key):
    """{"had_key": ..., "value": ...}, or None when it was never saved."""
    table = PRIOR.get(app)
    was = table.get(key) if isinstance(table, dict) else None
    return was if isinstance(was, dict) and isinstance(was.get("had_key"), bool) else None

def saved(name):
    try:
        return read(DIR / name).strip()
    except (Leave, OSError):
        return ""

def own(text):
    """An MCP entry that is Clyde's: it names Clyde's server, or the server or token this computer was set up with."""
    return bool(CLYDE.search(text)) or any(len(x) >= 12 and x in text for x in MINE)

# --- Hooks ---

def ours(h):
    return isinstance(h, dict) and bool(OURS.search(str(h.get("command", ""))))

def strip(groups):
    """Each group minus our entries. A group goes only when that leaves it empty."""
    kept = []
    for g in groups:
        if ours(g):
            continue
        if isinstance(g, dict) and isinstance(g.get("hooks"), list):
            mine = [h for h in g["hooks"] if not ours(h)]
            if g["hooks"] and not mine:
                continue
            g = {**g, "hooks": mine}
        kept.append(g)
    return kept

def clean(table):
    """Strips our entries from every event in table, and says whether there were any. An event goes when that leaves it empty."""
    found = False
    for event in list(table):
        if isinstance(table[event], list):
            rest = strip(table[event])
            if rest != table[event]:
                found = True
                if rest:
                    table[event] = rest
                else:
                    del table[event]
    return found

def unhook(doc):
    """Our hooks out of a Claude Code, Codex or Gemini CLI settings file."""
    found = clean(doc)  # an old installer left Codex groups at the top level
    hooks = doc.get("hooks")
    if isinstance(hooks, dict) and clean(hooks):
        found = True
        if not hooks:
            del doc["hooks"]
    return found

def unhook_antigravity(doc):
    """Antigravity names its hook groups, so a group of ours goes with its name."""
    found = False
    for name in list(doc):
        group = doc[name]
        if isinstance(group, dict) and clean(group):
            found = True
            if not any(isinstance(v, (list, dict)) for v in group.values()):
                del doc[name]
    return found

def unserve(doc):
    """Clyde's MCP server out of mcpServers. One of the same name that is someone else's stays."""
    servers = doc.get("mcpServers")
    if not isinstance(servers, dict):
        return False
    gone = [k for k in NAMES if k in servers and own(json.dumps(servers[k]))]
    for k in gone:
        del servers[k]
    if gone and not servers:
        del doc["mcpServers"]
    return bool(gone)

def other_servers(path, doc):
    servers = doc.get("mcpServers")
    for k in servers if isinstance(servers, dict) else ():
        if k not in NAMES and CLYDE.search(json.dumps(servers[k])):
            told.append(f"{show(path)} has an MCP server named {k} that points at Clyde. The installer didn't add it, so it stays.")

# --- Claude Code ---

def claude():
    path = HOME / ".claude.json"
    def servers(doc):
        found = unserve(doc)
        others[:] = [doc]
        return found
    others = []
    step(path, "removed Clyde's MCP server", lambda: edit_json(path, servers))
    for doc in others:
        other_servers(path, doc)

    path, key = HOME / ".claude/settings.json", "autoMemoryEnabled"
    said = []
    def settings(doc):
        said.clear()
        found = unhook(doc)
        if doc.get(key) is False:
            was = prior("claude", key)
            if was and was["had_key"]:
                doc[key] = was.get("value")
                back = json.dumps(doc[key])
                said.append(f"Claude Code's own memory: {key} is {back}, as it was before Clyde.")
                return found or doc[key] is not False
            if was or found:
                del doc[key]
                said.append(f"Claude Code's own memory: {key} is no longer set, as it was before Clyde." if was else
                    f"Claude Code's own memory is back to its default, which is on. There is no record of what {key} was before Clyde, so if you had it off yourself, turn it off again.")
                return True
        return found
    ok = step(path, "removed Clyde's hooks", lambda: edit_json(path, settings), hooks=True)
    if ok:
        told.extend(said)
    return ok

# --- Codex ---

# Python before 3.11 has no TOML reader, so this is the installer's: just enough TOML to tell tables, keys and comments apart.
KEY = re.compile(r"""\\s*(?:([A-Za-z0-9_-]+)|"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')\\s*""")
VALUE = re.compile(r"""true\\b|false\\b|[+-]?(?:\\d|inf\\b|nan\\b)|["'\\[{]""")

def names(s):
    """The dotted name that s starts with, and where it ends."""
    out, at = [], 0
    while True:
        m = KEY.match(s, at)
        if not m:
            return out, at
        out.append(next(g for g in m.groups() if g is not None))
        at = m.end()
        if s[at:at + 1] != ".":
            return out, at
        at += 1

def value_end(lines, i):
    """The line after the value that starts on line i, which goes on while a bracket or a long string is open, and whether it
    was closed."""
    depth, quote = 0, ""
    while i < len(lines):
        s, j = lines[i], 0
        while j < len(s):
            c = s[j]
            if quote:
                if c == "\\\\" and quote[0] == '"':
                    j += 2
                elif s.startswith(quote, j):
                    j += len(quote)
                    while len(quote) == 3 and s[j:j + 1] == quote[0]:
                        j += 1
                    quote = ""
                else:
                    j += 1
            elif c == "#":
                break
            elif c in "\\"'":
                quote = c * 3 if s.startswith(c * 3, j) else c
                j += len(quote)
            else:
                depth += (c in "[{") - (c in "]}")
                j += 1
        i += 1
        if len(quote) == 1:
            return i, False
        if not quote and depth <= 0:
            return i, depth == 0
    return i, False

def statements(lines):
    """(first line, line after, the table it is in, its own name, is it a table header) for each table and key."""
    out, table, i = [], [], 0
    while i < len(lines):
        s, first = lines[i].strip(), i
        if not s or s.startswith("#"):
            i += 1
        elif s.startswith("["):
            wide = 2 if s.startswith("[[") else 1
            table, at = names(s[wide:])
            if not table or not re.match(r"\\]{%d}\\s*(#.*)?$" % wide, s[wide + at:]):
                raise Leave("is not valid TOML")
            i += 1
            out.append((first, i, table, [], True))
        else:
            own_name, at = names(s)
            i, closed = value_end(lines, i)
            if not own_name or s[at:at + 1] != "=" or not VALUE.match(s[at + 1:].lstrip()) or not closed:
                raise Leave("is not valid TOML")
            out.append((first, i, table, own_name, False))
    return out

def check_toml(text):
    try:
        import tomllib
    except ImportError:
        return
    try:
        tomllib.loads(text)
    except ValueError:
        raise Leave("is not valid TOML")

def runs(node):
    """Whether any hook in this parsed config, however deep, is ours."""
    todo = [node]
    while todo:
        n = todo.pop()
        if ours(n):
            return True
        todo.extend(n.values() if isinstance(n, dict) else n if isinstance(n, list) else ())
    return False

def plain(text):
    """JSON text as its strings read, so a quoted path or an accent in it is the one the shell sees."""
    text = re.sub(r"\\\\(?:u([0-9a-fA-F]{4})|(.))", lambda m: chr(int(m[1], 16)) if m[1] else {"n": "\\n", "t": "\\t"}.get(m[2], m[2]), text)
    return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")

def runs_clyde(text):
    """Whether a hook config's text has a hook of ours, as well as can be told when it isn't valid JSON."""
    try:
        return runs(json.loads(text))
    except (ValueError, RecursionError):
        return bool(OURS.search(plain(text)))

def codex():
    config, hooks = HOME / ".codex/config.toml", HOME / ".codex/hooks.json"
    try:
        hooked = hooks.exists() and runs_clyde(read(hooks))
    except (Leave, OSError):
        hooked = False
    said = []

    def change(text):
        said.clear()
        check_toml(text)
        crlf = "\\r\\n" in text and "\\n" not in text.replace("\\r\\n", "")
        lines = (text.replace("\\r\\n", "\\n") if crlf else text).split("\\n")
        found = False
        for name in NAMES:
            want, parts = ["mcp_servers", name], []
            for first, end, table, key, header in statements(lines):
                if table[:2] == want:
                    if header:
                        parts.append([first, end])
                    else:
                        parts[-1][1] = end
                elif (table + key)[:2] == want or (table + key == ["mcp_servers"] and not header):
                    if own("\\n".join(lines[first:end])):
                        raise Leave(f"has Clyde's MCP server in a form this does not edit. Remove {name} from mcp_servers by hand")
            body = "\\n".join(l for a, b in parts for l in lines[a:b] if not l.strip().startswith("#"))
            if not parts or not own(body):
                continue
            found = True
            for first, end in reversed(parts):
                while end < len(lines) and not lines[end].strip():
                    end += 1
                del lines[first:end]

        changed, unknown = found, []
        for section, key in (("features", "memories"), ("memories", "use_memories"), ("memories", "generate_memories")):
            # The installer only ever writes key = false in a table of its own, so any other form is the user's.
            at = next((a for a, b, t, k, h in statements(lines) if not h and t == [section] and k == [key]), None)
            m = at is not None and re.match(r"(.*?=\\s*)false(\\s*(?:#.*)?)$", lines[at])
            if not m:
                continue
            was = prior("codex", f"{section}.{key}")
            if was and was["had_key"]:
                if was.get("value") is True:
                    lines[at] = m[1] + "true" + m[2]
                    changed = True
                said.append(f"Codex's own memory: {section}.{key} is {json.dumps(bool(was.get('value')))}, as it was before Clyde.")
                continue
            if not was and not (found or hooked):
                continue
            del lines[at]
            changed = True
            if was:
                said.append(f"Codex's own memory: {section}.{key} is no longer set, as it was before Clyde.")
            else:
                unknown.append(f"{section}.{key}")
            # The table goes too when the installer made it, or nobody knows and nothing is left in it.
            if not (was and was.get("had_table", True)):
                for i, l in enumerate(lines):
                    if l.strip().startswith("[") and not l.strip().startswith("[[") and names(l.strip()[1:])[0] == [section]:
                        end = i + 1
                        while end < len(lines) and not lines[end].strip():
                            end += 1
                        if "#" not in l and (end == len(lines) or lines[end].strip().startswith("[")):
                            del lines[i:end]
                        break
        if unknown:
            said.append(f"Codex's own memory is back to its default. There is no record of what {', '.join(unknown)} said before Clyde, so if you had it off yourself, turn it off again.")
        if not changed:
            return None
        text = "\\n".join(lines).strip("\\n")
        text = text + "\\n" if text.strip() else ""
        check_toml(text)
        return text.replace("\\n", "\\r\\n") if crlf else text

    ok = step(config, "removed Clyde's MCP server and its memory settings", lambda: edit(config, change))
    if ok:
        told.extend(said)
    # Hooks that stay would make the next run take a false in config.toml for Clyde's, so what was saved has to stay too.
    return step(hooks, "removed Clyde's hooks", lambda: edit_json(hooks, unhook), hooks=True) and ok

# --- Gemini CLI and Antigravity ---

def gemini_extension(ext, name):
    """The extension the installer made: its manifest and its hooks, and the folder once that empties it."""
    manifest, hooks = ext / "gemini-extension.json", ext / "hooks/hooks.json"
    def doc(path):
        try:
            d = json.loads(read(path))
            return d if isinstance(d, dict) else {}
        except (Leave, OSError, ValueError):
            return {}
    was, runs = doc(manifest), doc(hooks)
    servers = was.get("mcpServers")
    server = servers.get(name) if isinstance(servers, dict) else None
    hooked = runs_clyde(json.dumps(runs))
    # Only an extension of that name with Clyde's own server in it is the installer's. A hook of Clyde's in someone else's goes
    # alone.
    if was.get("name") != name or not (server and own(json.dumps(server))):
        if hooked:
            return edit_json(hooks, unhook)
        if name == "clyde" and (manifest.exists() or hooks.exists()):
            raise Leave("doesn't look like the one the installer made, so it stays")
        return False
    # Gemini CLI's own installer, a link or a checkout put this one there, and only its hooks are ours to take.
    if ext.is_symlink() or os.path.lexists(ext / ".gemini-extension-install.json") or os.path.lexists(ext / ".git"):
        told.append(f"{show(ext)} was added with Gemini CLI, so it stays, without Clyde's hooks. To remove it: gemini extensions uninstall {name}")
        return edit_json(hooks, unhook)
    if hooks.exists():
        edit_json(hooks, unhook)
        if not doc(hooks):
            hooks.unlink() if hooks.exists() else None
    manifest.unlink()
    for d in (ext / "hooks", ext):
        try:
            d.rmdir()
        except OSError:
            pass
    if ext.exists():
        told.append(f"{show(ext)} has files the installer didn't put there, so the folder stays.")
    return True

def gemini():
    for name in ("clyde", "memory"):
        ext = HOME / ".gemini/extensions" / name
        step(ext, "removed Clyde's extension or its hooks", lambda: gemini_extension(ext, name), hooks=True)
    # Gemini CLI allows comments in this file, and the installer only ever removed old entries from it.
    path = HOME / ".gemini/settings.json"
    def run():
        text = read(path) if path.exists() else ""
        if not (runs_clyde(text) or own(text)):
            return False
        return edit_json(path, lambda doc: bool(unhook(doc) | unserve(doc)))
    step(path, "removed Clyde's old entries", run, hooks=True, comments=True)

def antigravity():
    path = HOME / ".gemini/config/mcp_config.json"
    step(path, "removed Clyde's MCP server", lambda: edit_json(path, unserve))
    path = HOME / ".gemini/config/hooks.json"
    step(path, "removed Clyde's hooks", lambda: edit_json(path, unhook_antigravity), hooks=True)

# --- The Clyde rule ---

# The installer writes each marker at the start of a line of its own. One inside a sentence is someone writing about them.
OPEN, CLOSE = "^" + re.escape(BEGIN) + r"[ \\t]*\\r?$", "^" + re.escape(END)
BLOCK = re.compile(OPEN + "(?:(?!" + OPEN + ").)*?" + CLOSE + r"(?:\\r?\\n)?", re.S | re.M)

def unrule(text):
    m = BLOCK.search(text)
    if not m:
        return None
    while m:
        before, after = text[:m.start()], text[m.end():]
        if not after.strip():
            # The installer put one blank line above the rule.
            eol = "\\r\\n" if "\\r\\n" in before else "\\n"
            text = before.rstrip("\\r\\n") + eol if before.strip() else ""
        else:
            if not before.strip() or re.search(r"\\n\\r?\\n$", before):
                after = re.sub(r"^(?:\\r?\\n)+", "", after)
            text = before + after
        m = BLOCK.search(text)
    return text

def rules():
    for name in (".claude/CLAUDE.md", ".codex/AGENTS.md", ".gemini/GEMINI.md"):
        path = HOME / name
        if not step(path, "removed the Clyde rule", lambda: edit(path, unrule)):
            continue  # it is named already, with why
        try:
            text = read(path) if path.exists() else ""
        except (Leave, OSError):
            continue
        if re.search(OPEN + "|" + CLOSE, text, re.M):
            told.append(f"{show(path)} has only one of the two Clyde markers, so nobody can say where the rule ends. Remove it by hand.")
        elif re.search(r"(?m)^## Clyde[ \\t]*\\r?$|Clyde is your only memory|Clyde MCP tools", text):
            told.append(f"{show(path)} still has instructions about Clyde outside the installer's markers. They stay, since they may be yours. Remove them by hand if you don't want them.")

# --- Clyde's own files ---

# Every name that install.sh, memory-hook and clyde-hook.sh write in ~/.config/memory, and that earlier releases did. The scripts
# go first. install-prior.json goes last, so a run cut short can still put the settings back.
FILES = ("memory-hook", "clyde-hook.sh", "clyde-gate.sh", "clyde-guard.sh", "gemini-hook", "token", "url", "computer", "device",
    "device-id", "hooks", "claude-mode", "codex-retrust", "signing-pub.pem", "update-failed", "update.log",
    "clyde-wake.mjs", "wake-host.json", "clyde-wake.log", "clyde-wake.log.1")
HALF = re.compile(r"\\.(?:memory-hook|signing-pub|clyde-hook\\.sh|clyde-gate\\.sh|clyde-wake\\.mjs|install-prior)\\.\\w{6}|wake-host\\.json\\.[0-9a-f-]{36}|\\.(?:install-prior\\.json|clyde-hook\\.sh)\\.\\w{8}")
FETCHED = ("manifest", "manifest.sig", "manifest.b64", "install.sh", "memory-hook", "claude-settings.json", "codex-hooks.json",
    "signing-pub.pem", "gemini-hook", "gemini-hooks.json", "gemini-extension.json", "antigravity-mcp.json", "clyde-hook.sh",
    "clyde-gate.sh", "clyde-rule.md", "antigravity-hooks.json", "clyde-wake.mjs")
SPOOL = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}\\.jsonl(?:\\.1)?")
STATE = re.compile(r"\\.?(?:[0-9a-f]{24}|registered-.+|paseo-.+|subagents|signed-out)\\.(?:json|registered)(?:\\.\\w{8})?")

def remove(path):
    """One file or link, never a folder."""
    try:
        if stat.S_ISDIR(os.lstat(path).st_mode):
            return False
        os.unlink(path)
        return True
    except FileNotFoundError:
        return False
    except OSError as e:
        left.append(f"{show(path)} could not be deleted ({e.strerror}).")
        failed.append(path)
        return False

def empty(folder, mine):
    """The files in a folder of Clyde's that mine(name) knows, then the folder if nothing else was in it."""
    try:
        st = os.lstat(folder)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid():
            return False
        for name in os.listdir(folder):
            if mine(name):
                remove(folder / name)
        os.rmdir(folder)
        return True
    except OSError:
        return False

# What stays at clyde-hook.sh while an app's config still runs it. The real one, with its token and server gone, would go on
# asking the agent to register, which it no longer can.
QUIET = """#!/bin/sh
# Clyde is uninstalled. An app's hook config that couldn't be changed still runs this file, so it stays and does nothing.
cat >/dev/null 2>&1
case \${1:-}:\${2:-} in
  antigravity:Stop|antigravity:PreToolUse) echo '{"decision":"allow"}' ;;
  antigravity:*|gemini:*|codex:Stop) echo '{}' ;;
esac
exit 0
"""

def quiet_hook():
    """clyde-hook.sh made to do nothing, when there is one and an app may still run it. True when it stays. A new file takes its
    name, so when it is a link, the link goes and the file it named is not touched."""
    path = DIR / "clyde-hook.sh"
    if not stuck or not os.path.lexists(path):
        return False
    try:
        fd, tmp = tempfile.mkstemp(dir=DIR, prefix=".clyde-hook.sh.")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as out:
                out.write(QUIET)
            os.chmod(tmp, 0o700)
            os.replace(tmp, path)
        finally:
            if os.path.lexists(tmp):
                os.unlink(tmp)
        told.append(f"{show(path)} stays, but does nothing now, since {', '.join(map(show, stuck))} may still run it. The next run deletes it, once that file can be changed.")
    except OSError:
        told.append(f"{show(path)} stays as it is, since {', '.join(map(show, stuck))} may still run it.")
    return True

def quietly(*command):
    try:
        return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False

def wake_service():
    label, script = "me.heyclyde.wake", str(DIR / "clyde-wake.mjs")
    agent, unit = HOME / f"Library/LaunchAgents/{label}.plist", HOME / ".config/systemd/user/clyde-wake.service"
    for path, stop in ((agent, ("launchctl", "bootout", f"gui/{os.getuid()}/{label}")), (unit, ("systemctl", "--user", "disable", "--now", unit.name))):
        try:
            if script.replace("%", "%%" if path == unit else "%") not in path.read_text(encoding="utf-8"):
                continue
        except (OSError, ValueError):
            continue
        quietly(*stop)
        if remove(path):
            done.append(f"{show(path)}: stopped and removed Clyde's wake service")
        if path == unit:
            remove(unit.parent / "default.target.wants" / unit.name)
            quietly("systemctl", "--user", "daemon-reload")

def own_files(keep_prior):
    token = os.path.lexists(DIR / "token")
    gone = 0
    kept = quiet_hook()
    for name in FILES:
        if not (kept and name == "clyde-hook.sh"):
            gone += remove(DIR / name)
    try:
        here = sorted(os.listdir(DIR))
    except OSError:
        here = []
    for name in here:
        if HALF.fullmatch(name):
            gone += remove(DIR / name)
        # What an update that was killed had fetched. It fetches the manifest first.
        elif re.fullmatch(r"update\\.\\w{6}", name) and os.path.lexists(DIR / name / "manifest"):
            gone += empty(DIR / name, FETCHED.__contains__)
    gone += empty(DIR / "hook-state", STATE.fullmatch)
    gone += empty(DIR / "wakes", SPOOL.fullmatch)
    # Where clyde-hook.sh keeps that state when it can't write in ~/.config/memory.
    temp, uid = Path(tempfile.gettempdir()), os.getuid()
    try:
        spare = [n for n in os.listdir(temp) if re.fullmatch(r"clyde-hook-%d(?:-\\w{8})?" % uid, n)]
    except OSError:
        spare = []
    for name in spare:
        gone += empty(temp / name, STATE.fullmatch)
    if not keep_prior:
        gone += remove(DIR / "install-prior.json")
    if gone:
        done.append(f"{show(DIR)}: deleted Clyde's own files" + (", with this computer's token" if token else ""))

def keep_only(apps):
    """install-prior.json for a next run, with only the apps this one couldn't put back."""
    path = DIR / "install-prior.json"
    doc = {k: v for k, v in PRIOR.items() if k == "created" or k in apps}
    try:
        swap(path, read(path), json.dumps(doc, indent=2) + "\\n")
    except (Leave, OSError):
        pass

def main():
    global PRIOR, CREATED, MINE
    try:
        take_lock()
        PRIOR = load_prior()
        made = PRIOR.get("created")
        CREATED = set(map(str, made)) if isinstance(made, list) else None
        MINE = [saved("url"), saved("token")]
        # Every app lets go of clyde-hook.sh before the script itself goes.
        again = [app for app, run in (("claude", claude), ("codex", codex)) if not run() and app in PRIOR]
        gemini()
        antigravity()
        rules()
        wake_service()
        if again:
            keep_only(again)
            told.append(f"{show(DIR / 'install-prior.json')} stays, since it says what your memory settings were before Clyde. The next run needs it.")
        own_files(bool(again))
    finally:
        drop_lock()
    try:
        rest = sorted(os.listdir(DIR))
        if not rest:
            os.rmdir(DIR)
        else:
            theirs = [n for n in rest if n != "install-prior.json" and not (stuck and n == "clyde-hook.sh")]
            if theirs:
                told.append(f"{show(DIR)} stays, with the files in it that aren't the installer's: {', '.join(theirs)}.")
    except OSError:
        pass
    # The folders the installer made, deepest first, when nothing else has moved in.
    for name in sorted(CREATED or (), key=len, reverse=True):
        path = HOME / name
        if name in (".config", ".claude", ".codex", ".gemini", ".gemini/extensions", ".gemini/config") and not path.is_symlink():
            try:
                path.rmdir()
            except OSError:
                pass

    if done:
        print("Clyde is off this computer" + (", except for the files named below." if left else "."))
        print("\\nChanged:")
        for line in done:
            print(f"  - {line}")
    elif not left:
        print("Nothing of Clyde's installer was found on this computer, so nothing was changed.")
    if told:
        print("\\nGood to know:")
        for line in told:
            print(f"  - {line}")
    if left:
        print("\\nLeft exactly as they were:")
        for line in left:
            print(f"  - {line}")
        print("  Clyde's entries may still be in them. Fix each one, then run this again, or remove the entries by hand.")
    print("""
Not touched, if you have them:
  - the Clyde plugin or extension you added inside an app (Claude, Antigravity, Orca, Paseo), and the Clyde connector on claude.ai
  - the Clyde sign-ins that Gemini CLI, Antigravity and other apps keep for themselves
  - your Clyde account and its notes, which are at https://heyclyde.me""")
    if done:
        print("\\nRestart Claude Code, Codex, Gemini CLI and Antigravity, so none still runs with Clyde's hooks. Codex may ask you to trust your own hooks again.")
    return 1 if failed else 0

try:
    sys.exit(main())
except Stopped as e:
    try:
        print("\\nStopped. Run this again to finish.", file=sys.stderr, flush=True)
    except OSError:
        pass  # the terminal is gone
    sys.exit(128 + e.args[0])
PY
}
main "$@"
`;
