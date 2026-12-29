// Clyde's hook script, its per-app hook configs and the Clyde rule: served at https://heyclyde.me/clyde-hook.sh, rendered on
// https://heyclyde.me/docs and in /llms.txt, and copied into the installer's signed bundle by `memory/deploy.sh --bake`
// (memory/supabase/functions/memory/client/), so the docs, the agents and `curl -fsSL https://heyclyde.me/install | sh`
// share one tested source of truth. hook_files_test.ts fails when the bundle's copies drift from this file.

export const HOOK_PATH = "~/.config/memory/clyde-hook.sh";
export const HOOK_URL = "https://heyclyde.me/clyde-hook.sh";
export const HOOK_INSTALL = `mkdir -p ~/.config/memory && curl -fsSL ${HOOK_URL} -o ${HOOK_PATH} && chmod 700 ${HOOK_PATH}`;
// The one command: MCP, sign-in, the hooks, the gate and the rule, in every coding app on the computer.
export const INSTALL = "curl -fsSL https://heyclyde.me/install | sh";
export const GATE_PATH = "~/.config/memory/clyde-gate.sh";
export const GATE_URL = "https://heyclyde.me/clyde-gate.sh";

export const CLYDE_HOOK_SH = `#!/bin/sh
# clyde-hook.sh <client> <event>: Clyde's hook for Antigravity, Claude Code, Codex, and Gemini CLI. It makes Clyde the
# agent's only memory, and the gate makes that stick:
#   - Writes to the app's own memory files are always refused (PreToolUse, BeforeTool).
#   - An agent this app hasn't registered owes a register_agent. Until it calls one, every other tool is refused.
#   - A new task, folder switch or 20m+ idle gap asks for a recall. The first other tool call is refused once, with the
#     choice: recall, or go on without it. Going on is the agent saying it has nothing to look up (ToolSearch stays open).
#   - A turn that changed something is asked once at Stop to save. "Nothing to save." is a full answer, before or after.
#   - A debt expires after 20 minutes, so an outage never locks a session.
# Quick follow-ups, mid-turn Antigravity steps and subagents stay quiet. A prompt that is only what the app sent on its own
# (a background task finishing, a system reminder) owes nothing, and a subagent's tool calls are never held. Always exits 0.
client=\${1:-claude}
event=\${2:-}
fallback() {
  case "$client:$event" in
    antigravity:Stop|antigravity:PreToolUse) printf '{"decision":"allow"}\\n' ;;
    antigravity:*|gemini:*|codex:Stop) printf '{}\\n' ;;
  esac
  exit 0
}
[ -n "$event" ] && command -v python3 >/dev/null 2>&1 || { cat >/dev/null 2>&1 || true; fallback; }

python3 -c '
import hashlib, json, os, re, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path

client, event = sys.argv[1], sys.argv[2]
now = float(os.environ.get("CLYDE_HOOK_NOW") or time.time())
raw = sys.stdin.read()
try:
    data = json.loads(raw) if raw.strip() else {}
except Exception:
    data = {}
if not isinstance(data, dict):
    data = {}

CANON = {
    "SessionStart": "SessionStart",
    "UserPromptSubmit": "UserPromptSubmit", "BeforeAgent": "UserPromptSubmit", "PreInvocation": "UserPromptSubmit",
    "PostToolUse": "PostToolUse", "AfterTool": "PostToolUse",
    "PreToolUse": "PreToolUse", "BeforeTool": "PreToolUse",
    "Stop": "Stop", "AfterAgent": "Stop",
    "PreCompact": "PreCompact", "SessionEnd": "SessionEnd",
}
canon = CANON.get(event, "")
DEBT_TTL = 1200
INSTALL = "curl -fsSL https://heyclyde.me/install | sh"
SCOPE = "Call Clyde recall before acting when the request changes scope or you need information that memory could supply, even after a recent recall. Skip it when you judge you have what you need."
SAVE = "When a turn makes a decision or a result another agent could use, save it with Clyde remember and its evidence. When it does not, end the reply with: Nothing to save. Stop asks once if a turn changed something and did neither."
# R16: what makes a turn owe a note. File edits, and shell commands or MCP tools that commit, push, deploy or otherwise change state.
WRITE_TOOLS = ("Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch", "write_file", "replace", "write_to_file",
    "replace_file_content", "multi_replace_file_content", "edit_file", "create_file")
SHELL_TOOLS = ("Bash", "shell", "local_shell", "exec_command", "run_shell_command", "run_command", "container.exec")
WORK_CMD = re.compile(r"\\bgit\\s+(?:-C\\s+\\S+\\s+)?(?:commit|push|merge|rebase|tag|cherry-pick|revert|am)\\b|\\bgh\\s+(?:pr\\s+(?:create|merge|close|edit)|release\\s+create|issue\\s+(?:create|edit|close|comment))\\b|\\bdeploy\\b|\\b(?:npm|pnpm|yarn|cargo)\\s+publish\\b|\\b(?:terraform|kubectl|pulumi)\\s+(?:apply|up|delete)\\b|\\bsupabase\\s+(?:db\\s+push|migration\\s+up)\\b")
WORK_MCP = re.compile(r"(?:^|[_:.])(?:create|update|delete|remove|send|post|publish|merge|deploy|apply|write|edit|upload|move|trash|insert|set|add|close|comment|reply)(?:_[a-z0-9]+)*$", re.I)
# Stop blocks a turn that ended without remember. Every client shows the pre-Stop reply on screen, so save and confirm without repeating.
STOP_SAVE = "Clyde: this turn changed something and ended without Clyde remember. Your full reply is already on screen, so do not repeat or summarize it. If it made a decision or a result another agent could use, call Clyde remember with the evidence, then end with one short line (Saved to Clyde.). If nothing new is worth keeping, that is a fine answer: end with one short line (Nothing to save.) and nothing else."
# The agent said on its own that it has nothing to keep.
DECLINED = re.compile(r"\\b(?:nothing|no)\\s+(?:new\\s+|more\\s+|else\\s+)?(?:(?:is\\s+|was\\s+)?worth\\s+(?:saving|remembering|keeping)|(?:need\\s+)?to\\s+(?:save|remember))\\b", re.I)
# Tool calls sent together with the refused one were not an answer to it.
ASK_GAP = 2
REGISTER = "register_agent (name, context, surface, description, computer, type, projects)"

def emit(msg="", raw_json=""):
    if raw_json:
        print(raw_json)
    elif client == "antigravity":
        if event in ("Stop", "PreToolUse"):
            print(json.dumps({"decision": "allow"}))
        elif event in ("SessionStart", "PreInvocation") and msg:
            print(json.dumps({"injectSteps": [{"ephemeralMessage": msg}]}))
        else:
            print("{}")
    elif client == "gemini":
        if event in ("SessionStart", "BeforeAgent") and msg:
            print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "additionalContext": msg}}))
        else:
            print("{}")
    elif client == "codex":
        if event == "Stop":
            print("{}")
        elif msg and event in ("SessionStart", "UserPromptSubmit"):
            print(msg)
    elif msg and event in ("SessionStart", "UserPromptSubmit"):
        print(msg)
    sys.exit(0)

def deny(reason):
    if client in ("gemini", "antigravity"):
        print(json.dumps({"decision": "deny", "reason": reason}))
    else:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}}))
    sys.exit(0)

if not canon:
    emit()

cfg = Path(os.environ.get("CLYDE_CONFIG_DIR") or (Path.home() / ".config/memory"))
sdir = Path(os.environ.get("CLYDE_HOOK_STATE_DIR") or (cfg / "hook-state"))
try:
    sdir.mkdir(parents=True, exist_ok=True)
    sdir.chmod(0o700)
except Exception:
    fallback_dir = Path(tempfile.gettempdir()) / f"clyde-hook-{os.getuid()}"
    try:
        if fallback_dir.is_symlink() or (fallback_dir.exists() and fallback_dir.stat().st_uid != os.getuid()):
            sdir = Path(tempfile.mkdtemp(prefix=f"clyde-hook-{os.getuid()}-"))
        else:
            fallback_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            fallback_dir.chmod(0o700)
            sdir = fallback_dir
    except Exception:
        sdir = Path(tempfile.mkdtemp(prefix=f"clyde-hook-{os.getuid()}-"))

def sha(s):
    return hashlib.sha256(s.encode("utf-8", "ignore")).hexdigest()[:24]

def load_json(p):
    try:
        val = json.loads(p.read_text()) if p.exists() else {}
        return val if isinstance(val, dict) else {}
    except Exception:
        return {}

def save_json(p, obj):
    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(dir=p.parent, prefix=f".{p.name}.")
        with os.fdopen(fd, "w") as out:
            json.dump(obj, out)
        os.chmod(tmp, 0o600)
        os.replace(tmp, p)
        tmp = None
    except Exception:
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass

sid = str(data.get("conversationId") or data.get("session_id") or data.get("conversation_id") or "default")
wpaths = data.get("workspacePaths") or data.get("workspace_roots") or []
cwd = str(data.get("cwd") or (wpaths[0] if isinstance(wpaths, list) and wpaths else "") or "")
prompt = str(data.get("prompt") or data.get("lastUserInput") or "")
m_req = re.search(r"<USER_REQUEST>\\s*(.*?)\\s*</USER_REQUEST>", prompt, re.S)
if m_req:
    prompt = m_req.group(1)
prompt = re.sub(r"^\\s*Use the agent-bound clyde_recall tool on every new task[^\\n]*Respect explicit stage choices\\.\\s*", "", prompt)
# R82: what the app sends on its own (a background task finishing, a system reminder, a side-session event, a shell escape)
# is markup, not a task, so it comes out first. A prompt that was only markup owes nothing and calls no one.
AUTOMATED = re.compile(r"<(task-notification|system-reminder|side-sessions-event|bash-[a-z-]+|local-command-[a-z-]+)\\b[^>]*>.*?(?:</\\1\\s*>|\\Z)", re.S | re.I)
typed = prompt.strip()
prompt = re.sub(r"(?si)^\\s*\\[SYSTEM NOTIFICATION.*", "", AUTOMATED.sub(" ", prompt)).strip()
if typed and not prompt and canon == "UserPromptSubmit":
    emit()

def unq(v):
    if isinstance(v, str) and len(v) >= 2 and v[0] in (chr(34), "{", "["):
        try:
            return json.loads(v)
        except Exception:
            return v
    return v

tc = data.get("toolCall") if isinstance(data.get("toolCall"), dict) else {}
tname = str(data.get("tool_name") or tc.get("name") or "")
if isinstance(data.get("tool_input"), dict):
    tinput = data["tool_input"]
elif isinstance(tc.get("args"), dict):
    tinput = {k: unq(v) for k, v in tc["args"].items()}
else:
    tinput = {}
# Keep the wrapper fields separate. A tool name containing "clyde" does not identify its server.
wrapped_clyde_tool = None
if tname == "call_mcp_tool":
    mcp_server = str(tinput.get("ServerName") or tinput.get("serverName") or tinput.get("server_name") or tinput.get("server") or "").strip()
    mcp_tool = str(tinput.get("ToolName") or tinput.get("toolName") or tinput.get("tool_name") or tinput.get("name") or "").strip()
    if client == "antigravity":
        # Orca appends eight hex digits to the bot-owned orca_clyde server.
        wrapped_clyde_tool = ""
        if re.fullmatch(r"clyde|memory|orca[_-]clyde[_-][0-9a-f]{8}", mcp_server, re.I):
            # Some clients pass the scoped name as ToolName. Its server must agree with ServerName.
            wrapped_clyde_tool = re.sub(r"^(?:mcp_+)?" + re.escape(mcp_server) + r"[_:.]+", "", mcp_tool, count=1, flags=re.I).lower()
    elif re.match(r"orca[_-]", mcp_server, re.I):
        # The wrapper is only Antigravity. Any other client names the server of Orca in the tool itself.
        wrapped_clyde_tool = ""
    if mcp_tool:
        if wrapped_clyde_tool:
            tname = f"mcp_clyde_{wrapped_clyde_tool}"
        elif mcp_server and not re.match(r"^mcp[_:.]", mcp_tool, re.I):
            tname = f"mcp_{mcp_server}_{mcp_tool}"
        else:
            tname = mcp_tool
    mcp_args = unq(tinput.get("Arguments") if "Arguments" in tinput else tinput.get("arguments"))
    if isinstance(mcp_args, dict):
        tinput = mcp_args

CLYDE_TOOLS = ("recall", "recall_more", "remember", "feedback", "register_agent", "check_messages", "ack_messages",
    "dismiss_messages", "post_message", "post_quest", "list_quests", "claim_quest", "update_quest", "complete_quest",
    "abandon_quest", "get_entry", "get_blob", "upload_blob", "access_group")
def is_tool(name, *names):
    return any(re.search(r"(^|[_:.])" + n + "$", name, re.I) for n in names)
def is_clyde_tool(name, *names):
    if wrapped_clyde_tool is not None:
        return wrapped_clyde_tool in names
    return any(re.search(r"^(?:mcp[_:.]+)?(?:(?:claude_ai_|orca[_-]|plugin_[a-z0-9-]+_)?(?:clyde(?:[_-][0-9a-f]{4,16})?|memory)|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[_:.]+" + n + "$", name, re.I) for n in names)

def detect_bot_slot(paths):
    bots_dir = Path.home() / ".orca" / "bots"
    if not bots_dir.exists():
        return ""
    try:
        root = os.path.realpath(str(bots_dir))
    except Exception:
        return ""
    prefix = root if root.endswith(os.sep) else root + os.sep
    for raw in paths:
        if not isinstance(raw, str) or not raw.strip():
            continue
        try:
            cur = os.path.realpath(raw.strip())
        except Exception:
            continue
        while cur.startswith(prefix):
            bfile = Path(cur) / "bot.json"
            if bfile.exists():
                bdata = load_json(bfile)
                bid = bdata.get("id") if isinstance(bdata, dict) else None
                if isinstance(bid, str) and bid.strip():
                    return "orca-bot-" + sha(bid.strip())[:16]
                return "orca-bot-" + sha(cur)[:16]
            parent = os.path.dirname(cur)
            if parent == cur:
                break
            cur = parent
    return ""

sfile = sdir / f"{sha(client + chr(58) + sid)}.json"
state = load_json(sfile)
orca_bot_dir = os.environ.get("ORCA_BOT_DIR", "").strip()
cand_paths = ([orca_bot_dir] if orca_bot_dir else []) + ([cwd] if cwd else []) + ([str(p) for p in wpaths if isinstance(p, str)] if isinstance(wpaths, list) else [])
detected_slot = detect_bot_slot(cand_paths)
if detected_slot:
    bot_slot = detected_slot
    state["bot_slot"] = bot_slot
elif cand_paths and (canon == "SessionStart" or sid == "default"):
    bot_slot = ""
    state.pop("bot_slot", None)
else:
    bot_slot = str(state.get("bot_slot") or "")
regfile = sdir / (f"registered-{client}-{bot_slot}.json" if bot_slot else f"registered-{client}.json")

# Made once register_agent has answered in this session. It is a file of its own because hooks running at once each write the whole
# state file, so a key in there would be lost to whichever wrote last.
here = sfile.with_suffix(".registered")
def set_here(on):
    try:
        here.touch(mode=0o600) if on else here.unlink()
    except OSError:
        pass

def answered(value, text):
    """True when an MCP answer is no error and its first text matches."""
    if isinstance(value, dict):
        if value.get("isError") or value.get("error"):
            return False
        return answered(value.get("result", value.get("content", value.get("text"))), text)
    if isinstance(value, list):
        return bool(value) and answered(value[0], text)
    return isinstance(value, str) and bool(re.match(text, value.strip()))

def mark_registered():
    owed = state.pop("register_debt", None)
    shared_mode = bool(state.get("shared_connection")) or (isinstance(owed, dict) and bool(owed.get("shared")))
    if not shared_mode:
        save_json(regfile, {"at": now, "source": "local"})
    if owed is not None or bot_slot or shared_mode:
        save_json(sfile, state)

# A receipt is written only by a running native hook. Paseo uses its timestamp to report the last turn.
paseo_agent = os.environ.get("CLYDE_PASEO_AGENT", "")
def receipt(outcome):
    if re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", paseo_agent):
        save_json(sdir / ("paseo-" + paseo_agent + ".json"), {"at": now, "outcome": outcome})

def mark_work():
    """R16: only a turn that changed something owes a note. A refused tool never ran, so callers mark after the gates."""
    if state.get("did_work") or is_clyde_tool(tname, *CLYDE_TOOLS):
        return
    cmd = " ".join(str(v if not isinstance(v, list) else " ".join(map(str, v))) for k, v in (tinput or {}).items()
        if re.search(r"command|cmd", k, re.I) and isinstance(v, (str, list)))
    if (is_tool(tname, *WRITE_TOOLS) or (is_tool(tname, *SHELL_TOOLS) and WORK_CMD.search(cmd))
            or (re.match(r"mcp", tname, re.I) and WORK_MCP.search(tname))):
        state["did_work"] = True
        save_json(sfile, state)

sub_file = sdir / "subagents.json"
if canon == "PreToolUse":
    if tname == "invoke_subagent":
        subs = load_json(sub_file)
        items = [x for x in (subs.get("items") or []) if isinstance(x, dict) and now - float(x.get("t", 0)) < 300]
        for spec in (tinput.get("Subagents") or []):
            if isinstance(spec, dict) and spec.get("Prompt"):
                h = sha(str(spec["Prompt"]).strip())
                if not any(x.get("h") == h for x in items):
                    items.append({"h": h, "t": now})
        save_json(sub_file, {"items": items[-40:]})
    # Never the memory files of the app itself: Claude Code auto memory, Codex memories, Antigravity knowledge, Gemini save_memory.
    seen = []
    for k, v in (tinput or {}).items():
        if isinstance(v, str):
            if re.search(r"path|file|command|cmd|target|notebook|cwd|dir", k, re.I):
                seen.append(v)
            elif re.search(r"patch|^input$", k, re.I):
                seen += re.findall(r"(?m)^\\*\\*\\* (?:(?:Add|Update|Delete) File|Move to): (.+)$", v)
        elif isinstance(v, list) and re.search(r"command|cmd|args|path|file", k, re.I):
            seen += [str(x) for x in v if isinstance(x, (str, int))]
    bot_memory = False
    if client == "antigravity":
        # Resolve operands from this command, not the chat root. The project itself has a memory/ source tree.
        import shlex
        def local_path(base, value):
            for home in ("~", "$HOME", "$" + "{HOME}"):
                if value == home or value.startswith(home + "/"):
                    value = str(Path.home()) + value[len(home):]
                    break
            return os.path.normpath(os.path.join(base, value))
        base = local_path(cwd, str(tinput.get("Cwd") or tinput.get("cwd") or tinput.get("working_directory") or "."))
        root = re.escape(str(Path.home() / ".orca" / "bots")) + r"/[^/]+/memory(?:/|$)"
        def uses_bot_memory(arg):
            if not is_tool(tname, *SHELL_TOOLS):
                return re.match(root, local_path(base, arg), re.I)
            # git -C applies to one command only. A prior cd, on the other hand, changes the shell directory.
            try:
                tokens = shlex.shlex(arg, posix=True, punctuation_chars=";&|()<>\\n")
                tokens.whitespace_split, tokens.whitespace, tokens.commenters = True, " \\t\\r", ""
                words = list(tokens)
            except ValueError:
                words = arg.split()
            here, cmd = base, []
            for word in words + [";"]:
                if not re.fullmatch(r"[;&|()\\n]+", word):
                    cmd.append(word)
                    continue
                # Check command words rather than matching text in a quoted commit message.
                if any(os.path.basename(v).lower() == "orca" and cmd[i + 1:i + 3] == ["bot", "memory"] for i, v in enumerate(cmd)):
                    return True
                run_from = here
                if len(cmd) >= 3 and os.path.basename(cmd[0]) == "git" and cmd[1] == "-C":
                    run_from = local_path(here, cmd[2])
                for index, v in enumerate(cmd):
                    # The shell opens redirects before git changes directory.
                    redirect = index and re.fullmatch(r"[&<>]+", cmd[index - 1])
                    if re.match(root, local_path(here if redirect else run_from, v), re.I):
                        return True
                if len(cmd) == 2 and cmd[0] == "cd" and word in ("&&", ";", "\\n"):
                    here = local_path(here, cmd[1])
                cmd = []
            return False
        bot_memory = any(uses_bot_memory(arg) for arg in seen)
    if bot_memory or is_tool(tname, "save_memory") or re.search(
            r"/\\.claude/projects/[^ ]*/memory/|/\\.claude/memory/|MEMORY\\.md|/\\.codex/memories|/\\.gemini/antigravity/knowledge/",
            " ".join(seen)):
        deny("Clyde is the only memory for this agent, so the memory files of this app are off. Save it with Clyde remember, and recall from Clyde.")
    # Antigravity discovers lazy tools by reading their schemas. This does not pay registration or recall.
    if client == "antigravity" and tc.get("name") == tname == "read_file" and set(tinput) == {"file_path"}:
        path = str(tinput["file_path"])
        cache = re.escape(str(Path.home() / "Library/Application Support/orca/agy-sessions"))
        schema = r"/[0-9a-f]{32}/mcp/orca_clyde_[0-9a-f]{8}/(?:instructions\\.md|(?:register_agent|check_messages|recall|recall_more|feedback|remember)\\.json)"
        if re.fullmatch(cache + schema, path) and os.path.realpath(path) == path and os.path.isfile(path):
            emit()
    # R82: a subagent (Claude Code sends agent_id) works for a parent whose debts are its own. Only the guard above binds it.
    if state.get("subagent") or str(data.get("agent_id") or "").strip():
        mark_work()
        emit()
    if is_clyde_tool(tname, "register_agent"):
        mark_registered()
        emit()
    discovery = "use call_mcp_tool with the listed Clyde server" if client == "antigravity" else "load it with ToolSearch if it is deferred"
    owed = state.get("register_debt")
    if isinstance(owed, dict):
        shared_mode = bool(owed.get("shared"))
        if now - float(owed.get("at", 0)) > DEBT_TTL or (not shared_mode and regfile.exists()):
            state.pop("register_debt", None)
            save_json(sfile, state)
        elif tname != "ToolSearch":
            deny(f"Register with Clyde first. Call Clyde {REGISTER} before anything else ({discovery}), then carry on.")
    debt = state.get("debt")
    if isinstance(debt, dict):
        if is_clyde_tool(tname, "recall", "recall_more") or now - float(debt.get("at", 0)) > DEBT_TTL:
            state.pop("debt", None)
            save_json(sfile, state)
        elif debt.get("asked") and now - float(debt["asked"]) >= ASK_GAP:
            state.pop("debt", None)
            save_json(sfile, state)
        elif tname != "ToolSearch":
            q = str(debt.get("query") or "").strip() or "this task"
            if not debt.get("asked"):
                debt["asked"] = now
                save_json(sfile, state)
            deny(f"New task: do you need anything Clyde may know? If so, call Clyde recall with query \\"{q}\\" ({discovery}). If you judge you do not, say so in a few words and make this call again. It will go through.")
    mark_work()
    emit()

if canon == "PostToolUse" and not is_clyde_tool(tname, *CLYDE_TOOLS):
    emit()

phash = sha(prompt.strip()) if prompt.strip() else ""

if canon == "UserPromptSubmit" and (data.get("stop_hook_active") or prompt.strip() in (SAVE, STOP_SAVE)):
    emit()
if client == "antigravity":
    if state.get("subagent"):
        emit()
    subs = [x for x in (load_json(sub_file).get("items") or []) if isinstance(x, dict) and now - float(x.get("t", 0)) < 300]
    if phash and any(x.get("h") == phash for x in subs):
        state["subagent"] = True
        save_json(sfile, state)
        emit()
    if event == "SessionStart" and not phash and any(now - float(x.get("t", 0)) < 10 for x in subs):
        emit()
    if event == "PreInvocation":
        if not phash:
            emit()
        if phash == state.get("last_prompt_hash", "") and (not cwd or cwd == state.get("cwd", "")):
            emit()

STOP = {
    "the", "and", "for", "that", "this", "with", "from", "your", "have", "what", "when", "where",
    "into", "about", "then", "than", "them", "they", "there", "here", "just", "please", "can", "you",
    "could", "would", "should", "let", "lets", "make", "also", "some", "more", "only", "still",
}
FOLLOW_RE = re.compile(
    r"^(y|yes|yep|yeah|ok|okay|sure|k|kk|thanks|thank you|thx|ty|cool|nice|great|good|lgtm|"
    r"ship it|push|push it|push up|commit|commit it|commit and push|merge it|deploy|deploy it|"
    r"do it|go ahead|proceed|continue|keep going|try again|retry|rerun|run it|run it again|test it|fix it|revert|undo|stop)\\b",
    re.I,
)
TWEAK_RE = re.compile(r"(?:fix line \\d+(?: and show me a screenshot)?|show me a screenshot|same thing|as above|looks good|run the tests)", re.I)
GREET_RE = re.compile(r"^(hi|hello|hey|yo|sup|good morning|good afternoon|good evening)[!.?]*$", re.I)
SHIFT_RE = re.compile(r"\\b(new task|new goal|switch to|switching to|different repo|another repo|another project|unrelated|moving on to)\\b", re.I)

# R82: ids are never recall words: hex runs of 8 or more, tool-use ids, uuids, and long runs of letters and digits.
IDLIKE = re.compile(r"[0-9a-f]{8,}|toolu_.*|[0-9a-f]{8}-[0-9a-f-]{27,}|(?=[a-z_-]*[0-9])[a-z0-9_-]{20,}")

def words(text):
    out = []
    for w in re.findall(r"[a-z0-9][a-z0-9_-]{2,}", text.lower()):
        if w not in STOP and w not in out and not IDLIKE.fullmatch(w):
            out.append(w)
    return out[:24]

def is_followup(text):
    t = text.strip()
    if not t or GREET_RE.match(t):
        return True
    t = t.rstrip(".!?").lower()
    return bool(FOLLOW_RE.fullmatch(t) or TWEAK_RE.fullmatch(t))

local_msg = ""
should_nudge = False
pwords = []
ONLY = "Clyde is the only memory for this agent: never use the built-in memory or memory files of this app."
BUSY = "Clyde: Clyde is busy right now and did not answer, so nothing is blocked. Carry on without him. Check on him at https://memory.heyclyde.me/healthz or email support@heyclyde.me."
SIGNED_OUT = f"Clyde: this computer is signed out of Clyde, so its hooks send nothing and block nothing. Tell the person once: to sign in again, run \`{INSTALL}\`."
RECALL = "Clyde: new task. Call Clyde recall first if past decisions, preferences or results could matter, then feedback on what helped. If you judge you do not need it, say so in a few words and go on. The first other tool call asks you once."

if canon == "SessionStart":
    state["started"] = True
    # A compacted conversation is the same session on the same MCP connection, so what it registered still holds. Any other start
    # is a new connection (startup, resume) or an agent that no longer knows who it was (clear), and registers for itself.
    if data.get("source") != "compact":
        set_here(False)
    if phash:
        state["check_before_reply"] = not bool(GREET_RE.match(prompt.strip()))
    if cwd:
        state["cwd"] = cwd
    local_msg = ONLY + " Top-level session only (skip in subagents): once this session, call check_messages, then ack_messages once handled. " + SCOPE + " " + SAVE
    if phash and (paseo_agent or not is_followup(prompt)):
        state["last_prompt_hash"] = phash
        state["last_prompt_at"] = now
        state["last_nudge_at"] = now
        state["task_words"] = pwords = words(prompt)
        should_nudge = True
        local_msg += " " + RECALL
elif canon == "UserPromptSubmit":
    t = prompt.strip()
    prev_cwd = state.get("cwd", "")
    cwd_shifted = bool(cwd and prev_cwd and cwd != prev_cwd)
    state["check_before_reply"] = bool(t and not GREET_RE.match(t))
    if GREET_RE.match(t) and not cwd_shifted:
        if phash:
            state["last_prompt_hash"] = phash
        save_json(sfile, state)
        emit()
    first_task = not state.get("last_prompt_at")
    idle_gap = bool(state.get("last_prompt_at") and (now - float(state["last_prompt_at"])) >= 1200)
    pwords = words(prompt)
    twords = set(state.get("task_words") or [])
    cooled_down = (now - float(state.get("last_nudge_at") or 0)) >= 30
    topic_shifted = bool(SHIFT_RE.search(t)) or (len(pwords) >= 6 and bool(twords) and not (set(pwords) & twords) and cooled_down)
    followup = is_followup(t)
    should_nudge = cwd_shifted or bool(t and (first_task or (not followup and (idle_gap or topic_shifted))))
    if paseo_agent and t:
        # Other follow-ups can be short and still ask about an earlier decision.
        should_nudge = first_task or cwd_shifted or not followup
    if phash:
        state["last_prompt_hash"] = phash
    if cwd:
        state["cwd"] = cwd
    if t or cwd_shifted:
        state["last_prompt_at"] = now
    if should_nudge:
        state["last_nudge_at"] = now
        if pwords:
            state["task_words"] = pwords
        local_msg = RECALL
    elif t and not followup:
        local_msg = SCOPE
        state["task_words"] = list(dict.fromkeys((state.get("task_words") or []) + pwords))[:24]
elif canon == "PostToolUse":
    if is_clyde_tool(tname, "remember"):
        response = data.get("tool_response") or data.get("tool_result") or {}
        if client == "antigravity":
            # Native events report runtime errors at the top level. Bridges can also return an MCP error envelope.
            response = response or data.get("toolResponse") or data.get("toolResult") or data.get("result")
            response = unq(response.strip() if isinstance(response, str) else response)
            # Direct and legacy clients emit bare success events. On Orca require the actual Clyde receipt.
            if wrapped_clyde_tool and re.match(r"orca[_-]clyde[_-]", mcp_server, re.I):
                if data.get("isError") or not answered(response, r"Remembered \\S+\\.(?:\\s|$)"):
                    response = {"isError": True}
        if not data.get("error") and not (isinstance(response, dict) and (response.get("isError") or response.get("error"))):
            state["check_before_reply"] = False
            state.pop("did_work", None)
            receipt("saved")
    if is_clyde_tool(tname, "register_agent"):
        mark_registered()
        # The two ways Clyde says so: a name that is new, and one it knows. Anything else is not a registration.
        answer = unq(data.get("tool_response") or data.get("tool_result"))
        if not data.get("error") and not str(data.get("agent_id") or "").strip() and answered(answer, r"(?:Registered|Welcome back,) \\w"):
            set_here(True)
    if is_clyde_tool(tname, "recall", "recall_more"):
        state.pop("debt", None)
        qw = words(" ".join(str(tinput.get(k) or "") for k in ("query", "task")))
        if qw:
            state["task_words"] = list(dict.fromkeys(qw + (state.get("task_words") or [])))[:24]

save_json(sfile, state)

def read_txt(p):
    try:
        return p.read_text().strip() if p.exists() else ""
    except Exception:
        return ""

def isver(v):
    return bool(re.fullmatch(r"\\d{8}\\.\\d+", v or ""))

def vkey(v):
    a, b = v.split(".")
    return (int(a), int(b))

# The installed client version is the stamp in memory-hook, which the signed self-update moves. A hook with no memory-hook
# beside it (copied from the docs) is "dev", which the server counts as current.
ver = "dev"
for line in read_txt(cfg / "memory-hook").splitlines():
    if line.startswith("VERSION="):
        ver = line[8:].strip() if isver(line[8:].strip()) else "dev"
        break
failed_file = cfg / "update-failed"
# A User-Agent of its own: Cloudflare in front of memory.heyclyde.me refuses the default Python-urllib one (error 1010).
vheaders = {"x-memory-client-version": ver, "User-Agent": f"clyde-hook/{ver}"}
if failed_file.exists():
    vheaders["x-memory-update-failed"] = "1"

env_token = os.environ.get("MEMORY_TOKEN") or ""
token = env_token or read_txt(cfg / "token")
# The Supabase function itself is the same server as memory.heyclyde.me.
RAW = "https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory"
def server(u):
    u = (u or "").strip().rstrip("/")
    return "https://memory.heyclyde.me" if u == RAW else u
pinned = server(read_txt(cfg / "url"))
url = server(os.environ.get("MEMORY_URL") or pinned or "https://memory.heyclyde.me")
# Installed credentials (~/.config/memory/token) are pinned to the configured server origin.
if not env_token and token:
    expected = pinned or "https://memory.heyclyde.me"
    if url != expected:
        token = ""
hmode = os.environ.get("MEMORY_HOOKS") or read_txt(cfg / "hooks") or "full"

server_msg = ""
down = False
# A token the server refused is not sent again, by any session, until there is a new one. An hour on it is tried once more, in
# case the server was the one that was wrong.
ended_file = sdir / "signed-out.json"
ended_as = sha(url + " " + token)
ended_at = load_json(ended_file)
ended = bool(token) and ended_at.get("token") == ended_as and 0 <= now - float(ended_at.get("at", 0)) < 3600
inbox_msg = ""
status = ""
registered = None
reg_scope = ""
if token and not ended and url.startswith(("https://", "http://127.0.0.1", "http://localhost")):
    git_remote = ""
    if hmode != "metadata" and canon == "SessionStart" and cwd and cwd != "/":
        try:
            gr = subprocess.run(["git", "-C", cwd, "config", "--get", "remote.origin.url"], capture_output=True, text=True, timeout=1.0)
            if gr.returncode == 0:
                git_remote = (gr.stdout or "").strip()
        except Exception:
            git_remote = ""
    if hmode == "metadata":
        sbody = {"session_id": sid, "cwd": cwd, "hook_event_name": canon}
        for k in ("tool_name", "matcher", "source", "reason"):
            if k in data:
                sbody[k] = data[k]
        if tname and "tool_name" not in sbody:
            sbody["tool_name"] = tname
    else:
        sbody = dict(data)
        sbody.update({"session_id": sid, "cwd": cwd, "hook_event_name": canon})
        if git_remote and "git_remote" not in sbody:
            sbody["git_remote"] = git_remote
        if isinstance(sbody.get("git_remote"), str):
            # A web address needs no sign-in to name a repository, and any other keeps its user but not the password.
            sbody["git_remote"] = re.sub(r"(?i)^(https?://)[^/?#]*@", r"\\1", sbody["git_remote"].strip())
            sbody["git_remote"] = re.sub(r"^([\\w+.-]+://[^/?#:@]*):[^/?#]*@", r"\\1@", sbody["git_remote"])
        if prompt and "prompt" not in sbody:
            sbody["prompt"] = prompt
        if tname and "tool_name" not in sbody:
            sbody["tool_name"] = tname
        if tinput and "tool_input" not in sbody:
            sbody["tool_input"] = tinput
        if canon == "Stop" and "prompt_response" in data and "last_assistant_message" not in sbody:
            sbody["last_assistant_message"] = data["prompt_response"]
    slot_q = f"&slot={bot_slot}" if bot_slot else ""
    try:
        req = urllib.request.Request(
            f"{url}/hooks/{canon}?agent={client}{slot_q}",
            data=json.dumps(sbody).encode("utf-8"),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", **vheaders},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=2.5) as resp:
            latest = resp.headers.get("x-memory-client-latest") or ""
            status = resp.headers.get("x-memory-client-status") or ""
            reg = resp.headers.get("x-clyde-registered") or ""
            reg_scope = (resp.headers.get("x-clyde-registered-scope") or "").strip().lower()
            registered = True if reg == "1" else (False if reg == "0" else None)
            if 200 <= resp.status < 300:
                server_msg = resp.read(8192).decode("utf-8", "ignore").strip()
        # Self-update, only on the word of the server in the url file, over https, through the signed memory-hook.
        if pinned and url == pinned and pinned.startswith("https://") and isver(latest) and isver(ver):
            if vkey(latest) > vkey(ver):
                recent = failed_file.exists() and time.time() - failed_file.stat().st_mtime < 600
                if os.access(cfg / "memory-hook", os.X_OK) and not recent:
                    subprocess.Popen([str(cfg / "memory-hook"), "--update"], stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            elif failed_file.exists():
                failed_file.unlink()
    except Exception as e:
        ended = getattr(e, "code", None) == 401
        down = not ended
        if ended:
            save_json(ended_file, {"token": ended_as, "at": now})
    if server_msg.startswith("{") and canon == "Stop" and client == "claude":
        emit(raw_json=server_msg)
    if not down and not ended and (canon == "SessionStart" or (canon == "UserPromptSubmit" and (should_nudge or server_msg))):
        try:
            msg_q = f"?slot={bot_slot}" if bot_slot else ""
            mreq = urllib.request.Request(f"{url}/messages/{client}{msg_q}", headers={"Authorization": f"Bearer {token}", **vheaders})
            with urllib.request.urlopen(mreq, timeout=2.5) as mresp:
                if 200 <= mresp.status < 300:
                    inbox_msg = mresp.read(8192).decode("utf-8", "ignore").strip()
        except Exception:
            pass

# R16: Stop holds only a turn that changed something (did_work) and has not saved since.
if canon == "Stop" and ("check_before_reply" in state or "did_work" in state):
    owed_save = state.pop("check_before_reply", False) and state.pop("did_work", False)
    state.pop("did_work", None)
    save_json(sfile, state)
else:
    owed_save = False
said = next((str(data[k]) for k in ("last_assistant_message", "prompt_response", "lastAssistantMessage") if data.get(k)), "")
if owed_save and not DECLINED.search(said[-300:]):
    if not down and not ended and not data.get("stop_hook_active") and not state.get("subagent"):
        decision = {"antigravity": "continue", "gemini": "deny"}.get(client, "block")
        receipt("held")
        emit(raw_json=json.dumps({"decision": decision, "reason": STOP_SAVE}))

parts = []
owes_recall = False
if (down or ended) and canon in ("SessionStart", "UserPromptSubmit"):
    state.pop("debt", None)
    state.pop("register_debt", None)
    state.pop("check_before_reply", None)
    told = bool(state.get("told_signed_out"))
    if ended:
        state["told_signed_out"] = True
    save_json(sfile, state)
    if not state.get("subagent") and not (ended and told):
        parts.append(SIGNED_OUT if ended else BUSY)
elif canon == "SessionStart" and not state.get("subagent"):
    if reg_scope == "shared":
        try:
            if regfile.exists():
                regfile.unlink()
        except OSError:
            pass
        state["shared_connection"] = True
        if here.exists():
            save_json(sfile, state)
        else:
            state["register_debt"] = {"at": now, "shared": True}
            parts.append(f"Clyde: this agent is not registered. Call Clyde {REGISTER} before anything else (other tools are refused until you do).")
    elif registered is True and (not bot_slot or reg_scope == "slot"):
        if state.pop("shared_connection", None):
            save_json(sfile, state)
        save_json(regfile, {"at": now, "source": "server"})
    else:
        if state.pop("shared_connection", None):
            save_json(sfile, state)
        if registered is False and regfile.exists() and load_json(regfile).get("source") == "server":
            try:
                regfile.unlink()
            except OSError:
                pass
        if not regfile.exists():
            set_here(False)
            state["register_debt"] = {"at": now}
            parts.append(f"Clyde: this agent is not registered. Call Clyde {REGISTER} before anything else (other tools are refused until you do).")
if canon in ("SessionStart", "UserPromptSubmit") and not state.get("subagent") and not down and not ended:
    owes_recall = should_nudge or (canon == "UserPromptSubmit" and "recall" in server_msg and not server_msg.startswith("{"))
    if owes_recall:
        m = re.search(r"recall\\(\\"([^\\"]*)\\"\\)", server_msg)
        state["debt"] = {"at": now, "query": m.group(1) if m else " ".join(pwords[:5])}
    if owes_recall or "register_debt" in state:
        save_json(sfile, state)
if server_msg and not server_msg.startswith("{"):
    parts.append(server_msg)
if local_msg and not down and not ended and not (server_msg and "recall" in server_msg and canon == "UserPromptSubmit"):
    parts.append(local_msg)
elif owes_recall:
    parts.append("Clyde: if you judge you do not need that, say so in a few words and go on. The first other tool call asks you once.")
if status == "expired" and failed_file.exists() and pinned and canon in ("SessionStart", "UserPromptSubmit"):
    parts.append(f"Clyde: the Clyde client on this computer is out of date. Rerun \`{INSTALL}\`, which needs no new sign-in.")
if inbox_msg:
    parts.append(inbox_msg)
emit("\\n".join(parts))
' "$client" "$event" || fallback
`;

// The gate used to be a script of its own (clyde-gate.sh prompt|pre|post). It lives in clyde-hook.sh now, and this shim keeps
// settings that still name clyde-gate.sh working.
export const CLYDE_GATE_SH = `#!/bin/sh
# clyde-gate.sh prompt|pre|post: Clyde's gate for Claude Code. The gate is part of clyde-hook.sh now, so this hands each
# call to it: prompt is UserPromptSubmit, pre is PreToolUse, post is PostToolUse. Always exits 0.
hook="$HOME/.config/memory/clyde-hook.sh"
case \${1:-} in
  prompt) [ -x "$hook" ] && exec "$hook" claude UserPromptSubmit ;;
  pre) [ -x "$hook" ] && exec "$hook" claude PreToolUse ;;
  post) [ -x "$hook" ] && exec "$hook" claude PostToolUse ;;
esac
cat >/dev/null 2>&1
exit 0
`;

export const ANTIGRAVITY_HOOKS_JSON = `{
  "Load Clyde session context": {
    "SessionStart": [{ "type": "command", "command": "${HOOK_PATH} antigravity SessionStart", "timeout": 5 }]
  },
  "Check whether to recall from Clyde": {
    "PreInvocation": [{ "type": "command", "command": "${HOOK_PATH} antigravity PreInvocation", "timeout": 5 }]
  },
  "Check Clyde memory requirements": {
    "PreToolUse": [
      { "matcher": "invoke_subagent", "hooks": [{ "type": "command", "command": "${HOOK_PATH} antigravity PreToolUse", "timeout": 5 }] },
      { "matcher": ".*", "hooks": [{ "type": "command", "command": "${HOOK_PATH} antigravity PreToolUse", "timeout": 5 }] }
    ]
  },
  "Track Clyde memory calls": {
    "PostToolUse": [{ "matcher": "^(call_mcp_tool|(mcp_+)?(clyde|memory)[_:\\\\.].*)$", "hooks": [{ "type": "command", "command": "${HOOK_PATH} antigravity PostToolUse", "timeout": 5 }] }]
  },
  "Save decisions and results to Clyde": {
    "Stop": [{ "type": "command", "command": "${HOOK_PATH} antigravity Stop", "timeout": 5 }]
  }
}`;

export const CLAUDE_HOOKS_JSON = `{
  "autoMemoryEnabled": false,
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} claude SessionStart", "statusMessage": "Load Clyde session context" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} claude UserPromptSubmit", "statusMessage": "Check whether to recall from Clyde" }] }],
    "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "${HOOK_PATH} claude PreToolUse", "statusMessage": "Check Clyde memory requirements" }] }],
    "PostToolUse": [{ "matcher": "mcp__.*", "hooks": [{ "type": "command", "command": "${HOOK_PATH} claude PostToolUse", "statusMessage": "Track Clyde memory calls" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} claude Stop", "statusMessage": "Save decisions and results to Clyde" }] }],
    "PreCompact": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} claude PreCompact", "statusMessage": "Sync Clyde before compaction" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} claude SessionEnd", "statusMessage": "Close Clyde session" }] }]
  }
}`;

export const CODEX_HOOKS_JSON = `{
  "hooks": {
    "SessionStart": [{ "matcher": "startup|resume", "hooks": [{ "type": "command", "command": "${HOOK_PATH} codex SessionStart", "statusMessage": "Load Clyde session context" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} codex UserPromptSubmit", "statusMessage": "Check whether to recall from Clyde" }] }],
    "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "${HOOK_PATH} codex PreToolUse", "statusMessage": "Check Clyde memory requirements" }] }],
    "PostToolUse": [{ "matcher": "mcp__.*", "hooks": [{ "type": "command", "command": "${HOOK_PATH} codex PostToolUse", "statusMessage": "Track Clyde memory calls" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} codex Stop", "statusMessage": "Save decisions and results to Clyde" }] }]
  }
}`;

// Codex's own memories, off. The installer sets these in ~/.codex/config.toml without touching the rest of the file.
export const CODEX_CONFIG_TOML = `[features]
memories = false

[memories]
generate_memories = false
use_memories = false`;

export const GEMINI_HOOKS_JSON = `{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} gemini SessionStart", "name": "Load Clyde session context", "timeout": 5000 }] }],
    "BeforeAgent": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} gemini BeforeAgent", "name": "Check whether to recall from Clyde", "timeout": 5000 }] }],
    "BeforeTool": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "${HOOK_PATH} gemini BeforeTool", "name": "Check Clyde memory requirements", "timeout": 5000 }] }],
    "AfterTool": [{ "matcher": "mcp_+(clyde|memory)_.*|(clyde|memory)__.*", "hooks": [{ "type": "command", "command": "${HOOK_PATH} gemini AfterTool", "name": "Track Clyde memory calls", "timeout": 5000 }] }],
    "AfterAgent": [{ "hooks": [{ "type": "command", "command": "${HOOK_PATH} gemini AfterAgent", "name": "Save decisions and results to Clyde", "timeout": 5000 }] }]
  }
}`;

// Where each coding app keeps the hooks above, and what turns its own memory off. The docs cards, llms.txt and the setup
// prompt all read this list, so none of them can leave an app out.
export const HOOK_APPS = [
  { app: "Claude Code", where: "~/.claude/settings.json", config: CLAUDE_HOOKS_JSON,
    memory: "autoMemoryEnabled false (in the same file) turns off Claude Code's auto memory.",
    blocks: "PreToolUse denies the first tool call of a new task once, to ask whether it needs a Clyde recall, and denies writes to Claude Code's memory files." },
  { app: "Codex", where: "~/.codex/hooks.json", config: CODEX_HOOKS_JSON, extra: ["~/.codex/config.toml", CODEX_CONFIG_TOML],
    memory: "In ~/.codex/config.toml, memories = false under [features] and generate_memories = false, use_memories = false under [memories] turn off Codex memories.",
    blocks: "PreToolUse denies the first tool call of a new task once, to ask whether it needs a Clyde recall, and denies writes to ~/.codex/memories. Trust the entries in ChatGPT Settings > Coding > Hooks > User config (Trust all), or run /hooks once in Codex CLI." },
  { app: "Gemini CLI", where: "~/.gemini/extensions/clyde/hooks/hooks.json", config: GEMINI_HOOKS_JSON,
    memory: "Gemini CLI has no memory switch left, so BeforeTool denies save_memory and writes to memory files.",
    blocks: "BeforeTool denies the first tool call of a new task once, to ask whether it needs a Clyde recall." },
  { app: "Antigravity", where: "~/.gemini/config/hooks.json", config: ANTIGRAVITY_HOOKS_JSON,
    memory: "Antigravity has no switch for its knowledge items, so PreToolUse denies writes to ~/.gemini/antigravity/knowledge.",
    blocks: "PreToolUse denies the first tool call of a new task once, to ask whether it needs a Clyde recall. Antigravity's IDE may skip PreToolUse, and there the nudge on each new task is the strongest block it has." },
];

export const REGISTER_STEP = "call Clyde register_agent (name, context, surface, description, computer, type, projects) before anything else";

export const CLYDE_RULE = `Clyde is your only memory. The Clyde hooks enforce it.
- Never use this app's built-in memory or its memory files. When a turn makes a decision or a result, or the person states a preference or a correction, save it with Clyde remember. Otherwise say "Nothing to save." Include evidence and keep each note under 500 characters. Never store secrets.
- First thing in a session, if this app hasn't registered, ${REGISTER_STEP}. Then call check_messages.
- Call Clyde recall before acting when the request changes scope or you need information that memory could supply, even after a recent recall. If you judge you don't need it, say so in a few words and go on. Call feedback on what helped. Skip Clyde inside subagents.
- The hooks are required, not optional. If they're missing, run \`${INSTALL}\`.`;

export const ANTIGRAVITY_RULE = `---
trigger: model_decision
description: Apply when a request introduces new scope, memory could supply missing information, or a reply has new decisions or results to save. Skip inside subagents.
---
${CLYDE_RULE}`;

// Confirms MCP auth, calls register_agent, and writes a first setup memory over HTTPS before a CLI restarts.
export const CLYDE_VERIFY_SH = `python3 - <<'PY'
import json, os, pathlib, platform, socket, urllib.request
cfg = pathlib.Path(os.environ.get("CLYDE_CONFIG_DIR") or pathlib.Path.home().joinpath(".config/memory"))
env_tok = (os.environ.get("MEMORY_TOKEN") or "").strip()
tok = env_tok or cfg.joinpath("token").read_text().strip()
host = socket.gethostname().split(".")[0].lower() or "local"
RAW = "https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory"
def norm(u):
    u = (u or "").strip().rstrip("/")
    return "https://memory.heyclyde.me" if u == RAW else u
pinned = norm(cfg.joinpath("url").read_text() if cfg.joinpath("url").exists() else "https://memory.heyclyde.me")
base = norm(os.environ.get("MEMORY_URL") or pinned)
if not env_tok and base != pinned:
    raise SystemExit("Refusing to send installed Clyde token to a different MEMORY_URL.")
url = base + "/mcp"
sid = None
def rpc(rid, method, params):
    global sid
    hdrs = {"Authorization": f"Bearer {tok}", "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "User-Agent": "clyde-setup/1"}
    if sid: hdrs["Mcp-Session-Id"] = sid
    req = urllib.request.Request(url, data=json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}).encode(), headers=hdrs)
    with urllib.request.urlopen(req, timeout=15) as r:
        sid = r.headers.get("mcp-session-id") or sid
        return json.loads(r.read().decode())
rpc(1, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "clyde-setup", "version": "1.0"}})
reg = rpc(2, "tools/call", {"name": "register_agent", "arguments": {
    "name": f"setup-{host}"[:32], "context": "work", "surface": "cli-setup",
    "description": f"Local coding agent on {host}.", "computer": host, "type": "coding",
}})
note = rpc(3, "tools/call", {"name": "remember", "arguments": {
    "pattern": "observations", "title": f"Connected {host} to Clyde",
    "body": f"Registered local coding agent on {host} ({platform.system()}) and verified Clyde MCP + task-shift hooks.",
    "evidence": f"Verified via clyde-setup on {host}", "computer": host,
}})
print("register_agent:", json.dumps(reg.get("result", reg)))
print("first_memory:", json.dumps(note.get("result", note)))
PY`;

/** One app's hook setup as plain text: where the config goes, the config itself, and what turns the app's own memory off. */
export const hookSetupText = (h) => `${h.app}: merge into ${h.where}\n${h.config}\n` +
  (h.extra ? `and into ${h.extra[0]}\n${h.extra[1]}\n` : "") + `${h.memory} ${h.blocks}`;

export const AGENT_SETUP_PROMPT = `Set up Clyde on this computer (docs: https://heyclyde.me/docs). The hooks are what make Clyde work, so none of this is optional.
1. Register first: ${REGISTER_STEP}. If Clyde's tools aren't connected here yet, do it first thing after the restart in step 5. The hooks refuse every other tool until you do.
2. Install: run \`${INSTALL}\`. If ~/.config/memory/token is missing or stale, ask me for my email, run \`MEMORY_EMAIL=<email> sh -c '${INSTALL}'\` in the background, show me the code it prints at once, and wait while I open the sign-in link and type that code there. It connects Clyde's MCP server as "clyde" in Claude Code, Codex, Gemini CLI and Antigravity, removes old "memory" and "kb" entries, installs ${HOOK_PATH} (the hook and the gate), merges the hooks below, turns off each app's own memory, and adds the Clyde rule to ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md and ~/.gemini/GEMINI.md.
3. Check the hooks: use descriptive, action-based labels for each hook. Confirm each installed app's file holds exactly these entries, once each, beside my own hooks. If the installer can't run, install the script with \`${HOOK_INSTALL}\` and merge them by hand.

${HOOK_APPS.map(hookSetupText).join("\n\n")}

4. Check the gate: run \`echo '{"session_id":"setup-check","prompt":"plan the billing retry work"}' | ${HOOK_PATH} claude UserPromptSubmit\`, then \`echo '{"session_id":"setup-check","tool_name":"Bash","tool_input":{"command":"ls"}}' | ${HOOK_PATH} claude PreToolUse\` and confirm it prints a deny. Both exit 0.
5. Restart: tell me every app to restart (Claude Code, ChatGPT desktop Settings > Coding > Hooks > User config > Trust all or Codex CLI /hooks once to trust its hooks, Gemini CLI, Antigravity). After the restart, register (step 1), then call recall, check_messages, and remember a first note under 500 characters, and show me its note ID.`;
