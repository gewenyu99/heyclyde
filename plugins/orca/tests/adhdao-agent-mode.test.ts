// Focused wiring tests for ADHDao agent-mode guidance in questPrompt and bot templates.
// Server quest-record behavior is tested directly in harness/test/memory/quest-record.test.ts and quests.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { QUEST_RECORD_CHECK_COUNT, questPrompt, questRecordGuidance } from "../core/prompt.ts";
import { renderEngineerSoul } from "../core/bots.ts";
import { readFile as readSheet, startOf } from "../core/sheet.ts";
import { judgeCommand } from "../guard/rules.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENGINEER_TEMPLATE = readFileSync(join(ROOT, "bot/ENGINEER-SOUL.md"), "utf8");
const CLYDE_TEMPLATE = readFileSync(join(ROOT, "bot/SOUL.md"), "utf8");

/** Phrases that must NEVER appear in agent-only guidance. */
const FORBIDDEN_MODE_RE = /\binteractive\b|other mode|short runs?|manual mode|references\/(?:agent|interactive)\.md/i;

test("questPrompt wires agent-only Clyde quest-record guidance while preserving sheet and guard invariants", () => {
  const desk = "/tmp/clyde-desk";
  const app = `${desk}/app`;
  const prompt = questPrompt({ id: "launch-143", quest: 143, title: "ADHDao agent-mode adoption" }, app);

  assert.equal(QUEST_RECORD_CHECK_COUNT, 276);
  assert.doesNotMatch(prompt, FORBIDDEN_MODE_RE);
  assert.doesNotMatch(questRecordGuidance(143), FORBIDDEN_MODE_RE);

  // A quest run without ADHDao must not start a record, since its completion would then need every check.
  assert.match(prompt, /Only when you run this quest in ADHDao agent mode/);
  assert.match(prompt, /Without ADHDao, skip this step and start no record/);

  // Server contract wiring.
  assert.match(prompt, /list_quests\(\{record: 143\}\)/);
  assert.match(prompt, /heldHere/);
  assert.match(prompt, /after: 0/);
  assert.match(prompt, /update_quest\(\{id: 143/);
  assert.match(prompt, /\bbase\b.*version/i);
  assert.match(prompt, /\brev\b.*\bsource\b.*\bnote\b/i);
  assert.match(prompt, /first write requires activity, stage, next, and risk/i);
  assert.match(prompt, /only changed fields/i);
  assert.match(prompt, /owner and goal come from your claim and quest/i);
  assert.match(prompt, /from: '<old rev>', repo and changed.*clears evidence and the checks those files touch/i);
  assert.match(prompt, /claim_quest\(\{id: 143, activity: 'implement'\}\)/);
  assert.match(prompt, /send handoff with the next activity and give the quest back with abandon_quest/);
  assert.match(prompt, /implement needs the full commit ID as rev/);
  assert.match(prompt, /need repo, paths .*and verify/);
  assert.match(prompt, /Whoever wrote the revision never verifies it/);
  assert.match(prompt, /activity: 'verify' with solo and the reason/);
  assert.match(prompt, /One revision gets one verify and one review.*targeted recheck.*stop and complete the quest/);
  assert.doesNotMatch(prompt, /rev: 'r1'/);
  assert.match(prompt, /Never invent check results or skips/i);
  assert.match(prompt, /all 276 checks resolved/);

  // No duplicate local ledgers; governance preserved.
  assert.match(prompt, /Never create or rewrite local NOW\.md, IDEAS\.md, DECISIONS\.md, EVIDENCE\.md, or coverage files/i);
  assert.match(prompt, /duplicate local ledger/i);
  assert.match(prompt, /observer/i);
  assert.match(prompt, /fresh prover and breaker/i);
  assert.match(prompt, /privacy/i);
  assert.match(prompt, /authority boundaries/i);

  // Existing guard and sheet invariants remain intact.
  const catLine = prompt.split("\n").find((l) => l.startsWith("cat "));
  assert.equal(catLine, `cat '${app}/SHEET.md'`);
  assert.equal(judgeCommand(catLine!, { cwd: "/tmp/ws", workspace: "/tmp/ws", desk, read: () => null }), null);
  const sheetLine = prompt.split("\n").find((l) => l.startsWith('{"kind"'));
  const parsed = readSheet(sheetLine ?? "");
  assert.equal(parsed.kind, "sheet");
  assert.deepEqual([parsed.quest, parsed.launch, parsed.blocks], [143, "launch-143", []]);
  assert.equal(startOf(parsed.plan, {}, "WAITING FOR YOU", 0), "start");
  assert.match(prompt, /presses Start/);
  assert.match(prompt, /one agent for each/);
});

test("bot templates wire strictly agent-only Clyde quest-record guidance and keep template invariants", () => {
  const renderedEngineer = renderEngineerSoul({ name: "API Engineer", repo: "acme/api", role: "the API service" });

  for (const [label, text] of [
    ["bot/ENGINEER-SOUL.md", ENGINEER_TEMPLATE],
    ["rendered ENGINEER-SOUL.md", renderedEngineer],
    ["bot/SOUL.md", CLYDE_TEMPLATE],
  ] as const) {
    assert.doesNotMatch(text, FORBIDDEN_MODE_RE, `${label} must stay strictly agent-only`);
    assert.match(text, /Only in ADHDao agent mode/, `${label} must scope bookkeeping to ADHDao agent mode`);
    assert.match(text, /list_quests\(\{record: <questId>\}\)/, `${label} must specify list_quests({record})`);
    assert.match(text, /heldHere/, `${label} must reference heldHere cold-resume check`);
    assert.match(text, /after: 0/, `${label} must specify after: 0 history read`);
    assert.match(text, /update_quest\(\{id, note, record:/, `${label} must specify update_quest record write`);
    assert.match(text, /`activity`, `stage`, `next`,(?: and)? `risk`/, `${label} must specify first-write activity/stage/next/risk`);
    assert.match(text, /from: '<oldRev>'` and `changed`, which clears `evidence` and the `checks` those files touch/, `${label} must specify rev reset`);
    assert.match(text, /sends `handoff` with the next, and gives the quest back/, `${label} must specify handoff`);
    assert.match(text, /`implement` needs the full commit ID.*need `repo`, `paths` and `verify`/, `${label} must specify commit pins`);
    assert.match(text, /never verifies it.*`solo` with the reason marks it as not independently verified/, `${label} must specify independence`);
    assert.match(text, /one `verify` and one `review`.*targeted recheck of what is open, then stop/, `${label} must specify the end of review`);
    assert.match(text, /all 276 checks resolved/, `${label} must specify 276-check completion rule`);
    assert.match(text, /NOW\.md.*IDEAS\.md.*DECISIONS\.md.*EVIDENCE\.md.*coverage/i, `${label} must ban local ledger rewrites`);
    assert.match(text, /observer/i, `${label} must preserve observer`);
    assert.match(text, /fresh prover and breaker/i, `${label} must preserve independent reviews`);
    assert.match(text, /privacy/i, `${label} must preserve privacy`);
    assert.match(text, /authority limits/i, `${label} must preserve authority limits`);
  }

  assert.doesNotMatch(renderedEngineer, /\{\{[A-Z_]+\}\}|\/Users\/|\/home\/|~\//);
  assert.match(ENGINEER_TEMPLATE, /owned scoped Clyde quest first/i);
  assert.match(CLYDE_TEMPLATE, /I don't claim, close or withdraw quests myself\./);
  assert.equal(CLYDE_TEMPLATE.split("\n").filter((l) => l.includes("./desk brief")).length, 2);
});
