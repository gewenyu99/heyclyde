#!/bin/sh
# Clyde's one-command setup. It connects this computer's Claude Code, Codex, Gemini CLI and Antigravity to Clyde, and installs
# the hooks that make Clyde each agent's only memory. No checkout needed:
#   curl -fsSL https://heyclyde.me/install | sh
# (https://memory.heyclyde.me/install serves the same file.) A computer with no token signs in with a link to an allowed
# email, opened on any device. The link's page asks for the code shown here, and then this computer gets a token of its own,
# named after it (or MEMORY_DEVICE). MEMORY_EMAIL
# names the email, so the installer asks nothing. On a work computer, set MEMORY_HOOKS=metadata so Clyde keeps no prompts or
# tool output from its hooks. Rerun it any time: it replaces only its own entries (the old memory and kb ones too, each known
# by the path or address it runs, never by its name alone), keeps the user's own, and a rerun on a computer that is already set
# up changes nothing. It checks for what it needs first, and writes nothing until the sign-in is done.
#
# What it leaves, in each app it finds:
#   - an MCP server named "clyde" at https://heyclyde.me/mcp, and no "memory" or "kb" one. Claude Code and Codex get the
#     device token in the entry. Gemini CLI (the clyde extension in ~/.gemini/extensions/clyde) and Antigravity
#     (~/.gemini/config/mcp_config.json) sign in through OAuth. MEMORY_CLAUDE=plugin or MEMORY_CLAUDE=connector leaves Claude
#     Code's MCP server to the Clyde plugin or the claude.ai connector, so there is one, and keeps the hooks. The choice is
#     saved in ~/.config/memory/claude-mode, so a plain rerun keeps it.
#   - ~/.config/memory/clyde-hook.sh, and its entries merged into the app's hook config: one line when a turn starts
#     (register, recall) and at most one ask when it ends (save). No tool call is refused, held or added to. Older entries go
#     when they run memory-hook, gemini-hook, clyde-gate.sh or clyde-guard.sh from ~/.config/memory, ~/.config/kb/kb-hook, or
#     curl on Clyde's own /messages/codex. A user's own hook with a name like those stays.
#   - the app's own memory off: Claude Code's autoMemoryEnabled false, Codex's [features] memories = false. What those said
#     before is saved once in ~/.config/memory/install-prior.json, with the files that weren't there yet, so
#     `curl -fsSL https://heyclyde.me/uninstall | sh` can put them back. No rerun or update changes what it already says.
#   - the Clyde rule in ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md and ~/.gemini/GEMINI.md, between clyde:begin and clyde:end
#     markers that each start a line, so a rerun replaces it instead of adding it twice. In an older "## Clyde" section with no
#     markers, the lines of the old rule go and anything else stays.
# ~/.config/memory/computer is this computer's own id, so a new sign-in keeps its name, which is in ~/.config/memory/device.
# The token lands in ~/.config/memory/token, ~/.claude.json and ~/.codex/config.toml, all readable by you only.
#
# It also saves Clyde's public signing key to ~/.config/memory/signing-pub.pem and installs memory-hook, the updater. When the
# server says a newer client is out, clyde-hook.sh starts `memory-hook --update`, which installs only files signed by that
# key (R31) and runs `install.sh --update` beside them. That asks nothing and keeps the token: it replaces the scripts and
# merges the hook configs, only for the apps that already run one of Clyde's hooks or have its Gemini CLI extension. It
# reads the server from ~/.config/memory/url only, and only over https.
set -eu
DIR=$HOME/.config/memory
if [ "${1:-}" = --update ]; then UPDATE=1; else UPDATE=; fi
if [ -n "$UPDATE" ]; then
  URL=$(cat "$DIR/url" 2>/dev/null || true)
  case $URL in https://?*) ;; *) echo "install.sh --update: $DIR/url holds no https server." >&2; exit 1 ;; esac
else
  URL=${MEMORY_URL:-https://memory.heyclyde.me}
fi
# The Supabase function's own address is the same server as memory.heyclyde.me, which every app should name instead (an
# environment that still exports it as MEMORY_URL otherwise wires every app to the raw address).
case $URL in
  https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory|https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory/) URL=https://memory.heyclyde.me ;;
esac
# The MCP URL every app gets. Clyde's own server answers it at heyclyde.me; any other server (a test's) at its own /mcp.
case $URL in
  https://memory.heyclyde.me) MCP_URL=${CLYDE_MCP_URL:-https://heyclyde.me/mcp} ;;
  *) MCP_URL=${CLYDE_MCP_URL:-$URL/mcp} ;;
esac
DEVICE=${MEMORY_DEVICE:-$(hostname -s 2>/dev/null | tr 'A-Z' 'a-z' | tr -c 'a-z0-9._\n-' '-')}
FILES="memory-hook claude-settings.json codex-hooks.json signing-pub.pem gemini-hook gemini-hooks.json gemini-extension.json antigravity-mcp.json clyde-hook.sh clyde-gate.sh clyde-rule.md antigravity-hooks.json clyde-wake.mjs"
# The files that releases before 20261117.1 didn't have. A memory-hook that old fetches and verifies only the others, so an
# update it runs fetches these itself and checks each against the manifest it verified.
NEWER="clyde-hook.sh clyde-gate.sh clyde-rule.md antigravity-hooks.json clyde-wake.mjs"

umask 077

# Ends with one plain line. SAVED says what was kept, once anything was written.
SAVED=
AGAIN="run the install command again."
die() { printf '%s\n' "$*${SAVED:- Nothing was changed.}" >&2; exit 1; }
stopped() {
  trap '' INT TERM HUP
  if [ -n "$SAVED" ]; then echo "Stopped partway. Run the install command again to finish." >&2; else echo "Stopped. Nothing was changed." >&2; fi
  exit 130
}
[ -n "$UPDATE" ] || trap stopped INT TERM HUP

# What this needs, before anything else. macOS has a python3 that only offers Apple's developer tools until they're installed,
# and refuses with status 69 until their license is accepted.
command -v curl >/dev/null 2>&1 || die "Clyde needs curl, which isn't on this computer. Install it, then $AGAIN"
command -v python3 >/dev/null 2>&1 || die "Clyde needs python3, which isn't on this computer. Install it, then $AGAIN"
if [ "$(command -v python3)" = /usr/bin/python3 ] && [ "$(uname)" = Darwin ] && ! xcode-select -p >/dev/null 2>&1; then
  die "Clyde needs python3, which comes with Apple's developer tools: run xcode-select --install, then $AGAIN"
fi
works=0
python3 -c 'import json' >/dev/null 2>&1 || works=$?
NAMING="MEMORY_DEVICE names this computer with up to 64 lowercase letters, digits, '.', '_' or '-', the first a letter or digit. Set MEMORY_DEVICE to a name like that, then $AGAIN"
# named <name>: whether the server takes it as a computer's name.
named() { python3 -c 'import re, sys; sys.exit(not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", sys.argv[1]))' "$1"; }
case $works in
  0) [ -n "$UPDATE" ] || [ -z "${MEMORY_DEVICE:-}" ] || named "$MEMORY_DEVICE" || die "$NAMING" ;;
  69) die "Clyde needs python3, which won't start until you agree to Apple's Xcode license: run sudo xcodebuild -license, then $AGAIN" ;;
  *) die "Clyde needs python3, and the python3 on this computer doesn't start. Fix it, then $AGAIN" ;;
esac
[ -n "$UPDATE" ] || case ${MEMORY_HOOKS:-full} in
  full|metadata) ;;
  *) die "MEMORY_HOOKS is full or metadata. Set one of them, then $AGAIN" ;;
esac

# ask <curl arguments>: the answer, then its HTTP status on a line of its own, 000 when there was none.
ask() { curl -sS -m 15 -w '\n%{http_code}' "$@" 2>/dev/null || true; }
status() { printf '%s' "$1" | tail -n 1; }
body() { printf '%s' "$1" | sed '$d'; }
# field <name>: that field of a JSON answer, or nothing when it has none or isn't JSON.
field() {
  python3 -c 'import json, sys
try: print(json.load(sys.stdin).get(sys.argv[1]) or "")
except Exception: pass' "$1"
}
# failed <answer> <what went wrong>: ends with why. A sentence from the server is printed as it is, on a line of its own.
failed() {
  why=$(body "$1" | field error)
  case $why in *' '*)
    printf '%s\n' "$why" >&2
    [ -z "$SAVED" ] || printf '%s\n' "${SAVED# }" >&2
    exit 1 ;;
  esac
  case $(status "$1") in
    000) die "$URL is unreachable. Check your connection, then $AGAIN" ;;
    *) die "$2 (HTTP $(status "$1")). In a few minutes, $AGAIN" ;;
  esac
}

# The files next to this script when it was run by path from a checkout (or by memory-hook, from files it verified), else
# fetched from the server. A script read from stdin, as `curl | sh` does, has no place of its own, and the directory it
# happens to run in is not to be trusted.
HERE=/nonexistent
case ${0##*/} in install.sh) HERE=$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo /nonexistent) ;; esac
if [ ! -f "$HERE/memory-hook" ]; then
  # An update installs only the files memory-hook verified and left beside this script, never anything fetched here.
  [ -z "$UPDATE" ] || { echo "install.sh --update: no memory-hook beside it to install." >&2; exit 1; }
  command -v openssl >/dev/null 2>&1 || die "Clyde needs openssl, which isn't on this computer. Install it, then $AGAIN"
  HERE=$(mktemp -d)
  trap 'rm -rf "$HERE"' EXIT
  # fetch <name> <file>
  fetch() {
    got=$(ask "$URL/install/files/$1" -o "$HERE/$2")
    [ "$(status "$got")" = 200 ] || failed "$got" "Clyde's files couldn't be fetched"
  }
  fetch manifest manifest
  fetch manifest.sig manifest.b64
  for f in $FILES; do fetch "$f" "$f"; done
  pub=$HERE/signing-pub.pem
  [ -s "$DIR/signing-pub.pem" ] && pub=$DIR/signing-pub.pem
  openssl base64 -d -A -in "$HERE/manifest.b64" -out "$HERE/manifest.sig" 2>/dev/null &&
    openssl dgst -sha256 -verify "$pub" -signature "$HERE/manifest.sig" "$HERE/manifest" >/dev/null 2>&1 ||
    { echo "install.sh: manifest signature failed to verify." >&2; exit 1; }
  for f in $FILES; do
    [ "$(awk -v n="$f" '$1 == n' "$HERE/manifest" | wc -l)" -eq 1 ] || { echo "install.sh: manifest missing $f." >&2; exit 1; }
    want=$(awk -v n="$f" '$1 == n { print $2 }' "$HERE/manifest")
    [ -n "$want" ] && [ "$(openssl dgst -sha256 "$HERE/$f" 2>/dev/null | awk '{ print $NF }')" = "$want" ] ||
      { echo "install.sh: $f did not match the signed manifest." >&2; exit 1; }
  done
fi

# A line for the person running this: on the terminal, or on stderr when there is none.
say() { { printf '%s\n' "$*" >/dev/tty; } 2>/dev/null || printf '%s\n' "$*" >&2; }

# What an MCP initialize with this token answers, as ask gives it: 200 when it's a live device token.
probe() {
  ask -X POST "$URL/mcp" -H "Authorization: Bearer $1" \
    -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
    --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"install.sh"}}}'
}

# not_here: on a computer Clyde was never on, which of the files and folders this may make aren't there yet, as a JSON list. The
# uninstaller removes those once nothing but Clyde was in them. A computer that already has Clyde answers nothing, since nobody
# can tell any more.
not_here() {
  [ ! -e "$DIR/clyde-hook.sh" ] && [ ! -e "$DIR/memory-hook" ] && [ ! -e "$DIR/install-prior.json" ] || return 0
  python3 -c 'import json, os, sys
print(json.dumps([p for p in sys.argv[2:] if not os.path.lexists(os.path.join(sys.argv[1], p))]))' "$HOME" \
    .config .claude.json .claude .claude/settings.json .claude/CLAUDE.md .codex .codex/config.toml .codex/hooks.json .codex/AGENTS.md \
    .gemini .gemini/GEMINI.md .gemini/extensions .gemini/config .gemini/config/mcp_config.json .gemini/config/hooks.json
}
# Saves that list in install-prior.json, once. $DIR is there by now.
save_not_here() {
  [ -n "$NOT_HERE" ] && [ ! -e "$DIR/install-prior.json" ] || return 0
  new=$(mktemp "$DIR/.install-prior.XXXXXX") || return 1
  printf '{"created": %s}\n' "$NOT_HERE" > "$new" && chmod 600 "$new" && mv -f "$new" "$DIR/install-prior.json" || { rm -f "$new"; return 1; }
}

# Sign in with a link to the person's email and trade it for this computer's token. The server answers this install's claim
# with a code to show here, and the link's page asks for it, so the link connects this computer and no other. The link lands
# its PKCE code on the server. Only this script holds the verifier, so that alone signs nobody in. TOKEN comes in as the one
# the server refused, if there was one. The new TOKEN and DEVICE are saved at once, so whatever goes wrong next, a rerun needs
# no new sign-in.
sign_in() {
  # The computer's own name, when MEMORY_DEVICE isn't set.
  named "$DEVICE" || die "$NAMING"
  got=$(ask "$URL/install/config")
  auth=$(body "$got" | field auth); key=$(body "$got" | field key)
  [ -n "$auth" ] && [ -n "$key" ] || failed "$got" "The sign-in couldn't start"
  if [ -n "${MEMORY_EMAIL:-}" ]; then
    email=$MEMORY_EMAIL
  else
    (: </dev/tty) 2>/dev/null || die "There is no terminal here to ask for your email. Put MEMORY_EMAIL=you@example.com in front of sh, then $AGAIN"
    printf 'Your email: ' >/dev/tty
    read -r email </dev/tty || die "No email was typed. When you're ready, $AGAIN"
  fi
  # Anyone not allowed stops here, before any email is sent.
  # The server also says whether the link may create the account, which it does for a new person while sign-up is open.
  set -- $(python3 -c 'import base64, hashlib, secrets
v = secrets.token_urlsafe(48)
print(v, base64.urlsafe_b64encode(hashlib.sha256(v.encode()).digest()).rstrip(b"=").decode(), secrets.token_urlsafe(24))')
  verifier=$1 challenge=$2 claim=$3
  got=$(python3 -c 'import json, sys; print(json.dumps({"email": sys.argv[1], "claim": sys.argv[2], "computer": sys.argv[3]}))' "$email" "$claim" "$DEVICE" |
    ask -X POST "$URL/install/check" -H "Content-Type: application/json" --data-binary @-)
  [ "$(body "$got" | field allowed)" = True ] || failed "$got" "The sign-in couldn't start"
  create=$(body "$got" | field create_user)
  typed=$(body "$got" | field code | tr -cd '0-9A-Z-')
  redirect=$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$URL/install/approve?claim=$claim")
  got=$(python3 -c 'import json, sys; print(json.dumps({"email": sys.argv[1], "create_user": sys.argv[3] == "True", "code_challenge": sys.argv[2], "code_challenge_method": "s256"}))' \
    "$email" "$challenge" "$create" | ask -X POST "$auth/otp?redirect_to=$redirect" \
    -H "apikey: $key" -H "Content-Type: application/json" --data-binary @-)
  case $(status "$got") in 2??) ;; *) failed "$got" "The sign-in email couldn't be sent" ;; esac
  [ -z "$typed" ] || say "Your code is $typed. The sign-in link's page asks for it."
  say "Check $email and click the sign-in link, from any device. Waiting..."
  code=
  for _ in $(seq 1 300); do
    # 410 means no sign-in is coming, and says why.
    got=$(ask "$URL/install/claim/$claim")
    code=$(body "$got" | field auth_code)
    [ -n "$code" ] && break
    [ "$(status "$got")" != 410 ] || failed "$got" "That sign-in ended"
    sleep 3
  done
  [ -n "$code" ] || die "No click within 15 minutes. Run the install command again."
  got=$(python3 -c 'import json, sys; print(json.dumps({"auth_code": sys.argv[1], "code_verifier": sys.argv[2]}))' "$code" "$verifier" |
    ask -X POST "$auth/token?grant_type=pkce" -H "apikey: $key" -H "Content-Type: application/json" --data-binary @-)
  jwt=$(body "$got" | field access_token)
  [ -n "$jwt" ] || failed "$got" "The sign-in didn't finish"
  # This computer's id is saved before the claim, so if the claim's answer gets lost, the next run is still the same computer.
  SAVED=" No app was changed."
  mkdir -p "$DIR"
  [ -s "$DIR/computer" ] || python3 -c 'import secrets; print(secrets.token_hex(16))' > "$DIR/computer"
  asking=$(python3 -c 'import hashlib, json, sys
name, computer, hooks, old = sys.argv[1:]
claim = {"name": name, "computer": computer}
if hooks: claim["hooks"] = hooks
if old: claim["previous"] = hashlib.sha256(old.encode()).hexdigest()
print(json.dumps(claim))' "$DEVICE" "$(cat "$DIR/computer")" "$HOOKS" "$TOKEN")
  # Ctrl-C waits from the claim until its token is saved, since the server may have connected this computer already. The one
  # call in between gives up after ask's 15 seconds.
  trap '' INT TERM HUP
  got=$(ask -X POST "$URL/devices/claim" -H "Authorization: Bearer $jwt" -H "Content-Type: application/json" --data "$asking")
  TOKEN=$(body "$got" | field token)
  if [ -n "$TOKEN" ]; then
    printf '%s\n' "$URL" > "$DIR/url"
    printf '%s\n' "$TOKEN" > "$DIR/token"
  fi
  trap stopped INT TERM HUP
  [ -n "$TOKEN" ] || failed "$got" "This computer couldn't be connected"
  name=$(body "$got" | field name); DEVICE=${name:-$DEVICE}
  printf '%s\n' "$DEVICE" > "$DIR/device"
  # A computer the server holds to metadata keeps it.
  if [ -z "$HOOKS" ] && [ "$(body "$got" | field hooks)" = metadata ]; then HOOKS=metadata; echo metadata > "$DIR/hooks"; fi
}

# memory-hook, moved into place in one step, so a hook running now never reads half a file, and left alone when it already
# has these bytes. A checkout's copy has no version yet, so it gets the newest client version. A fetched one was stamped
# when the server baked it.
put_hook() {
  new=$(mktemp "$DIR/.memory-hook.XXXXXX") || return 1
  if grep -q '^VERSION=@MEMORY_VERSION@$' "$HERE/memory-hook"; then
    ver=$(curl -fsS -m 10 "$URL/healthz" 2>/dev/null | field client_version 2>/dev/null || true)
    case $ver in ''|*[!0-9.]*) ver=@MEMORY_VERSION@ ;; esac
    sed "s/^VERSION=@MEMORY_VERSION@\$/VERSION=$ver/" "$HERE/memory-hook" > "$new" || { rm -f "$new"; return 1; }
  else
    cp "$HERE/memory-hook" "$new" || { rm -f "$new"; return 1; }
  fi
  if cmp -s "$new" "$DIR/memory-hook" 2>/dev/null; then rm -f "$new"; return 0; fi
  chmod 700 "$new" && mv -f "$new" "$DIR/memory-hook" || { rm -f "$new"; return 1; }
}

# The public key memory-hook verifies updates against, moved into place the same way.
put_pub() {
  new=$(mktemp "$DIR/.signing-pub.XXXXXX") || return 1
  cp "$HERE/signing-pub.pem" "$new" && chmod 600 "$new" && mv -f "$new" "$DIR/signing-pub.pem" || { rm -f "$new"; return 1; }
}

# put <source> <target> <mode>: the target becomes the source's bytes, moved into place in one step, and is not touched
# when it already has them.
put() {
  cmp -s "$1" "$2" 2>/dev/null && return 0
  mkdir -p "$(dirname "$2")" || return 1
  tmp=$(mktemp "$(dirname "$2")/.$(basename "$2").XXXXXX") || return 1
  cp "$1" "$tmp" && chmod "$3" "$tmp" && mv -f "$tmp" "$2" || { rm -f "$tmp"; return 1; }
}

# clyde-hook.sh, the hook every app runs, and the clyde-gate.sh shim for settings that still name the old gate script.
put_scripts() {
  cmp -s "$HERE/clyde-wake.mjs" "$DIR/clyde-wake.mjs" 2>/dev/null && WAKE_CHANGED= || WAKE_CHANGED=1
  put "$HERE/clyde-hook.sh" "$DIR/clyde-hook.sh" 700 && put "$HERE/clyde-wake.mjs" "$DIR/clyde-wake.mjs" 700 &&
    { [ ! -e "$DIR/clyde-gate.sh" ] || put "$HERE/clyde-gate.sh" "$DIR/clyde-gate.sh" 700; }
}

# The Python the merges share: our entries, told apart from the user's by the path of the script they run, and a file written
# whole.
PYLIB='
import json, os, re, sys, tempfile
from pathlib import Path

# What goes wrong is one line, not a traceback.
sys.excepthook = lambda kind, e, tb: print(f"{kind.__name__}: {e}", file=sys.stderr)

HOME = Path.home()
# A hook is ours when it runs one of our scripts from where this installer puts them, now or before, in this home folder, or curls
# our own server. One of the user\x27s can have a name like memory-hook too, so a name alone says nothing. The uninstaller
# (memory/proxy/uninstall.js) has the same rule, to the letter.
OURS = re.compile(r"(?:~|\$HOME|\$\{HOME\}|" + "|".join(re.escape(h) for h in sorted({str(HOME), os.path.realpath(HOME)})) + r")[\x22\x27]?/+\.config/+"
    r"(?:memory/+(?:memory-hook|gemini-hook|clyde-hook\.sh|clyde-gate\.sh|clyde-guard\.sh)|kb/+kb-hook)(?![\w.-])"
    r"|curl[^\n]*https?://(?:(?:[\w-]+\.)*heyclyde\.me|wlhlncmgjqyidosunugv\.supabase\.co/functions/v1/memory)/messages/codex")
# An MCP server that points at Clyde. Another product can have one named memory or kb, which is left alone.
CLYDE = re.compile(r"https?://([\w-]+\.)*heyclyde\.me(?![\w.-])|/functions/v1/memory(?![\w-])")

def clydes(server):
    return bool(CLYDE.search(json.dumps(server)))

def ours(h):
    return isinstance(h, dict) and bool(OURS.search(str(h.get("command", ""))))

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
    text = re.sub(r"\\(?:u([0-9a-fA-F]{4})|(.))", lambda m: chr(int(m[1], 16)) if m[1] else {"n": "\n", "t": "\t"}.get(m[2], m[2]), text)
    return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")

def runs_clyde(text):
    """Whether a hook config\x27s text has a hook of ours, as well as can be told when it is not valid JSON."""
    try:
        return runs(json.loads(text))
    except (ValueError, RecursionError):
        return bool(OURS.search(plain(text)))

def mine(g):
    """A group made of nothing but our entries, or one of our flat handlers (Antigravity)."""
    if ours(g):
        return True
    return isinstance(g, dict) and isinstance(g.get("hooks"), list) and bool(g["hooks"]) and all(ours(h) for h in g["hooks"])

def strip(groups):
    """Each group minus our entries. A group goes only when that leaves it empty."""
    kept = []
    for g in groups:
        if ours(g):
            continue
        if isinstance(g, dict) and isinstance(g.get("hooks"), list):
            left = [h for h in g["hooks"] if not ours(h)]
            if g["hooks"] and not left:
                continue
            g = {**g, "hooks": left}
        kept.append(g)
    return kept

def clean(table, events):
    """Strip our entries from these events. An event goes only when that leaves it empty."""
    for event in list(events):
        if isinstance(table.get(event), list):
            left = strip(table[event])
            if left or not table[event]:
                table[event] = left
            else:
                del table[event]

def settled(table, want):
    """True when our groups are in table exactly as want has them, wherever the user entries sit, and nothing of ours is
    anywhere else."""
    if not isinstance(table, dict) or any(event not in table for event in want):
        return False
    for event, groups in table.items():
        if not isinstance(groups, list):
            if event in want:
                return False
            continue
        if any(not mine(g) and isinstance(g, dict) and isinstance(g.get("hooks"), list) and any(ours(h) for h in g["hooks"]) for g in groups):
            return False
        if [g for g in groups if mine(g)] != want.get(event, []):
            return False
    return True

def read(path):
    try:
        return path.read_text(encoding="utf-8") if path.exists() else ""
    except ValueError:
        sys.exit(f"{path} is not UTF-8 text, so it was left as it was.")
    except OSError as e:
        sys.exit(f"{path} could not be read ({e.strerror}), so it was left as it was.")

def load(path):
    text = read(path)
    try:
        return json.loads(text) if text.strip() else {}
    except ValueError:
        sys.exit(f"{path} is not valid JSON, so it was left as it was.")

def private(path):
    """Closes a file that holds a token to everyone but the user."""
    if path.exists() and path.stat().st_mode & 0o077:
        os.chmod(path, path.stat().st_mode & 0o700)

def write(path, text, mode=0o600, token=False):
    """Written to a file of its own beside the target and moved over it, so a reader never sees half of it. A link stays a
    link, and the file it names is the one written. mode is for a new file: one that is there keeps its own, except that a
    file with a token in it is the user alone to read. Not written at all when the file already says exactly this."""
    path = Path(os.path.realpath(path))
    if path.exists():
        if read(path) == text:
            if token:
                private(path)
            return False
        mode = path.stat().st_mode & 0o777
    if token:
        mode &= 0o700
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    return True

def dump(doc):
    return json.dumps(doc, indent=2) + "\n"

PRIOR = Path.home() / ".config/memory/install-prior.json"

def remember(app, was):
    """Saves what these settings of an app were before Clyde, for the uninstaller. Only the first answer for each counts."""
    try:
        doc = json.loads(PRIOR.read_text()) if PRIOR.exists() else {}
        have = doc.setdefault(app, {})
        new = {k: v for k, v in was.items() if k not in have}
    except (OSError, ValueError, AttributeError, TypeError):
        return  # not ours to repair, and never replaced
    if new:
        have.update(new)
        write(PRIOR, dump(doc))

def table(path):
    """The JSON object in a file, or an empty one."""
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}

def clydes_extension(ext, name, mcp):
    """Whether a Gemini CLI extension folder is the one we make under that name: its own server of that name points at Clyde."""
    was = table(ext / "gemini-extension.json")
    servers = was.get("mcpServers")
    server = servers.get(name) if isinstance(servers, dict) else None
    return was.get("name") == name and bool(server) and (clydes(server) or mcp in json.dumps(server))

CLYDE_URLS = ("https://heyclyde.me/mcp", "https://memory.heyclyde.me/mcp")

def oauth_mcp(mcp, current, token_files):
    """Keep an existing Clyde OAuth URL (or the one the app token file holds) so a rerun never logs the app out."""
    if mcp not in CLYDE_URLS:
        return mcp
    tokens = []
    for p in token_files:
        if not p.exists():
            continue
        try:
            raw = p.read_text()
            for u in CLYDE_URLS:
                if u in raw and u not in tokens:
                    tokens.append(u)
        except OSError:
            pass
    for u in current:
        if u in tokens:
            return u
    if tokens:
        return tokens[0]
    for u in current:
        if u in CLYDE_URLS:
            return u
    return mcp
'

# merge <hooks file> <snippet>: our entries from the snippet ({"hooks": {...}} plus any top-level settings beside it, such
# as Claude Code's autoMemoryEnabled) merged into the file. Earlier Clyde, memory and kb entries go, the user's own stay,
# and ours go after theirs. Prints "changed" or "unchanged". A file whose entries are already exactly these is not touched,
# so a client that trusts hooks by their content (Codex) has nothing to trust again.
merge() {
  python3 -c "$PYLIB"'
path, snippet = Path(sys.argv[1]).expanduser(), json.loads(Path(sys.argv[2]).read_text())
doc = load(path)
if not isinstance(doc, dict):
    sys.exit(f"{path} is not a JSON object")
want = snippet.get("hooks") or {}
extra = {k: v for k, v in snippet.items() if k != "hooks"}
if settled(doc.get("hooks"), want) and not any(event in doc for event in want) and all(doc.get(k) == v for k, v in extra.items()):
    print("unchanged")
    sys.exit(0)
# A setting that already says what ours does, beside our own hooks, may be from an earlier install, so nobody can say whose it
# is and it is not saved as the user\x27s.
wired = runs(doc.get("hooks"))
was = {k: {"had_key": True, "value": doc[k]} if k in doc else {"had_key": False} for k, v in extra.items() if not (wired and doc.get(k) == v)}
clean(doc, want)  # an old installer left Codex groups at the top level, where Codex never looks
hooks = doc.setdefault("hooks", {})
if not isinstance(hooks, dict):
    sys.exit(f"{path} has a hooks entry that is not an object")
clean(hooks, list(hooks))
for event, groups in want.items():
    hooks[event] = hooks.get(event, []) + groups
doc.update(extra)
if was:
    remember("claude", was)
print("changed" if write(path, dump(doc)) else "unchanged")
' "$1" "$2"
}

# Antigravity keeps hook groups by name at the top of ~/.gemini/config/hooks.json. Each Clyde group names its action. Our entries anywhere
# else go, and the user's groups stay as they are.
merge_antigravity() {
  python3 -c "$PYLIB"'
path, snippet = Path(sys.argv[1]).expanduser(), json.loads(Path(sys.argv[2]).read_text())
doc = load(path)
if not isinstance(doc, dict):
    sys.exit(f"{path} is not a JSON object")
for name in list(doc):
    if isinstance(doc[name], dict) and doc[name]:
        clean(doc[name], list(doc[name]))
        if not doc[name]:
            del doc[name]
for name, events in snippet.items():
    group = doc.setdefault(name, {})
    for event, handlers in events.items():
        group.setdefault(event, []).extend(handlers)
print("changed" if write(path, dump(doc)) else "unchanged")
' "$1" "$2"
}

# The Clyde rule in an app's rule file, between markers. A marker counts only at the start of a line, as the uninstaller has it:
# one inside a sentence is someone writing about them. In a "## Clyde" section with no markers, only lines that a release of
# Clyde wrote go, word for word, and the heading goes when nothing else is under it.
put_rule() {
  python3 -c "$PYLIB"'
path, rule = Path(sys.argv[1]).expanduser(), Path(sys.argv[2]).read_text().strip()
BEGIN, END = "<!-- clyde:begin -->", "<!-- clyde:end -->"
OLD = {*rule.split("\n"),
    "Clyde is your only memory. The Clyde hooks enforce it.",
    "Use Clyde MCP tools for shared memory across sessions and apps:",
    "- Once per session, call register_agent.",
    "- Never use this app\x27s built-in memory or its memory files. Before replying, save new decisions and results, including preferences and corrections, with Clyde remember. Include evidence and keep each note under 500 characters. Never store secrets.",
    "- Call Clyde recall before acting when the request changes scope or you need information that memory could supply, even after a recent recall. Skip it only when the same task continues unchanged. Call feedback on what helped. Skip Clyde inside subagents."} - {""}

def unrule(m):
    """An unmarked section without the old rule in it."""
    kept, cut = [], False
    for line in m[0].splitlines(keepends=True):
        if line.strip() in OLD:
            cut = True
        elif not (cut and not line.strip() and not kept[-1].strip()):  # the blank line after what went, if one is above it too
            kept.append(line)
            cut = False
    if len(kept) == len(m[0].splitlines()):
        return m[0]
    return "".join(kept) if any(line.strip() for line in kept[1:]) else ""

read(path)  # says so when it is not text
was = ""
if path.exists():
    with open(path, encoding="utf-8", newline="") as f:  # line ends as they are
        was = f.read()
eol = "\r\n" if "\r\n" in was else "\n"
block = f"{BEGIN}\n## Clyde\n\n{rule}\n{END}\n".replace("\n", eol)
start = "^" + re.escape(BEGIN) + r"[ \t]*\r?$"
marked = re.search(start + "(?:(?!" + start + ").)*?^" + re.escape(END) + r"(?:\r?\n)?", was, re.S | re.M)
if marked:
    text = was[:marked.start()] + block + was[marked.end():]
else:
    text = re.sub(r"(?ms)^## Clyde[ \t]*\r?\n(?:(?!^#{1,2} ).)*", unrule, was).rstrip("\r\n")
    text = (text + eol * 2 if text else "") + block
if text != was:
    write(path, text, 0o644)
' "$1" "$HERE/clyde-rule.md"
}

# An update from a memory-hook that predates these files fetches them here and checks each against the manifest that
# memory-hook verified and left beside this script. Anything that doesn't match stops the update.
fetch_newer() {
  for f in $NEWER; do
    [ -f "$HERE/$f" ] && continue
    [ -f "$HERE/manifest" ] || return 1
    want=$(awk -v n="$f" '$1 == n { print $2 }' "$HERE/manifest")
    [ -n "$want" ] || return 1
    curl -fsS -m 15 --proto '=https' --proto-redir '=https' "$URL/install/files/$f" -o "$HERE/$f" 2>/dev/null || return 1
    [ "$(openssl dgst -sha256 "$HERE/$f" 2>/dev/null | awk '{ print $NF }')" = "$want" ] || { rm -f "$HERE/$f"; return 1; }
  done
}

WAKE_LABEL=me.heyclyde.wake
case $(uname) in
  Darwin) WAKE_UNIT=$HOME/Library/LaunchAgents/$WAKE_LABEL.plist ;;
  *) WAKE_UNIT=$HOME/.config/systemd/user/clyde-wake.service ;;
esac

put_wake_unit() {
  python3 -c "$PYLIB"'
import plistlib, shutil, subprocess
unit, label, script = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
node = shutil.which("node")
if not node or not os.path.isabs(node):
    sys.exit("Node 20 or newer is not on this computer")
ran = subprocess.run([node, "-p", "process.versions.node"], capture_output=True, text=True, timeout=20)
major = ran.stdout.strip().split(".")[0]
if ran.returncode or not major.isdigit() or int(major) < 20:
    sys.exit("Node 20 or newer is not on this computer")
path = ":".join(dict.fromkeys(p for p in os.environ.get("PATH", "").split(":") if os.path.isabs(p)))
if unit.suffix == ".plist":
    text = plistlib.dumps({
        "Label": label, "ProgramArguments": [node, script, "--service"], "EnvironmentVariables": {"PATH": path},
        "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 10, "ExitTimeOut": 45, "ProcessType": "Background",
        "StandardOutPath": "/dev/null", "StandardErrorPath": "/dev/null",
    }).decode()
else:
    def quoted(word, command=False):
        word = word.replace("\\", "\\\\").replace("\"", "\\\"").replace("%", "%%")
        return "\"" + (word.replace("$", "$$") if command else word) + "\""
    text = "\n".join(["[Unit]", "Description=Clyde wake", "", "[Service]",
        "ExecStart=" + " ".join(quoted(w, True) for w in (node, script, "--service")), "Environment=" + quoted("PATH=" + path),
        "Restart=always", "RestartSec=10", "TimeoutStopSec=45", "", "[Install]", "WantedBy=default.target", ""])
print("changed" if write(unit, text) else "unchanged")
' "$WAKE_UNIT" "$WAKE_LABEL" "$DIR/clyde-wake.mjs"
}

start_wake() {
  if [ "$(uname)" = Darwin ]; then
    domain=gui/$(id -u)
    if launchctl print "$domain/$WAKE_LABEL" >/dev/null 2>&1; then
      if [ "$1" = unchanged ]; then
        [ -z "$WAKE_CHANGED" ] || launchctl kill SIGTERM "$domain/$WAKE_LABEL" >/dev/null 2>&1
        return
      fi
      launchctl bootout "$domain/$WAKE_LABEL" >/dev/null 2>&1 || true
    fi
    for _ in $(seq 1 45); do
      launchctl bootstrap "$domain" "$WAKE_UNIT" >/dev/null 2>&1 && return
      launchctl print "$domain/$WAKE_LABEL" >/dev/null 2>&1 || return 1
      sleep 1
    done
    return 1
  fi
  systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable --now clyde-wake.service >/dev/null 2>&1 || return 1
  if [ "$1" = changed ] || [ -n "$WAKE_CHANGED" ]; then systemctl --user --no-block restart clyde-wake.service >/dev/null 2>&1; fi
}

wake_service() {
  [ -s "$DIR/wake-endpoints.json" ] || return 0
  if [ -n "$UPDATE" ] && [ -s "$WAKE_UNIT" ]; then
    unit=unchanged
  else
    unit=$(put_wake_unit 2>&1) || { echo "Wakes: not running. $unit. The rest of Clyde works without it."; return 0; }
  fi
  if start_wake "$unit"; then
    echo "Wakes: clyde-wake runs in the background for the agents in ~/.config/memory/wake-endpoints.json."
  else
    echo "Wakes: clyde-wake is installed, but this computer didn't start it. The rest of Clyde works without it."
  fi
}

replaced() { echo "$1: replaced a server named clyde that wasn't Clyde's."; }

# Gemini CLI: the clyde extension, which is all ours (its manifest, with the MCP server Gemini CLI signs in to through OAuth,
# and its hooks). Clyde's old memory extension goes, and so do our hooks and servers in ~/.gemini/settings.json, so nothing
# runs twice. A user's own extension can be named clyde or memory too: theirs named clyde, or a link of that name, stops the setup
# before anything changes, with status 3, and theirs named memory loses only a hook of ours.
put_gemini() {
  python3 -c "$PYLIB"'
home, mcp, here = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
ext = home / ".gemini/extensions/clyde"
old = home / ".gemini/extensions/memory"
if ext.is_symlink():
    print("is a link")
    sys.exit(3)
# A folder with neither file in it is no extension, so there is nothing of theirs to write over.
if not clydes_extension(ext, "clyde", mcp) and any(os.path.lexists(ext / f) for f in ("gemini-extension.json", "hooks/hooks.json")):
    print("is not the one Clyde makes")
    sys.exit(3)
settings = home / ".gemini/settings.json"
# Gemini CLI allows comments there, which a rewrite would lose. A file with nothing of ours in it needs no change anyway.
raw = settings.read_text(errors="replace") if settings.exists() else ""
try:
    doc = json.loads(raw) if raw.strip() else None
except ValueError:
    if CLYDE.search(raw) or runs_clyde(raw):
        sys.exit(f"{settings} has comments or is not valid JSON, and has an old Clyde entry to remove, so it was left as it was.")
    doc = None
cur = []
for p, k in ((ext / "gemini-extension.json", "clyde"), (old / "gemini-extension.json", "memory")):
    try:
        cur.append(json.loads(p.read_text()).get("mcpServers", {}).get(k, {}).get("httpUrl"))
    except (OSError, ValueError, AttributeError):
        pass
mcp = oauth_mcp(mcp, cur, [home / ".gemini/mcp-oauth-tokens.json", home / ".gemini/mcp-oauth-tokens-v2.json"])
manifest = json.loads((here / "gemini-extension.json").read_text())
for server in manifest.get("mcpServers", {}).values():
    server["httpUrl"] = mcp
write(ext / "gemini-extension.json", dump(manifest), 0o644)

def without_ours(path):
    """That hooks.json minus our hooks, and minus hooks when that is then empty."""
    left = table(path)
    if isinstance(left.get("hooks"), dict):
        clean(left["hooks"], list(left["hooks"]))
        if not left["hooks"]:
            del left["hooks"]
    return left

# A hook the user added to our extension stays, before ours.
text = (here / "gemini-hooks.json").read_text()
theirs = without_ours(ext / "hooks/hooks.json")
if theirs:
    hooks = theirs.setdefault("hooks", {})
    if isinstance(hooks, dict):
        for event, groups in json.loads(text)["hooks"].items():
            hooks[event] = (hooks[event] if isinstance(hooks.get(event), list) else []) + groups
        text = dump(theirs)
write(ext / "hooks/hooks.json", text, 0o644)

# The old extension goes file by file, so whatever else is in its folder stays. One that is not ours, or that is a link or came
# with Gemini CLI itself, loses only our hooks.
manifest, hooks = old / "gemini-extension.json", old / "hooks/hooks.json"
whole = clydes_extension(old, "memory", mcp) and not old.is_symlink() and not any(
    os.path.lexists(old / f) for f in (".gemini-extension-install.json", ".git"))
left = without_ours(hooks)
if whole and hooks.exists() and not left and (table(hooks) or read(hooks).strip() in ("", "{}")):
    hooks.unlink()
elif runs(table(hooks)):
    write(hooks, dump(left))
if whole:
    manifest.unlink()
    for folder in (old / "hooks", old):
        try:
            folder.rmdir()
        except OSError:
            pass
if isinstance(doc, dict):
    before = dump(doc)
    if isinstance(doc.get("hooks"), dict):
        clean(doc["hooks"], list(doc["hooks"]))
        if not doc["hooks"]:
            del doc["hooks"]
    servers = doc.get("mcpServers")
    if isinstance(servers, dict):
        for name in ("clyde", "memory", "kb"):
            s = servers.get(name)
            if isinstance(s, dict) and clydes(s):
                del servers[name]
    if dump(doc) != before:
        write(settings, dump(doc))
' "$HOME" "$MCP_URL" "$HERE"
}

# Antigravity: clyde merged into ~/.gemini/config/mcp_config.json beside the other servers, which stay as they are, with the
# Clyde's old memory and kb entries gone; and the clyde hook group in ~/.gemini/config/hooks.json. A file that won't parse is
# left alone.
put_antigravity() {
  was=$(python3 -c "$PYLIB"'
path, entry, mcp = Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_text())["mcpServers"]["clyde"], sys.argv[3]
doc = load(path)
servers = doc.setdefault("mcpServers", {}) if isinstance(doc, dict) else None
if not isinstance(servers, dict):
    sys.exit(f"{path} has no mcpServers object")
cur = [servers.get(k, {}).get("serverUrl") for k in ("clyde", "memory") if isinstance(servers.get(k), dict)]
mcp = oauth_mcp(mcp, cur, [Path.home() / ".gemini/antigravity/mcp_oauth_tokens.json"])
entry = {**entry, "serverUrl": mcp}
for old in ("memory", "kb"):
    if old in servers and clydes(servers[old]):
        del servers[old]
if "clyde" in servers and not clydes(servers["clyde"]) and mcp not in json.dumps(servers["clyde"]):
    print("other")
servers["clyde"] = entry
write(path, dump(doc))
' "$HOME/.gemini/config/mcp_config.json" "$HERE/antigravity-mcp.json" "$MCP_URL") || return 1
  [ -z "$was" ] || replaced Antigravity
  merge_antigravity "$HOME/.gemini/config/hooks.json" "$HERE/antigravity-hooks.json" >/dev/null
}

if [ -z "$UPDATE" ]; then
  NOT_HERE=$(not_here)
  # The privacy mode asked for now, else the one this computer already has. Empty means neither, which is full.
  HOOKS=${MEMORY_HOOKS:-$(cat "$DIR/hooks" 2>/dev/null || true)}
  case $HOOKS in ''|full|metadata) ;; *) HOOKS=full ;; esac
  known=
  if [ -n "${MEMORY_TOKEN:-}" ]; then
    TOKEN=$MEMORY_TOKEN
  else
    pinned=$(cat "$DIR/url" 2>/dev/null || true)
    case $pinned in
      https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory|https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory/) pinned=https://memory.heyclyde.me ;;
    esac
    pinned=${pinned%/}
    if [ -z "$pinned" ] || [ "${URL%/}" = "$pinned" ]; then
      TOKEN=$(cat "$DIR/token" 2>/dev/null || true)
      known=$(cat "$DIR/device" 2>/dev/null || true)
    else
      TOKEN=
    fi
  fi
  # Only a refused token needs a new sign-in. A server that is away or busy says nothing about it.
  kept() {
    SAVED=" Your sign-in is kept."
    failed "$1" "$URL is busy or has a problem"
  }
  answer=
  [ -z "$TOKEN" ] || answer=$(probe "$TOKEN")
  case $(status "$answer") in
    200)
      DEVICE=${known:-$DEVICE}
      echo "This computer is already connected as $DEVICE, so no sign-in. Refreshing its apps' setup." ;;
    ''|401)
      sign_in
      answer=$(probe "$TOKEN")
      case $(status "$answer") in
        200) ;;
        401) die "$URL refused the token it just gave. In a few minutes, $AGAIN" ;;
        *) kept "$answer" ;;
      esac ;;
    *) kept "$answer" ;;
  esac

  SAVED=" Clyde's own files may be incomplete."
  mkdir -p "$DIR" "$HOME/.claude" "$HOME/.codex"
  [ "$(cat "$DIR/url" 2>/dev/null)" = "$URL" ] || printf '%s\n' "$URL" > "$DIR/url"
  [ "$(cat "$DIR/token" 2>/dev/null)" = "$TOKEN" ] || printf '%s\n' "$TOKEN" > "$DIR/token"
  if [ -n "${MEMORY_HOOKS:-}" ]; then printf '%s\n' "$MEMORY_HOOKS" > "$DIR/hooks"; fi
  { cmp -s "$HERE/signing-pub.pem" "$DIR/signing-pub.pem" 2>/dev/null || put_pub; } && save_not_here && put_hook && put_scripts ||
    die "Clyde's files couldn't be written to $DIR. Check that folder, then $AGAIN"
fi

# with_clyde: which apps a self-update may touch, by the same rules the merges use: the ones whose hook config runs a hook of ours,
# and Gemini CLI when it has our extension or our old one. A config that won't parse counts when its text names a hook of ours, so
# its merge says what is wrong with it.
with_clyde() {
  python3 -c "$PYLIB"'
def has(name):
    try:
        return runs_clyde((HOME / name).read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return False
extensions = HOME / ".gemini/extensions"
for app, here in (
    ("claude", has(".claude/settings.json")),
    ("codex", has(".codex/hooks.json")),
    ("gemini", any(clydes_extension(extensions / n, n, sys.argv[1]) for n in ("clyde", "memory")) or has(".gemini/extensions/memory/hooks/hooks.json")),
    ("antigravity", has(".gemini/config/hooks.json")),
):
    if here:
        print(app)
' "$MCP_URL"
}

# A self-update stops here. Each app's hook config is merged on its own, so a file that won't parse stops only that app's,
# and its file is left exactly as it was. Then the key, and memory-hook last, since its new version stamp is what says the
# update is done. Codex re-trusts hooks it has seen change, so a changed hooks.json leaves a note for the hook to print once.
# The exit status says whether anything failed.
if [ -n "$UPDATE" ]; then
  failed=0
  # Without the newer files there is nothing whole to install, so memory-hook stays as it is and the next call tries again.
  fetch_newer || { echo "install.sh --update: the files this release adds didn't verify." >&2; exit 1; }
  put_scripts || failed=1
  apps=$(with_clyde) || failed=1
  # updating <app>: whether it is one of them.
  updating() { printf '%s\n' "$apps" | grep -qx "$1"; }
  if updating claude; then
    merge ~/.claude/settings.json "$HERE/claude-settings.json" >/dev/null || failed=1
  fi
  if updating codex; then
    if merged=$(merge ~/.codex/hooks.json "$HERE/codex-hooks.json"); then
      if [ "$merged" = changed ]; then : > "$DIR/codex-retrust"; fi
    else
      failed=1
    fi
  fi
  if updating gemini; then
    put_gemini >/dev/null || [ $? = 3 ] || failed=1
  fi
  if updating antigravity; then
    merge_antigravity "$HOME/.gemini/config/hooks.json" "$HERE/antigravity-hooks.json" >/dev/null || failed=1
  fi
  newpub=$(mktemp "$DIR/.signing-pub.XXXXXX") || { failed=1; newpub=; }
  if [ -n "$newpub" ]; then
    cp "$HERE/signing-pub.pem" "$newpub" && chmod 600 "$newpub" || { failed=1; rm -f "$newpub"; newpub=; }
  fi
  # The key moves in only after memory-hook did, so a key never arrives without the client that came with it.
  if [ -n "$newpub" ] && put_hook; then
    mv -f "$newpub" "$DIR/signing-pub.pem" || { failed=1; rm -f "$newpub"; }
  else
    failed=1
    [ -z "$newpub" ] || rm -f "$newpub"
  fi
  wake_service >/dev/null 2>&1 || true
  exit "$failed"
fi

# Claude Code's CLI. The Claude desktop app bundles its own and keeps it off PATH, so fall back to its newest version.
claude_cli() {
  command -v claude && return
  app="$HOME/Library/Application Support/Claude/claude-code"
  for v in $(ls "$app" 2>/dev/null | sort -t. -k1,1nr -k2,2nr -k3,3nr); do
    for bin in "$app/$v"/*/claude.app/Contents/MacOS/claude; do
      [ -x "$bin" ] && { echo "$bin"; return; }
    done
  done
  return 1
}

# claude_mcp <local|none> <check|write>: Claude Code's user-scope MCP servers in ~/.claude.json. check prints "settled" when
# clyde is exactly ours (local) or absent (none), and no memory or kb entry of Clyde's is there. Else it prints the names to
# remove, and "other" when the one named clyde isn't Clyde's. write makes it so.
claude_mcp() {
  python3 -c "$PYLIB"'
path, want, mcp, token, act = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
doc = load(path)
if not isinstance(doc, dict):
    sys.exit(f"{path} is not a JSON object, so it was left as it was.")
servers = doc.get("mcpServers")
servers = servers if isinstance(servers, dict) else {}
entry = {"type": "http", "url": mcp, "headers": {"Authorization": f"Bearer {token}"}}
gone = [k for k in ("kb", "memory") if k in servers and clydes(servers[k])]
if not gone and (servers.get("clyde") == entry if want == "local" else "clyde" not in servers):
    if want == "local":
        private(path)
    print("settled")
    sys.exit(0)
if "clyde" in servers:
    gone.append("clyde")
if act == "check":
    other = "clyde" in servers and not clydes(servers["clyde"]) and mcp not in json.dumps(servers["clyde"])
    print(*gone, *(["other"] if other else []))
    sys.exit(0)
for k in gone:
    del servers[k]
if want == "local":
    servers["clyde"] = entry
doc["mcpServers"] = servers
write(path, dump(doc), token=want == "local")
' "$HOME/.claude.json" "$1" "$MCP_URL" "$TOKEN" "$2"
}

# Which apps are here, decided before anything below writes to ~/.gemini.
GEMINI= ANTIGRAVITY=
if command -v gemini >/dev/null 2>&1 || [ -d "$HOME/.gemini" ]; then GEMINI=1; fi
if [ -d "$HOME/.gemini/config" ] || command -v antigravity >/dev/null 2>&1 || command -v agy >/dev/null 2>&1; then ANTIGRAVITY=1; fi

# Claude Code: one MCP server named clyde (ours, the plugin's or the claude.ai connector's), the hooks, auto memory off, and
# the rule.
if [ -n "${MEMORY_CLAUDE:-}" ]; then printf '%s\n' "$MEMORY_CLAUDE" > "$DIR/claude-mode"; fi
MODE=${MEMORY_CLAUDE:-$(cat "$DIR/claude-mode" 2>/dev/null || true)}
case $MODE in plugin|connector) want=none ;; *) want=local ;; esac

# Each app is set up on its own, so settings that can't be read stop only that app, with that file left as it was. Clyde itself
# goes in before the hooks that ask for it.
LEFT=
left() { LEFT="${LEFT:+$LEFT, }$1"; }

setup_claude() {
  was=$(claude_mcp "$want" check) || return 1
  if [ "$was" != settled ]; then
    if CLAUDE=$(claude_cli); then
      for old in ${was%other}; do "$CLAUDE" mcp remove "$old" --scope user >/dev/null 2>&1 || true; done
      if [ "$want" = local ]; then
        "$CLAUDE" mcp add --transport http --scope user clyde "$MCP_URL" --header "Authorization: Bearer $TOKEN" >/dev/null 2>&1 || true
      fi
    fi
    # Without the CLI, or when it wrote something else, the file gets exactly ours.
    now=$(claude_mcp "$want" check) || return 1
    [ "$now" = settled ] || claude_mcp "$want" write || return 1
    case $was in *other) replaced "Claude Code" ;; esac
  fi
  merge ~/.claude/settings.json "$HERE/claude-settings.json" >/dev/null && put_rule ~/.claude/CLAUDE.md
}
if setup_claude; then
  case $want in
    local) echo "Claude Code: Clyde is connected as $DEVICE, with its hooks. Restart Claude Code to load them." ;;
    *) echo "Claude Code: the Clyde $MODE brings the MCP server. The hooks are in ~/.claude/settings.json. Restart Claude Code to load them." ;;
  esac
else
  left "Claude Code"
fi

# Codex: hooks in ~/.codex/hooks.json; the MCP server in config.toml with the header inline, since the Codex desktop and IDE
# apps don't read your shell profile; and Codex's own memories off.
put_codex() {
  was=$(python3 -c "$PYLIB"'
mcp, token = sys.argv[1], sys.argv[2]
path = Path.home() / ".codex/config.toml"
text = read(path)
lines = text.rstrip("\n").split("\n") if text.strip() else []

# Python before 3.11 has no TOML reader, so this knows just enough TOML to tell tables, keys and comments apart.
KEY = re.compile(r"\s*(?:([A-Za-z0-9_-]+)|\"((?:[^\"\\]|\\.)*)\"|\x27([^\x27]*)\x27)\s*")

def names(s):
    """The dotted name that s starts with."""
    out, at = [], 0
    while True:
        m = KEY.match(s, at)
        if not m:
            return out
        out.append(next(g for g in m.groups() if g is not None))
        at = m.end()
        if s[at:at + 1] != ".":
            return out
        at += 1

def value_end(i):
    """The line after the value that starts on line i, which goes on while a bracket or a long string is open."""
    depth, quote = 0, ""
    while i < len(lines):
        s, j = lines[i], 0
        while j < len(s):
            c = s[j]
            if quote:
                if c == "\\" and quote[0] == "\"":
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
            elif c in "\"\x27":
                quote = c * 3 if s.startswith(c * 3, j) else c
                j += len(quote)
            else:
                depth += (c in "[{") - (c in "]}")
                j += 1
        if len(quote) == 1:
            quote = ""
        i += 1
        if not quote and depth <= 0:
            break
    return i

def statements():
    """(first line, line after, the table it is in, its own name, is it a table header) for each table and key."""
    out, table, i = [], [], 0
    while i < len(lines):
        s, first = lines[i].strip(), i
        if s.startswith("["):
            table = names(s.lstrip("["))
            out.append((i, i + 1, table, [], True))
            i += 1
        elif not s or s.startswith("#"):
            i += 1
        else:
            i = value_end(i)
            out.append((first, i, table, names(s), False))
    return out

by_hand = []

# Drop the [mcp_servers.clyde] table and its subtables, and the ones named memory or kb that are Clyde\x27s. Comments after the
# last setting stay, since they belong to what comes next.
other = False
hooks = Path.home() / ".codex/hooks.json"
wired = hooks.exists() and runs_clyde(hooks.read_text(encoding="utf-8", errors="replace"))
for name in ("kb", "memory", "clyde"):
    want, parts = ["mcp_servers", name], []
    for first, end, table, key, header in statements():
        if table[:2] == want:
            if header:
                parts.append([first, end])
            else:
                parts[-1][1] = end
        elif (table + key)[:2] == want:
            if name == "clyde" or CLYDE.search("\n".join(lines[first:end])):
                by_hand.append(f"remove {name} from mcp_servers")
    body = "\n".join(l for a, b in parts for l in lines[a:b] if not l.strip().startswith("#"))
    if not parts or (name != "clyde" and not CLYDE.search(body)):
        continue
    theirs = not (CLYDE.search(body) or mcp in body)
    other, wired = other or theirs, wired or not theirs
    for first, end in reversed(parts):
        while end < len(lines) and not lines[end].strip():
            end += 1
        del lines[first:end]
if any(table + key == ["mcp_servers"] and not header for _, _, table, key, header in statements()):
    by_hand.append("write mcp_servers as [mcp_servers.name] tables")

def turn_off(section, key):
    """Sets key = false in [section]. False when the file writes it in a form that only the person should change."""
    at, dotted = None, False
    for first, end, table, own, header in statements():
        full = table + own
        if header:
            if table == [section] and at is None:
                at = first
            if table[:2] == [section, key]:
                return False
        elif full == [section, key]:
            m = re.match(r"(.*?=\s*)(true|false)(\s*(?:#.*)?)$", lines[first])
            if m and m[2] == "true" and table == [section]:
                lines[first] = m[1] + "false" + m[3]
                return True
            return bool(m) and m[2] == "false"
        elif full == [section]:
            return bool(re.search(r"[{,]\s*\"?" + key + r"\"?\s*=\s*false\b", "\n".join(lines[first:end])))
        elif not table and own[:1] == [section]:
            dotted = True
    if at is not None:
        lines.insert(at + 1, f"{key} = false")
    elif dotted:
        return False
    else:
        lines.extend([""] * bool(lines) + [f"[{section}]", f"{key} = false"])
    return True

def setting(section, key):
    """What the file says of key before turn_off, for the uninstaller."""
    table = any(header and t == [section] for _, _, t, _, header in statements())
    for first, end, t, own, header in statements():
        if not header and t + own == [section, key]:
            return {"had_key": True, "value": not re.search(r"=\s*false\b", lines[first])}
        if not header and t + own == [section]:
            return {"had_key": True, "value": False}  # an inline table, which turn_off only takes when it says false
    return {"had_key": False, "had_table": table}

# Codex memories off. As in merge, a false beside our own entries may be ours, so it is not saved as the user\x27s.
prior = {}
for section, keys in (("features", ["memories"]), ("memories", ["use_memories", "generate_memories"])):
    for k in keys:
        now = setting(section, k)
        if not (wired and now.get("value") is False):
            prior[f"{section}.{k}"] = now
    # The last one first, since each goes in right under the header.
    left = [k for k in reversed(keys) if not turn_off(section, k)]
    if left:
        by_hand.append("set " + " and ".join(f"{k} = false" for k in reversed(left)) + f" under {section}")
if by_hand:
    todo = "; ".join(by_hand)
    sys.exit(f"{path} has settings in a form this does not edit, so it was left as it was. Change it by hand: {todo}.")

text = "\n".join(lines).strip("\n")
auth = json.dumps("Bearer " + token)
block = f"[mcp_servers.clyde]\nurl = {json.dumps(mcp)}\nhttp_headers = {{ Authorization = {auth} }}\n"
text = (text + "\n\n" if text else "") + block
try:
    import tomllib
    tomllib.loads(text)
except ImportError:
    pass
except ValueError:
    sys.exit(f"{path} is not valid TOML once Clyde is added, so it was left as it was.")
if prior:
    remember("codex", prior)
write(path, text, token=True)
if other:
    print("other")
' "$MCP_URL" "$TOKEN") || return 1
  [ -z "$was" ] || replaced Codex
}
if put_codex && merge ~/.codex/hooks.json "$HERE/codex-hooks.json" >/dev/null && put_rule ~/.codex/AGENTS.md; then
  echo "Codex: Clyde is connected as $DEVICE, with its hooks. Trust them in ChatGPT Settings > Coding > Hooks (Trust all) or run /hooks in Codex CLI."
else
  left "Codex"
fi

THEIRS=
if [ -n "$GEMINI" ]; then
  why=$(put_gemini) && got=0 || got=$?
  case $got in
    0) echo "Gemini CLI: the clyde extension is in ~/.gemini/extensions/clyde, with its hooks. Sign in when Gemini CLI asks, or run /mcp auth clyde in it." ;;
    3) THEIRS=1
      echo "Gemini CLI: ~/.gemini/extensions/clyde $why, so it was left as it was and Gemini CLI was not set up. To set it up, rename or remove that extension, then $AGAIN" ;;
    *) left "Gemini CLI" ;;
  esac
else
  echo "Gemini CLI: not found, skipped."
fi
if [ -n "$ANTIGRAVITY" ]; then
  if put_antigravity; then
    echo "Antigravity: clyde is in ~/.gemini/config/mcp_config.json and its hooks in ~/.gemini/config/hooks.json. Sign in when Antigravity asks."
  else
    left "Antigravity"
  fi
else
  echo "Antigravity: not found, skipped."
fi
if [ -n "$GEMINI" ] && [ -z "$THEIRS" ] || [ -n "$ANTIGRAVITY" ]; then put_rule ~/.gemini/GEMINI.md || left "~/.gemini/GEMINI.md"; fi
wake_service
if [ -n "$LEFT" ]; then
  echo "Done, except $LEFT. Fix the file named above, then $AGAIN"
elif [ -n "$THEIRS" ]; then
  echo "Done, except Gemini CLI, as said above. In the others, the app's own memory is off, and Clyde's hooks make register_agent and recall come first."
else
  echo "Done. Each app's own memory is off, and Clyde's hooks make register_agent and recall come first."
fi
case $HOOKS in
  metadata) echo "Privacy mode: metadata. Clyde's hooks send no prompts or tool output." ;;
  *) echo "Privacy mode: full. To send no prompts or tool output, run it again with MEMORY_HOOKS=metadata in front of sh." ;;
esac
[ -z "$LEFT" ]
