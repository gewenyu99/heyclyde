# The sheet

A sheet shows one quest's work to the person, in a `.clyde` file. It's JSON, and only the agent on the quest writes it. The page shows the file again whenever it changes. Clicks and notes never go into the file. They arrive in the chat as messages.

```json
{
  "kind": "sheet",
  "quest": 75,
  "launch": "3f9a1c22b0de",
  "title": "Two chats can take the same quest.",
  "impact": "Two agents do the same work, and the second result overwrites the first.",
  "status": "The fix is written and its 6 tests pass. It isn't pushed.",
  "needs": "Pick who owns a claim.",
  "blocks": []
}
```

The person reads the first four lines and may stop there. They stand together at the top, so write each as one short, plain sentence with no names from the code.

- `title` says what's wrong, or what you found.
- `impact` says how bad it is and for whom. A number helps: "It has happened twice this week."
- `status` says what's done and what's left.
- `needs` says what the person has to do. Say "Nothing needs you right now." when that's true.
- Write facts and labels. "4 agents", "Values at each line", "3 causes". Leave out slogans, questions as headings, and anything that explains the sheet.
- Use words the person knows without reading the code, in every name and note. "The insert that works", not "control". "Migration file", not "Risk 4/5".
- `quest` and `launch` come from your prompt. Without the right `launch`, nobody can answer the sheet.
- Show code with real values from a run. Leave out anything the person doesn't need for the next click.
- Keep it to one screen of a laptop: one code block, one decision. The person often has the chat open beside it.
- Keep a decision's words the same while it waits. New words make it a new question, and the old answer no longer counts.

## The plan

The steps you'll take, in order. Write it before you change anything, then wait. The person comments on steps, skips the ones you marked `optional`, and presses **Start**. Their comments arrive in one message.

```json
{
  "plan": [
    { "id": "loop", "skill": "debug", "why": "Something is broken", "name": "Reproduce the bug", "how": "Start two chats on a local board. Claim quest 7 from both.", "ends": "One command fails every time", "state": "done", "note": "Fails 10 of 10" },
    { "id": "probe", "skill": "debug", "name": "Test each cause", "how": "One agent per cause, at the same time.", "ends": "One cause explains every result", "agents": 4, "agents_done": 2, "state": "now", "note": "2 of 4 agents done", "changed": "Added a 4th agent" },
    { "id": "queues", "skill": "code-it-good", "why": "The fix changes how claims are stored", "name": "Check other job queues", "how": "Read how two public queues store a claim.", "ends": "Two sources read", "optional": true },
    { "id": "ship", "name": "Open the pull request", "how": "One push, one pull request.", "ends": "You click", "agents": 0 }
  ]
}
```

- `name` is what the step does, in two to four words. `how` says how you'll do it, and `ends` what has to be true before the next step.
- `skill` groups steps under the skill they come from. `why` on the first of them says why you use it.
- `state` is `next`, `now`, `done` or `skipped`. The page is one list of steps. The `now` step is open and holds the blocks. A `done` step is one line with its `note`, and opens on a click. Have one step `now` whenever you work or wait for the person, since without one the blocks stand under the list.
- Leave every step `next` until the person presses Start. What you read to write the plan isn't a step, so don't mark one `done` for it. If you stop later with steps left and nothing asked, the page offers Start again.
- `agents` is how many run the step at once, 1 when left out. `0` is a step the person does. `agents_done` counts the finished ones.
- `note` is the progress in a few words while the step runs. Once it's done, it's the result in one sentence, with a number: "Two chats took quest 7 in 10 of 10 runs." It's all the person sees of a closed step.
- When a comment changes a step, change the step and say what changed in `changed`. The comment stays on the step while its `id` stays the same.
- After Start, a comment on a step says when to read it: now, or after the running step.

### A step's work and log

A finished step opens on a click. It shows what you leave in it, so leave enough to check the result without asking you.

```json
{
  "plan": [
    {
      "id": "probe", "skill": "debug", "name": "Test each cause", "how": "One agent per cause, at the same time.", "ends": "One cause explains every result", "agents": 2, "state": "done",
      "note": "It's the name check. Both chats have the same name.",
      "blocks": [{ "type": "text", "text": "The claim compares names, and two chats can share one." }],
      "log": [
        { "at": "09:15", "by": "Two claims race", "says": "Claimed 5 s apart. It still fails, so it isn't a race.", "cmd": "npm run claim-twice -- --gap 5", "file": "probe-race.txt", "stamp": "RULED OUT" },
        { "at": "09:18", "by": "Name check", "says": "Gave chat B another name. Chat B is refused.", "cmd": "npm run claim-twice -- --name-b claude-home", "file": "probe-name.txt", "stamp": "CONFIRMED", "ok": true }
      ]
    }
  ]
}
```

- `blocks` is the work the step held while it ran. When the step is done, move the sheet's `blocks` into it. Questions and actions show what the person answered.
- `log` has one entry for each thing you ran, read or tried, failures too. Add it when it happens. The running step has its log behind a "Log" button.
- `says` is what you did and what came out. `at` is the time, and `by` the agent that did it.
- `cmd` is the command, and `file` the name of a file in `.clyde/logs` with its whole output: `npm test > .clyde/logs/fix-1.txt 2>&1`. Don't write the output again on the sheet. The page shows the last 60,000 bytes of a file.
- Keep keys and passwords out of a log.

## Blocks

### `code`

A table: the lines of code, and a column for each of up to three `traces` with the value it had there. `values` has one entry for each trace, and `""` means it has no value on that line.

```json
{
  "type": "code",
  "name": "claimQuest",
  "file": "quests.ts",
  "traces": [{ "name": "Chat A", "note": "claude-work" }, { "name": "Chat B", "note": "claude-work" }],
  "lines": [
    { "code": "const mine =" },
    { "code": "  q.state === \"claimed\"", "values": ["false", "true"] },
    { "code": "  && q.claimed_by === who.name", "values": ["", "true"], "circle": "Chat B", "say": "Same name, so Clyde thinks B is A." },
    { "code": "if (q.state === \"claimed\" && !mine) throw", "gap": true },
    { "code": "update quest set state = \"claimed\"" }
  ],
  "end": { "title": "Schema experiment", "text": "one quest" }
}
```

A value is shown whole, and a long one wraps. Keep values to a few words so a line stays a line.

- `wrong` names the trace whose value is wrong on that line. Its value gets a red circle, the line turns red, and `say` stands under it. Mark the first wrong value only.
- `n` is the line's number in the file. Give it to every line or none.
- `circle` names the trace whose value gets a blue circle, and `say` is the note beside it. `say` also works alone.
- `stops` ends a trace on that line with a stamp: `["", "REFUSED"]`. One entry for each trace.
- `new` marks a line the change adds, and `old` one it removes. `gap` puts space above a line.
- `end` is a note under the last line: where the traces that didn't stop arrive.
- `"passed": true` folds the block to one line that says it passed. Use it for a check that found nothing wrong, so only the bug gets a full panel.
- `states` replaces `lines` to show before and after: `[{ "name": "Now", "lines": [...] }, { "name": "With the fix", "lines": [...] }]`. The person switches between them.

The person can click any line and comment on it. Their comment stands under the line.

### `agents`

What each agent is doing or found, one entry for each. Put it right after the code block the agents work on, and it stands beside it.

```json
{
  "type": "agents",
  "items": [
    { "name": "Name check", "state": "done", "says": "With a different name, chat B is refused.", "stamp": "CONFIRMED", "ok": true, "line": 2 },
    { "name": "Stale read", "state": "now", "says": "Reads the row straight from the database.", "stamp": "6/10", "line": 1 }
  ]
}
```

`line` is the `n` of the line of code it's about, shown as "Line 40". `ok` makes the stamp green. A `stamp` that counts, like `"6/10"`, is shown as "6 of 10".

### `findings`

What a review found, once the same finding from two reviewers is merged. A finding the person has to decide is a `decision` instead. When `at` is a line of the code block on the sheet, the finding and the line get the same number.

```json
{ "type": "findings", "items": [{ "says": "The new column has no index. The board has 90 rows.", "at": "schema.sql:12", "by": ["Data"], "stamp": "NO ACTION" }] }
```

### `strips`

Sizes drawn to scale.

```json
{ "type": "strips", "unit": "lines", "items": [{ "name": "Engine", "size": 9054, "cut": true }, { "name": "Quest board", "size": 2307 }] }
```

`cut` crosses a strip out. The person can cross strips out or keep them, and send you their marks.

### `progress`

What's done, what's running and what's still to come. A list inside `steps` runs side by side.

```json
{
  "type": "progress",
  "steps": [
    { "name": "Plan", "state": "done", "note": "you said yes" },
    [
      { "name": "API", "state": "done", "stamp": "6 PASS", "points": [{ "name": "usage.ts", "code": "export const byDay = ..." }] },
      { "name": "Page", "state": "now", "points": [{ "name": "chart.tsx", "code": "<Bar height={scale(d.count)} />" }] }
    ],
    { "name": "Tests", "state": "next" }
  ]
}
```

`state` is `done`, `now` or `next`, and the page says it in words. A `stamp` that counts, like `"7/10"`, is drawn as "7 of 10" with a bar. A step takes up to 12 points, and a click on one shows its code.

### `decision`

A question the person answers with one click. Write what each answer does, in a few words.

```json
{ "type": "decision", "question": "Who owns a claim?", "options": [{ "label": "One chat per quest", "text": "Use the fix" }, { "label": "Leave it", "text": "Sharing is fine" }] }
```

The person can also write an answer of their own. A question about one line stands beside it: give the code block that shows the line a `file` and line numbers, and the decision `"at": "claims.ts:41"`. `by` names who found it.

### `action`

One thing that would leave this computer. The person's click approves these exact words, once, for the work as it is at that moment. So commit first, and don't change any file before you run it.

```json
{ "type": "action", "command": "git push -u origin HEAD", "why": "Puts the branch on GitHub. Nothing is opened yet." }
{ "type": "action", "tool": "mcp__linear__create_issue", "input": { "title": "..." }, "why": "..." }
```

Run an approved command from the workspace's own folder, on its own, exactly as written.

### `text`

One or two sentences, when nothing else fits: `{ "type": "text", "text": "..." }`.

A block the page doesn't know, or can't read, shows as plain text.
