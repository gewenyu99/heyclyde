# The sheet

A sheet shows one quest's work to the person, in a `.clyde` file. It's JSON, and only the agent on the quest writes it. The page shows the file again whenever it changes. Clicks and notes never go into the file. They arrive in the chat as messages.

```json
{
  "kind": "sheet",
  "quest": 75,
  "launch": "3f9a1c22b0de",
  "title": "Two chats can take the same quest.",
  "blocks": []
}
```

- `title` states the finding in one short sentence.
- `quest` and `launch` come from your prompt. Without the right `launch`, nobody can answer the sheet.
- Show code with real values from a run. Leave out anything the person doesn't need for the next click.
- Keep it to one screen when you can: one code block, one decision.
- Keep a decision's words the same while it waits. New words make it a new question, and the old answer no longer counts.

## Blocks

### `code`

Lines of code with what each case got there. Up to three `traces` run down the lines as pen strokes. `values` has one entry for each trace, and `""` means it has no value on that line.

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

- `circle` names the trace whose value gets a pen circle, and `say` is the pen note beside it. `say` also works alone.
- `stops` ends a trace on that line with a stamp: `["", "REFUSED"]`. One entry for each trace.
- `new` marks a line the change adds. `gap` puts space above a line.
- `end` is a note where the traces that didn't stop arrive.
- `states` replaces `lines` to show before and after: `[{ "name": "Now", "lines": [...] }, { "name": "With the fix", "lines": [...] }]`. The person switches between them.

The person can click any line and write on it.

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

`state` is `done`, `now` or `next`. A click on a point shows its code.

### `decision`

A question the person answers with one click. Write what each answer does, in a few words.

```json
{ "type": "decision", "question": "Who owns a claim?", "options": [{ "label": "One chat per quest", "text": "Use the fix" }, { "label": "Leave it", "text": "Sharing is fine" }] }
```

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
