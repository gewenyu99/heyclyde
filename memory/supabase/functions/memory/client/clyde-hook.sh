#!/bin/sh
# clyde-hook.sh <client> <event>: Clyde's hook for Antigravity, Claude Code, Codex, and Gemini CLI. Clyde speaks when a turn
# starts and when it really ends, and never while the agent works:
#   - A turn starts (SessionStart, UserPromptSubmit, BeforeAgent, PreInvocation): at most one line of context. It asks an agent
#     that isn't registered to call register_agent, and on a new task or a changed scope it asks for a recall.
#   - A tool call (PreToolUse, PostToolUse, BeforeTool, AfterTool): nothing. No call is refused or held, and nothing is printed.
#     The hook only notes whether the turn changed something, and which Clyde tools ran.
#   - A turn ends (Stop, AfterAgent): a turn that changed something and saved nothing is asked once to save. "Nothing to save."
#     is a full answer, before or after. While background work still runs the turn isn't over, so the ask waits.
# Quick follow-ups, a compaction, mid-turn Antigravity steps and subagents stay quiet. So does a prompt that is only what the app
# sent on its own (a background task finishing, a system reminder). Always exits 0.
client=${1:-claude}
event=${2:-}
# Whatever happens below, a tool call gets no output.
case $event in PreToolUse|PostToolUse|BeforeTool|AfterTool) exec >/dev/null 2>&1 ;; esac
fallback() {
  case "$client:$event" in
    antigravity:Stop) printf '{"decision":"allow"}\n' ;;
    antigravity:*|gemini:*|codex:Stop) printf '{}\n' ;;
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
INSTALL = "curl -fsSL https://heyclyde.me/install | sh"
SCOPE = "Call Clyde recall before acting when the request changes scope or you need information that memory could supply, even after a recent recall. Skip it when you judge you have what you need."
SAVE = "When a turn makes a decision or a result another agent could use, save it with Clyde remember and its evidence. When it does not, end the reply with: Nothing to save. Stop asks once if a turn changed something and did neither."
# R16: what makes a turn owe a note. File edits, and shell commands or MCP tools that commit, push, deploy or otherwise change state.
WRITE_TOOLS = ("Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch", "write_file", "replace", "write_to_file",
    "replace_file_content", "multi_replace_file_content", "edit_file", "create_file")
SHELL_TOOLS = ("Bash", "shell", "local_shell", "exec_command", "run_shell_command", "run_command", "container.exec")
WORK_CMD = re.compile(r"\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push|merge|rebase|tag|cherry-pick|revert|am)\b|\bgh\s+(?:pr\s+(?:create|merge|close|edit)|release\s+create|issue\s+(?:create|edit|close|comment))\b|\bdeploy\b|\b(?:npm|pnpm|yarn|cargo)\s+publish\b|\b(?:terraform|kubectl|pulumi)\s+(?:apply|up|delete)\b|\bsupabase\s+(?:db\s+push|migration\s+up)\b")
WORK_MCP = re.compile(r"(?:^|[_:.])(?:create|update|delete|remove|send|post|publish|merge|deploy|apply|write|edit|upload|move|trash|insert|set|add|close|comment|reply)(?:_[a-z0-9]+)*$", re.I)
# Stop blocks a turn that ended without remember. Every client shows the pre-Stop reply on screen, so save and confirm without repeating.
STOP_SAVE = "Clyde: this turn changed something and ended without Clyde remember. Your full reply is already on screen, so do not repeat or summarize it. If it made a decision or a result another agent could use, call Clyde remember with the evidence, then end with one short line (Saved to Clyde.). If nothing new is worth keeping, that is a fine answer: end with one short line (Nothing to save.) and nothing else."
# The agent said on its own that it has nothing to keep.
DECLINED = re.compile(r"\b(?:nothing|no)\s+(?:new\s+|more\s+|else\s+)?(?:(?:is\s+|was\s+)?worth\s+(?:saving|remembering|keeping)|(?:need\s+)?to\s+(?:save|remember))\b", re.I)
REGISTER = "register_agent (name, context, surface, description, computer, type, projects)"

def emit(msg="", raw_json=""):
    if raw_json:
        print(raw_json)
    elif client == "antigravity":
        if event == "Stop":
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

# PostToolUse sends its event to Clyde from a second run of this script, so the tool call never waits for the network. That run
# (CLYDE_HOOK_SEND) only sends: what there is to remember here was written down by the first.
sending = canon == "PostToolUse" and os.environ.get("CLYDE_HOOK_SEND") == "1"

sid = str(data.get("conversationId") or data.get("session_id") or data.get("conversation_id") or "default")
wpaths = data.get("workspacePaths") or data.get("workspace_roots") or []
cwd = str(data.get("cwd") or (wpaths[0] if isinstance(wpaths, list) and wpaths else "") or "")
prompt = str(data.get("prompt") or data.get("lastUserInput") or "")
m_req = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", prompt, re.S)
if m_req:
    prompt = m_req.group(1)
prompt = re.sub(r"^\s*Use the agent-bound clyde_recall tool on every new task[^\n]*Respect explicit stage choices\.\s*", "", prompt)
# R82: what the app sends on its own (a background task finishing, a system reminder, a side-session event, a shell escape)
# is markup, not a task, so it comes out first. A prompt that was only markup owes nothing and calls no one.
AUTOMATED = re.compile(r"<(task-notification|system-reminder|side-sessions-event|bash-[a-z-]+|local-command-[a-z-]+)\b[^>]*>.*?(?:</\1\s*>|\Z)", re.S | re.I)
typed = prompt.strip()
prompt = re.sub(r"(?si)^\s*\[SYSTEM NOTIFICATION.*", "", AUTOMATED.sub(" ", prompt)).strip()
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
    """R16: only a turn that changed something owes a note."""
    if state.get("did_work") or is_clyde_tool(tname, *CLYDE_TOOLS):
        return
    cmd = " ".join(str(v if not isinstance(v, list) else " ".join(map(str, v))) for k, v in (tinput or {}).items()
        if re.search(r"command|cmd", k, re.I) and isinstance(v, (str, list)))
    if (is_tool(tname, *WRITE_TOOLS) or (is_tool(tname, *SHELL_TOOLS) and WORK_CMD.search(cmd))
            or (re.match(r"mcp", tname, re.I) and WORK_MCP.search(tname))):
        state["did_work"] = True
        save_json(sfile, state)

# A subagent works for a parent that does the asking and saving. Claude Code and Codex send agent_id with the session_id of the
# parent. Antigravity gives it a conversation of its own that names the parent. It hears nothing, and only its work is noted.
top = str(data.get("rootConversationId") or "")
is_sub = bool(state.get("subagent") or str(data.get("agent_id") or "").strip() or (client == "antigravity" and top and top != sid))
if is_sub and canon not in ("PreToolUse", "PostToolUse"):
    emit()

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
    if is_clyde_tool(tname, "register_agent") and not is_sub:
        mark_registered()
    mark_work()
    emit()

if canon == "PostToolUse" and not is_clyde_tool(tname, *CLYDE_TOOLS):
    emit()

phash = sha(prompt.strip()) if prompt.strip() else ""

if canon == "UserPromptSubmit" and (data.get("stop_hook_active") or prompt.strip() in (SAVE, STOP_SAVE)):
    emit()
if client == "antigravity" and canon != "PostToolUse":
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
        # The same words are the same turn, whatever folder it has moved to since.
        if phash == state.get("last_prompt_hash", ""):
            emit()

STOP = {
    "the", "and", "for", "that", "this", "with", "from", "your", "have", "what", "when", "where",
    "into", "about", "then", "than", "them", "they", "there", "here", "just", "please", "can", "you",
    "could", "would", "should", "let", "lets", "make", "also", "some", "more", "only", "still",
}
FOLLOW_RE = re.compile(
    r"^(y|yes|yep|yeah|ok|okay|sure|k|kk|thanks|thank you|thx|ty|cool|nice|great|good|lgtm|"
    r"ship it|push|push it|push up|commit|commit it|commit and push|merge it|deploy|deploy it|"
    r"do it|go ahead|proceed|continue|keep going|try again|retry|rerun|run it|run it again|test it|fix it|revert|undo|stop)\b",
    re.I,
)
TWEAK_RE = re.compile(r"(?:fix line \d+(?: and show me a screenshot)?|show me a screenshot|same thing|as above|looks good|run the tests)", re.I)
GREET_RE = re.compile(r"^(hi|hello|hey|yo|sup|good morning|good afternoon|good evening)[!.?]*$", re.I)
SHIFT_RE = re.compile(r"\b(new task|new goal|switch to|switching to|different repo|another repo|another project|unrelated|moving on to)\b", re.I)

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
# A compaction comes in the middle of the work. What there is to say about it waits for the next prompt.
compact = canon == "SessionStart" and data.get("source") == "compact"
ONLY = "Clyde is the only memory for this agent: never use the built-in memory or memory files of this app."
UNREGISTERED = f"Clyde: this agent is not registered. Call Clyde {REGISTER} before anything else."
BUSY = "Clyde: Clyde is busy right now and did not answer. Carry on without him. Check on him at https://memory.heyclyde.me/healthz or email support@heyclyde.me."
SIGNED_OUT = f"Clyde: this computer is signed out of Clyde, so its hooks send nothing. Tell the person once: to sign in again, run `{INSTALL}`."
RECALL = "Clyde: new task. Call Clyde recall first if past decisions, preferences or results could matter, then feedback on what helped. If you judge you do not need it, say so in a few words and go on."

if canon == "SessionStart":
    state["started"] = True
    # A compacted conversation is the same session on the same MCP connection, so what it registered still holds. Any other start
    # is a new connection (startup, resume) or an agent that no longer knows who it was (clear), and registers for itself.
    if not compact:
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
elif canon == "PostToolUse" and not sending:
    if is_clyde_tool(tname, "remember"):
        response = data.get("tool_response") or data.get("tool_result") or {}
        if client == "antigravity":
            # Native events report runtime errors at the top level. Bridges can also return an MCP error envelope.
            response = response or data.get("toolResponse") or data.get("toolResult") or data.get("result")
            response = unq(response.strip() if isinstance(response, str) else response)
            # Direct and legacy clients emit bare success events. On Orca require the actual Clyde receipt.
            if wrapped_clyde_tool and re.match(r"orca[_-]clyde[_-]", mcp_server, re.I):
                if data.get("isError") or not answered(response, r"Remembered \S+\.(?:\s|$)"):
                    response = {"isError": True}
        if not data.get("error") and not (isinstance(response, dict) and (response.get("isError") or response.get("error"))):
            state["check_before_reply"] = False
            state.pop("did_work", None)
            receipt("saved")
    if is_clyde_tool(tname, "register_agent") and not is_sub:
        mark_registered()
        # The two ways Clyde says so: a name that is new, and one it knows. Anything else is not a registration.
        answer = unq(data.get("tool_response") or data.get("tool_result"))
        if not data.get("error") and answered(answer, r"(?:Registered|Welcome back,) \w"):
            set_here(True)
    if is_clyde_tool(tname, "recall", "recall_more"):
        qw = words(" ".join(str(tinput.get(k) or "") for k in ("query", "task")))
        if qw:
            state["task_words"] = list(dict.fromkeys(qw + (state.get("task_words") or [])))[:24]

if not sending:
    save_json(sfile, state)

def read_txt(p):
    try:
        return p.read_text().strip() if p.exists() else ""
    except Exception:
        return ""

def isver(v):
    return bool(re.fullmatch(r"\d{8}\.\d+", v or ""))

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
    if canon == "PostToolUse" and not sending:
        try:
            with tempfile.TemporaryFile() as payload:
                payload.write(raw.encode("utf-8", "replace"))
                payload.seek(0)
                subprocess.Popen(["sh", sys.argv[3], client, event], stdin=payload, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, start_new_session=True, env={**os.environ, "CLYDE_HOOK_SEND": "1"})
        except Exception:
            pass
        emit()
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
            sbody["git_remote"] = re.sub(r"(?i)^(https?://)[^/?#]*@", r"\1", sbody["git_remote"].strip())
            sbody["git_remote"] = re.sub(r"^([\w+.-]+://[^/?#:@]*):[^/?#]*@", r"\1@", sbody["git_remote"])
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
    if not down and not ended and ((canon == "SessionStart" and not compact) or (canon == "UserPromptSubmit" and (should_nudge or server_msg))):
        try:
            msg_q = f"?slot={bot_slot}" if bot_slot else ""
            mreq = urllib.request.Request(f"{url}/messages/{client}{msg_q}", headers={"Authorization": f"Bearer {token}", **vheaders})
            with urllib.request.urlopen(mreq, timeout=2.5) as mresp:
                if 200 <= mresp.status < 300:
                    inbox_msg = mresp.read(8192).decode("utf-8", "ignore").strip()
        except Exception:
            pass

# R16: Stop holds only a turn that changed something (did_work) and has not saved since, and it holds it once.
if canon == "Stop":
    said = next((str(data[k]) for k in ("last_assistant_message", "prompt_response", "lastAssistantMessage") if data.get(k)), "")
    declined = bool(DECLINED.search(said[-300:]))
    # Claude Code lists what still runs in the background (a subagent, a shell), and Antigravity says when nothing does. Either
    # one wakes the agent again, so this is a pause in the turn and not its end: what is owed stays owed.
    tasks = data.get("background_tasks")
    waiting = data.get("fullyIdle") is False or any(
        not (isinstance(t, dict) and str(t.get("status") or "").lower() in ("completed", "failed", "killed", "stopped", "cancelled", "canceled"))
        for t in (tasks if isinstance(tasks, list) else []))
    if waiting and not declined:
        emit()
    owed_save = state.pop("check_before_reply", False) and state.pop("did_work", False)
    state.pop("did_work", None)
    save_json(sfile, state)
    if owed_save and not declined and not down and not ended and not data.get("stop_hook_active") and not data.get("continuationActive"):
        decision = {"antigravity": "continue", "gemini": "deny"}.get(client, "block")
        receipt("held")
        emit(raw_json=json.dumps({"decision": decision, "reason": STOP_SAVE}))

if canon not in ("SessionStart", "UserPromptSubmit"):
    emit()

if server_msg.startswith("{"):
    server_msg = ""
if down or ended:
    state.pop("check_before_reply", None)
elif canon == "SessionStart":
    shared = reg_scope == "shared"
    if shared:
        try:
            if regfile.exists():
                regfile.unlink()
        except OSError:
            pass
        state["shared_connection"] = True
        unknown = not here.exists()
    else:
        state.pop("shared_connection", None)
        if registered is True and (not bot_slot or reg_scope == "slot"):
            save_json(regfile, {"at": now, "source": "server"})
        elif registered is False and regfile.exists() and load_json(regfile).get("source") == "server":
            try:
                regfile.unlink()
            except OSError:
                pass
        unknown = not regfile.exists()
        if unknown:
            set_here(False)
    state.pop("register_debt", None)
    if unknown:
        state["register_debt"] = {"at": now, "shared": shared}
owed = state.get("register_debt")
if isinstance(owed, dict) and not owed.get("shared") and regfile.exists():
    # Another session of this app has registered since.
    state.pop("register_debt")
    owed = None

parts = []
if compact:
    # The server marked these messages as shown, so they are kept until they are.
    if server_msg:
        state["held_board"] = server_msg
elif down or ended:
    if not (ended and state.get("told_signed_out")):
        parts.append(SIGNED_OUT if ended else BUSY)
    if ended:
        state["told_signed_out"] = True
else:
    server_asks = canon == "UserPromptSubmit" and "recall" in server_msg
    if owed and (local_msg or server_asks):
        parts.append(UNREGISTERED)
    if local_msg and not server_asks:
        parts.append(local_msg)
        if should_nudge and pwords:
            parts.append("A query to start from: " + " ".join(pwords[:5]) + ".")
    parts += [server_msg, str(state.pop("held_board", None) or "")]
save_json(sfile, state)
if compact:
    emit()
if status == "expired" and failed_file.exists() and pinned:
    parts.append(f"Clyde: the Clyde client on this computer is out of date. Rerun `{INSTALL}`, which needs no new sign-in.")
parts.append(inbox_msg)
# One line, whatever it is made of.
emit(" ".join(" ".join(parts).split()))
' "$client" "$event" "$0" || fallback
