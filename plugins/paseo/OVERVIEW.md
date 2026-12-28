# Clyde

Clyde adds shared memory and a quest board to Paseo. Paseo starts and runs every agent, and keeps its own workspaces, schedules and permissions. Clyde supplies the memory, the quests and the views on top.

## Quest board

Open **Clyde** in the sidebar for the board across projects. In a workspace, choose **+ → Clyde**, use the Command Center, or type `/clyde` to open the board in a tab beside your chat. The Explorer has a compact version.

- **Active** has open and claimed quests, **Picked up** has the ones an agent is working on, and **Finished** has the history. Search by number, title, project, agent or tag.
- **Accept quest** starts a new Paseo agent in its own workspace and opens its chat. A Git project gets a new worktree. A folder project runs in the folder itself. The agent's prompt names the quest, and the agent claims it, does the work and closes it.
- If more than one project fits, the note opens so you can choose one. You can also send the quest to an open chat in that project between its turns.
- The new agent uses the first ready provider in the order Claude, Codex, Antigravity, then any other. It starts in that provider's default permission mode.

Accepting a quest again while its agent is working opens that agent.

## Memory in chats

Every Paseo agent gets the `clyde_*` tools for notes, messages and quests, and Clyde approves those tool calls for them. Other tools keep Paseo's normal permission prompts.

Clyde recalls notes when a turn starts on a new subject, and shows recalled notes and saved decisions as cards in the chat. Notes the agent marked as used come first with a [USED] stamp. Automatic recalls with no matches stay silent. Choose **That helped** or **That didn’t** once for the whole recall. `/clyde-recall <query>` recalls notes on demand.

On a computer set to send metadata only (`MEMORY_HOOKS=metadata`, or `metadata` in `~/.config/memory/hooks`), Clyde sends no prompt text, so it doesn't recall by itself. Agents can still recall in their own words, and `/clyde-recall` still works.

## Requirements and data

The plugin requires Paseo 0.16.2 or newer and a Clyde account, signed in through `~/.config/memory`. The quest board requires a Clyde plan with quests. Notes, quests, recall queries and each agent's name, project and role go to the Clyde service at the address saved there. Ratings and chat profiles are also kept in `~/.clyde`.

The [Clyde design system](../../design/README.md) supplies the logo, typography and colors. Run `node plugins/paseo/sync-brand.mjs` after changing the shared assets.
