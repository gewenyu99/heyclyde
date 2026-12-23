// Where Clyde lives in Orca: the wall is one file, kept in the bot's own folder, so it opens as a tab beside the bot's chat.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Orca } from "./cli.ts";
import { type Bot, type Home, writeWhole } from "./home.ts";

/** The bot, while Orca still has it. The person may have deleted it since setup. */
export function botOf(home: Home): Required<Pick<Bot, "name" | "folder">> | null {
  const { name, folder } = home.read().bot ?? {};
  return name && folder && existsSync(join(folder, "bot.json")) ? { name, folder } : null;
}

/** The wall's file. Without a bot it gets a folder of its own, which Orca shows as a project called Clyde. */
export function wallFile(home: Home): string {
  const file = join(botOf(home)?.folder ?? join(home.dir, "Clyde"), "wall.clyde");
  if (!existsSync(file)) writeWhole(file, '{ "kind": "wall" }\n');
  return file;
}

async function must(orca: Orca, args: string[]) {
  const reply = await orca(args);
  if (!reply.ok) throw new Error(reply.error);
  return reply.result;
}

export async function showWall(orca: Orca, home: Home): Promise<void> {
  // The key starts with whoever Orca says the plugin comes from: "local" for a folder, the repo's owner for a Git install.
  const plugins = (await must(orca, ["plugin", "list"])).plugins as { pluginKey: string }[];
  const key = plugins.find((p) => p.pluginKey.endsWith(".clyde"))?.pluginKey;
  if (!key) throw new Error("Orca doesn't list the Clyde plugin.");
  await must(orca, ["plugin", "open", key, "--editor", wallFile(home)]);
}

export async function showChat(orca: Orca, home: Home): Promise<void> {
  const bot = botOf(home);
  if (!bot) throw new Error("Clyde isn't a bot here yet. Open the wall and press Make Clyde a bot.");
  const chats = (await must(orca, ["bot", "chats", "--bot", bot.name])).chats as { id: string; home?: boolean }[];
  const chat = chats.find((c) => c.home) ?? chats[0];
  if (!chat) throw new Error(`${bot.name} has no open chat. Click ${bot.name} under Bots.`);
  await must(orca, ["bot", "chats", "open", chat.id, "--bot", bot.name, "--focus"]);
}
