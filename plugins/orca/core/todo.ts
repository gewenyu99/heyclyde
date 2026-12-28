// Every open job across every bot, in one list: what needs the person first, and each job once, under whoever does it.
import type { Orca } from "./cli.ts";

type Item = { number: number; title: string; status: string; wait?: { note?: string } | string | null; question?: { text?: string } | null };
type Row = { bot: string; item: Item };

const GROUPS = [["needs_you", "Needs you"], ["in_progress", "In progress"], ["waiting", "Waiting"], ["planned", "Not started"]] as const;
const short = (s: string, max: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};
/** The quest an item is for, from the "#96" in its title. */
const questOf = (title: string) => /#(\d+)\b/.exec(title)?.[1];
/** The question itself: the last line that asks something, not the context above it or the choices below. */
function asked(item: Item): string {
  const lines = (item.question?.text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return short(lines.filter((l) => l.endsWith("?")).at(-1) ?? "", 160);
}
const waitOf = ({ wait }: Item) => short(typeof wait === "string" ? wait : wait?.note ?? "", 160);

async function itemsOf(orca: Orca, bot: string): Promise<Item[]> {
  const items: Item[] = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const reply = await orca(["bot", "item", "list", "--bot", bot, "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])]);
    if (!reply.ok) throw new Error(reply.error);
    if (!Array.isArray(reply.result?.items)) throw new Error("Orca's answer had no items.");
    items.push(...reply.result.items);
    cursor = String(reply.result.nextCursor ?? "");
    if (!cursor) return items;
  }
  throw new Error("The list didn't end after 20 pages.");
}

/** `lead` is the bot that hands work out. Its copy of a job another bot has is left out. */
export async function todo(orca: Orca, lead = "Clyde"): Promise<string> {
  const list = await orca(["bot", "list"]);
  if (!list.ok) throw new Error(`Orca couldn't list the bots: ${list.error}`);
  const bots = (list.result?.bots ?? []).map((b: { name: string }) => b.name) as string[], missing: string[] = [];
  const rows = (await Promise.all(bots.map(async (bot) => {
    try {
      return (await itemsOf(orca, bot)).map((item): Row => ({ bot, item }));
    } catch (e) {
      missing.push(`${bot}: ${(e as Error).message}`);
      return [];
    }
  }))).flat();
  const theirs = new Set(rows.filter((r) => r.bot !== lead).map((r) => questOf(r.item.title)).filter(Boolean));
  const shown = rows.filter((r) => r.bot !== lead || !theirs.has(questOf(r.item.title)));
  const known = new Set<string>(GROUPS.map(([status]) => status));
  const groups = [...GROUPS, ["other", "Other"] as const].flatMap(([status, name]) => {
    const mine = shown.filter((r) => (status === "other" ? !known.has(r.item.status) : r.item.status === status));
    return mine.length ? [`${name}: ${mine.length}`, ...mine.map(({ bot, item }) => {
      const more = status === "needs_you" ? asked(item) : status === "waiting" ? waitOf(item) : "";
      return `  [${bot} ${item.number}] ${short(item.title, 120)}${more ? ` | ${more}` : ""}`;
    })] : [];
  });
  return [`Open jobs: ${shown.length}, across ${bots.length} bots.`, ...groups, ...missing.map((m) => `COULDN'T READ ${m} Its jobs are missing here.`)].join("\n");
}
