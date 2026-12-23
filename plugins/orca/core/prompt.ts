// What a started chat is told.
import { join } from "node:path";
import { ORCA } from "./cli.ts";
import type { Launch } from "./wall.ts";

export const sheetPath = (quest: number) => `.clyde/quest-${quest}.clyde`;

export function questPrompt(launch: Pick<Launch, "id" | "quest" | "title">, app: string, guarded = true): string {
  const sheet = sheetPath(launch.quest);
  return `Work on Clyde quest #${launch.quest}: ${launch.title}

1. Claim it first with Clyde's claim_quest, id ${launch.quest}. The reply has the brief, the artifacts and done_when. If the claim is refused, say why in one line and stop. Do nothing else.
2. Do the work in this workspace until done_when holds.
3. Show the work on a sheet, not in the chat. Write ${sheet} as JSON with "kind": "sheet", "quest": ${launch.quest}, "launch": "${launch.id}", a "title" that states your finding in one sentence, and "blocks". Read ${join(app, "SHEET.md")} for the blocks before you write it. The person reads code as lines with values, not as paragraphs. Once it exists, open it once with: ${ORCA} file open ${sheet}
4. A question goes on the sheet as a decision block. Then end your turn. The answer arrives here as a message.
5. Nothing leaves this computer without the person's click. That covers pushes, pull requests, comments, messages, releases, deploys and any write to an online service. Reading and fetching are fine. When you need one, commit the work first, put the exact command on the sheet as an action block, and end your turn. ${guarded ? "A guard stops such commands until then. If it stops you, don't look for another way." : "No guard checks this chat, so the rule is yours to keep: never push, post, publish or deploy without the person's yes."}
6. When done_when holds and nothing waits on the sheet, save what the work produced with Clyde's remember, then close the quest with complete_quest, id ${launch.quest}, the evidence and that note's id as entry_id.

If you can't finish, give the quest back with abandon_quest, id ${launch.quest}, and the reason.`;
}
