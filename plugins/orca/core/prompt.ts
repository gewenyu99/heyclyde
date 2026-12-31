// What a started chat is told.
import { join } from "node:path";
import { ORCA } from "./cli.ts";
import { bare, type Launch } from "./wall.ts";

export const sheetPath = (quest: number) => `.clyde/quest-${quest}.clyde`;
export const QUEST_RECORD_CHECK_COUNT = 266;

/** Agent-only Clyde quest-record bookkeeping rules for ADHDao quest runs. */
export function questRecordGuidance(quest: number): string {
  return [
    `Only when you run this quest in ADHDao agent mode: keep all ADHDao bookkeeping in Clyde on quest #${quest}. Without ADHDao, skip this step and start no record. Never create or rewrite local NOW.md, IDEAS.md, DECISIONS.md, EVIDENCE.md, or coverage files, and never keep a duplicate local ledger.`,
    `- Read the compact checkpoint (goal, owner, heldHere, version, rev, last decision/idea/evidence, next, risk, coverage gaps) with list_quests({record: ${quest}}). When heldHere is present and false, reclaim or stop rather than writing stale updates. Add after: 0 to page through history (limit 1-10, follow after until null).`,
    `- Record progress deltas with update_quest({id: ${quest}, note: 'short summary', record: {base: <current version>, rev: '<full commit ID>', source: 'turn-1', ...}}). Every write requires base (matching current version), rev, source, and note (2,000 chars combined; split checks into batches if needed). The first write requires activity, stage, next, and risk. Send only changed fields (stage, next, risk, decision, idea, evidence, checks); owner and goal come from your claim and quest. Retry a lost reply with the exact same input.`,
    `- One agent does one activity: specify, investigate, design, implement, verify, review, reproduce, or rollout. Name it when you claim too: claim_quest({id: ${quest}, activity: 'implement'}). When it is done, send handoff with the next activity and give the quest back with abandon_quest, so another agent can claim it. assignment in the checkpoint says what the record waits for.`,
    `- implement needs the full commit ID as rev. Start from the base commit. For a new commit send from: '<old rev>', repo and changed, with every file that differs. That clears evidence and the checks those files touch. Without changed it clears every check. Evidence and supported or contradicted checks on a commit need repo, paths (the files they rest on), and verify (a short way to check again). Work without code may use a plain label as rev, like draft-1.`,
    `- Whoever wrote the revision never verifies it. Only verify or review marks a check supported, irrelevant, or skip, and only their evidence counts. If no other session can verify, send activity: 'verify' with solo and the reason. The record then says it was not independently verified. independence reads "separate agent" only when Clyde can show it, and "not proven" otherwise. Report it as it reads.`,
    `- One revision gets one verify and one review. A failure goes back to implement, and the new commit gets a targeted recheck of what is open. When nothing is open, stop and complete the quest. Never start another round.`,
    `- Check rows use "<ID> supported|contradicted|open|irrelevant|skip <evidence or reason>" (only skip accepts families or ranges; amend existing results by ID). Never invent check results or skips; once a record starts, complete_quest requires current-rev evidence and all ${QUEST_RECORD_CHECK_COUNT} checks resolved.`,
    `- Preserve observer checks, independent reviews (fresh prover and breaker), privacy (no secrets or private user data in notes or records), and existing authority boundaries.`,
  ].join("\n");
}

/** Where the quest's other repos are. A path on the sheet starts with the repo's name, so a click opens the right file. */
const others = (more: Launch["more"] = []) => (more.length ? `

This quest covers ${more.length + 1} repos. You're in the workspace of the first. The others have one of their own, on a new branch, and their work belongs there:
${more.map((m) => `- ${m.repo}: ${m.path}`).join("\n")}
On the sheet, start the path of a file in one of them with the repo's name, like ${bare(more[0].repo)}/README.md. Stay in this folder and run commands for them from here, like git -C "${more[0].path}" status. An action that leaves this computer gets an action block for each repo.` : "");

export function questPrompt(launch: Pick<Launch, "id" | "quest" | "title" | "more">, app: string, guarded = true): string {
  const sheet = sheetPath(launch.quest), guide = join(app, "SHEET.md");
  const cat = "cat '" + guide.replaceAll("'", "'\\''") + "'";
  return `Work on Clyde quest #${launch.quest}: ${launch.title}${others(launch.more)}

1. Claim it first with Clyde's claim_quest, id ${launch.quest}. The reply has the brief, the artifacts and done_when. If the claim is refused, say why in one line and stop. Do nothing else.
2. Read ${guide} in its own tool call. Use Read for just that file. If you use a shell, run this line alone, with no other commands or redirects.
${cat}

Plan before you change anything. Write the steps you'll take as the sheet's "plan", named after the stages of the skill you follow, then end your turn. The person comments on steps and presses Start. Both arrive here as messages. Work that is one step needs no plan.
3. ${questRecordGuidance(launch.quest)}
4. Do the work in ${launch.more?.length ? "these workspaces" : "this workspace"} until done_when holds. Where a step splits into separate parts, like causes to test, reviews or sources to read, run one agent for each at the same time, if your app can. Update the plan on the sheet each time a step or an agent finishes. Keep each step's log as you go: write the whole output of a command to a file in .clyde/logs and name it in the log. When a step is done, move its blocks into it, so the person can open it later.
5. Show the work on a sheet, not in the chat. Write ${sheet} as JSON. Keep these quest and launch values. Replace the sample title and steps with your own. Give each step a "name" and a "state" of "next" until Start.
{"kind": "sheet", "quest": ${launch.quest}, "launch": ${JSON.stringify(launch.id)}, "title": "What needs doing", "plan": [{"id": "first", "name": "Check the problem", "state": "next"}, {"id": "second", "name": "Verify the result", "state": "next"}], "blocks": []}

Use the guide for blocks. The person reads code as lines with values, not as paragraphs. Once it exists, open it once with: ${ORCA} file open ${sheet}
6. A question goes on the sheet as a decision block, never in the chat, because the person works from the sheet. Then end your turn. The answer arrives here as a message. Don't end a turn with nothing on the sheet to press while the quest is open. Go on, or ask.
7. Nothing leaves this computer without the person's click. That covers pushes, pull requests, comments, messages, releases, deploys and any write to an online service. Reading and fetching are fine. When you need one, commit the work first, put the exact command on the sheet as an action block, and end your turn. ${guarded ? "A guard stops such commands until then. If it stops you, don't look for another way." : "No guard checks this chat, so the rule is yours to keep: never push, post, publish or deploy without the person's yes."}
8. When done_when holds and nothing waits on the sheet, save what the work produced with Clyde's remember, then close the quest with complete_quest, id ${launch.quest}, the evidence and that note's id as entry_id.

If you can't finish, give the quest back with abandon_quest, id ${launch.quest}, and the reason.`;
}
