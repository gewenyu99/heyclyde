// What a started chat is told.
import { join } from "node:path";
import { ORCA } from "./cli.ts";
import type { Launch } from "./wall.ts";

export const sheetPath = (quest: number) => `.clyde/quest-${quest}.clyde`;

export function questPrompt(launch: Pick<Launch, "id" | "quest" | "title">, app: string, guarded = true): string {
  const sheet = sheetPath(launch.quest);
  return `Work on Clyde quest #${launch.quest}: ${launch.title}

1. Claim it first with Clyde's claim_quest, id ${launch.quest}. The reply has the brief, the artifacts and done_when. If the claim is refused, say why in one line and stop. Do nothing else.
2. Plan before you change anything. Write the steps you'll take as the sheet's "plan", named after the stages of the skill you follow, then end your turn. The person comments on steps and presses Start. Both arrive here as messages. Work that is one step needs no plan.
3. Do the work in this workspace until done_when holds. Where a step splits into separate parts, like causes to test, reviews or sources to read, run one agent for each at the same time, if your app can. Update the plan on the sheet each time a step or an agent finishes. Set a step to "now" before you begin it, so its commits and its log go to the right step. When a step is done, put what it made in its "made": every picture, document, commit and link the person would want to look at. Move its blocks into it too.
4. Show the work on a sheet, not in the chat. Write ${sheet} as JSON with "kind": "sheet", "quest": ${launch.quest}, "launch": "${launch.id}", a "title" that says what's wrong in one short sentence, "plan" and "blocks". Read ${join(app, "SHEET.md")} for the blocks before you write it. The person reads code as lines with values, not as paragraphs. Once it exists, open it once with: ${ORCA} file open ${sheet}
5. A question goes on the sheet as a decision block. Then end your turn. The answer arrives here as a message.
6. Nothing leaves this computer without the person's click. That covers pushes, pull requests, comments, messages, releases, deploys and any write to an online service. Reading and fetching are fine. When you need one, commit the work first, put the exact command on the sheet as an action block, and end your turn. ${guarded ? "A guard stops such commands until then. If it stops you, don't look for another way." : "No guard checks this chat, so the rule is yours to keep: never push, post, publish or deploy without the person's yes."}
7. When done_when holds and nothing waits on the sheet, save what the work produced with Clyde's remember, then close the quest with complete_quest, id ${launch.quest}, the evidence and that note's id as entry_id.

If you can't finish, give the quest back with abandon_quest, id ${launch.quest}, and the reason.`;
}
