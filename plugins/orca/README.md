# Clyde for Orca

Your Clyde quests hang on a wall in an Orca tab. Drag one onto the pickup pile, or start it yourself, and Orca opens a Claude, Codex or Antigravity chat on it in a workspace of its own. A quest for an agent you turned auto-wake on for opens in that agent's own app. Clyde's guard works in Claude and Codex, so an Antigravity chat starts without it and the wall says so. The agent shows its work on a sheet, and you answer by clicking.

Orca starts and runs every agent. Clyde keeps the quests.

## Install

You need Orca 1.4.248 or newer on a Mac, and Clyde signed in on this computer (`~/.config/memory`).

```sh
orca plugin install "$PWD/plugins/orca"
```

Orca lists what the plugin may do and gives you the command that approves it. It runs its own code as you, so read that list first. Then click **Clyde** in the status bar, or press Cmd+Option+K, to open the wall.

To see what a computer still needs, run this from the checkout. It names each missing part and what fixes it:

```sh
ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca plugins/orca/core/bot.ts doctor
```

## Where Clyde shows up in Orca

- **The status bar** says the one thing that needs you most, like "Clyde: 1 waits for you". Click it for the wall. It reads the board every 5 minutes, and along with the wall while that's open.
- **The wall** opens as a tab beside the bot's chat, or in a place of its own while Clyde isn't a bot. Switch between **Wall**, **Bots** and **Approvals** at the top of the tab. On Bots, press what waits on you, or a bot's name, to open its Home and answer.
- **The command palette** has "Clyde: open the wall" and "Clyde: talk to Clyde".
- **Themes.** "Clyde paper" and "Clyde night" color Orca and its terminals like the desk. Pick them in Orca's Settings.

## The wall

- **High, Normal and Low** hold quests agents can take. **Only you** holds the ones that need your login or your name, and those never go to an agent.
- **Each bin** puts the highest priority first, then the quest that changed last. The number on a note is the one agents use, like #96.
- **The pickup pile** starts from the top. Urgent quests land there by themselves. Drag to reorder, or press P on a note. Press H, N or L to move it to a bin.
- **NEEDS A REPO** marks a quest in the pile whose repo has no checkout on this computer. Pickup passes it over until you pick one.
- **Clone** gets a repo that isn't on this computer. The note offers the ones your quests name, and takes any `owner/repo` or GitHub link. They go in `~/.clyde/projects` with this computer's own git sign-in, and the quest gets the repo once it's there.
- **A note shows its number, its repo and its title.** Click it for the brief, what done looks like, and to start it now.
- **An empty bin** is only its label. You can still drop a note on it.
- **The trash** takes any note you drop on it, or press Backspace on the note. No agent can take a quest in the trash. Click the bin to take one back. It holds the last 30.
- **Pickup is off** until you flip the switch on the pile. Turning it on makes one Orca automation, "Clyde pickup", that checks the pile every 10 minutes. Turning it off removes it. The pile shows the last check and why nothing started.

A quest for Codex opens Codex on GPT-6.3-Astra. Other quests open Claude on Opus 5.6 with medium effort, except one for an agent the guard below doesn't work in. That one says so on its note, and the pile passes it over. The same goes for a quest meant for another computer.

### Codex, once per computer

Codex only runs hooks you trust, and skips the rest without a word. A Codex quest starts either way. Until you've done this once, its start, its row on the wall (NO GUARD) and its sheet say the chat runs without Clyde's guard, and the chat is told not to push, post, publish or deploy without your yes:

1. Start a Codex quest from the wall, or run the `doctor` above. Either one adds the guard to `~/.codex/hooks.json`.
2. In a terminal, run `codex`. It says hooks need review.
3. Pick **Review hooks** and trust "Clyde's guard". Typing `/hooks` later opens the same list.

The hook runs in all your Codex chats and does nothing in the ones Clyde didn't start.

A quest can work in several repos. Its title says which when it points at them, like `wizard#12, docs#7`, and nothing is asked. Otherwise press every repo it needs on its note in the pile, or when you start it. **Change repos** does the same later. The chat starts in the first one, and each other repo gets a workspace of its own. One approval on its sheet covers the work in all of them, and a change in any of them asks again.

Two quests from the pile run at once. One that waits for you frees its place, up to five waiting. Nothing starts with less than 10 GB free. After three refused starts in a row, pickup pauses and says why.

| Stamp | What it means |
| --- | --- |
| STARTED | Orca took the launch. The chat hasn't claimed the quest yet. |
| WORKING | The chat claimed it. |
| WAITING FOR YOU | The chat claimed it and its turn has ended, or its chat is closed. There's always something to press: its questions, **Start**, or **Carry on** and a reply when it asked nothing. |
| STOPPED EARLY | The chat let go before it was done, its claim ran out, or you put it back. While its chat is still open, **Carry on** on the note or the sheet gives the quest back to that chat, with its workspace and your comments. Other answers wait until the chat has claimed it again. |
| DIDN'T START | Ten minutes went by without a claim. |
| COULDN'T CONFIRM | Orca's answer was lost and no chat was found. Look in Orca before you start another. |

## Approvals

Some things only you may decide: locked notes an agent asks to read, computers or apps to add to an access group, a new group, who should read something an agent saved and wasn't sure about, and notes or words an agent wants to forget or erase. The **Approvals** tab lists them, with a yes and a no for each. Its label says how many wait. Rejecting a new group and a permanent erase ask a second time.

A yes to a locked note lets in every agent on the computer that asked, since Clyde can't tell the agents on one computer apart. **Opened access** lists what you opened, and **Take back** locks it again on the next read. After a no, that computer isn't asked about again for that note.

**Yes in the chat** is off until you turn it on, with one press here or on heyclyde.me/access. While it is off, your agents hear nothing about locked notes. Once it is on, an agent whose search matches a locked note hears that something is locked, and one of your bots that asks for a single note can ask you right in its chat, on your phone too, with a Yes and a No. It works for bots with Clyde's own connection (`./desk bots setup`) whose agent can show the question. Claude Code and Codex chats in Orca can, in full access too. A chat that may only read shows no question, and neither does either app run by itself with nobody there, so the request waits on this tab. Skipping or closing the question answers nothing. After a Yes, Clyde's own card in the chat names the note, the computer and where to take it back. An answer in a chat comes in on this computer's own connection, so it isn't proof that it was you, as a signed-in answer here is. Each title shown to a chat and each Yes there is listed under Opened access, and a desktop notice tells you of it, also before you sign in here. The notice doesn't say which note. While the switch is off, Clyde doesn't look for notices. Turned on from your phone, it notices within about five minutes, or as soon as you open this tab or a bot asks.

Everything on this tab takes your own sign-in, never this computer's Clyde token: write your Clyde email, copy the link from the email Clyde sends, and paste it. Copy it without opening it, since it works once. The sign-in stays in the plugin's memory and is never written to disk, so you sign in again after Orca restarts. **Sign out** ends it sooner. The bot can't answer these for you.

The tab works only in an installed plugin. While Clyde runs from a development folder, or a development copy sits beside the installed one, it is off. Answer at `heyclyde.me/access` and `heyclyde.me/cleanup` instead.

## Sheets

An agent writes its sheet to `.clyde/quest-<number>.clyde` in its workspace. [SHEET.md](SHEET.md) has the format. A sheet starts with the plan: each step, how the agent will do it, when it's done and how many agents run it. Comment on any step, skip the optional ones, then press **Start**. While it runs, the plan stays one list. The running step is open and shows the values at each line, what each agent found, or a question for you beside the code it's about. A review of a pull request shows only the parts of the diff that have a comment. Each comment opens on its own, and you answer it alone: **Post this**, **Drop it**, your own text in place of the agent's, or a note to the agent. A click on a comment's place opens its file at that line. **Take the tour** makes a tour of the pull request only when you ask for one, and it's served from this computer. Finished steps show their result. Click one to see the work it held and its log: each command that ran, with its whole output. The outputs are files in the workspace's `.clyde/logs`. Your answers go to the chat as messages. **SENT** means Orca said the chat took it. If Orca's answer is lost, the desk asks again about the same message and never sends it twice.

You never have to open the chat. When a chat stops without asking anything, its row on the wall and its sheet show the last thing it said, with **Carry on** and a line to write on. That also covers a chat with no sheet or one that can't be read. If the chat is gone, **Start it again** checks the current claim before replacing it. If another chat took the quest or renewed it, refresh the wall. The previous workspace and its comments stay intact. Before an answer or approval goes out, the desk checks that the sheet still belongs to the current start. If the board is unavailable, try again after reconnecting. The guard refuses questions asked in the chat itself, so they end up on the sheet.

## The bot

Clyde can also be a bot in Orca. It offers the urgent quests this computer can start, starts one when you say yes, gives you a brief on weekday mornings, and wrangles other engineer bots. Make a bot called Clyde in Orca's Bots, then press **Make Clyde a bot** on the wall, or run this from the checkout:

```sh
ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca plugins/orca/core/bot.ts setup Clyde
```

First setup selects Opus 5.6 with medium effort. If Orca rejects the model, update Claude Code and check that `orca agent models --agent claude` lists `claude-opus-5-6` before retrying. If a previous setup already saved the bot, use `orca bot set --bot Clyde --agent claude --model claude-opus-5-6 --effort medium` to change its default.

For Clyde's face, click the bot's picture, press **Upload** and pick [bot/clyde.png](bot/clyde.png). Turn off **Memory upkeep** in **Bot settings → Schedule** so Orca doesn't run `Tidy memory` against its built-in bot memory (Clyde is the bot's only memory, and the guard blocks `MEMORY.md`, `memory/`, and `orca bot memory`). Orca has no command for those two UI steps.

When you tell Clyde's bot to handle a quest for you, `./desk answer 96` lists what that quest's sheet asks and `./desk answer 96 <code> <choice>` answers it, commands included. `./desk answer 96 carry-on` presses Carry on, which a chat needs when its claim ran out. It goes the same way as your click, and the chat is told the bot answered.

`./desk todo` lists every open job of every bot in this Orca, with what needs you first. A bot whose jobs can't be read is named instead of left out.

The scheduled morning brief runs `./desk brief daily` to record when it checked for finished quests. The next scheduled brief counts completions timestamped at or after the start of this check. An on-demand `./desk brief` leaves that time alone. After updating the plugin, rerun setup to refresh the instructions. If you edited `SOUL.md`, setup preserves your version, so include both commands in it.

Setup writes the bot's `SOUL.md` ([bot/SOUL.md](bot/SOUL.md)), puts the guard below in its folder, sets its model, and makes two automations: a check every 10 minutes that wakes the bot only for a new urgent quest, and the brief at 09:00. Change any of them in Orca. While pickup is on, urgent quests start by themselves and the bot offers none. Each offer is also an item on the bot's Home page with **Start it** and **Not now**, and it counts as "needs you" in the sidebar. Quick work and explicitly asked work run directly in Clyde's chat; hefty projects go on the quest board.

The bot may also tidy up: the guard lets it set one fixed daily schedule, and remove one of Orca's workspaces only while nothing in it is unsaved and all its commits are in main, never with `--force`.

The bot starts a quest only after your yes in its chat or on its item. That is its instruction, and the guard can't check it. What it starts still can't send anything out without your click.

## Bot wrangling

Switch to the **Bots** tab beside the wall to see every Orca bot in one view:

- **Per bot:** agent and model (when Orca or setup knows it), live chats and what each is on, open items grouped by state (`needs_you`, `in_progress`, `waiting`, `planned`), what waits on the owner, and the oldest item not started.
- **Claims vs live chats:** Clyde compares board quest claims against live bot chats (and live desk chats) so a live chat never shows as stopped, even if its lease lapsed.
- **Partial failures:** if a bot's chats, items, or tools can't be read, that bot shows the exact error instead of rendering as empty.
- **Overload rule:** `OVERLOAD_RULE` in `core/bots.ts` marks a bot overloaded when it has `3+` items not started (`planned`) or its oldest not-started item has waited `30+` minutes. Change those two numbers in `core/bots.ts` to tune it. It only suggests — it never starts a chat, moves an item, or creates a bot.
- **New bots:** a bot you make in Orca gets its own `orca_clyde` connection within a few seconds, with no sign-in, once Clyde is connected on this computer. The worker looks at `~/.orca/bots` (`core/newbots.ts`). Bots that were there before this feature stay as they are; connect one with `~/.clyde/orca/clyde-mcp --connect "<bot>"`. A connection you remove stays removed.
- **Four setup questions:** What am I? Do I wake by myself for urgent work? What may I read? How much may I do on my own? Without the answers, `./desk bots setup` prints them. With them, it makes the bot a Clyde token of its own, keeps it in `~/.config/memory/bots/` with mode 0600, and registers the bot. Groups it asks for wait on the Approvals tab. The computer's own token keeps working, and a bot with its own token can't act as another agent. `--authority` is recorded for agents and people to go by. Clyde enforces nothing with it.
- **Engineer setup & icons:** `bot/ENGINEER-SOUL.md` is the generic engineer `SOUL.md` template (repo, limits, what needs the owner's yes, and `## My checklist`), and `bot/icons/` ships three hard-hat Clyde engineer icons (`engineer-yellow.png`, `engineer-green.png`, `engineer-red.png`) to upload manually in Bot settings.

Clyde's bot (and only Clyde's bot — quest chats are refused by the guard) can run these desk commands:

- `./desk bots [--json]` — print the bot wrangling overview across all Orca bots.
- `./desk bots setup <bot> --repo <owner/repo> [--role ...] [--agent ...] [--model ...] [--effort ...] [--limits ...] [--ask ...] [--context ... --auto-wake yes|no --groups <names|none> --authority read_only|standard|autonomous] [--wake-on urgent_quest,handoff,urgent_message] [--strict-projects yes|no] [--clyde-name ...] [--json]` — configure a bot the owner already created. Saves a one-time backup of Orca's starter `SOUL.md`, never overwrites a `SOUL.md` that has been edited or customized, checks whether the bot can reach Clyde MCP (showing the exact `Bot settings → Tools` step if not), and prints the manual icon upload step.
- `./desk bots hand <quest> <bot> [--note ...] [--done-means ...] [--confirm-retry] [--json]` — hand an open quest to a bot after checking Clyde reachability, held claims, live chats, and every bot's items across all pages (closed items included) to prevent duplicates. An unclear Orca reply stays pending until checked (`./desk bots`) and retried with `--confirm-retry`.
- `./desk bots move <quest> <bot> [--note ...] [--confirm-retry] [--json]` — move an unstarted (`planned`) item to another bot with `--expected-version`, refusing moves when there is a live chat, a held claim, an active worker, a non-planned status, or a duplicate.

## Nothing leaves without your click

Before a chat starts, the plugin puts a guard in the workspace's `.claude/settings.local.json`. Claude Code runs it before every tool call, and Codex does through the hook above, for its helper agents too. It refuses:

- `git push`, and `gh` commands that change something
- publishing packages and pushing images
- deploys and other changes with `wrangler`, `supabase`, `vercel`, `fly`, `aws`, `kubectl` and the like
- `curl`, `wget` and `http` when they send data anywhere but this computer
- `ssh`, `scp`, and `rsync` to another computer
- MCP tools that write, except Clyde's own
- starting other agents, which wouldn't have the guard
- any command it can't read, such as `$TOOL push`
- in Codex, a bare `bash` or `python3`, because Codex can type into it later and no hook sees that

Reading and fetching pass. If the guard itself fails, it refuses the call. Clyde's bot can also run `./desk bots` (`setup`, `hand`, `move` with allowlisted flags), `orca plugin install ~/Developer/heyclyde/plugins/orca`, so it can update this plugin from your checkout, and `git -C ~/Developer/heyclyde push origin main` while that checkout's origin is `gewenyu99/heyclyde`. It can also choose which agent, model and effort a bot runs on with `orca bot set`, propose a new bot as a card with `orca bot create --offer`, and only your press on that card creates it. With `orca computer` it can work this computer's apps for you, but not terminals, password apps or system settings. Any other plugin command, desk command from a quest chat, or push, a forced one included, is refused.

An agent that needs one of these puts the exact command on its sheet. **Approve once** lets those exact words through one time, from that workspace, after checking the commit, tracked changes and Git status against what you clicked. If another of your hooks refuses the call first, the approval stays good for the next try.

### What the guard can't catch

It reads commands. It isn't a sandbox.

- **Edits inside already untracked files or ignored files.** Git status can stay the same when their contents change. Review and stage the files you intend to send before approving. Check ignored build inputs separately.
- **Programs that send something themselves.** It checks shell scripts in the workspace and npm scripts for the commands above, and code passed to `node -e` or `python -c` for the usual signs. It doesn't read what `node build.js`, a test suite, a Makefile recipe or a git hook does.
- **Reading that carries data out.** A GET request can hold anything in its address.
- **Your own shell aliases and functions.** It knows the usual short names for `git push`, such as `gp`, and no others.
- **Messages to other chats** with Claude Code's own SendMessage.
- **Typing into other programs in Codex.** An editor or a pager with a shell of its own stays open to that.
- **An agent that sets out to beat it.** The agent runs as you. The guard refuses the plain ways to edit its settings or approvals, and a hidden way would still work.
- **Chats you start yourself,** in Orca or anywhere else. Only chats the desk starts have it.

It adds to your own permission rules and never loosens them, except that an action you approved on the sheet doesn't ask again unless one of your rules says to ask.

## Where things are kept

- `~/.clyde/orca` holds the launches, the pickup switch, the approvals and a copy of the scripts, because the guard and the pickup check run outside Orca.
- `~/.clyde/projects` holds the repos you had it clone. It never deletes them.
- The plugin's own storage in Orca holds your answers.
- Quests are in Clyde. The plugin uses this computer's Clyde sign-in and never registers as an agent.

**Clear away its workspace** on a finished quest removes the workspace and your answers. Orca refuses while there's work that isn't committed.

## Work on it

```sh
npm --prefix plugins/orca test            # needs Node 22.18 or newer
orca plugin validate plugins/orca
orca plugin test plugins/orca
orca plugin check plugins/orca
```

To see a sheet from 2200 to 520px wide, light and dark, run `plugins/orca/tests/shots/shoot.sh`. It draws a made-up sheet with every block and prints any text that's cut off, under 14px or on top of other text. Pass a `.clyde` file to draw that one: `plan`, `running` and `review` in the same folder show a plan at three moments.

`tests/widths.test.ts` draws made-up sheets at 33 widths, 320 to 2400px. It fails on a word broken in two, text that runs off, is cut or lies on other text, and a case's name that doesn't line up with its values. It's skipped without bun and that Chromium.

`tests/wall-moves.test.ts` presses, drags and types on the drawn wall, with the real worker behind it and a made-up Clyde. It needs the same two.

`core/wall.ts` works out every state on the wall, `core/start.ts` starts chats, `guard/` decides what must wait, and `page/` draws. The page never writes to a `.clyde` file.
