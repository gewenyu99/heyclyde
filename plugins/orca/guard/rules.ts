// Decides whether a tool call would send something off this computer. Reading and fetching pass. Whatever can't be read doesn't.
import { realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { commands, type Simple, Unreadable, type Word } from "./shell.ts";

export type Context = {
  cwd: string;
  workspace: string;
  /** The desk's folder. No agent may change what's in it. */
  desk: string;
  /** The text of a file, or null when there's none. */
  read: (path: string) => string | null;
  /** Whether a workspace is a linked checkout with nothing unsaved in it and all its commits already in main. Left out, nothing counts as finished. */
  finished?: (path: string) => boolean;
  /** Clyde's bot, in its own folder. It may run its desk command and keep its notes in Orca. */
  bot?: boolean;
  /** Inside `./desk run`: forbids any nested `./desk` invocation regardless of wrapper or quoting. */
  noDesk?: boolean;
  /** A Codex chat. It can type into a program that's already running, and the guard never sees what it types. */
  codex?: boolean;
};
/** Why a call must wait for the person, or null when it may run. */
export type Verdict = string | null;

const words = (s: string) => new Set(s.trim().split(/\s+/));

// ---- Shell commands

/** Programs whose arguments are only text or paths, so "git push" among them isn't a command. */
const QUIET = words(`echo printf grep egrep fgrep rg ag sed awk gawk cat bat ls ll head tail jq yq test [ [[ which type whereis man cd pushd popd
  mkdir rmdir touch rm cp mv ln chmod chown wc sort uniq cut tr tee diff cmp tree stat file du df read export declare local readonly typeset unset set
  shift trap wait return exit break continue true false : for case select in pwd basename dirname realpath date sleep kill pkill ps lsof ping dig
  nslookup host brew apt apt-get pip pip3 gem open tsc eslint prettier vitest jest pytest ruff mypy history alias unalias seq column paste comm
  base64 shasum md5 xxd hexdump strings less more zip unzip tar gzip gunzip sqlite3 pbcopy pbpaste say sw_vers uname id whoami`);

/** Programs that run the command after them. */
const WRAPPERS = words(`env command builtin exec nohup nice time timeout gtimeout sudo doas xargs parallel watch caffeinate stdbuf setsid arch noglob nocorrect
  npx bunx pnpx uvx pipx npm pnpm yarn bun uv poetry op dotenv direnv mise asdf doppler infisical rtk script unbuffer`);

/** Programs that can take a folder away. */
const REMOVES = words("rm rmdir mv unlink trash ln chmod chown find rsync");

const LOCAL_GIT = words(`status diff log show add commit checkout switch branch merge rebase stash fetch pull clone ls-files ls-tree ls-remote
  rev-parse rev-list reset restore rm mv tag worktree blame annotate grep cherry-pick cherry revert clean config remote describe reflog bisect apply am
  format-patch archive bundle cat-file hash-object merge-base merge-tree merge-file name-rev notes gc fsck for-each-ref for-each-repo symbolic-ref
  update-ref update-index var version help shortlog sparse-checkout submodule init read-tree write-tree commit-tree commit-graph mktree mktag
  check-ignore check-attr check-ref-format diff-tree diff-index diff-files difftool mergetool maintenance count-objects whatchanged show-ref
  show-branch range-diff rerere replace interpret-trailers stripspace column lfs prune prune-packed repack pack-refs pack-objects unpack-objects
  verify-commit verify-tag verify-pack fast-export fast-import filter-branch get-tar-commit-id patch-id fmt-merge-msg`);

const GH_READS = /^(browse|status|search|help|version|completion|attestation( verify)?|(auth|codespace|extension|gist|gpg-key|ssh-key|label|org|cache|pr|issue|run|release|repo|workflow|project|ruleset|secret|variable|config|alias|preview|skill|agent-task)( (status|list|ls|view|diff|checks|watch|download|clone|checkout|get|check|item-list|field-list|search|verify))?)$/;

/** Hosting command lines. Each lists what only reads or stays local. Everything else, a bare `vercel` included, sends. */
const HOSTS: Record<string, RegExp> = {
  wrangler: /^(dev|tail|whoami|types|check|init|docs|help|pages dev|pages functions build|kv key (get|list)|kv namespace list|secret list|(deployments|versions|queues|r2 bucket|d1|pages project|pages deployment) (list|view|status|info)|d1 (migrations list|insights))\b/,
  supabase: /^(start|stop|status|init|help|link|gen|test|services|inspect|migration (new|list)|db (diff|lint|dump|start|reset|pull)|functions (new|serve|list|download)|(projects|orgs|branches|secrets) list)\b/,
  vercel: /^(dev|ls|list|inspect|logs?|whoami|build|help|link|pull|env (ls|list|pull)|domains (ls|inspect)|project (ls|inspect))\b/,
  fly: /^(status|logs|version|help|doctor|releases|(apps?|machines?|volumes|secrets|ips|certs|regions|orgs|checks) (list|ls|show|status)|auth (whoami|token)|config (show|validate))\b/,
  netlify: /^(dev|status|build|help|init|link|(env|sites|functions|api):?( )?(list|get))\b/,
  firebase: /^(emulators|serve|help|init|use|[a-z:]+:(list|get|log))\b/,
  railway: /^(status|logs|whoami|help|list|link|run|variables)\b/,
  heroku: /^(logs|ps|releases|status|help|apps|config(:get)?|local|(apps|ps|releases|config):(info|get|list))$/,
};
Object.assign(HOSTS, { flyctl: HOSTS.fly, vc: HOSTS.vercel, ntl: HOSTS.netlify });

/** Clouds, whose verb may come third or fourth. They pass only with a reading verb. */
const CLOUDS = words("aws gcloud gsutil bq az kubectl oc helm terraform tofu pulumi doctl hcloud linode-cli stripe turso neonctl planetscale pscale glab hub tea ibmcloud oci eksctl argocd sentry-cli datadog-ci");
const CLOUD_READS = /^(get|list|ls|describe|show|view|logs?|status|whoami|version|help|diff|plan|validate|explain|top|info|fmt|init|template|lint|search|get-.*|list-.*|describe-.*|batch-get-.*)$/;

/** Programs that exist to reach another computer or person, whatever their arguments. */
const REMOTE = words("ssh scp sftp ftp lftp telnet nc ncat netcat socat mosh mail mailx sendmail mutt msmtp swaks rclone croc wormhole ngrok localtunnel lt cloudflared tailscale osascript shortcuts imsg slack discord twilio gt");
const AGENTS = words("claude codex gemini opencode cursor-agent paseo grok amp droid aider copilot rex goose antigravity crush qwen openclaw hermes");
/** Common shell aliases for git push. The guard can't see other aliases. */
const PUSH_ALIAS = /^(gp|gpf!?|gpsup|gpsupf|gpd|gpoat|gpod|gpu|gpv|ggp|ggpush|ggf|ggfl|ggpnp|gpush)$/;
const ORCA_READS = /^(status|search|agent-context|file open|agent (list|show|read|wait|installed|models)|worktree (list|show|current|ps)|repo list|skills (list|get|installed)|automations (list|show|runs))\b/;

const BOT_NOTES = /^bot (list|chats|asks|item|work|look-around|new-chat|connectors)\b/;
const BOT_SETUP_FLAGS = words("--repo --role --agent --model --effort --limits --ask --context --auto-wake --wake-on --groups --authority --strict-projects --clyde-name");
const BOT_HAND_FLAGS = words("--note --done-means");
const BOT_MOVE_FLAGS = words("--note");
const EVIDENCE_ID_RE = /^[a-z0-9][a-z0-9_-]{3,63}$/i;
const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const tryRealpath = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** Blocks `--cwd` targets that enter `.claude`, `.codex`, `.clyde`, the desk folder, or (for Clyde's bot) Orca's disabled `memory/` folder. */
export function isProtectedDeskCwd(cwd: string, ctx: Pick<Context, "workspace" | "desk" | "bot">): Verdict {
  const candidates = [...new Set([resolve(cwd), tryRealpath(resolve(cwd))])];
  const desks = [...new Set([resolve(ctx.desk), tryRealpath(resolve(ctx.desk))])].map((d) => d.toLowerCase());
  for (const p of candidates) {
    const low = p.toLowerCase();
    if (/(?:^|\/)\.claude(?:\/|$)/.test(low)) return "it would enter the folder that holds this guard's settings";
    if (/(?:^|\/)\.codex(?:\/|$)/.test(low)) return "it would enter Codex's settings folder";
    if (desks.some((d) => low === d || low.startsWith(d + "/")) || /(?:^|\/)\.clyde(?:\/|$)/.test(low)) {
      return "it names the guard's own settings or the desk's folder. Only the person changes those";
    }
    if (ctx.bot && isBotMemoryPath(p, ctx)) return BOT_MEMORY_MSG;
  }
  return null;
}

/** Validates `./desk run` inner command against the exact same guard rules (zero bypass, no nested `./desk`). */
function judgeBotDeskRun(args: Word[], run: Run): Verdict {
  if (run.depth > 4) return "it runs a script that runs a script, too deep to follow";
  let effectiveCwd = run.cwd;
  let i = 0;
  let shScript: string | null = null;
  let directWords: Word[] | null = null;

  for (; i < args.length; i++) {
    const w = args[i];
    if (w.open) return "the guard can't read open shell expansions in ./desk run options";
    if (w.text === "--") {
      directWords = args.slice(i + 1);
      break;
    }
    if (w.text === "--json") continue;
    if (w.text === "--max-chars") {
      const val = args[++i];
      if (!val || val.open || !/^\d+$/.test(val.text)) return "./desk run --max-chars needs a plain integer";
      continue;
    }
    if (w.text === "--cwd") {
      const val = args[++i];
      if (!val || val.open || !val.text || val.text.startsWith("-") || /^~[^/]/.test(val.text)) return "./desk run --cwd needs a plain path";
      effectiveCwd = resolve(run.cwd, expandHome(val.text));
      const cwdWhy = isProtectedDeskCwd(effectiveCwd, run.ctx);
      if (cwdWhy) return cwdWhy;
      continue;
    }
    if (w.text === "--sh") {
      const val = args[++i];
      if (!val || val.open || !val.text.trim() || i !== args.length - 1) return "./desk run --sh needs one plain shell command string";
      shScript = val.text;
      break;
    }
    return "the bot can only pass --max-chars, --cwd, --json, --sh '<cmd>', or -- <cmd...> to ./desk run";
  }

  const innerCtx: Context = { ...run.ctx, cwd: effectiveCwd, noDesk: true };
  if (shScript !== null) {
    const outerWhy = judgeCommand(shScript, innerCtx);
    if (outerWhy) return outerWhy;
    return judgeScript(shScript, { ...run, ctx: innerCtx, cwd: effectiveCwd, depth: run.depth + 1 });
  }
  if (!directWords || !directWords.length) return "./desk run needs -- <command...> or --sh '<command>'";
  if (directWords.some((w) => w.open)) return "the guard can't read open shell expansions inside ./desk run";
  if (program(directWords[0]) === "desk" || isDeskPath(directWords[0].text, effectiveCwd)) {
    return "nested ./desk commands inside ./desk run are not allowed";
  }
  const reconstructed = directWords.map((w) => shellQuote(w.text)).join(" ");
  const cmdWhy = judgeCommand(reconstructed, innerCtx);
  if (cmdWhy) return cmdWhy;
  return judgeSimple({ words: directWords, writes: [] }, { ...run, ctx: innerCtx, cwd: effectiveCwd, depth: run.depth + 1 });
}

/** Structurally validates `./desk output` flags with zero open shell expansions. */
function botDeskOutputAllowed(args: Word[]): boolean {
  if (!args.length || args.some((w) => w.open)) return false;
  const t = args.map((w) => w.text);
  if (t[0] === "list") {
    for (let i = 1; i < t.length; i++) {
      if (t[i] === "--json") continue;
      if (t[i] === "--limit") {
        const val = t[++i];
        if (!val || !/^\d+$/.test(val)) return false;
        continue;
      }
      return false;
    }
    return true;
  }
  if (!EVIDENCE_ID_RE.test(t[0])) return false;
  for (let i = 1; i < t.length; i++) {
    const tok = t[i];
    if (tok === "--json" || tok === "--full" || tok === "--stderr") continue;
    if (tok === "--offset" || tok === "--limit" || tok === "--tail") {
      const val = t[++i];
      if (!val || !/^\d+$/.test(val)) return false;
      continue;
    }
    if (tok === "--grep") {
      const val = t[++i];
      if (!val) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** Structurally validates `./desk` commands allowed exclusively to Clyde's bot, with zero open shell expansions. */
function botDeskAllowed(args: Word[]): boolean {
  if (!args.length || args.some((w) => w.open)) return false;
  const t = args.map((w) => w.text);
  if (t[0] === "output") return botDeskOutputAllowed(args.slice(1));
  if (t[0] === "todo") return t.length === 1;
  if (t[0] === "offers") return t.length === 1;
  if (t[0] === "brief") return t.length === 1 || (t.length === 2 && t[1] === "daily");
  if (t[0] === "start") return t.length === 2 && /^\d+$/.test(t[1]);
  if (t[0] === "answer") {
    if (t.length < 2 || !/^\d+$/.test(t[1])) return false;
    if (t.length === 2) return true;
    if (t.length === 3) return t[2] === "carry-on";
    return t.length === 4 && /^[0-9a-f]{6}$/.test(t[2]) && /^([1-9]|approve|no)$/.test(t[3]);
  }
  if (t[0] !== "bots") return false;
  const rest = t.slice(1).filter((tok) => tok !== "--json");
  if (!rest.length) return true;

  const checkFlags = (tokens: string[], valued: Set<string>, bools: Set<string>, expectedPos: number, firstQuest = false, required: string[] = []): boolean => {
    const pos: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (bools.has(tok)) continue;
      if (valued.has(tok)) {
        const val = tokens[++i];
        if (!val || val.startsWith("-")) return false;
        seen.add(tok);
        continue;
      }
      if (tok.startsWith("-")) return false;
      pos.push(tok);
    }
    if (pos.length !== expectedPos) return false;
    if (required.some((f) => !seen.has(f))) return false;
    if (firstQuest && !/^#?\d+$/.test(pos[0])) return false;
    return pos.every((p) => p.trim().length > 0);
  };

  if (rest[0] === "setup") return checkFlags(rest.slice(1), BOT_SETUP_FLAGS, words("--json"), 1, false, ["--repo"]);
  if (rest[0] === "hand") return checkFlags(rest.slice(1), BOT_HAND_FLAGS, words("--json --confirm-retry"), 2, true);
  if (rest[0] === "move") return checkFlags(rest.slice(1), BOT_MOVE_FLAGS, words("--json --confirm-retry"), 2, true);
  return false;
}

const isDeskPath = (raw: string, cwd: string) => {
  if (!raw.includes("/")) return false;
  const full = resolve(cwd, expandHome(raw));
  return basename(full).toLowerCase() === "desk";
};

const isDeskScriptTarget = (raw: string, cwd: string) => {
  if (!raw || raw.startsWith("-")) return false;
  const expanded = expandHome(raw);
  const resolved = resolve(cwd, expanded);
  const matchesFile = (p: string) => basename(p).toLowerCase() === "desk" || /(?:^|\/)core\/bot\.ts$/i.test(p);
  if (isDeskPath(raw, cwd) || matchesFile(expanded) || matchesFile(resolved) || /(?:^|\/)\.clyde\/orca(?:\/|$)/i.test(expanded)) return true;
  try {
    const real = realpathSync(resolved);
    if (matchesFile(real) || /(?:^|\/)\.clyde\/orca(?:\/|$)/i.test(real)) return true;
  } catch { /* path does not exist on disk */ }
  return false;
};
const BOT_MEMORY_MSG = "Clyde is the bot's only memory, so Orca's built-in bot memory is off";
const BOT_FS = words("cd ls ll cat bat head tail less more find rg grep egrep fgrep ag tree stat file rm rmdir mv cp ln mkdir touch open sed awk gawk tee");
const expandHome = (p: string) => p.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
/** The one plugin the person lets the bot install, from their own checkout of it. Any other path or option still waits for them. */
const botInstalls = (args: Word[]) => args.length === 3 && args.every((w) => !w.open) && args[0].text === "plugin" && args[1].text === "install"
  && Boolean(process.env.HOME) && expandHome(args[2].text) === join(process.env.HOME!, "Developer/heyclyde/plugins/orca");
/** The bot may pick which agent, model and effort a bot here runs on. Orca checks the choice. No flag may reach another computer. */
const SET_FLAGS = words("--bot --agent --model --effort");
function botSets(args: Word[]): boolean {
  if (args.some((w) => w.open) || args[0]?.text !== "bot" || args[1]?.text !== "set") return false;
  const rest = args.slice(2).map((w) => w.text).filter((t) => t !== "--json");
  return rest.length > 2 && rest.length % 2 === 0 && rest.includes("--bot") && rest.every((t, i) => (i % 2 ? !t.startsWith("-") : SET_FLAGS.has(t)));
}
/** The bot may propose a new bot as a card. Orca makes nothing until the person presses Create on it. Only these flags, each
 * with a plain value: none that reaches another computer or hands over a workspace. */
const OFFER_FLAGS = words("--name --purpose --template --agent --model --effort --watches --does --reports");
function botOffers(args: Word[]): boolean {
  if (args.some((w) => w.open) || args[0]?.text !== "bot" || args[1]?.text !== "create") return false;
  let offer = false;
  for (let i = 2; i < args.length; i++) {
    const flag = args[i].text;
    if (flag === "--offer") offer = true;
    else if (OFFER_FLAGS.has(flag) && args[i + 1] && !args[i + 1].text.startsWith("-")) i++;
    else if (flag !== "--json") return false;
  }
  return offer;
}
/** The person lets the bot work this computer's apps for them. Terminals would get round this guard, and password apps and system
 * settings hold what only the person should touch, so those stay closed. A pid doesn't say which app it is. */
const COMPUTER_USE = /^(capabilities|list-apps|launch-app|list-windows|get-app-state|wait|click|perform-secondary-action|scroll|drag|type-text|press-key|hotkey|paste-text|set-value)$/;
const CLOSED_APPS = /^pid:|term|warp|ghostty|kitty|alacritty|hyper|console|script|automator|shortcuts|keychain|password|bitwarden|settings|preferences|securityagent/i;
function botUsesComputer(args: Word[]): boolean {
  if (args.some((w) => w.open) || args[0]?.text !== "computer" || !COMPUTER_USE.test(args[1]?.text ?? "")) return false;
  if (args.some((w) => /^--(environment|pairing-code|app=)/.test(w.text))) return false;
  const apps = args.flatMap((w, i) => (w.text === "--app" ? [args[i + 1]?.text ?? ""] : []));
  return apps.length ? apps.length === 1 && apps[0] !== "" && !CLOSED_APPS.test(apps[0]) : /^(capabilities|list-apps)$/.test(args[1].text);
}
/** The person lets the bot tidy up: remove one of Orca's workspaces, only while nothing in it would be lost, and never by force. */
function botRemovesWorkspace(args: Word[], ctx: Context): boolean {
  if (args.some((w) => w.open)) return false;
  const [a, b, flag, at = "", ...rest] = args.map((w) => w.text), root = join(process.env.HOME || "/", "orca/workspaces");
  if (a !== "worktree" || b !== "rm" || flag !== "--worktree" || !rest.every((t) => t === "--delete-branch" || t === "--json")) return false;
  const path = at.replace(/^path:/, "");
  return at !== path && Boolean(process.env.HOME) && path.startsWith(root + "/") && /^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(path.slice(root.length + 1)) && ctx.finished?.(path) === true;
}
/** The one schedule the bot may set for itself, word for word: its daily tidy-up. */
export const TIDY = ["automations", "create", "--name", "Clyde: tidy up", "--bot", "Clyde", "--trigger", "daily", "--time", "07:30", "--runs-in", "chat", "--prompt",
  "Tidy-up time. Read skills/tidy/SKILL.md in your home folder and follow it exactly. If you removed nothing and there is nothing new for the owner to decide, answer only NO_REPLY."];
const botSchedulesTidy = (args: Word[]) => args.length === TIDY.length && args.every((w, i) => !w.open && w.text === TIDY[i]);
/** The one push the person lets the bot make: this plugin's main to its own GitHub repo, as a whole command by itself, so never forced and
 * never another branch. It only counts while the checkout still points at that repo. */
function botPushes(script: string, ctx: Context): boolean {
  const home = process.env.HOME, repo = join(home || "/", "Developer/heyclyde");
  if (!ctx.bot || !home || !["~/Developer/heyclyde", repo].some((at) => script.trim() === `git -C ${at} push origin main`)) return false;
  const config = ctx.read(join(repo, ".git/config")) ?? "", origins = config.split(/^(?=\[)/m).filter((s) => /^\[remote "origin"\]/i.test(s));
  return origins.length === 1 && !/pushurl|insteadof|^\[include|mirror/im.test(config)
    && /^\s*url\s*=\s*https:\/\/github\.com\/gewenyu99\/heyclyde\.git\s*$/m.test(origins[0]) && (origins[0].match(/^\s*url\s*=/gim) ?? []).length === 1;
}
const isBotMemoryPath = (full: string, ctx: Pick<Context, "workspace">) => {
  const bases = [...new Set([resolve(ctx.workspace), tryRealpath(resolve(ctx.workspace))])].map((b) => b.toLowerCase());
  const targets = [...new Set([resolve(full), tryRealpath(resolve(full))])].map((t) => t.toLowerCase());
  for (const base of bases) {
    for (const target of targets) {
      if (!target.startsWith(base + "/")) continue;
      const rel = target.slice(base.length + 1);
      if (rel === "memory.md" || rel === "memory" || rel.startsWith("memory/")) return true;
    }
  }
  return false;
};

const SENDING_NAME = /(^|[:._/-])(deploy|publish|release|push|ship|upload)([:._/-]|$)/i;
/** Signs of a write in code passed inline to node, python and the like. */
const SENDING_CODE = /method["']?\s*[:=]\s*["'](POST|PUT|PATCH|DELETE)|\b(requests|httpx|axios|session|client|http)\.(post|put|patch|delete)\s*\(|\bsmtplib\b|\bsendmail\b|\bgit["',\s]+push\b|\bgh["',\s]+(pr|issue|release|api|repo)\b|\b(npm|cargo|twine)["',\s]+(publish|upload)\b|urlopen\([^)]*data\s*=|net\.(connect|createConnection)|Net::HTTP::(Post|Put|Patch|Delete)/i;
const WRITE_METHOD = /^(POST|PUT|PATCH|DELETE)$/i;
const TYPED = "it opens a prompt, and the guard can't see what gets typed there. Run each command in a call of its own";
const SHELLS = words("sh bash zsh dash ksh fish ash");
const INLINE = words("node nodejs python python3 python2 ruby perl php deno bun tsx ts-node osascript lua");
const PACKAGES = words("npm pnpm yarn bun cargo uv poetry hatch flit pdm gem deno jsr vsce ovsx twine mvn gradle gradlew docker podman nerdctl buildah skopeo posthog-cli hg svn sl jj");
const PUBLISHES = /^(publish|unpublish|deprecate|undeprecate|dist-tag|access|owner|team|token|yank|upload|push|login|adduser|deploy|commit-and-push|dcommit|ci-publish)$/;
/** After these, npm and its kind take package names. */
const INSTALLS = words("install i add ci remove rm uninstall un test t view info show ls list outdated audit why explain init create link pack version config cache root prefix bin help search dedupe prune rebuild update up upgrade import store fetch build check clippy fmt doc metadata tree");
const RUNNERS = words("make gmake just task rake gulp turbo nx mage invoke fab cap");

const isLocal = (url: string) => /^(https?:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[a-z0-9-]+\.localhost)([:/?]|$)/i.test(url);
const plain = (ws: Word[]) => ws.filter((w) => !w.text.startsWith("-")).map((w) => w.text);
/** zsh reads =git as the path of git, npx reads wrangler@latest as a version, and a Mac's disk ignores case. */
const program = (w: Word) => basename(w.text.replace(/^=/, "")).replace(/(?<=.)@[^@]*$/, "").toLowerCase();
/** The first few arguments, joined, with options left out. An option's value may stay in, which only makes the check stricter. */
const verb = (args: Word[], n = 3) => plain(args).slice(0, n).join(" ");
const helps = (args: Word[]) => args.length > 0 && args.every((w) => /^(-h|--help|-v|-V|--version|help|version)$/.test(w.text));

type Run = { ctx: Context; cwd: string; depth: number; /** Inside a script file: only a plain sending command counts. */ file: boolean };

export function judgeCommand(script: string, ctx: Context): Verdict {
  if (/settings\.local\.json|\.claude\b[^]*settings|\.codex\b[^]*(hooks|config)/.test(script) || script.includes(ctx.desk) || /\.clyde\/orca\b/.test(script)) {
    const only = words("cat ls head tail grep rg jq wc stat");
    const reading = safely(script)?.every((c) => c.words.length > 0 && only.has(program(c.words[0])) && !c.words[0].open && c.writes.every((w) => w.text === "/dev/null"));
    if (!reading) return "it names the guard's own settings or the desk's folder. Only the person changes those";
  }
  if (botPushes(script, ctx)) return null;
  return judgeScript(script, { ctx, cwd: ctx.cwd, depth: 0, file: false });
}

const safely = (script: string): Simple[] | null => {
  try {
    return commands(script);
  } catch {
    return null;
  }
};

function judgeScript(script: string, run: Run): Verdict {
  if (run.depth > 6) return run.file ? null : "it runs a script that runs a script, too deep to follow";
  let list: Simple[];
  try {
    list = commands(script);
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    return run.file ? null : `the guard can't read it: ${e.message}`;
  }
  let cwd = run.cwd;
  for (const c of list) {
    const why = judgeSimple(c, { ...run, cwd });
    if (why) return why;
    if (c.words[0]?.text === "cd" && c.words[1] && !c.words[1].open) cwd = resolve(cwd, c.words[1].text);
  }
  return null;
}

function judgeSimple(c: Simple, run: Run): Verdict {
  const [head, ...args] = c.words;
  if (!head) return null;
  if (head.open) return run.file ? null : `the guard can't tell which program "${head.text}" is. Write the command out in full`;
  const name = program(head);
  if (run.ctx.bot) {
    const hitsBotMemory = (raw: string, allowBareDir: boolean) => {
      const value = raw.replace(/^--?[a-z0-9_-]+=/i, "");
      if (!value || value.startsWith("-")) return false;
      const full = resolve(run.cwd, expandHome(value));
      if (!isBotMemoryPath(full, run.ctx)) return false;
      return allowBareDir || /(^|\/)(memory\.md|memory\/)/i.test(value);
    };
    if (c.writes.some((w) => hitsBotMemory(w.text, true)) || args.some((w) => hitsBotMemory(w.text, BOT_FS.has(name)))) {
      return BOT_MEMORY_MSG;
    }
  }
  // env, xargs, timeout, npx and any program the guard doesn't know may run what follows them, so each place a command could
  // start is checked too.
  const known = judgeProgram(name, head, args, c, run);
  if (known !== undefined) return known;
  if (QUIET.has(name)) return null;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    // env -S and similar take a whole command as one word.
    if (/\s/.test(w.text) && /^(git|gh|npm|curl|wget|ssh|bash|sh|zsh)\s/.test(w.text)) {
      const why = judgeScript(w.text, { ...run, depth: run.depth + 1 });
      if (why) return why;
    }
    if (w.text.startsWith("-") || w.text === "." || w.open) continue;
    const rest = args.slice(i + 1);
    // A lone word like "codex" is a command after npx, and most likely a name anywhere else.
    if (!rest.length && !WRAPPERS.has(name)) continue;
    // xargs adds words nobody can see from here.
    if (name === "xargs" || name === "parallel") rest.push({ text: "$input", open: true });
    const why = judgeProgram(program(w), w, rest, { ...c, words: args.slice(i) }, run);
    if (why) return why;
  }
  return null;
}

/** undefined means the program isn't one the guard knows. */
function judgeProgram(name: string, head: Word, args: Word[], c: Simple, run: Run): Verdict | undefined {
  const deep = (script: string, more: Partial<Run> = {}) => judgeScript(script, { ...run, depth: run.depth + 1, ...more });
  const unclear = (what: string) => (run.file ? null : `the guard can't tell ${what}. Write it out in full`), typed = run.ctx.codex && !run.file;

  if (name === "desk" || isDeskPath(head.text, run.cwd)) {
    if (run.ctx.noDesk) return "nested ./desk commands inside ./desk run are not allowed";
    const full = head.text.includes("/") ? resolve(run.cwd, expandHome(head.text)) : "";
    if (!run.ctx.bot) return "only Clyde's bot can use desk commands";
    if (head.text !== "./desk" || full !== resolve(run.ctx.workspace, "desk") || run.cwd !== run.ctx.workspace) {
      return "the bot can only run ./desk from its own folder";
    }
    if (args[0] && !args[0].open && args[0].text === "run") return judgeBotDeskRun(args.slice(1), run);
    return botDeskAllowed(args) ? null : "the bot can only use ./desk todo, ./desk answer, ./desk offers, ./desk brief, ./desk start <number>, ./desk bots [setup|hand|move], ./desk run, or ./desk output with allowed flags";
  }
  if (name === "env") {
    const judgeEnv = (envArgs: Word[], curRun: Run): Verdict => {
      if (curRun.depth > 6) return curRun.file ? null : "it runs a script that runs a script, too deep to follow";
      const envUnclear = (what: string) => (curRun.file ? null : `the guard can't tell ${what}. Write it out in full`);
      const judgeSplit = (splitText: string, trailing: Word[], splitRun: Run): Verdict => {
        if (splitRun.depth > 6) return splitRun.file ? null : "it runs a script that runs a script, too deep to follow";
        let list: Simple[];
        try {
          list = commands(splitText);
        } catch (e) {
          if (!(e instanceof Unreadable)) throw e;
          return splitRun.file ? null : `the guard can't read env -S: ${e.message}`;
        }
        if (!list.length) return judgeEnv(trailing, splitRun);
        if (list.length > 1) return judgeScript(splitText, splitRun) ?? judgeEnv(trailing, splitRun);
        return judgeEnv([...list[0].words, ...trailing], splitRun);
      };
      let nextCwd = curRun.cwd;
      let i = 0;
      for (; i < envArgs.length; i++) {
        const w = envArgs[i];
        if (w.open) return envUnclear("what env runs");
        if (w.text === "--") { i++; break; }
        if (w.text === "-") continue;
        if (w.text === "--split-string") {
          const next = envArgs[++i];
          if (!next) return null;
          if (next.open) return envUnclear("what env -S runs");
          return judgeSplit(next.text, envArgs.slice(i + 1), { ...curRun, cwd: nextCwd, depth: curRun.depth + 1 });
        }
        if (w.text.startsWith("--split-string=")) {
          return judgeSplit(w.text.slice("--split-string=".length), envArgs.slice(i + 1), { ...curRun, cwd: nextCwd, depth: curRun.depth + 1 });
        }
        if (w.text === "--chdir") {
          const dir = envArgs[++i];
          if (!dir || dir.open) return envUnclear("where env changes directory");
          nextCwd = resolve(nextCwd, expandHome(dir.text));
          continue;
        }
        if (w.text.startsWith("--chdir=")) {
          nextCwd = resolve(nextCwd, expandHome(w.text.slice("--chdir=".length)));
          continue;
        }
        if (w.text === "--unset" || w.text === "--argv0") { i++; continue; }
        if (/^--(ignore-environment|null|debug|unset=|argv0=|default-signal|ignore-signal|block-signal)/.test(w.text)) continue;
        if (w.text.startsWith("--")) return envUnclear("what env option runs");
        if (/^-[a-zA-Z0]+$/.test(w.text)) {
          for (let k = 1; k < w.text.length; k++) {
            const ch = w.text[k], tail = w.text.slice(k + 1);
            if (ch === "S") {
              if (tail) return judgeSplit(tail, envArgs.slice(i + 1), { ...curRun, cwd: nextCwd, depth: curRun.depth + 1 });
              const next = envArgs[++i];
              if (!next) return null;
              if (next.open) return envUnclear("what env -S runs");
              return judgeSplit(next.text, envArgs.slice(i + 1), { ...curRun, cwd: nextCwd, depth: curRun.depth + 1 });
            }
            if (ch === "C") {
              if (tail) { nextCwd = resolve(nextCwd, expandHome(tail)); break; }
              const dir = envArgs[++i];
              if (!dir || dir.open) return envUnclear("where env changes directory");
              nextCwd = resolve(nextCwd, expandHome(dir.text));
              break;
            }
            if (ch === "u" || ch === "P" || ch === "a") {
              if (!tail) i++;
              break;
            }
            if (ch === "i" || ch === "0" || ch === "v") continue;
            return envUnclear("what env option runs");
          }
          continue;
        }
        if (w.text.startsWith("-")) return envUnclear("what env option runs");
        if (/^[A-Za-z_]\w*=/.test(w.text)) continue;
        break;
      }
      const rest = envArgs.slice(i);
      if (nextCwd !== curRun.cwd) {
        const cwdWhy = isProtectedDeskCwd(nextCwd, curRun.ctx);
        if (cwdWhy) return cwdWhy;
      }
      if (!rest.length) return null;
      return judgeSimple({ ...c, words: rest }, { ...curRun, cwd: nextCwd, depth: curRun.depth + 1 });
    };
    return judgeEnv(args, run);
  }
  if (SHELLS.has(name) || name === "source" || name === "." || name === "eval") {
    if (name === "eval") return args.some((w) => w.open) ? unclear("what eval runs") : deep(args.map((w) => w.text).join(" "));
    if (args.some((w) => !w.open && isDeskScriptTarget(w.text, run.cwd))) {
      return "run ./desk directly from Clyde's bot folder rather than through a shell";
    }
    // -n only checks the syntax, unless +n / +o re-enables execution.
    if (SHELLS.has(name) && args[0]?.text === "-n" && !args.some((w) => /^\+[a-z]*[no]/.test(w.text))) return null;
    let hasC = false, optArgNext = false, script: Word | undefined;
    for (let i = 0; i < args.length; i++) {
      const w = args[i];
      if (optArgNext) { optArgNext = false; continue; }
      if (w.text === "--") { script = args[i + 1]; break; }
      if (SHELLS.has(name) && (w.text === "-o" || w.text === "+o")) { optArgNext = true; continue; }
      if (SHELLS.has(name) && /^-[a-zA-Z]+$/.test(w.text)) {
        if (w.text.includes("c")) hasC = true;
        if (w.text.endsWith("o")) optArgNext = true;
        continue;
      }
      if (SHELLS.has(name) && /^\+[a-zA-Z]+$/.test(w.text)) {
        if (w.text.endsWith("o")) optArgNext = true;
        continue;
      }
      if (w.text.startsWith("-")) continue;
      script = w;
      break;
    }
    if (hasC) return !script ? null : script.open ? unclear("what the shell runs") : deep(script.text);
    if (script) {
      if (script.open) return unclear("which script it runs");
      if (isDeskScriptTarget(script.text, run.cwd)) {
        return "run ./desk directly from Clyde's bot folder rather than through a shell";
      }
      return readScript(script.text, run);
    }
    if (helps(args)) return null;
    if (!c.stdin) return typed ? TYPED : null;
    if ("pipe" in c.stdin || c.stdin.open) return unclear("what's piped into the shell");
    return deep(c.stdin.text);
  }

  if (name === "trap") return args[0] && !args[0].text.startsWith("-") ? deep(args[0].text) : null;
  if (REMOVES.has(name) && args.some((w) => /(^|\/)\.claude\/?$/.test(w.text)) && (name !== "find" || args.some((w) => /^-(delete|exec|execdir|ok|okdir)$/.test(w.text)))) {
    return "it would take away the folder that holds this guard's settings";
  }
  if (name === "git") return judgeGit(args, run, deep, unclear);
  if (name === "gh") return judgeGh(args, unclear);
  if (name === "curl") return judgeCurl(args, unclear);
  if (name === "wget") {
    const sends = args.some((w) => /^--(post|body)-(data|file)/.test(w.text)) || args.some((w, i) => WRITE_METHOD.test(/^--method=(.*)/.exec(w.text)?.[1] ?? (args[i - 1]?.text === "--method" ? w.text : "")));
    return sends && !allLocal(targets(args)) ? "wget would send data" : null;
  }
  if (["http", "https", "xh", "xhs", "httpie", "curlie"].includes(name)) {
    const sends = args.some((w) => WRITE_METHOD.test(w.text) || (!w.text.startsWith("-") && !/^https?:/.test(w.text) && /^[\w.[\]-]+(:=@?|=@|@|=(?!=))/.test(w.text))) ||
      (c.stdin !== undefined && args.length > 0);
    const to = args.filter((w) => !w.text.startsWith("-") && !/^[A-Z]+$/.test(w.text)).slice(0, 1);
    return sends && !allLocal(to) && !to[0]?.text.startsWith(":") ? `${name} would send data` : null;
  }
  if (PUSH_ALIAS.test(name)) return `${name} is a common alias for git push`;
  if (name === "rsync") {
    return args.some((w) => /^rsync:\/\//.test(w.text) || /^[^/\s]+:/.test(w.text)) ? "rsync would reach another computer" : args.some((w) => w.open) ? unclear("where rsync copies to") : null;
  }
  if (REMOTE.has(name)) return !args.length || helps(args) ? null : `${name} reaches outside this computer`;
  if (AGENTS.has(name)) return helps(args) || /^(mcp list|config|doctor)\b/.test(verb(args)) ? null : `${name} would start another agent, and that one wouldn't have this guard`;
  if (name === "orca" || name === "orca-dev" || name === "orca-ide") {
    return !args.length || args.some((w) => w.text === "--help") || helps(args) || ORCA_READS.test(verb(args)) || (run.ctx.bot && (BOT_NOTES.test(verb(args)) || botInstalls(args) || botOffers(args) || botSets(args) || botUsesComputer(args) || botRemovesWorkspace(args, run.ctx) || botSchedulesTidy(args))) ? null : `orca ${verb(args, 2)} acts outside this workspace`;
  }
  if (Object.hasOwn(HOSTS, name)) {
    if (helps(args) || args.some((w) => w.text === "--help" || w.text === "--dry-run")) return null;
    const does = verb(args), remote = args.some((w) => /^--(remote|linked|db-url|prod)\b/.test(w.text));
    if (name === "wrangler" && /^d1 (execute|migrations apply|export)\b/.test(does)) return args.some((w) => w.text === "--local") ? null : `wrangler ${verb(args, 2)} without --local reaches Cloudflare`;
    if (HOSTS[name].test(does) && !(remote && /reset/.test(does))) return null;
    return `${name} ${does || "with no command"} changes something online`;
  }
  if (CLOUDS.has(name)) {
    if (!args.length || helps(args)) return null;
    return plain(args).slice(0, 4).some((w) => CLOUD_READS.test(w)) && !args.slice(0, 3).some((w) => w.open) ? null : `${name} ${verb(args)} changes something online`;
  }
  if (["psql", "mysql", "mariadb", "mongosh", "mongo", "redis-cli", "pg_restore", "clickhouse"].includes(name)) {
    const host = args.find((w, i) => /:\/\//.test(w.text) || w.open || /^(-h|--host)$/.test(args[i - 1]?.text ?? "") || /^--host=/.test(w.text));
    const at = host?.text.replace(/^--host=/, "").replace(/^\w+:\/\/([^@/]*@)?/, "");
    return !host || (!host.open && (isLocal(at!) || at!.startsWith("/"))) ? null : host.open ? unclear(`which database ${name} opens`) : `${name} opens a database on another computer`;
  }
  if (INLINE.has(name) && args.some((w) => !w.open && isDeskScriptTarget(w.text, run.cwd))) {
    return "only Clyde's bot can use desk commands through ./desk";
  }
  if (name === "npx" || name === "bunx" || name === "pnpx" || name === "uvx" || name === "pipx") return undefined;
  if (PACKAGES.has(name) || RUNNERS.has(name)) {
    const why = judgePackages(name, args, run, deep, unclear);
    if (why !== undefined) return why;
  }
  if (INLINE.has(name)) {
    const code = [...args.filter((w, i) => /^(-e|-c|-p|-pe|--eval|--print|-r|eval)$/.test(args[i - 1]?.text ?? "") || /\n/.test(w.text)).map((w) => w.text), c.stdin && "text" in c.stdin ? c.stdin.text : ""].join("\n");
    if (SENDING_CODE.test(code)) return `the ${name} code in it looks like it sends something`;
    if (/^python/.test(name) && /^(twine upload|smtplib)/.test(verb(args))) return "it would publish a package";
    if (typed && !c.stdin && args.every((w) => /^(-|-[a-zA-Z]*i[a-zA-Z]*|-[uqBIES]+|--interactive)$/.test(w.text))) return TYPED;
    return code.trim() ? null : undefined;
  }
  // A shell script in the workspace, run by its path.
  if (head.text.includes("/") && !run.file) {
    if (SENDING_NAME.test(name)) return `${head.text} sounds like it sends something`;
    const text = run.ctx.read(resolve(run.cwd, head.text));
    if (text && /^#!.*\b(ba|z|da|k)?sh\b/.test(text)) return deep(text, { file: true }) ?? undefined;
  }
  return undefined;
}

/** A script the agent may have written itself. Installed software, outside the workspace and the temp folders, isn't read. */
function readScript(path: string, run: Run): Verdict {
  if (isDeskScriptTarget(path, run.cwd)) return "run ./desk directly from Clyde's bot folder rather than through a shell";
  const full = resolve(run.cwd, path.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
  if (!full.startsWith(run.ctx.workspace + "/") && !/^(\/private)?\/(tmp|var\/folders)\//.test(full)) return null;
  const text = run.ctx.read(full);
  if (text === null) return run.file ? null : `the guard can't read ${path} yet. Write the script first, then run it in a call of its own`;
  return SENDING_NAME.test(basename(path)) ? `${path} sounds like it sends something` : judgeScript(text, { ...run, depth: run.depth + 1, file: true });
}

type Deep = (script: string, more?: Partial<Run>) => Verdict;
type Unclear = (what: string) => Verdict;

function judgeGit(args: Word[], run: Run, deep: Deep, unclear: Unclear): Verdict {
  let i = 0;
  for (; i < args.length && args[i].text.startsWith("-"); i++) {
    if (args[i].text === "-c" || args[i].text === "--config-env") {
      if (/^alias\./i.test(args[i + 1]?.text ?? "")) return "it defines a git alias, which can hide a push";
      i++;
    } else if (["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"].includes(args[i].text)) i++;
  }
  const sub = args[i], rest = args.slice(i + 1), text = rest.map((w) => w.text);
  if (!sub) return null;
  if (sub.open) return unclear("which git command it is");
  if (sub.text === "push") return "git push sends commits to a remote";
  if (!LOCAL_GIT.has(sub.text)) return `git ${sub.text} isn't a command the guard knows. It may be an alias or an extension`;
  // Git ignores the guard's settings and the sheets, so whatever clears ignored files clears those too.
  if (sub.text === "clean" && text.some((t) => /^-[a-z]*x/i.test(t)) && !text.some((t) => t === "--dry-run" || /^-[a-z]*n/i.test(t)) && ![".claude", ".clyde"].every((d) => text.some((t, n) => t === d && /^(-e|--exclude)$/.test(text[n - 1] ?? "")))) {
    return "git clean -x would delete this guard's settings and your sheet. Add -e .claude -e .clyde to keep them";
  }
  if (sub.text === "stash" && text.some((t) => t === "--all" || /^-[a-z]*a/.test(t)) && !/^(list|show|pop|apply|drop|branch)$/.test(text[0] ?? "")) return "git stash --all would put away this guard's settings and your sheet. Use git stash -u";
  if (sub.text === "lfs" && text[0] === "push") return "git lfs push sends files to a remote";
  if (sub.text === "config" && text.some((t) => /^alias\./i.test(t)) && !text.some((t) => /^--(get|list|unset)/.test(t)) && text.filter((t) => !t.startsWith("-")).length > 1) return "it defines a git alias, which can hide a push";
  if (sub.text === "archive" && text.some((t) => t.startsWith("--remote"))) return null;
  if (sub.text === "submodule" && text.includes("foreach")) return deep(text.slice(text.indexOf("foreach") + 1).filter((t) => !t.startsWith("--")).join(" "));
  if (sub.text === "bisect" && text[0] === "run") return deep(text.slice(1).join(" "));
  if (sub.text === "rebase") {
    for (const [n, t] of text.entries()) {
      const exec = /^(?:-x|--exec=)(.+)/s.exec(t)?.[1] ?? (t === "-x" || t === "--exec" ? text[n + 1] : undefined);
      const why = exec && deep(exec);
      if (why) return why;
    }
  }
  return null;
}

function judgeGh(args: Word[], unclear: Unclear): Verdict {
  // -R owner/repo may stand anywhere.
  const own = args.filter((w, i) => !/^(-R|--repo)(=|$)/.test(w.text) && !/^(-R|--repo)$/.test(args[i - 1]?.text ?? ""));
  if (!own.length || helps(own) || own.some((w) => w.text === "--help")) return null;
  const at = plain(own);
  if (own.find((w) => !w.text.startsWith("-"))?.open) return unclear("which gh command it is");
  if (at[0] === "api") {
    let method = "", fields = false, body = "";
    for (const [i, w] of own.entries()) {
      const before = own[i - 1]?.text ?? "";
      if (/^(-X|--method)$/.test(before)) method = w.open ? "POST" : w.text;
      const joined = /^(?:-X|--method=)(.+)/.exec(w.text)?.[1];
      if (joined) method = joined;
      if (/^(-f|-F|--field|--raw-field|--input)(=|$)/.test(w.text) || /^-[fF]./.test(w.text)) fields = true;
      if (/^(-f|-F|--field|--raw-field)$/.test(before) || /^(-[fF]|--(raw-)?field=)./.test(w.text)) body += w.text + (w.open ? " mutation" : "") + "\n";
      if (w.text.startsWith("--input")) body += "mutation";
    }
    if (at.includes("graphql")) return /\bmutation\b|=@/.test(body) ? "gh api graphql would change something on GitHub, or the guard can't see its query" : null;
    if (method) return /^(GET|HEAD)$/i.test(method) ? null : `gh api would send a ${method.toUpperCase()} to GitHub`;
    return fields ? "gh api with fields sends a POST to GitHub" : null;
  }
  if (GH_READS.test(at.slice(0, 2).join(" ")) || /^(browse|search|help|completion|attestation verify)$/.test(at[0])) return null;
  return `gh ${at.slice(0, 2).join(" ")} changes something on GitHub`;
}

/** Options of curl and wget that take the next word as their value, so that word isn't an address. */
const VALUED = /^(-[a-zA-Z#]*[AbcCdDeEFhHKmoOPQrTtuUwxXyYz]|--(data\S*|json|form\S*|header|output\S*|user|user-agent|request|method|post-\S+|body-\S+|max-\S+|connect-timeout|timeout|cookie\S*|retry\S*|write-out|referer|upload-file|range|cacert|cert|key|tries))$/;
const targets = (args: Word[]) => args.filter((w, i) => !w.text.startsWith("-") && !VALUED.test(args[i - 1]?.text ?? "") || /^--url=/.test(w.text));
/** Whether every address is this computer. */
const allLocal = (urls: Word[]) => urls.length > 0 && urls.every((w) => !w.open && isLocal(w.text.replace(/^--url=/, "")));

function judgeCurl(args: Word[], unclear: Unclear): Verdict {
  let sends = "", get = false;
  for (const [i, { text, open }] of args.entries()) {
    const next = args[i + 1];
    const method = /^--request=(.*)/.exec(text)?.[1] ?? /^-[a-zA-Z]*X(.+)$/.exec(text)?.[1] ?? (/^(--request|-[a-zA-Z]*X)$/.test(text) ? (next?.open ? "?" : next?.text) : undefined);
    if (method === "?" || (open && /^-[a-zA-Z]*X/.test(text))) return unclear("which method curl uses");
    if (method && !/^(GET|HEAD|OPTIONS)$/i.test(method)) sends = `curl would send a ${method.toUpperCase()}`;
    if (/^--(data|json|form|upload-file|mail-from|mail-rcpt|quote)/.test(text) || /^-(?!-)[a-zA-Z#0-9]*[dFTQ]/.test(text.replace(/^(-[a-zA-Z]*?[AbcCDeEhHKmoPrtuUwxyYz]).*/, "$1"))) sends ||= "curl would send data";
    if (/^(-G|--get)$/.test(text) || /^-(?!-)[a-zA-Z]*G[a-zA-Z]*$/.test(text)) get = true;
    if (/^(-K|--config)/.test(text)) return "curl reads its options from a file the guard can't check";
  }
  if (get && sends === "curl would send data") sends = "";
  // A proxy or a rerouted name could make even localhost lead away.
  const rerouted = args.some((w) => /^(-x|--proxy|--resolve|--connect-to|--socks\S*|--preproxy)/.test(w.text));
  return !sends || (allLocal(targets(args)) && !rerouted) ? null : sends;
}

function judgePackages(name: string, args: Word[], run: Run, deep: Deep, unclear: Unclear): Verdict | undefined {
  const at = plain(args), dry = args.some((w) => w.text === "--dry-run" || w.text === "-n");
  if (name === "twine" || name === "skopeo") return at.some((w) => /^(upload|copy|sync|register)$/.test(w)) ? `${name} ${at[0]} publishes` : null;
  if (name === "posthog-cli") {
    const writes = at.find((w) => /^[a-z][\w-]*$/.test(w) && w !== "run" && nameWrites(w));
    return writes ? `posthog-cli ${writes} changes something in PostHog` : null;
  }
  if (name === "docker" || name === "podman" || name === "nerdctl" || name === "buildah") {
    if (at.slice(0, 3).includes("push") || args.some((w) => /^--push\b/.test(w.text) || /type=registry/.test(w.text)) || at[0] === "login") return `${name} would push an image`;
    return undefined;
  }
  if (name === "svn" && /^(commit|ci|import)$/.test(at[0] ?? "")) return `svn ${at[0]} sends to the server`;
  const task = (script: string): Verdict => {
    if (SENDING_NAME.test(script)) return `${name} ${script} sounds like it sends something`;
    let text: string | undefined;
    try {
      text = JSON.parse(run.ctx.read(join(run.cwd, "package.json")) ?? "{}").scripts?.[script];
    } catch { /* npm will say what's wrong with it. */ }
    return text ? deep(text, { file: true }) : null;
  };
  if (RUNNERS.has(name)) {
    const target = at.find((w) => SENDING_NAME.test(w));
    return dry && name === "make" ? null : target ? `${name} ${target} sounds like it sends something` : undefined;
  }
  for (const [i, w] of at.entries()) {
    if (i > 3) break;
    if (/^(run|run-script|task)$/.test(w)) {
      if (args.find((a) => a.text === at[i + 1])?.open) return unclear(`which script ${name} runs`);
      // uv run, poetry run and deno run take a program, which is checked as one.
      return ["npm", "pnpm", "yarn", "bun", "deno"].includes(name) ? task(at[i + 1] ?? "") ?? undefined : undefined;
    }
    if (/^(exec|x|dlx)$/.test(w)) return undefined;
    if (PUBLISHES.test(w)) return dry ? null : `${name} ${w} publishes, or changes the registry`;
    if (INSTALLS.has(w)) return null;
  }
  if (["pnpm", "yarn", "bun"].includes(name) && at[0]) return task(at[0]) ?? undefined;
  return undefined;
}

// ---- Other tools

const READS = words("get list ls search read fetch query find view show describe lookup recall check whoami inspect status count download schema docs doc guide explain analyze validate preview info help trends history diff logs browse screenshot snapshot");
const CHANGES = words("create update delete remove send write edit add insert upsert replace publish upload submit merge");
const WRITES = words(`post set put patch close reopen reply comment assign move archive unarchive enable disable start stop trigger invite share unshare
  approve reject cancel schedule import append rename restore launch deploy apply react dismiss save register certify uncertify switch connect disconnect
  rotate reset destroy drop truncate copy duplicate bulk complete claim abandon ack subscribe unsubscribe mark pin transfer revoke grant pay refund
  charge draft materialize run rerun retry`);
const parts = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** get_post reads a post, while post_message posts one. So after a first word that reads, only the plainest writes count. */
const nameWrites = (name: string) => {
  const all = parts(name);
  return all.some((p) => CHANGES.has(p)) || (!READS.has(all[0]) && all.some((p) => WRITES.has(p)));
};
const nameReads = (name: string) => !nameWrites(name) && parts(name).some((p) => READS.has(p));

/** Clyde's own tools, under any name its server was given (including #129 slotted Orca bot bridges). */
const CLYDE = /^mcp__(clyde|memory|plugin_[a-z0-9-]*_?clyde|claude_ai_clyde|orca_clyde(?:_[0-9a-f]{4,16})?)__/i;
/** Tools of Claude Code that publish, or start an agent on another computer. */
const SENDING_TOOL = /^(RemoteTrigger|PublishPlugin|SavePlugin|ShareOnboardingGuide|PushNotification|SendUserFile)$|artifact|publish|remote|share|upload/i;
/** Tools that stop the chat on a prompt of its own. Leaving plan mode isn't one: a chat that began in it couldn't get out. */
export const asksInChat = (tool: string): boolean => /^(AskUserQuestion|EnterPlanMode|request_user_input)$/.test(tool);
const FILE_TOOLS = words("Write Edit MultiEdit NotebookEdit");
const PATCHED = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

export function judge(tool: string, input: Record<string, unknown>, ctx: Context): Verdict {
  // Codex edits files with a patch, which comes in under the same name as a shell command.
  if (tool === "apply_patch") {
    for (const [, path] of String(input.command ?? "").matchAll(PATCHED)) {
      const why = judge("Edit", { file_path: path.trim() }, ctx);
      if (why) return why;
    }
    return null;
  }
  // Bash, Monitor and any other tool that takes a shell command.
  if (!tool.startsWith("mcp__") && typeof input.command === "string") return judgeCommand(input.command, ctx);
  if (ctx.bot && (tool === "Read" || tool === "Glob" || tool === "Grep" || FILE_TOOLS.has(tool))) {
    const raw = String(input.file_path ?? input.notebook_path ?? input.path ?? "");
    const target = raw ? resolve(ctx.cwd, expandHome(raw)) : ctx.cwd;
    if (raw && isBotMemoryPath(target, ctx)) return BOT_MEMORY_MSG;
    if (tool === "Glob" && target.toLowerCase() === ctx.workspace.toLowerCase() && /(^|\/)(memory\.md|memory(\/|$))/i.test(String(input.pattern ?? ""))) return BOT_MEMORY_MSG;
  }
  if (FILE_TOOLS.has(tool)) {
    const path = resolve(ctx.cwd, expandHome(String(input.file_path ?? input.notebook_path ?? "")));
    if (path.toLowerCase().startsWith(ctx.desk.toLowerCase()) || /\/\.claude\/settings[^/]*\.json$|\/\.codex\/(hooks\.json|config\.toml)$/i.test(path)) return "it changes the guard's own settings or the desk's folder. Only the person changes those";
    if (ctx.bot && path === join(ctx.workspace, "desk")) return "it changes the command the bot talks to the desk with";
    return null;
  }
  if (tool.startsWith("mcp__")) {
    if (CLYDE.test(tool)) return null;
    const name = tool.split("__").slice(2).join("__") || tool;
    if (/^(exec|execute|call|call_tool|run)$/i.test(name) && typeof input.command === "string") {
      // PostHog's exec: `call <tool>` runs one, and every other word only looks things up.
      const [first, ...rest] = input.command.trim().split(/\s+/), called = rest.find((w) => !w.startsWith("-")) ?? "";
      if (/^(search|info|schema|tools|help|learn)$/.test(first)) return null;
      return first === "call" && (nameReads(called) || /^(execute-sql|query-[\w-]+)$/.test(called)) ? null : `${called || first} may change something online`;
    }
    return nameReads(name) ? null : `${name} may change something outside this computer`;
  }
  if ((tool === "Agent" || tool === "Task") && input.isolation === "remote") return "it starts an agent on another computer";
  return SENDING_TOOL.test(tool) ? `${tool} sends something off this computer` : null;
}
