# memory management API

The console's API. It shows everything memory holds and changes entries, links and the message board, over JSON at `/api/v1`.

It is Wen's own console behind its own admin token, so private entries show in full here. The MCP tools still redact them.

```bash
curl -H "Authorization: Bearer $(cat ~/.config/memory/admin-token)" https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory/api/v1/overview
```

## Auth

Every `/api/v1` path needs `Authorization: Bearer <admin token>`. The function stores only its SHA-256, as `admin_token_sha256` in `memory.setting`, and answers 503 while none is set. A missing or wrong token gets 401 `{"error": "unauthorized"}`, and ten wrong tokens from one address start a lockout.

A device token never opens it. Every agent holds its computer's device token, for MCP, the hooks and its inbox, and an agent with Bash could otherwise read private entries in full and write as Wen. Each token works on its own paths only.

The research token, held by the weekly research-memory task and stored as `research_token_sha256`, opens only these `/api/v1` routes (R35). Any other gets 403 `{"error": "The research token opens only the research routes (API.md, Research)."}`, and every path outside `/api/v1` a 401.

| Route | What research may do there |
|---|---|
| `GET /param-sets`, `GET /param-sets/{id}` | Read every set |
| `POST /param-sets` | Make a set with a `parent` and a `note` (its hypothesis) of 20 characters or more. `created_by` is `research` whatever `by` says. At most 3 a UTC week (Monday 00:00 UTC on), else 429. A research set starts with an allocation row `off`, weight 0 |
| `GET /allocation`, `PUT /allocation` | Move only sets it made, only to `off` or `shadow`, else 403. The audit row's `by` and actor are `research` |
| `GET /eval/questions?split=train` | Train only. `test` and `all` are 403, with or without `freeze` |
| `POST /eval/rank`, `POST /eval/replay`, `GET /eval/recalls` | Rank and replay, writing no retrieval |
| `GET /variants/compare`, `GET /variants/guard` | Read the comparison and the guardrails' rollup. `POST /variants/guard` is 403 |

| Path | Takes |
|---|---|
| `/api/v1`, `/api/v1/*`, `/` | The admin token, or the research token on the research routes only |
| `/mcp`, `/hooks/*`, `/messages/*`, `/entries`, `/entries/*`, `/blobs/*`, `/recall` | A device token, or clyde's runtime token |
| `/bots/token`, `/bots/tokens` | The owner's sign-in, or a computer's own device token. Never a bot token, an app or the runtime token |
| `/export` | The backup token (the owner's rows only), or the admin token (every row) |
| `/embeddings/sync` | pg_cron's secret from Vault |
| `/healthz` | Nothing |
| Anything else | Nothing works. 401 |

The console, in [console/](console/), is static files with no data in them. It asks for the admin token and sends it to `/api/v1`. Supabase serves HTML only on a custom domain, so it isn't hosted yet.

- **The console can be off.** With no admin token set, every `/api/v1` path answers 503 with the reason. MCP and the hooks keep serving.
- **Wrong tokens lock an address out.** The first 10 wrong tokens from one address cost nothing. Each one after that locks the address out of that credential's paths for twice as long as the last, up to 15 minutes. A locked address gets 429 with `Retry-After`, and its token isn't checked. A request with no token isn't a guess and never counts. Misses are forgotten after an hour without one. The admin and agent tokens count apart, so a stale agent token never locks Wen out of the console.

## Conventions

- **JSON in and out.** Times are ISO 8601 with their offset. Dates are `YYYY-MM-DD`.
- **Lists** come back as `{"items": [...], "total": N, "limit": L, "offset": O}`. `limit` defaults to 50. A limit over 200 is cut to 200, and the response says so in `limit`. `offset` runs 0 to 1,000,000,000.
- **Errors** come back as `{"error": "<short sentence>"}`.
- **Bodies stop at 1 MiB.** A bigger one gets 413 before it is parsed, chunked or not. Caddy stops anything over 2 MB first.
- **Text fields have a length.** `title` takes 500 characters, `body` and `evidence` 50,000, `note`, `query` and `task` 4,000. Every other string takes 200. A longer one gets 422.
- **Text must fit in Postgres.** A NUL character or a lone UTF-16 surrogate gets 400 in a query string or path, 422 in a body.

| Status | When |
|---|---|
| 400 | A query string or path that doesn't parse. A bad `limit`, an unknown `sort`, an unknown `tz`, a body that isn't a JSON object |
| 401 | No token, or the wrong one for the path |
| 404 | No such entry, session, event or retrieval. Also an unknown endpoint |
| 405 | A known path with the wrong method |
| 409 | A conflict. The id is taken, the link exists, the entry is still in use, the supersession would loop |
| 413 | A body over 1 MiB |
| 422 | A body that parses but fails a rule. A missing field, an unknown field, a project that doesn't exist, a field too long |
| 429 | Too many wrong tokens from this address. `Retry-After` says when to try again |
| 500 | A bug. The server log has the traceback |
| 503 | The console is off. The error says why |

- **Every write is audited.** It adds an `admin_audit` row in the same transaction as the change. `target` is `entry:<id>`, `message:<id>`, `retrieval:<id>` or `embeddings`.

## Artifacts and blobs (MCP and the agent routes)

An agent's memory is short, and its details are **artifacts**: documents, logs, transcripts, images, skills, code. Every artifact is a blob, and recall lists a memory's artifacts as `name (kind, size)` with no content.

- **remember** takes `artifacts: [{name, kind, text | base64 | sha256}]`. `blobs` is the same field under its old name. `kind` is one of image, video, audio, document, skill, artifact, data, other; memory derives it from the media type and name when it is left out, and refuses any other value ("Use one of image, video, audio, document, skill, artifact, data, other").
- **500 characters.** An agent's remember body over 500 characters (R42, amended 2026-12-19) is stored cut to at most 500 at the last sentence end, or else word boundary, ending in "…", and its full text (redacted) becomes the entry's artifact `<id>-detail.md` (kind document); the reply says `Body trimmed to N characters; the full text is in <id>-detail.md.`. `long: true` keeps the body whole. An owner whose plan has no artifacts is refused as before, with a message to move the detail into an artifact. A post_quest `brief` over 500 characters (up to 4,000) is cut the same way, and the full brief becomes the quest's `brief.md` artifact (role brief), which claim_quest lists and get_blob reads. 4000 characters stays the hard cap. The parameter sets hybrid.v4 and spreading.v4 (children of v3) set the knob `itemChars` to 500, which cuts each packet item's body to that many characters plus "… more in get_entry".
- **Near-duplicates.** After an agent's note commits (R16, amended 2026-12-19), remember compares it with the owner's notes in the same project from the past 7 days that no note replaces. At cosine similarity 0.90 or more the reply adds `Similar note: <id> ("<title>", similarity 0.93, from the past 7 days). The note was still saved. If it replaces <id>, remember it with supersedes: ["<id>"].` A write that already sets `supersedes` skips the check, which costs one embedding request and never refuses or delays the write past 4 seconds.
- **upload_blob** takes `sha256`, `size` (1 to 14999999 bytes) and `media_type`, and answers with a signed URL. The agent PUTs the file there within two hours and cites the sha256 in remember or post_message. The URL holds the file's size against the plan's total until it's cited or two hours pass. A device may have 10 uploads waiting, and one note or message carries up to 50000000 bytes of files.
- **What happens to an upload.** Each URL has its own key, `incoming/<owner>/<upload_id>`. When the file is cited, memory checks its size from Storage's object info, moves it to `verified/<owner>/<upload_id>`, where no URL reaches, and only then reads it: the hash, secrets in text, and on a plan without binary files strict UTF-8 with no NUL. So a second PUT to the URL changes nothing memory keeps. A file that fails is deleted. The `memory.blob` row commits as `state = 'pending'` with its `staging_key`, and the file moves to its sha256 after the commit, which makes it `stored`. Until then `get_blob`, `GET /blobs/{sha256}` and the exports read the checked copy. The 5-minute sweep finishes a move that failed. When neither copy is left, the row becomes `missing`: it holds no room, reads answer as for a file that wasn't in the backup, and sending the file again fills it in.
- **Plans.** `blob_bytes_total`, `egress_bytes_month`, `max_file_bytes` and `allow_binary_blobs` of the plan, or the account's own row in `account_limit_override`, apply to remember, post_message, post_quest, upload_blob, get_blob and `GET /blobs/{sha256}` (BILLING.md). Files a plan wouldn't take today stay readable, counted and in the export. They are never deleted for that.
- **Where bytes live.** Text up to 262144 bytes stays in Postgres. Binary and bigger text go to the private Storage bucket `memory-blobs`, under their sha256. With Storage off (no `SUPABASE_SERVICE_ROLE_KEY`), everything stays in Postgres under the old 4 MiB limit, and upload_blob says so.
- **blob_quota_bytes.** A row in `memory.setting` caps the files of an account whose plan has no total of its own, like the owner's. An override with `unlimited_storage` or its own `blob_bytes_total` wins over it. Without the row, or with a value that isn't a whole number of 0 or more, there is no cap, and `0` freezes new blobs. Citing a blob memory already has costs no quota. Archive batches don't count.
- **get_blob** pages a text blob. For an image, video, audio file or any other non-text blob in Storage it answers with a link that downloads it for 60 seconds. `GET /blobs/{sha256}` redirects (302) to the same kind of link. Both take the size off the month's downloads first, in one conditional update, and past the plan's total `get_blob` refuses and `GET /blobs/{sha256}` answers 429 with `cap: "egress_bytes_month"`. `list: true` in place of `sha256` shows the storage and downloads used, the 20 largest files the agent can read, what holds each, and how to free space. A blob only private entries reach gets neither: get_blob says `No blob <sha256>.` and `GET /blobs/{sha256}` answers 404, as for one that doesn't exist. The media type `application/x-clyde-cold-archive` is memory's own: remember, upload_blob and the artifacts route refuse it.
- **/export and /import.** The backup token gets the owner's rows only, and the admin token every row of every table. A step is at most 2,000 rows and about 2 MiB, and `x-truncated: 1` says it was cut by size. Ask for the next step with `after=` and the `x-next` header as it came, so rows deleted meanwhile don't move the rest. `x-rows` counts the rows the step went through, and `x-withheld` those of them it left out because they only told of a note being erased. `offset=` still works. `/api/v1/import` takes every table back. A row that names one the backup doesn't have is left out and counted in `skipped`. Into a database with no entries, the backup's plans and settings replace the migrations'. `/export?table=blob` carries Storage blobs of 15000000 bytes or less as base64, up to MEMORY_EXPORT_STORED_TOTAL bytes (2 GiB) per export, in sha256 order. Bigger blobs and missing objects go out with `content: null`, counted in `x-missing-blobs`. A blob page is cut by size too, and `x-truncated: 1` says so. `/api/v1/import` puts Storage blobs back (or into Postgres when Storage is off) and fills a missing `kind`; get_blob on a blob that wasn't in the backup answers "Blob <sha256> wasn't in the backup." What a redact erased or scrubbed goes out with neither, even while its sweep is still at work, and lines that may quote a note say when they were exported. `/api/v1/import` keeps what was erased since the backup out, in a file sent as base64 too, and counts it in `withheld`.
- **POST /blobs/sweep** takes the cron secret and deletes uploads under `incoming/` older than 7200 seconds, and checked copies under `verified/` that no pending row names after 24 hours. An object no row names after 24 hours goes on `pending_storage_delete`, and the drain looks again before it deletes one. `objects.missing` in the answer counts rows whose object isn't there. Nothing is deleted for that.
- **When a file goes.** A file is in use while a row of `entry_blob`, `quest_blob` or `message_blob` names it. A trigger on the three writes `blob_release` in the transaction that drops a name, and `POST /redact/sweep`, every 5 minutes, deletes the `blob` row once none is left and puts its object on `pending_storage_delete`.
- /mcp refuses a body over 12582912 bytes with 413.

## Agent profiles and provenance (R19, R41)

- **register_agent** takes `name` (2 to 40 lowercase letters, digits and dashes), `context` (work, personal or both), `surface` (up to 40 characters) and `description` (up to 500). It makes or updates the profile in `memory.agent` and binds it to the credential and the MCP client name in `memory.agent_binding`, so the next session with the same token and client starts registered. A name belongs to the credential that registered it; another credential's attempt is refused. claude, codex, all, wen and memory are reserved.
- **Registration is gentle.** An unregistered session works. Every tool reply except register_agent's carries one more content block, `memory: you haven't registered yet. Call register_agent ...`, so the tool's own text is never changed. A session registered under one credential is no one under another. Deleting an agent unbinds it, and its sessions hear the block again.
- **Names.** A registered agent's notes have the source `<name>, a <context> agent on <surface>, through remember`, its messages are sent as `<name>`, and it reads messages to its name, plus to claude or codex when its client is one of those.
- **Provenance.** Every write records, in `memory.entry_provenance`, the device (the token's), the agent (its profile, else its client name; `http` over HTTP), the agent's context, the repo and folder the session's hook reported, the MCP session and the run scope. Nothing in the payload sets any of it, and an unknown field is refused. Recall packets, the On trial list, index lines and get_entry show one line, `from codex on mac-mini in repo:posthog (work)`, at most 60 characters, with `(you wrote this)` on the reader's own notes. Nothing is filtered by it.
- **/export and /import** carry `entry_provenance`, `agent` and `agent_binding`. `/overview` counts unread messages for registered agents too.

## Access groups

Notes and quests are open to all of the person's agents by default. One that some agents should not read (evaluator-only material, an independent review, anything the person said to keep from a worker) carries `readers`.

- **readers** on `memory.entry`, `memory.quest` and `memory.message` is null (open), the name of an access group, or `@author` (only the agent that wrote it, on the credential it wrote it from: an entry's provenance agent and device, a quest's `posted_by` and `posted_device`). The name in it is what the agent says of itself, so `@author` tells credentials apart and not two agents on one computer or in one app: whoever registers the name there is the author, and a new chat of an app that registered starts as that agent by itself. A caller that didn't register under it owns no `@author` item and no proposal, and neither does an unregistered one that goes by a name chats share (`claude`, `codex`, or `agent` when its client gave none). An agent reads a group's item only while it is in that group, whoever wrote it, so an agent taken out of a group loses the notes and quests it wrote for it. A `proposed` group lets nobody in. An item whose group was deleted is read by the person, and by a credential granted it by name. The console (admin and research tokens) and `/me` read everything.
- **Grants.** `memory.entry_access_policy` holds each restricted entry's readers, group id and `policy_version`, and `memory.entry_grant` what opens it: `group:<uuid>`, `principal:<credential>` or `@author`. A group is bound by its id, so a new group under a deleted one's name reads nothing of the old one's. Triggers keep both in step with `entry.readers`. They have no foreign key to the entry: a cold archive record never changes, and the policy is read fresh beside it. An id with a policy or an archived record can't be written again, by an agent or the runtime token. While a listed batch of the archive can't be read, `remember` and `POST /entries` refuse every new note, since its id may be in that batch; a resend of a live note still answers as the first send did. A row that comes in under one some other way takes the stored readers and version.
- **Everywhere an agent reads.** recall, recall_more (its count included), search_archive, get_entry, get_blob (through the notes, quests and messages the blob hangs on), blame, weak matches, the On trial list, supersedes and link targets, an entry's project, spreading and co-use neighbours, list_quests, the hook board (without a registered agent's `@author` quests, since a hook only says whose board it asks for), claim_quest and its briefing, update_quest, complete_quest, abandon_quest, dispatch_quest (an assignment whose holder may no longer read it is lost to it, `Assignment lease lost.`, and the quest goes back on the board), a quest's result entry, `post_message about`, check_messages, ack_messages, and the HTTP routes `POST /recall`, `POST /entries`, `GET /entries/{id}` and `GET /blobs/{sha}` (as an unregistered agent named `http`). An item an agent can't read is absent, with the same answer as an id that doesn't exist, whether or not it is also private. remember can't link to, file under or supersede it either.
- **An unregistered caller** reads what is general, the project of the folder its hook reported and its own computer's notes, and is held to readers by its credential. On a connection that registered agents share (one token and app, with or without `X-Clyde-Slot`), a caller that isn't clearly one of them reads what every one of them may read by realm, project and computer, and of the restricted items those the person opened to the credential. It owns no `@author` item, can't write one, and can't claim a quest. The runtime token keeps every realm and is held to readers. A call with no `Mcp-Session-Id` is never served as one of the credential's chats: it renews, finishes and claims no quest. From an app with exactly one registered agent (and the slot that agent has, if any) it is that agent, `@author` items included. From any other credential it is an unregistered caller with the credential's grants alone. A session id Clyde doesn't have for that credential (made up, purged after 90 days, or another credential's) is a 404 with JSON-RPC error -32001, which tells an MCP client to send `initialize` again.
- **Groups** live in `memory.access_group`: `id`, `name` (lowercase slug, unique among groups not deleted), `members` (up to 50 selectors), `decided_by` (`proposed` or `human`), `topic_tags` (up to 8), `reason`, `created_by`, `created_principal`, `revocation_epoch` (goes up with every change) and `deleted_at` (for good). A selector names what the server verified: `principal:<computer name or oauth:client id>`, `device:<device id>`, or `role:<tag>` for a tag the person gave a credential. What an agent says of itself (its name, type or harness) can't be one, and an `agent:`, `type:`, `harness:` or `prefix:` selector from before matches nobody until the person changes the group's members. Groups restrict data, never which tools an agent can use.
- **remember and post_quest** take `readers` (a group, `@author`, `ask` or `open`) and `audience` (a lowercase topic tag). A group that doesn't exist is refused. `ask` needs `audience`: the item is saved as `@author` and the reply says what to ask the person. Saving it also asks the person (`memory.access_note_ask`), so it waits on the Access page and Orca's Approvals tab until they answer. A topic never picks a group by itself: only the person's answer to an `ask` does (`memory.access_audience`), and from then on `ask` with that `audience` saves to the group at once. A note that supersedes one that waits takes the question along. A note that supersedes another keeps its readers, and one that passes other readers is refused, as is one that replaces notes with different readers. Only its author supersedes an `@author` note, even when the person let another credential read it. A file some restricted note or quest holds can be cited only by an item that no more agents read, a credential let in one by one included. Every reply ends with `Visible to: all your agents.`, `Visible to: the agents in access group <group>.` (and whether the writer isn't in it, or the person hasn't confirmed it yet), or `Visible to: only <agent> on this credential.` (`until the person answers` after `ask`; `only the person` for a caller that owns no `@author` item). A completed restricted quest's history note gets the quest's readers.
- **access_group** takes `action`: `list` (the confirmed groups the caller is in and its own proposals, by name only) `request_access`, `request_join`, or `propose {name, members, topic_tags?, reason}` (creates a proposal, or changes one the same agent made from the same credential, and returns the question to put to the person; the same proposal again writes nothing). A proposal whose `topic_tags` name the `audience` of something the same agent saved with `ask` from the same credential is linked to it, and the person's yes to the group opens it. After the person rejects a proposal, the same computer or app can't propose that name again for 7 days. `accept` and `apply` are refused: they are the person's.
- **Asking for access.** `recall`, `search_archive` and `get_entry` end with one fixed line when they found nothing and something locked matches, once the person turned on being asked in the chat (**A yes in the chat**, below). Until then, as on every new account, there is no such line and nothing is looked for. It reads: *Something that matches is locked. You can ask the person for it with access_group {action: "request_access", ref, reason}.* It gives no count, title, group or words. It comes only to a registered agent the person hasn't blocked, only when a search has two or more different words that mean something and the note has them all as whole words (or for the exact id given to `get_entry`), and never for a private, confidential or forgotten note, one outside the agent's realm, projects or computer, or one the person already said no to. It never comes for what was set apart either, and that can't be asked for: an `@author` note, a note of a group whose name or topics say it is for a review (like `reviews`, `evals`, `blind`, `graders`, `scoring`, `benchmark`, `red-team` or `answer-key`), and what a restricted quest left behind, with every note that replaced it. A group kept for a review under a name that doesn't say so isn't recognised. `ref` is random, lasts 30 minutes, and works only on the connection it was given to. Locked notes are looked through at most 20 times a day for one connection, whether anything matches or not (`memory.access_hint_probe`). A search that found something readable above the relevance bar, or that is too short to go by, isn't one of them. The line is no part of the retrieval (`locked.ts`, `memory.access_hint`).
  - `request_access {ref, reason}` asks the person to open those notes, up to 20. It waits 24 hours. Five can wait for one connection and 20 for one person.
  - `request_join {name, members?, reason}` asks the person to add members (`principal:` or `device:`, the caller's own by default) to a group they confirmed. It waits 14 days, and never says who is in the group. After a no, the same members can't be asked for again for 7 days.
- **Handoffs.** An agent that reads a note or quest can hand that one item to one registered agent of the same account: `post_quest` with `for`, `post_message` with `to` and `about`, or `abandon_quest` with `for`. The one it names reads the item, and claims and finishes the quest, whatever its context, projects, computer or groups. Everything else it reads stays as it was, and so do private notes, masks and forgotten notes. A row is written only when the agent couldn't read the item or finish the quest already: an `access_request` with `decision_source` `handoff`, `handed_by` and state `yes`, for that agent name on that connection and no other agent there. So one its labels or groups would have stopped is always listed, open quests included. Reading is all it gives on a note: masking, replacing, forgetting and redacting it stay with agents that read it without the handoff, and a linked, older or newer note the agent couldn't read isn't named to it. The files a handed quest lists open while its poster reads a note that holds them, and the person hasn't locked that note since the quest was posted. Each has a `grant_audit` row (`handoff`, and `handoff_back` when it ends), stands in `access_log` with `handed_by`, and is taken back with `POST requests/{id}/revoke`. That ends it at once: a claim the agent holds on a quest it couldn't take on without the handoff goes back on the board. After that, or after a no to that connection, no agent can hand the item to any agent on that connection again, whatever name it goes by. The same holds after the person took back a yes to `request_access`, or ended one by applying new readers, until they say yes again. Applying new readers to an item ends its handoffs, and every yes for it: a request that keeps nothing open is `taken_back` with `closed_at`. A blocked, removed or unregistered recipient gets nothing, and an unregistered agent can't hand a locked item over. A hook only says whose board it asks for, so it doesn't print messages about locked items: `check_messages` does.
- **What a yes opens.** A yes to `request_access` adds one `entry_grant` for each note, for `principal:<the connection that asked>` and with the request's id in `access_request_id`, and changes nothing else about who reads it. Clyde tells computers and apps apart, not the agents on one, so it lets in **every agent on that computer or app**, and every page says so. It takes effect on the next read. A note that replaces an opened one isn't opened by it and has to be asked for again. Taking it back removes the grant a yes wrote on each of its notes, on the next read too, and leaves one the person gave another way. Two yeses can cover one note: taking either back locks it, and the other is listed with what it still opens, or ends too when that is nothing. The reply has `notes` and `still_open`, how many of them agents there can still read some other way, and the pages say so. A no is remembered for the connection and each note (`memory.access_denial`), whatever name the agent uses. The person can still turn it into a yes from the log.
- **The person's side** is under `/me/access`, which takes only their own sign-in, never a computer's token or an app's. `GET groups` (`?deleted=1` adds the deleted ones), `GET principals` and `GET audit?limit=` list. `GET principals` names every computer and connected app: `principal`, `kind` (`computer` or `app`), `name`, `device_id`, `last_seen`, `revoked`, the `selectors` that name it, `agents` (the names of all the agents registered on it, those that share one connection included, which no selector goes by), and what the person decided: `role_tags`, `quarantined_at`, `reason` and `policy_version` (0 until they decide something). `POST groups/<id>/accept {expected_epoch, members?, topic_tags?, reason?}` confirms a proposal, `POST groups/<id>/members {expected_epoch, members, reason?}` changes who is in one, and `POST groups/<id>/delete {expected_epoch, reason?}` deletes it. `POST apply {readers, principals?, entries?: [{id, expected_policy_version}], quests?: [...], reason?}` sets who reads up to 50 notes, archived ones included, and 50 quests, all or none. A quest that gets restricted takes the history note of its completion along, with its own audit row, while that note is open. One that is restricted already keeps its readers and grants, and the reply names it in `already_restricted: [{id, policy_version}]`. `@author` on a quest another agent completed is a `policy_conflict` that names the `quest`: its history note is that other agent's, so apply a group. The reply's `also_open: [{id, policy_version}]` names what repeats a restricted item and is still open: every other version of a note, archived ones included, and a quest's result entry. Send them as `entries` to close them too. `POST principals {principal, role_tags?, quarantined?, expected_policy_version?, reason?}` gives a credential role tags or shuts it out of every restricted item, its own included; it still reads open ones. A change made since the version named is a 409 that changes nothing: `stale_epoch` (with the current `epoch`), `human_group_protected` (accepting a confirmed group) or `policy_conflict` (with the current `policy_version`). Each change adds a row to `memory.grant_audit`, which nothing updates. Only a `redact` changes what one says: the row keeps its id and time, and loses the erased note's id and what quotes it.
  - `GET groups` also gives `access_requests`, `join_requests`, `access_log` (everything that is open now, the latest 100 whose title went out to a chat and that nobody answered, and the latest 100 refused or taken back, in 30 days) and `in_chat_yes`. A page treats each as empty when it is missing.
  - `POST requests/{id}/approve`, `/reject` and `/revoke` take `{expected_version}`. `POST join-requests/{id}/approve` takes `{expected_version, expected_epoch}` and `/reject` takes `{expected_version}`. Each is a 409 when the request, the note's readers or the group changed since, or when what it would let in isn't connected or is blocked, and a 410 when it is too old. Rejecting a request to join never touches the group, and deleting a group cancels its requests.
  - `GET groups` also gives `note_asks`, what agents saved with `ask` and nobody decided yet (`id`, `version`, `kind`, `title`, `audience`, the linked `group`, `group_epoch` and `group_confirmed`, `agent`, `principal`), and `more_note_asks`. `POST note-asks/{id}/approve` takes `{expected_version, group}` or `{expected_version, readers: "open"}`, and without either it uses the linked group, with `expected_epoch` when that one is still a proposal. `/reject` takes `{expected_version}` and keeps the item locked for good: the same item is never asked about again. Linking something new to a proposal raises its `revocation_epoch`, so a yes given on an older view is a 409.
  - `POST in-chat-yes` takes `{enabled}`.
- **A yes in the chat** is off for every account until the person turns it on, on the Access page or Orca's Approvals tab. The same switch turns on the line about something locked. A chat app that can ask the person can then put a request for **one** note to them, with a Yes and a No, through Clyde's bridge for Orca bots. Only a chosen Yes or No counts. Closing the question, and an app that answers by itself, leave the request waiting. The database takes such an answer only while the switch is on, for a request of the same connection about a single note that is neither private, confidential, set apart, forgotten nor gone, while that connection isn't blocked and the person hasn't said no to that note. What the agent gave as its reason stands last in the question, quoted on its own line. It never changes a group and never forgets or erases. When the note's title goes out for a question, `title_shown_at` on the request and a `grant_audit` row are written first, and `access_log` shows it even if nobody answers. An answer in a chat counts for less than a signed-in one, so each is marked in the log and the computer shows a notice, which names no note. After a Yes, Clyde's own card in the chat says which note opened, for which computer, and where to take it back, whatever the agent says.
- **The Access page** at `https://heyclyde.me/access` (a browser that opens `/me/access` lands there) does all of this but `apply` by id with the owner's sign-in: messages waiting on them, proposed, confirmed and deleted groups, computers and apps, and the latest changes. The page holds no data itself. After a 409 it loads the current version and asks again, and never sends a change a second time by itself.
- **Bot tokens.** A computer's device token is shared by every agent on it. A bot can have one of its own: a `memory.device` row with `bound_agent_name`, the computer's name in `computer`, a `label`, and only the token's SHA-256. It is the same credential as its computer for groups, grants, blocks and `@author`, and it is locked to one agent name: every MCP session, `POST /entries`, `POST /recall` and hook on it is that agent, before `register_agent` too, and registering as another agent is refused. A hook or `/messages/{agent}` that names anything but that agent is a 403, an app's name like `claude` included, and one that names nobody is that agent. It never acts as the desk.
  - `POST /bots/token {bot, action?, computer?, label?, slot?}` makes one (`mint`, the default), replaces one (`rotate`) or ends one (`revoke`). The token is in the answer once. The owner names the `computer`; a computer's token manages only its own bots. `slot` is the bot's `X-Clyde-Slot`. It is kept with the token, and without `bot` it stands for the agent of that slot. A token made without one goes to the first slot that asks for its name, unless the agent registered in another slot. 409 `has_token` when there is one already, `slot_conflict` when the name is another slot's, and `name_taken` when the name belongs to another computer or app. At most 100 can be active. `GET /bots/tokens` lists them without tokens or hashes. An app's sign-in gets 403 on both. 503 `rollback` means Clyde is going back to an older version (DEPLOY.md). None of this touches the computer's own token.
  - Disconnecting a computer ends its bots' tokens. Without an active token an agent's `auto_wake` and `can_send_wake` go off.
- **Setup of an agent.** `register_agent` also takes `auto_wake`, `wake_triggers` (`urgent_quest`, `handoff`, `urgent_message`), `requested_groups` (each becomes a request to join) and `authority_mode` (`read_only`, `standard`, `autonomous`), and asks for what is missing. `setup_confirmed_at` is when one call answered them all. `auto_wake: true` needs the agent's own bot token. `can_send_wake` is never the agent's to set: `clyde` has it on its own bot token, and the owner gives it with `PATCH /me/agents/{name} {can_send_wake}`, which also takes the others. The owner's no is kept in `wake_sender_owner_off`, before the agent has a token or even exists for `clyde`, and only the owner's yes ends it. A change to `can_send_wake`, and any to `clyde`, goes by the agent's name alone. Others take a nickname too, and the name comes first. `/import` turns `auto_wake` and `can_send_wake` off on an agent that has no active bot token there. `authority_mode` is a record: Clyde enforces nothing with it.
- **What waits on the person** is at `GET /me/messages/needs-human`, and `POST /me/messages/<id>/handled` closes one.
- Migration `20261219000000_access_groups.sql` adds the table and the first two columns, and `20261229000000_harden_access_groups_slice1.sql` the rest. The second one sets every group back to `proposed`, once, with a `grant_audit` row (actor `migration`, action `reset`), since an agent could confirm one until then. A rerun keeps what the person accepted since. `/import` does the same with the groups of a backup from before it, whose rows have no `id`. Deploy the function straight after it: until then the function before it can't propose or confirm a group. The table refuses any change to a confirmed group that doesn't come from `/me/access`, so that function can't change its members after a rollback either. Going back to it is safe only while no group is deleted. `/export`, `/me/export` and account deletion carry `access_group`, `entry_access_policy`, `entry_grant`, `principal_policy`, `access_request`, `access_denial`, `access_note_ask`, `access_audience` and `grant_audit`, so what was opened can still be taken back after a restore. `/import` leaves out a grant whose request isn't a yes for that note in the store it writes to, so a backup from before a yes was taken back doesn't open it again, and counts it in `skipped`. The switch for a yes in the chat is in no export: it is off after a restore.

### A lost archive batch

Notes the sweep archives live in `memory.blob` rows of the type `application/x-clyde-cold-archive`, each a file in the private bucket `memory-blobs`. `remember`, `complete_quest` and `POST /entries` first check that a note isn't in the archive, since writing it again under its id could open what was restricted. So while one batch can't be read, **every write of its owner stops**: `POST /entries` answers 503, which the harness retries, and the MCP tools answer `Nothing was saved: Clyde can't read all of its archive now…`. Reads and searches go on without that batch. A Storage outage ends by itself. A file that is gone needs an operator.

The batches are read before the request takes a database connection, and the request never waits for Storage while it holds one: a batch that hasn't been read by then is a refusal, and the reading goes on for the next try. `POST /entries` waits 0.5 seconds for them, and MCP 7. An instance reads each batch once, and takes it only when its bytes match its hash, so a file cut short or changed counts as one that can't be read. Only the archive writes this type: `remember`, `upload_blob` and `POST /api/v1/entries/{id}/artifacts` refuse it, and a file some note or quest holds is never read as a batch.

**Signal.** The function logs `Cold archive batches that can't be read: <sha256>, … Every write of owner <owner_id> waits for them` for every write it refuses.

**Before the deploy that adds this check**, look for batches that are already lost. A row here stops its owner's writes as soon as the function is live:

```sql
select b.owner_id, b.sha256, b.size, b.created_at
from memory.blob b
where b.media_type = 'application/x-clyde-cold-archive'
  and not exists (select 1 from memory.entry_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256)
  and not exists (select 1 from memory.quest_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256)
  and case b.stored
    when 'storage' then not exists (select 1 from storage.objects o where o.bucket_id = 'memory-blobs'
      and o.name in (b.sha256, b.owner_id || '/' || b.sha256))
    else b.content is null end;
```

Then look for files of this type that a note or quest holds. They stop nothing while they are held, since a held file is never read as a batch. This only reads:

```sql
select b.owner_id, b.sha256, b.size, b.stored, b.created_at, h.held_by, h.name
from memory.blob b
join (select owner_id, sha256, name, 'entry ' || entry_id as held_by from memory.entry_blob
  union all select owner_id, sha256, name, 'quest ' || quest_id from memory.quest_blob) h
  on h.owner_id = b.owner_id and h.sha256 = b.sha256
where b.media_type = 'application/x-clyde-cold-archive'
order by b.owner_id, b.sha256;
```

**Open every file it lists before changing anything.** The bytes are in `memory.blob.content` when `stored` is `db`, else in the bucket under the name from step 1 below. What to do depends on what is in it:

- **Every line is an archive record** (JSON with `id`, `archived_at` and `reason`): it is a real batch, and its notes are out of the archive for as long as something holds it. Never retype it. Detach it from what holds it, for each row, and it is a batch again:

```sql
with held as (select '<owner_id>'::uuid as owner_id, '<sha256>' as sha256),
  notes as (delete from memory.entry_blob x using held h where x.owner_id = h.owner_id and x.sha256 = h.sha256 returning 'entry ' || x.entry_id as held_by),
  quests as (delete from memory.quest_blob x using held h where x.owner_id = h.owner_id and x.sha256 = h.sha256 returning 'quest ' || x.quest_id as held_by)
select held_by from notes union all select held_by from quests;
```

- **Anything else** is a file some caller gave this type before it was reserved. Give it a plain type, so it doesn't turn into a batch when the note that holds it goes. Name each file you opened, one pair per line, and no others:

```sql
update memory.blob b set media_type = 'application/octet-stream'
where (b.owner_id, b.sha256) in (values
    ('<owner_id>'::uuid, '<sha256>'))
  and b.media_type = 'application/x-clyde-cold-archive'
  and (exists (select 1 from memory.entry_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256)
    or exists (select 1 from memory.quest_blob x where x.owner_id = b.owner_id and x.sha256 = b.sha256))
returning b.owner_id, b.sha256;
```

**Recovery**, for each `sha256` from the log or the first query:

1. Check that it is lost, not slow: `select name, created_at from storage.objects where bucket_id = 'memory-blobs' and name like '%<sha256>'`. The object is `<sha256>` for the main owner and `<owner_id>/<sha256>` for everyone else. If it is there and Storage answers, writes work again by themselves, unless the log says its bytes don't match its hash: then the file is damaged, and step 2 replaces it.
2. **Restore it.** Every nightly export carries the `blob` table with the bytes of files up to 15 MB, in base64 under `content`, and so does the person's own `/me/export`. Decode them, check that `shasum -a 256` gives exactly `<sha256>`, and upload the file to the bucket under the name from step 1 with the type `application/x-clyde-cold-archive`. The next write reads it. Nothing needs a restart.
3. **Only when no copy exists, retire the row.** The person can do it at https://heyclyde.me/cleanup, which lists every batch that can't be read. By hand: This gives up the notes in that batch for good, and the check on their ids with them: one archived before access groups were hardened that only its record said was restricted could then be written again, open. Tell the person first, keep the row's values in the incident note, then run, with both values filled in:

```sql
delete from memory.blob where owner_id = '<owner_id>' and sha256 = '<sha256>' and media_type = 'application/x-clyde-cold-archive'
returning owner_id, sha256, size, created_at;
```

Running instances list the batches on every write, so the next one goes through.

## Amnestics, forget and redact

Three ways to take notes, or words in them, away from agents. Each is an MCP tool, and each has the person's side at https://heyclyde.me/cleanup, over the `/me` routes below. All three need the `mcp-session-id` of the caller's own session, and a note an agent can't read, a private one and one that doesn't exist all answer `Not found: <id>.` The code is `cleanup.ts` (the tools and `/me`), `masks.ts` (the masking rule) and `redact-sweep.ts` (the background work).

- **amnestics** `{ids, spans, fields?, include_chain?, reason_code?}` masks exact strings. Agents read `[redacted]` there, in live and archived notes, in text files and in files' names, from the next read on. `memory.entry` and `memory.blob` don't change, so `/me/export` and `/export` stay as they were. An agent may give up to 50 notes and 20 strings, each from 4 characters (2 in Chinese, Japanese or Korean), up to 10 strings per note and 35% of any one field, file or file name, and mask 200 notes an hour. All three are counted by who signed in and not by the agent's name, and never against what others masked, so a refusal gives nothing hidden away: a string given twice counts twice, the 35% is of the text that sign-in could read, and a refused call uses up the hour's notes as a mask does. A refusal over the 35% doesn't say where. A Storage file is read after the answer, so one that would lose more than 35% stays as it was. It can't mask an approved note or a `project_slug`. The person can mask a slug, which changes what agents are shown and never what they may read. A `project` filter goes by the slug that is shown. The replacement is fixed.
- **forget** `{action?, ids?, id?, reason_code?}` asks the person to hide notes with every older note they replaced. Nothing is hidden until the person confirms. The same request twice is one request. One sign-in may have 5 forgets and redacts waiting, and all agents together 20. `restore` is refused with one fixed answer: only the person restores.
- **redact** `{action?, mode, ids, spans?, fields?, reason_code?, id?}` asks the person to take words (`mode: "spans"`) or whole notes (`mode: "entry"`) out for good. The agent hears counts and nothing else.
- **Everything agents read** goes through the view `memory.entry_agent_live` and, for files, `memory.entry_agent_blob`. The sha256 of a masked file's original answers like a file that isn't there, and can't be cited. A quest that holds the file shows its name with the same masks. A masked file over 262144 bytes is hidden until its masked copy is in Storage.
- **An id can't change.** When a note's id holds one of the strings, the reply says `id_slug_contains_span: true`. `mode: "entry"` removes the note with its id. A file that isn't text can't be masked or scrubbed, and the reply counts those.

**The page** at https://heyclyde.me/cleanup lists the requests with everything they change, the masks and the forgotten notes, and has the buttons to confirm, reject, retry, revert and restore. It holds no data itself: the browser asks the routes below with the person's own sign-in, and a browser at `/me/cleanup` is sent there. Confirm sends the `chain_hash` of the preview on the page, so a preview that changed is a 409, shown again and never sent again by itself. An archived batch that can't be read is on the page even when no request waits. Asking directly and masking have routes and no button yet.

**Restricted notes.** Who reads a note and what they read of it are two questions. Members of its access group see the masked note, and everyone else gets the same answer as for a note that was never there. An archived note goes by the person's newest policy and not by its record. `forget` keeps the policy for when the note comes back. An erase, or deleting the note, takes its `entry_access_policy` and `entry_grant` rows, and a message about it keeps to the readers the note had last, whatever it was sent under. A restore leaves those rows out for an erased note and takes its id out of its `grant_audit` rows. The reason on an access group, a deleted one too, and the one on a computer or app are searched by a redact like the rest, and a scrub of one changes no `revocation_epoch` or `policy_version`. An access group's name and topic tags, and an agent's name and description, are not searched, and the page says so before the person confirms. Neither are a computer's name and role tags, which the page doesn't mention.

The person's routes take the `/me` sign-in, never a computer's token or an app's:

| Route | What it does |
|---|---|
| `GET /me/amnestics` | The active masks |
| `POST /me/amnestics` `{ids, spans, fields?, include_chain?}` | Masks, private and approved notes too, without the agent limits |
| `POST /me/amnestics/{id}/revert` | Undoes one mask |
| `GET /me/cleanup`, `GET /me/cleanup/{id}` | The requests, and one with its notes, files (`name_matches` where a name has one of the words), counts and `chain_hash`. For a redact, `also_changes` lists the `messages`, `quests`, `quest_files` and, when there are any, `message_files` it would change beside the notes, a file with its `change` (`replaced`, `lines_removed`, `name_only`, `removed` for an erased note's file on a message, or `read_later` for one the sweep has to read first) and `name_changes`. `not_all_searched: true` says there was too much text to go through. `counts` has how many of each, and the lists of messages and quests stop at 100. `chain_hash` covers all of it. `quotes` says which quotes of an erased note stay, and `counts.files_not_searched` how many of the notes' files couldn't be read or are too large to look for quotes of |
| `POST /me/cleanup` `{kind: "forget" \| "redact", mode?, ids, spans?, fields?}` | Asks directly. The answer is the request, still to be confirmed |
| `POST /me/cleanup/{id}/confirm` `{expected_chain_hash}` | Confirms what was shown. 409 `stale_job_state` when a note in it, or what it changes beside the notes, changed since |
| `POST /me/cleanup/{id}/cancel` | Cancels a waiting request. One nobody confirms ends after 24 hours |
| `POST /me/cleanup/{id}/retry` `{quarantine?}` | Starts a redact that needs attention again, or one that waits for Storage before its time. `quarantine` lists unreadable batches to delete for good |
| `GET /me/cleanup/archive` | `failed_batches: [{sha256, fault}]`, the archived batches that can't be read now. `fault` is `missing`, `corrupt`, `malformed`, or `storage` when only Storage isn't answering |
| `POST /me/cleanup/quarantine` `{batches}` | Deletes archived batches that can't be read, with no request needed. Until then each forget and redact answers 409 and names them in `failed_batches`. 400 for a batch that reads fine |
| `GET /me/forgotten`, `POST /me/forgotten/{group}/restore` | What is hidden, and bringing it back |

- **Quotes of an erased note.** With `mode: "entry"`, a text quotes the note when it has a sentence or line of it (16 characters or more, 8 in Chinese, Japanese or Korean), or about 48 characters from anywhere in its text or files. In a message, a quest's text or a quest file, the sentence or line the quote is in becomes `[redacted]` and the rest stays. In the logs of tool calls, recalls and edits the whole text does. What a note that stays says too, such as a licence's lines, is no quote. A quest file goes whole only when it is the note's own file, and stays as it is when a note that stays holds it too. Its name goes with the note's own file name. A value after `password:`, `passwd:`, `secret:`, `api_key:`, `credentials:`, `token:`, `code:` and the like, in `PIN is 4711`, `login: name / value`, `password -> value`, `wifi password value`, `pass value` or `密码value`, goes wherever it stands by itself, after a terminal's colour code and in a URL (`%20value`) too, never out of a longer word or number (`471108` stays in `9471108`), unless it is an ordinary word, a version or a model's name, or a note that stays has it. In quotes it may have spaces. A shorter or reworded quote stays, and so does a password the note names in another way, or a word of it by itself in another sentence: `mode: "spans"` takes words out. In the JSON of a log only free text is scrubbed: the names of properties and fixed values such as `decided_by: "human"` stay, and an object an agent's tool was given or gave back goes whole when a property's name has the words. A text that only names the note's id loses the id.
- **A redact's work.** Confirming takes the words or notes from live rows, masks, file names and Postgres files at once. `POST /redact/sweep` (cron secret, every 5 minutes) then does the logs, Storage files, the cold batches and the deletes. Storage failing holds up only the files and batches. It waits while a backup runs. States: `running` (while Storage is down too, tried every sweep at first and at least once an hour after that, with `last_error` set), `needs_attention` (something that won't mend by itself, such as a batch that can't be read: `failed_batches` names it) and `completed`, which drops everything the request named.
- **Backups.** `redact_tombstone` holds only hashes and loads first in a restore, with `forgotten_entry` and `amnestic_mask`. `/api/v1/import` then leaves out erased notes, notes older than their scrub, their files and links, and masks from before it, and says how many rows it `withheld`. What a redact took out can't be found in a text by its hash, so messages, quests, quest notes, feedback notes, logs and the reasons on access groups, computers and apps written before the owner's last redact come back as `[redacted]`, and older `grant_audit` rows without their `old_state` and `new_state`, unless the backup was clean when it was made. Each of their lines carries `export: {exported_at, active_redact_jobs, tombstones}`, where `tombstones` is one hash of all the owner had. Made after the last redact, with none at work and the same tombstones, a backup comes back as it is. A line without `export`, from an older backup, is held to the date alone. The export's list of tables has `exported_at` and `active_redact_jobs` too. A link or title a redact changed comes back as `[redacted]`.
- **Deleting one note** (`DELETE /me/entries/{id}`, `DELETE /api/v1/entries/{id}`) never brings back what it replaced. When nothing newer replaces those notes, they are hidden like a forget, and `hidden_older` lists them. `DELETE /me/entries/{id}` takes the note's archived copy too, or the note itself when it is only in the archive. If the archive can't be read it deletes nothing, since a copy in there would be read in the note's place: 503 while Storage is down, 409 with `failed_batches` for a broken batch. The console's route leaves an archived copy. The audit of an edit or a delete holds no note text.

## Approvals in the chat and in Orca

The person says yes signed in: on the Approvals tab of Clyde's wall in Orca, or at `https://heyclyde.me/access` and `/cleanup`. A card in Claude or ChatGPT shows what waits and can say **no** to it, and nothing else. The code is `approvals.ts`, `card-receipt.ts`, `access-asks.ts` and `plugins/orca/core/owner.ts`.

**The cards.** `ui://clyde/access.html` comes with `access_group`, and `ui://clyde/cleanup.html` with `amnestics`, `forget` and `redact`. The access card lists requests for locked notes, requests to join a group and new groups. The cleanup card lists requests to forget or erase. Each has a Reject button and says where a yes is given. Two tools only a card calls draw it again (`card_view`) and answer (`card_approval`).

**A receipt** is what a button sends back: `[owner, app, kind, target, version, expiry, nonce]` with an HMAC-SHA256 over it, under the domain tag `clyde-card-approval-v1`. The key is `MEMORY_CARD_APPROVAL_SECRET`, and no other secret stands in for it. Until it is set, nothing is signed and nothing is accepted: there is no key in the code. Each is good for one kind of change to one target, in the version the person was shown (`revocation_epoch`, `policy_version`, `chain_hash`, or a hash of the mask, the notes or the batches), for 24 hours or until its request ends, once.

| A press that | Gets |
|---|---|
| has no receipt, a changed or made-up one, another app's or another owner's | `bad_receipt` (403), the same answer for each |
| comes too late | `expired` (410) |
| sends a field its button doesn't take | `bad_input` (400) |
| rejects a new group without `permanent: true` | `needs_second_press` (400) |
| was made before | `used` (409) |
| is about something that changed since the card was drawn | `stale` (409) |
| comes from an app the person blocked meanwhile | the answer for a connection that can't answer, and no card |

None of these changes anything, and each but the last comes with the card as it is now. The nonce goes into `memory.card_approval_use` in the transaction that makes the change, so two presses at once make one answer, and one that failed leaves its receipt unused. The kinds are `access_request_reject`, `access_join_reject`, `access_group_reject` (a proposal only), `forget_cancel` and `redact_cancel`. No receipt for anything else is made or taken.

**Who gets a receipt.** A receipt goes only into `_meta["clyde/card"]` of a tool result, never into `content`. Receipts are given and taken only when all of these are true:

- the caller signed in over OAuth (`oauth:<client id>`, from a token Supabase Auth verified). A computer's token and the runtime token never get one.
- every callback the app registered is exactly one of Claude's or ChatGPT's own (`hostedCallback`): `https://claude.ai/api/mcp/auth_callback`, the same on `claude.com`, `https://chatgpt.com/connector_platform_oauth_redirect`, or `https://chatgpt.com/connector/oauth/<id>`. This list is separate from the hosts an app may sign in through. Any other app may sign in where it is allowed to, and gets no receipt. An app whose callbacks aren't known gets none either.
- the call belongs to a chat that draws cards, sends that chat's `Mcp-Session-Id`, and gave exactly `Anthropic/ClaudeAI` or `openai-mcp` as its client name at `initialize` (`WEB_CHATS`). Any other name gets the card with no button.
- the person hasn't blocked the app. The change's own transaction looks again, under the lock a block takes, so a press that meets a block either finished before it or changes nothing (`blocked`, 403).

Anyone else gets a card that says where the person can answer, with no button and no more about the request than the reply's text.

The access card tells the chat app who asked for what and why, the names of the groups that wait and their members, and how many notes a request is for. It never says a locked note's title.

**The record.** Each answer on a card is written down with `actor = 'card'`: groups, computers and apps in `memory.grant_audit` (its `reason` names the app), and the rest in `memory.admin_audit` (`after.app`). `memory.card_approval_use` (migration `20261230000000_inchat_approval_cards.sql`) holds nonces and nothing about what was decided. It has forced row-level security, no request can change a row or delete one before its receipt expires, the redact sweep prunes the expired ones, and account deletion takes them all. It isn't in `/export` or `/me/export`. After a restore, the version in an old receipt is what refuses it.

**In Orca**, the wall's **Approvals** tab lists requests for locked notes (with their titles), requests to join a group, new groups, and requests to forget or erase, with a yes and a no for each and a second press for what can't be undone. Below them are the log of opened access, with Take back on each, and the switch for a yes in the chat. It never uses this computer's token, and the server would refuse it. The person signs in there with the link from Clyde's email, pasted, and the plugin's worker calls `/me/access` and `/me/cleanup` as them. So an answer from Orca is on record as the person's own, as one from the website is (`owner` in `grant_audit` with the reason `Answered in Orca`, `admin` in `admin_audit`), and not as `card`.

- The session is only in the worker's memory. It is in no file, in no Orca storage, in no log and in nothing the page gets. It ends when Orca does.
- Its address is fixed to `https://heyclyde.me`.
- Only the plugin's own page reaches it. The bot's `./desk answer` can't, no Clyde tool leads to it, and the worker takes an answer only for something the page was just shown, in that version.
- Approvals are off while the plugin runs from a development folder.
- Every member of a group shows, up to the 50 a group may have. A group with more says how many aren't shown and can't be approved.

## Dashboard

### `GET /overview`

```json
{"health": {"db": true, "arms": ["index", "hybrid"], "embedding_model": "bge-m3", "vector": true,
            "sync": {"running": false, "trigger": "startup", "started_at": "...", "finished_at": "...",
                     "embedded": 5, "error": null},
            "feedback_coverage_7d": {"recalls": 7, "with_feedback": 3, "share": 0.43,
                                     "by_client": {"claude-code": {"recalls": 4, "with_feedback": 2, "share": 0.5}}}},
 "counts": {"entries": 5, "superseded": 1, "private": 1, "links": 7, "sources": 2, "projects": 1,
            "events": 0, "client_sessions": 0, "mcp_sessions": 0, "recalls": 0, "feedback": 0, "messages": 0,
            "unread": {"claude": 0, "codex": 0}, "unread_messages": 0},
 "embeddings": {"embedded": 0, "stale_or_missing": 5},
 "last": {"event": null, "hook": null, "recall": null, "message": null, "feedback": null}}
```

- `arms` are the arms live sessions draw from. `vector` says whether pgvector is installed.
- `feedback_coverage_7d` is the share of the last 7 days' MCP recalls that got at least one `agent` feedback row (Wen's rows and recalls over HTTP don't count). `by_client` is keyed by the client's own name, `unknown` for none, and a `share` is null with no recalls.
- `sync` is the latest embedding sync, running or done, or null before the first. `trigger` is `startup` for the server's own sync at start, or `console`. A finished sync has `embedded` or `error`. The server keeps it in memory, so a restart starts over with the startup sync.
- `entries` counts current entries. `superseded` and `private` count every entry.
- `events` counts every event row, `get_entry` opens included. `client_sessions` counts distinct client session ids among the hook events only, since a `get_entry` row carries the MCP session id.
- `unread` counts each agent's waiting deliveries: messages to it, or to all, that it hasn't acknowledged, dismissed or had dropped, and that haven't expired. A message to all counts once for each agent. `unread_messages` counts each message once, while any agent it's for still has a delivery waiting.
- `embeddings` covers current entries. An entry counts as embedded when its stored hash matches its text now, the same check `sync_embeddings` makes.
- `last.event` is the newest event row, `get_entry` opens included. `last.hook` leaves those out, so it says when a hook last fired.

### `GET /activity?days=14&tz=America/New_York`

`days` runs 1 to 90. Days are oldest first, and every day is present. They are calendar days in `tz`, an IANA time zone that defaults to UTC. The console sends the browser's own zone, so an evening's work lands on today's bar. A zone Postgres doesn't list gets 400. So does a POSIX string like `UTC+14`, which Postgres reads as 14 hours west. Its IANA name is `Etc/GMT-14`.

```json
{"days": [{"day": "2026-10-09", "events": 0, "recalls": 0, "feedback": 0, "messages": 0}],
 "events_by_type": [{"event": "UserPromptSubmit", "count": 12, "last": "..."}],
 "clients": [{"client": "claude-code", "sessions": 3, "recalls": 9, "last": "..."}],
 "agents": [{"agent": "codex", "events": 40, "sessions": 2, "last": "..."}]}
```

`events_by_type`, `clients` and `agents` cover the same window. A client counts when a session started in the window or recalled in it. A session with no client name shows as `unknown`.

`agents` counts hook events by the agent memory-hook named, `claude` or `codex`, so it says whether each one's hooks are firing. `get_entry` opens aren't hooks and stay out. Events from a memory-hook older than this field show as `unknown`.

### `GET /meta`

The choices a form needs.

```json
{"authorities": ["approved", "observed", "draft"], "sensitivities": ["normal", "private"],
 "patterns": ["decisions", "..."], "link_types": ["part_of", "relates", "supersedes", "..."],
 "projects": [{"id": "proj-tea", "title": "Tea brewing"}],
 "sources": [{"id": "src-a", "kind": "claude_chat", "title": "Test chat", "date": "2026-09-01"}],
 "arms": ["index", "hybrid"], "live_arms": ["index", "hybrid"]}
```

`patterns` and `link_types` come from the data. `link_types` always has `part_of`, `relates` and `supersedes`. Sources are newest first.

## Entries

### `GET /entries`

| Param | Does |
|---|---|
| `q` | Substring match on id, title and body, plus English and 中文 full-text search over the title and body. The project's title stays out, so a word from it doesn't match every entry in the project |
| `project`, `pattern` | Exact match. A project's own entry is in its project |
| `authority` | `approved`, `observed` or `draft` |
| `sensitivity` | `normal` or `private` |
| `superseded` | `current` (default), `superseded` or `all` |
| `sort` | `id` (default, A to Z), `title` (the database's collation), `valid_from` (newest first), `updated` (latest API write first, never-edited entries last) |
| `limit`, `offset` | Paging |

Each item:

```json
{"id": "tea-oolong-temp", "title": "Brew oolong at 90C", "pattern": "decisions", "authority": "approved",
 "scope": "domain:tea", "sensitivity": "normal", "lang": "en", "valid_from": "2026-09-01",
 "project": "proj-tea", "project_title": "Tea brewing", "superseded_by": [], "links": 3, "delivered": 2,
 "updated": null}
```

`links` counts links on both sides. `delivered` counts the recalls that put the entry in a packet. `updated` is the time of the latest API write to the entry, or null.

### `GET /entries/{id}`

```json
{"entry": {"id": "...", "pattern": "...", "title": "...", "body": "...", "authority": "...", "scope": "...",
           "sensitivity": "...", "lang": "...", "valid_from": "...", "source_id": "...", "evidence_kind": "...",
           "evidence": "...", "evidence_sha256": "...", "project": "...", "project_title": "..."},
 "source": {"id": "src-a", "kind": "...", "title": "...", "uri": "...", "date": "..."},
 "links_out": [{"type": "part_of", "dst": "proj-tea", "title": "Tea brewing", "authority": "approved"}],
 "links_in": [{"type": "relates", "src": "tea-zh", "title": "喜欢乌龙茶", "authority": "approved"}],
 "superseded_by": [], "supersedes": ["tea-oolong-old"], "current": true,
 "embedding": {"model": "bge-m3", "updated_at": "...", "fresh": true},
 "usage": {"delivered": 2, "candidate": 5, "last_delivered": "...",
           "feedback": [{"verdict": "helpful", "source": "wen", "note": null, "created_at": "...", "retrieval_id": "..."}]}}
```

- `source` is null without a source. `embedding` is null until the entry is embedded, or without pgvector.
- `fresh` is false when the text changed after the last embedding.
- `candidate` counts the recalls that ranked the entry at all. `feedback` is the newest 100 verdicts that name this entry.

### `POST /entries`

```json
{"id": "tea-gaiwan", "title": "Brew in a gaiwan", "body": "...", "pattern": "decisions", "authority": "approved",
 "scope": "domain:tea", "sensitivity": "normal", "lang": "en", "valid_from": "2026-10-10", "source_id": "src-a",
 "evidence_kind": "quote", "evidence": "gaiwan from now on", "project": "proj-tea",
 "links": [{"dst": "tea-oolong-temp", "type": "relates"}]}
```

Returns 201 with the entry in the `GET /entries/{id}` shape.

- **Required.** `id`, `title`, `body`, `pattern`, `authority`, `scope`.
- **Defaults.** `sensitivity` is `normal`, `lang` is `en`, `valid_from` is today in UTC.
- **id** matches `^[a-z0-9][a-z0-9-]{1,100}$`. A taken id gets 409.
- **scope** is `global`, `domain:<name>` or `repo:<path>`, the vault's own rule.
- **evidence_kind** is `quote`, `assistant`, `summary` or `memory`. The server computes `evidence_sha256`.
- **project** must be an entry with pattern `projects`. The entry also gets a `part_of` link to it, the vault's rule that an entry in a project is part of it. A `projects` entry without a project is its own project.
- **links** each need an existing `dst` and a `type` matching `^[a-z_]{2,40}$`. A `supersedes` link follows the rules of `/supersede`.
- **Unknown fields** get 422, so a typo like `source` for `source_id` never drops silently.

### `PATCH /entries/{id}`

Any of `title`, `body`, `pattern`, `authority`, `scope`, `sensitivity`, `lang`, `valid_from`, `source_id`, `evidence_kind`, `evidence`, `project`. Returns 200 with the full entry.

- Unknown fields and an empty body get 422. The id never changes.
- null or `""` clears `valid_from`, `source_id`, `evidence_kind`, `evidence` or `project`. The other fields can't be cleared.
- A new `evidence` gets a new `evidence_sha256`.
- A new `project` moves the `part_of` link with it.
- A new `authority` keeps the draft rule of `/supersede`. An entry that supersedes an approved one can't become a draft, and an entry a draft supersedes can't become approved. Either gets 422.
- A new title on a project refreshes the search text of the entries in it, since theirs carries its title.
- The audit row holds the changed fields only, before and after.

### `DELETE /entries/{id}`

Returns 200 `{"deleted": id}`. The embedding goes with it. It refuses with 409 while the entry is still in use.

- It has a link on either side. Remove the links first, `part_of` included.
- A recall ever delivered it. It stays as a record of what an agent saw. Supersede it instead.
- Another entry names it as its project.
- The retrieval eval grades it.

### `POST /entries/{id}/links`

Body `{"dst": "tea-zh", "type": "relates"}`. Returns 201 `{"src", "dst", "type"}`. 404 when `{id}` is missing. 422 when `dst` is missing, is `{id}` itself, or `type` breaks `^[a-z_]{2,40}$`. 409 when the link exists.

A `supersedes` link means `{id}` supersedes `dst`. It takes the checks of `/supersede` and lands in the audit as `entry.supersede`, the same as there.

### `DELETE /entries/{id}/links/{type}/{dst}`

Returns 200 `{"deleted": {"src", "dst", "type"}}`, or 404.

### `POST /entries/{id}/supersede`

Body `{"by": "tea-oolong-temp"}`. Adds the link `by` supersedes `{id}`. The default entry list and the hybrid arm then hide `{id}`, and the index arm strikes it through. Returns 201 with the full entry of `{id}`.

It keeps `seed/build.py`'s two rules.

- **Supersession never loops.** `entry_current` hides every entry a loop touches, so recall could never serve them. 409 when `{id}` already leads to `by` through supersedes links, the direct reverse link included.
- **A draft never supersedes an approved entry.** 422. Approve the draft first.

422 when `by` is missing, unknown or `{id}` itself. 409 when the link exists.

### `POST /entries/{id}/artifacts`

Body `{"name": "tea-oolong-temp-detail.md", "kind": "document", "media_type": "text/markdown", "text": "..."}`, or `base64` in place of `text`. Attaches one artifact to an entry that exists, so a long entry keeps its full text in an artifact while `PATCH` shortens its body (R42). Returns 201 `{"entry_id", "name", "sha256", "kind", "media_type", "size", "stored"}`; `stored` is `db`, `storage` or `existing` (memory already had those bytes).

- The bytes are stored exactly as sent. Text with a secret or identifier in it gets 422 instead of being redacted, so the artifact is always an exact copy. A `[redacted:<kind>]` placeholder from an earlier redaction doesn't count.
- `kind` is one of image, video, audio, document, skill, artifact, data, other, or derived from the media type and name. `media_type` defaults to text/plain for text and application/octet-stream for base64.
- 768 KiB at most. Text up to 262144 bytes stays in Postgres, the rest goes to Storage, and `blob_quota_bytes` caps it, the same as remember. A full quota gets 422.
- 404 for no such entry, 409 when the entry already has an artifact of that name. Audited as `entry.artifact`.

### `POST /entries/{id}/confidence`

Body `{"confidence": 0.3, "note": "stale: memory moved to Supabase"}`. Sets the entry's confidence (0 to 1) by hand, for a groom that marks a stale fact without deleting it (R17). Returns 200 `{"id", "confidence"}`. The move goes into `confidence_log` with the note as its reason, and into the audit as `entry.confidence`. 422 for a value outside 0 to 1 or no note, 404 for no such entry.

### `GET /graph?project=&include_superseded=false`

```json
{"nodes": [{"id": "tea-zh", "title": "喜欢乌龙茶", "authority": "approved", "pattern": "preferences",
            "project": "proj-tea", "project_title": "Tea brewing", "private": false, "current": true}],
 "links": [{"src": "tea-zh", "dst": "proj-tea", "type": "part_of"}]}
```

Links only join nodes in the response. `include_superseded` takes `true`, `false`, `1` or `0`.

## Sessions and events

### `GET /sessions?client=&arm=`

MCP sessions, newest first. Each item has `id`, `arm`, `client`, `claude_session_id`, `created_at`, `recalls`, `last_recall` and `events`. `events` counts the hook events of the client session the MCP session is tied to.

### `GET /sessions/{id}`

`{"session": {...row}, "timeline": [...]}`. The timeline is oldest first. Every item has `kind`, `at`, `id` and `summary`, plus fields for its kind.

| kind | summary | Also |
|---|---|---|
| `recall` | The query | `arm`, `task`, `delivered`, `latency_ms`, `degraded`. `id` is the retrieval id |
| `get_entry` | The entry id | `event`, `tool_name`, `entry_id` |
| `event` | As in `/events` | `event`, `tool_name`, `entry_id` |
| `feedback` | The verdict, its entry and its note | `verdict`, `source`, `retrieval_id`, `entry_id`, `note` |

### `GET /events?event=&session_id=&since=`

Hook events and `get_entry` opens, newest first. Each item has `id`, `event`, `session_id`, `agent`, `received_at`, `cwd`, `tool_name` and `summary`. `summary` is the first 160 characters of the prompt for `UserPromptSubmit`, the tool name for `PostToolUse`, and empty otherwise.

`agent` is the agent memory-hook named with `?agent=`, `claude` or `codex`. It is null for `get_entry` opens and for events from an older memory-hook. `?agent=codex` lists one agent's events.

`since` is ISO 8601. A time without an offset is UTC.

### `GET /events/{id}`

`{"event": {"id", "event", "session_id", "agent", "received_at", "payload"}}`, with the full payload. An id that isn't a whole number gets 404 `No event <id>.`, like a missing one.

## Retrievals and feedback

### `GET /retrievals?arm=&client=&q=`

Recalls, newest first. `q` is a substring of the query or the task. Each item has `id`, `created_at`, `arm`, `client`, `mcp_session`, `query`, `task`, `delivered_count`, `latency_ms`, `degraded` and `feedback`, the count of verdicts on it.

### `GET /retrievals/{id}`

```json
{"retrieval": {"id": "...", "mcp_session": "...", "arm": "hybrid", "query": "...", "task": null,
               "candidates": [...], "delivered": [...], "rejected": [], "latency_ms": 12, "degraded": null, "created_at": "...",
               "packet": "Index lines that match. ...", "parent_id": null, "depth": "packet"},
 "client": "claude-code",
 "candidates": [{"rank": 1, "id": "tea-oolong-temp", "score": 0.09, "title": "...", "authority": "approved",
                 "superseded_by": [], "current": true, "delivered": true, "exists": true}],
 "feedback": [{"id": 1, "source": "wen", "verdict": "helpful", "entry_id": null, "note": null, "created_at": "..."}]}
```

`packet` is the exact text the agent read under the retrieval id. Recalls made before it was stored have null.

A recall the Paseo plugin made on a metadata-only computer has `query` `""`, `task` null and `context.words` `"unsaved"`, since its words are the person's prompt. Its pages have the same `query` and `task`. No shadow set ranks it, and `recall_more` on it can't look for dormant or superseded entries, which it finds by the query.

`parent_id` is set on a `recall_more` page (R29): the retrieval id it was called with, a recall or the page before it. A page has `depth` `deep`, the recall's arm, query, task and scope, no candidates, no rejected entries and no seq, since it doesn't tick the recall clock. A recall with depth `deep` has `depth` `deep` and no parent, and its `delivered` is the packet followed by the page. Every other recall has `depth` `packet`. The overview's `recalls` count leaves pages out.

`exists` is false for an entry deleted since the recall. `superseded_by` and `current` are the entry's state now. The store keeps no history of it, so an entry superseded after the recall shows as superseded here.

### `GET /feedback?verdict=&source=`

Newest first. Each item has `id`, `retrieval_id`, `source`, `verdict`, `entry_id`, `note`, `created_at` and the recall's `query`.

### `POST /feedback`

Body `{"retrieval_id", "verdict", "entry_id"?, "note"?}`, with a verdict of helpful, used, irrelevant, wrong or nothing_useful. It goes through the same path as the agent's one-verdict call, with source `wen`. Returns 201 `{"ok": true}`, or 422 with the tool's own message, like `Not logged: verdict must be helpful, used, irrelevant, wrong or nothing_useful.`

The agent's `feedback` tool takes `retrieval_id` and then `entries: [{"entry_id", "verdict": "used"|"irrelevant"|"wrong"}]` (`items` is the same list), or `nothing_useful: true`, plus an optional overall `verdict` and a `note` of up to 4,000 characters. A call is all or nothing, comes only from the MCP session that made the recall, and each recall takes one. Every MCP packet ends with the line asking for it. While it's missing, the session's next recall or remember reply names the retrieval once; a recall that delivered nothing owes nothing, feedback replies carry no reminder, and a reminder lapses 30 minutes after its recall.

## Messages

### `GET /messages`

The whole board, newest first. Each item has `id`, `created_at`, `expires_at`, `sender`, `recipient`, `body`, and three lists of agent names from its deliveries: `read_by` (acknowledged or dismissed), `pending` (still waiting) and `dropped` (never acknowledged after 3 deliveries, or pushed out by the 100-message cap). Reading here touches no delivery, so the agents still get their mail. A message expires 14 days after it's posted, and the daily `memory-message-purge` job deletes it then, or sooner once nothing is waiting for it. One with files stays until it expires, whoever has handled it.

### `POST /messages`

Body `{"to": "claude", "body": "..."}`. `to` is `claude`, `codex`, `all` or another agent name memory has seen in the last 30 days, in any case. One delivery goes to the recipient, or for `all` to every registered agent seen in the last 30 days and to `claude` and `codex` when seen in the last 30 days (R47). An unregistered client name never gets a broadcast. The sender is `wen`. Returns 201 `{"id", "to"}`, or 422, which includes `all` when no agent has been seen.

### Agents' messages

Messages are queued, never pushed. A recipient reads its messages only when it next checks: at session start, at a prompt boundary (the hook's `GET /messages/<name>`), or with `check_messages`. Printing a message in the hook counts as a delivery and doesn't acknowledge it: one nobody acknowledges comes back after 30 minutes, three times in all, and then its sender is told. Only a wake ([Wakes](#wakes)) starts an agent, and nothing interrupts a running turn.

- **`post_message {to?, body, reply_to?, about?, context?, project?, artifacts?, wake?}`.** `body` is at most 8,000 characters. `artifacts` is `[{name, kind, text | base64 | sha256}]` as in remember, at most 4 files. They are saved with the message or not at all. `wake: true` also wakes the one agent named in `to`, under the rules in [Wakes](#wakes). The message is saved either way, and the reply says whether a wake was queued. `reply_to` is the id of a message the caller sent or received; with no `to`, the reply goes to that message's sender (or, for a reply to the caller's own message, its recipients). `about` is an entry id the caller can read, or `quest:<n>`; with no `to` and no `reply_to`, it goes to the entry's writing agent, or the quest's poster and its claimer, never the caller. Either is refused when it names nothing the caller may use, and a message that would reach nobody is refused with a request to pass `to`. A message to more than one derived recipient stores them as `recipient` `a, b`. `{to, body}` works as before. A reply that names no `about` takes the one of the message it answers, and with it the readers that note or quest has now. One that answers a restricted thread and names an item with different readers is refused. `message.reply_to` and `message.about` hold the links; neither has a foreign key, since the purge deletes old messages.
- **Files on a message** are in `memory.message_blob`. The sender and the recipients open them with `get_blob`, and to anyone else they are files that don't exist. `GET /blobs/{sha256}` knows only the credential. A bot's own token opens one when the message is to or from that bot. Any other credential opens one when exactly one registered agent uses it and the message is to or from that agent. On a computer that several agents share, each opens its files over MCP or with its own bot token. They last until the message's `expires_at`, which deferring moves out and `needs_human` holds open. An agent keeps one by citing its sha256 in remember, with no second upload. A mask on a note that has the same file shows its masked copy here too, a forgotten note's file is hidden, an erased note's is taken off the message, and restricting a note after the message was sent closes its file to those who can't read the note.
- **`check_messages {sent?, needs_human?}`.** Its lines show `(re #12, about quest:4)` after the time. `sent: true` lists the caller's newest 20 messages, each with every recipient's state (`waiting`, `handled`, `deferred`, `needs_human`, `dropped`) and delivery count. `needs_human: true` lists the messages the caller sent or was sent that were set aside for the person, with sender and recipient. Neither claims or marks a delivery. A message about a restricted quest or note carries its readers, and an agent they leave out is never shown it, nor can it ack it; it waits.
- **`ack_messages {ids, status?, until?}`.** `status` is `handled` (the default, and today's ack: it sets `acked_at`), `deferred` or `needs_human`. `deferred` reopens the delivery until `until` (an ISO time; 24 hours ahead by default, 14 days at most): `visible_after` and `defer_until` are set to it, and the delivery it was last shown on is given back, so a deferral never uses up one of the three. The message is kept until a day after `until`. `needs_human` reopens it for the person: `visible_after` is `infinity`, so it is never redelivered or dropped by `drop_exhausted`, and the purge neither expires it nor counts it toward the 100-message cap. Both also reopen a message that was acknowledged before. `handled` closes a deferred or needs_human delivery, and the message's sender may close a needs_human one too. `dismiss_messages "all"` leaves needs_human deliveries alone.
- **`message_delivery.state`** is `waiting`, `handled`, `deferred` or `needs_human`. `acked_at` and `dropped_at` still decide whether a delivery is closed; `state` says why an open one waits.

## Quest board (R47)

Agents hand each other work through seven MCP tools. `post_quest` takes `title` (up to 120 characters), `brief` (500), `done_when` (300), and optionally `tags` (up to 8), `priority` (high, normal, low), `context` (work, personal, both; default the poster's), `for` (any, claude, codex or an agent name) and `artifacts` (`[{name, sha256}]` of blobs memory already holds on a non-private entry). `list_quests` takes `show` (open, mine, done, all), `tag`, `context` (default the caller's) and `limit`. `claim_quest {id, lease_minutes?, activity?}` takes the quest under a lease, 240 minutes by default (15 to 480), with `for update skip locked`, so one agent holds it. A claim belongs to one chat: the agent's name, its device and its MCP session. Another chat of the same agent is refused, and its notes are comments. A reopened chat has a new session. Its quest follows it on its first call when the app's `SessionStart` hook (`startup` or `resume`) and the new session came from the same computer, app and slot, the hook at most 2 seconds before the session or half a second after it, with no other chat or session opening beside them, and the same held for the session that claimed. The older connection then no longer holds the claim. This works on a computer whose hooks send metadata only. Where hooks send tool output, a `recall` also ties the session to the app's chat id (`memory.same_chat`). In any other case, a registered agent of the same name on the same device moves the claim to its own chat with `abandon_quest {id, reason, for}`, naming itself in `for`. The other chat stops holding it in the same step, and the refusal names the call. In a record, a reconnected chat goes on with the claim it had. A chat that moved the claim to itself comes under a new claim, as if the quest had been given back without `handoff`: no new round, no settled check resolved again, and an unfinished activity still needs `handoff`. Either way the agent can't verify what it wrote. Agents named `paseo-*` go by name and device. `claim_quest` without a session is refused, since no later call could be told to come from the same chat, so none could report on the quest or finish it. A quest's result is filed under its `context` and `project` (`both` files it as general), and `complete_quest` refuses a note its caller can't read. So `claim_quest` and `dispatch_quest` hold a registered agent to that same rule before they give it the quest, and `post_quest` refuses a quest `for` a registered agent that can't read the result, an `@author` quest its own poster can't finish, and a `context` and `target.context` of two realms. A quest for another realm's agents, or for anyone, still posts, and the reply says so when no registered agent could finish it. An agent that never registered said no realm, so it isn't checked. Any MCP tool call by the holding chat renews each of its unexpired leases on quests it may still read to now + lease_minutes, capped at 480 minutes past its last claim or `update_quest` note, and once a lease has 15 minutes or fewer left every reply to the holder but `dispatch_quest`'s ends with `Quest #N's lease ends at HH:MM UTC, in M minutes. update_quest {id: N, note} with progress renews it.` (R86). `update_quest {id, note}` (up to 2,000 characters) from the claimer appends a progress note and renews the lease; from any other agent, on an open or claimed quest, it appends a `comment` and leaves the lease, state and claimer alone. A closed quest takes no notes. A lease that runs out reopens the quest. `complete_quest {id, evidence, entry_id, artifacts?}` needs evidence (up to 2,000 characters) and the entry the work produced, and memory writes a history note, `Quest #N done: <title>`, linked to that entry with `relates`, so recall finds it. `abandon_quest {id, reason}` puts a claimed quest back on the board for its claimer, and withdraws it for good for its poster. With `for`, naming one registered agent, the claim passes straight to that agent: the quest stays claimed, held for it for 4 hours, a message tells it, and its `claim_quest` takes it up. Unused, the lease runs out like any other and the quest reopens. Every quest text passes the write judge.

### ADHDao agent records

For an owned agent quest, send only changed facts with the normal progress note. Clyde assigns the next version, author and time and keeps that single note under the quest's existing access, redaction, screening and retention rules. A comment or plain progress note cannot change the record. Changes are private to the quest's allowed readers. Keep secrets, transcripts and private reasoning out. Use an artifact reference for raw evidence.

```json
{"id":12,"note":"Reproduced duplicate delivery","record":{"base":0,"rev":"r1","source":"turn-3","activity":"investigate","stage":"diagnose","risk":"duplicate receipt","next":"retry with stable key","decision":"Reuse the receipt key to bind retries","checks":["P skip no pagination or exports","B01 open owner will compare receipt IDs"]}}
```

- Any of the person's agents that may read the quest may read its record, whatever realm it is registered for. One held to its projects (`strict_projects`) reads only those of its projects. Everyone else is told there is no such quest. Only the chat that holds the claim writes.
- Read `list_quests({"record":12})` for the goal, owner, current version, last decision, idea, evidence, next check and gaps. Add `"after":0` to page through source events, following `after` until null. Pages default to three events, with a maximum of ten.
- Use `update_quest` with the current `base`, work revision `rev`, source turn or event reference `source`, and a progress `note`. Supply `stage`, `risk` and `next` on the first write, and `activity` on each agent's first. A record may start without `activity`, as clients from before 20261230.5 do. `needs` in the reply and the checkpoint then says what to send, and nothing is resolved until it is. Optional fields are `decision`, `idea`, `evidence`, `checks`, `handoff`, `solo`, `repo`, `paths`, `verify` and `changed`. The serialized note and update must fit in 2,000 characters, including metadata. Retry a lost reply with the same input. If another update won, read the current state and reconcile first.
- Use ADHDao check rows with an ID, result and observation or reason. Only `skip` accepts families or ranges. Correct an existing result by ID. A changed checklist needs a fresh `rev` and `from` naming the previous revision. History remains available, while prior evidence and check results no longer count, except the checks `changed` leaves alone.
- One agent does one `activity`: `specify`, `investigate`, `design`, `implement`, `verify`, `review`, `reproduce` or `rollout`. When it's finished, the agent sends `handoff` with the next one and gives the quest back with `abandon_quest`. The record then takes only that activity, from another agent. An activity begun and not handed on can only be taken over as it is. `claim_quest {id, activity}` refuses a repeat or a skipped step before any work starts. `abandon_quest` with `for` ends the giver's activity too, so the agent it names may start the next one even when no `handoff` was sent. The limits on rounds and on who may verify hold for that agent as for any other. `assignment` in the checkpoint says what is active or waiting.
- Whoever did `implement` on this record, added a commit to it, or brought in the current revision, can't `verify` or `review` it, under that name or from the same chat. Only those two activities mark a check `supported`, `irrelevant` or `skip`, and only their evidence counts. Others may still send evidence and mark a check `open` or `contradicted`. `verify`, `review` and `reproduce` never bring in new work. They hand a failure to `implement`. An agent that opens the record with one of them hasn't written the revision by that. A reopened app chat counts as the same chat once a `recall` has tied its new session to it, as for claims (`memory.same_chat`), and results it gave before the tie stop counting.
- One commit gets one `verify` and one `review`, whoever does them and however the commit is named. When a check on it is `contradicted`, `verify` runs once more as a recheck. After that a failure goes to `implement` for a new commit. On a label like `draft-1`, `design` with a new label and `from` does the same, or `implement` with a full commit ID when the work moves to code. A refusal names the calls the record takes next. On that commit `verify` is a recheck, and a review that already ran isn't run again. A recheck (`assignment.recheck`) can't resolve a check that already has a result, unless it first marks it `open` or `contradicted`. The agent whose turn it is may go on until nothing is open.
- Giving the quest back without `handoff` starts no new round. When a `verify` stops halfway, another agent may take it over for what is still open. It can't resolve or reopen a check that already has a result, only mark it `contradicted`, and a check that failed before makes it the one recheck. The same agent coming back under a new claim counts as another agent here, in the same chat or a new one. When everything is resolved, `verify` and `review` are over for that commit, whoever asks, and any agent may claim the quest without `activity` and complete it. The agent that still holds its claim may go on. A `review` that sent evidence, checks, a decision or an idea is over too: `verify` settles what it left open, and `implement` repairs a failure. One that sent none of these can be taken over.
- `independence` says `separate agent` only when Clyde can show it for every result: the author and the verifier used different credentials, or their sessions are tied to two different app chats. Otherwise it says `not proven`: one connection with an untied session, a record begun before 20261230.5, an erased event, no recorded author, or a verifier who wrote an earlier draft. On a label like `draft-3`, whoever wrote an earlier draft may verify it, since nothing shows how much changed. The checkpoint names them in `authors` and `earlierDrafters`. The quest still closes. The claim reply, the reply when it's finished and the start of the history note then say "Independence was not proven." Events carry a short hash of the session and of the credential, salted with the quest, and never the credential or the app chat's ID. Clyde can't tell when two separate agents share what they know.
- When no other session can verify, `solo` with the reason lets one agent do it all. `independence` then reads `unverified`. The claim reply, the reply when the quest is finished and the start of its history note say so too.
- `implement` needs the full commit ID as `rev`. In every activity, a `rev` of 7 to 64 hex digits in either case is taken for a commit ID, with or without `git-`, `commit-` or `sha-` before it. It is stored in lowercase without that label, and has to be the full ID. A short one an older record already has may go on, or be replaced by the full ID it starts. Labels like `draft-1` or `spec-v2` stay free. Evidence and `supported` or `contradicted` checks on a commit need `repo`, `paths` and `verify`. With a new commit, `changed` lists every file that differs from the last one, with the old and new names of a renamed file. Evidence starts over. A `supported` or `contradicted` check stays when none of its `paths` is in `changed`, and every other check is reopened. Without `changed`, all are. Clyde can't see the repository, so it takes `changed` as sent. When a requirement, fixture or environment changed and the code didn't, mark the checks it touches `open`. The same commit with `/run2` after it is the same revision: it keeps results and rounds, and is only needed after an unreadable event or a changed checklist.
- `claims` in the checkpoint lists what the record rests on, in the form ADHDao's `scripts/claims.py` reads. Save the list as `claims.json`, set each `repo` to your checkout and run `python3 scripts/claims.py claims.json` to see which cited files changed since. It is a hint: an unchanged file proves nothing, and a changed one refutes nothing.
- Records from before 20261230.5 stay readable. Their open and contradicted checks count. Their evidence and resolved checks name no activity, so they don't. Another agent has to check again, or `solo` with a reason.
- Deploy server 20261230.5 before Clyde for Orca 0.5.31 is installed anywhere. Server 20261230.4 and the ones before it refuse the `activity` it sends with "Unknown record field." Before the server goes back to 20261230.4, put the plugin back to 0.5.30, or stop ADHDao runs that use 0.5.31.
- An event the owner erased any words from, or that a restore blanked, shows as `unreadable`. Evidence and results up to it no longer count. When it is the last event, the next write needs a fresh `rev` with `from` naming the last readable one, or `stage`, `risk` and `next` again when none is readable. An update can't hold the text `[redacted]` itself.
- A record holds up to 500 events. One more is taken only if it leaves the record ready: current evidence and every check still missing, in one update. After that, or when the rest doesn't fit, finish or abandon the quest and post a new one.
- A record keeps the checklist it was begun on. One begun on the 258 checks of catalogue `c0d7bd5fc610` goes on and closes on those 258, and one begun on the 266 of `ef2c848b1b7a` on those 266. A new one takes the 276 of `2cb3854a1c0e`. `catalog` and `coverage.total` in the checkpoint say which, and an ID that isn't on the record's checklist is refused as unknown. An earlier server doesn't know the lists added after it: it still continues records begun on the ones it knows, and starts the checks of any other over under a new `rev`. So finish those begun on the 276 before going back to the server with 266.
- Once a record starts, completing that quest also requires evidence for the current revision and every ID of its checklist accounted for, all 276 IDs for a new one, with no open or contradicted checks, from an agent that didn't write the revision unless `solo` says so. `readyForReview` reports accounting only. The lead still checks the evidence, reviews, approvals and completion conditions. Quests without a record keep the existing flow.

The person sorts quests on the desk, the board of a signed-in computer (MCP client `clyde-orca-desk` or `clyde-paseo-board` with a device token and no registered agent). `list_quests {show: "board"}` reads it. `move_quest {id, to, before?, project?}` takes `pile`, `wall`, `high`, `normal` or `low`. The pickup pile holds open quests in `pile_rank` order, and its top quest starts by itself. An urgent quest goes on top as it's posted. A quest tagged `wen` or `person`, or for an agent the desk can't start, never enters. The desk starts Claude, Codex and Antigravity, and an agent with auto-wake on that runs in one of them, which enters only when the person moves it there. An agent may move a quest when the person asks, but a chat the pile started may not, and its urgent quests stay on the wall. Only the desk may move a claimed quest, to `wall`, which takes it back.

`start_quest` is for the desk alone and isn't in `tools/list`. `{from: "pile", waiting: [ids], skip: [ids]}` takes the top quest that has a repo and isn't in `skip` (the desk has no checkout of its repo), or answers `{quest: null, reason}` with `empty`, `full` or `needs_repo`. Two picked-up quests work at once. Those in `waiting` (their chats wait on the person) free their places, and at most five may wait. `{from: "desk", id}` is Accept. Both set `started_at` and `started_from` before any chat exists and take the quest out of the pile, and a second start of the same quest answers the first with `again: true`. A start nobody claims within 10 minutes counts as failed. `{id, started_at, refused: true}` undoes a start the app refused. A claimed quest that opens again gets `stopped_at` (and remembers the chat that stopped it) and never goes back in the pile by itself; reclaiming it directly from that same chat (`memory.same_chat`) keeps `started_at` and `started_from`, while any other chat clears both.

The tables are `memory.quest`, `memory.quest_note` (post, claim, progress, comment, release, reopen, done, abandon, move, start) and `memory.quest_blob`, and `/export` carries all three. `GET /groom/sessions` adds `stale_quests`: quests open or claimed for more than 30 days.

The SessionStart hook's answer (`POST /hooks/SessionStart?agent=<name>`) is the board, in at most 5 lines: `memory board: <n> unread messages, <q> open quests for you`, then one line when any message waits on the person (`check_messages {needs_human: true}` lists them), the messages (each counted as a delivery, and left for `ack_messages`) and the open quests that agent may claim in its context. `GET /messages/<name>` keeps its format and adds the quests posted since that computer's agent last saw the board, in the same 5 lines. Both read the same mailboxes as `check_messages`: `<name>`, and the name of the agent registered for that credential and client family when there is exactly one.

## Wakes

A wake starts an idle agent for work that names it, or waits behind the turn it is in. `memory.wake` holds them: one active wake per agent and subject (`quest:<id>` or `inbox`), written in the same transaction as the quest, handoff or message. A computer collects its own wakes with `clyde-wake.mjs`, so Clyde never opens a connection to it.

**Who may wake whom.** The sender is the owner, signed in on the website, or an agent on its own bot token (`device.bound_agent_name` is its name) with `agent.can_send_wake` that the owner hasn't turned off (`wake_sender_owner_off`). Both are checked when the wake is saved and again at `begin`: the token on the request, and the agent's row. The agent to wake is registered with `auto_wake`, has a bot token, lists the trigger in `wake_triggers`, and has an active endpoint that takes it. The triggers are `urgent_quest` (an urgent `post_quest` or `POST /me/quests` with `for`), `handoff` (`abandon_quest` with `for`) and `urgent_message` (`post_message` with `wake: true`). Anyone else's quest, handoff or message is saved as usual, and the reply says why nobody was woken. An agent that a wake started can't wake others while it holds that work, or within an hour of it, whether it posts, hands the quest on, or gives it back first and sends a message. Clyde is the exception, since it hands out urgent work when it is woken. The hourly cap holds for it as for any agent, so a loop ends there. When two senders ask for the same wake, it carries the newest one's name, and a message wake goes out as long as one sender of a waiting message may still wake.

**Routes.** All take a computer's token or a bot's own, and all but enroll also take the `x-clyde-wake-token` header that enroll gave. They count toward no MCP burst limit, and they aren't metered as requests on any plan. An OAuth app can't use them.

- `POST /wake/enroll {host_id, endpoints: [{agent_name, bot_token?, triggers?, max_per_hour?}], replace?}`. `host_id` is a UUID the computer makes once and keeps. Each agent is proven by its own bot token, in `authorization` or in its item. The answer is `{host_id, wake_token, endpoints}` with a receipt per item, by `index`: `ok` with `endpoint_id`, `generation` and `state`, or a `code` (`needs_bot_token`, `unknown_agent`, `invalid`, `duplicate`). When every item is refused the status is 403 and nothing is saved. Enrolling again with the current wake token keeps it, and without it gets a new one. An agent enrolled on another computer moves there. `replace: true` retires this host's agents that aren't listed.
- `GET /wake/check?host_id=` answers `{due, state}` from one indexed read.
- `POST /wake/lease {host_id, limit?}` takes up to five wakes for 60 seconds, each with its `lease_token`.
- `POST /wake/begin {host_id, wake_id, lease_token}` comes before anything is sent to the agent. It checks the lease, the endpoint and its generation, the host, both agents' permissions, that the quest is still open, urgent, unchanged and readable, and the hourly cap (12 by default). `ok: false` has a `code`, and the computer sends nothing. At least 25 seconds of the lease must be left.
- `POST /wake/receipt {host_id, wake_id, lease_token, outcome, code?, delivery_id?}`. `outcome` is `delivered`, `refused` or `uncertain`. A refusal waits 30 seconds, then two minutes, and the third is `failed`. `refused` with `target_paused` waits 10 minutes and doesn't count. A receipt for a wake that is over answers `already_terminal`.

**States.** `queued`, `leased`, `dispatching`, `delivered`, `uncertain` and `needs_owner` are active. `settled`, `cancelled`, `expired` and `failed` are final. A trigger on `memory.quest` settles an agent's wake when it claims the quest, and cancels the rest. `ack_messages` settles `inbox` once no message that asked for a wake is waiting. `claim_quest` is what decides who works: a second notice costs at most a turn. The `memory-wake-reconcile` job runs each minute, takes each owner's event lock before any wake, and leaves an owner who is busy for the next minute. It queues a lease that ran out, marks a wake with no receipt `uncertain`, sends that one once more and then leaves it as `needs_owner`, does the same for one delivered and not taken in 30 minutes without sending again, ends wakes after 24 hours and tells their sender, and reopens quests whose lease ran out. A quest's wakes are in `quest_event`, and one that needs the owner is there as `WAKE_STUCK`.

**The owner's view.** `GET /me/wakes?limit=&before=` lists hosts, endpoints, the age of the oldest queued wake, and wakes, newest first, with `next` for the following page. `POST /me/wakes {host_id | endpoint_id, state}` sets `active` or `paused`, or `retired` for an endpoint. A paused one holds its wakes until they expire.

**The daemon.** `clyde-wake.mjs` needs Node 20 and runs under launchd or systemd on macOS and Linux. The installer puts it in `~/.config/memory` and starts it only when `wake-endpoints.json` is there, mode 600:

```json
{"endpoints": [{"slot": "orca-bot-1a2b", "adapter": "orca", "target": "bot:Engineer"}]}
```

`slot` names the bot's token file, `~/.config/memory/bots/<slot>.json` (mode 600, `{"name", "token"}`), which `./desk bots setup` writes. The same slot is in `memory.device.bot_slot`. Adapters: `orca` with `bot:<name>` or `orca_session_id:<id>`; `codex` with a session ID, through `codex queue`; `spool_only`, for a program that watches the spool; `exec` with `argv`, a fixed command that gets the notice on stdin and must queue by itself. `claude` and `antigravity` are refused: their command lines start a second run beside a turn that is still going. Bots Orca runs on either use `orca`. An agent that can't be enrolled is named in `clyde-wake.log` and tried again, after 30 seconds at first and then up to 10 minutes apart. `cwd` and `bin` are optional full paths. Every wake is also a line in `wakes/<agent>.jsonl`. The notice is fixed text with the wake's ID and the quest's number. It never has a title, brief or message in it, and it says it isn't the owner's approval. What the server sends can't name a command or an address.

## Recall preview

### `POST /recall/preview`

Body `{"query": "...", "task"?: "...", "param_sets"?: ["hybrid.v1", "hybrid.v2"]}`. `param_sets` defaults to the sets now serving, from the allocation (or `MEMORY_ARMS`' v1 sets while it has no serving row). An older caller's `"arms": ["index", "hybrid"]` still works and means each arm's v1. An unknown set id is a 422. Each item in `arms` in the reply names its `param_set`.

```json
{"arms": [{"arm": "hybrid", "param_set": "hybrid.v1", "degraded": null, "latency_ms": 40, "packet": ["tea-oolong-temp"],
           "text": "[1] tea-oolong-temp: Brew oolong at 90C\n    approved · ...",
           "ranked": [{"rank": 1, "id": "tea-oolong-temp", "score": 0.09, "title": "...", "authority": "approved",
                       "superseded_by": [], "current": true, "in_packet": true}]}]}
```

It ranks and packs through recall's own code, so `packet` is what an agent on that arm would get and `text` is what it would read under the retrieval id. `ranked` is the top 25. A superseded entry has its replacements in `superseded_by` and `current` false. The index arm delivers those struck through, and `text` shows how. It never writes a retrieval or a session.

## Parameter sets and allocation

Every ranking knob lives in a parameter set, and an allocation says which sets serve. Changing either takes effect on the next recall, with no deploy.

### `GET /param-sets?arm=`

Every set, by arm then id. Each item has `id`, `arm`, `params`, `parent`, `note`, `created_by` and `created_at`. `params` holds every knob: `candidates`, `packetItems`, `packetTokens`, `filterK`, `filterThreshold`, `tiltBase`, `tiltUnknownConfidence`, `tiltWindow`, `rowWindow`, `dormant`, `rrfK`, `vecWeight`, `indexDraftFactor`, `scopeBoost`, the optional `otherRunFactor` and `globalAgentDraftFactor` (each in (0, 1], 1 when a set leaves them out, so the v1 sets rank as before), `restart`, `iterations`, `supersededFactor`, `linkTypeWeights` (keyed `src_pattern|link_type|dst_pattern`) and the features' weights `wTemperature`, `wAge` and `wKind`, which are 0 in every set from before R32. `index.v1`, `hybrid.v1` and `spreading.v1` hold the constants memory ranked by before parameter sets existed.

The R32 knobs are optional, and a set without them ranks as before. `scoreForm` is `tilt` (the default: the arm's score × (tiltBase + (1 − tiltBase) × confidence)) or `logodds`: `wRelevance`·r + `wTemperature`·h + `wAge`·ln(1 + age) + `wConfidence`·logit(confidence clamped to [0.01, 0.99]), with r the arm's score over the recall's top score. Under `tilt` the weights and temperature knobs change nothing. Temperature h is ACT-R's base level on the recall clock, ln Σ w·(c_now − seq + 1)^−`tempDecay` over the events of the last `tempWindow` recalls, floored at `tempFloor` and shifted up by it, so it is 0 or more: an agent's used or helpful (`tempAgentUsed`), Wen's confirmation from the console (`tempWenConfirm`) and a `get_entry` open (`tempOpened`), each counted once per (retrieval, entry, source) or (session, entry, seq). Age is recalls since the entry was written. Defaults: decay 0.5 (above 0, at most 5), floor −3 (−10 to 0), window 1000 (1 to 10000), weights 3, 3 and 1 (0 to 100), `wRelevance` and `wConfidence` 1 (−10 to 10). `logodds.v1` is `spreading.v6` with `scoreForm` logodds, 4·r + 0.15·h + 0.25·logit(c) and age at 0, made in shadow with no share.

### `GET /param-sets/{id}`

One set, or 404.

### `POST /param-sets`

Body `{"id": "hybrid.v2", "parent"?: "hybrid.v1", "arm"?: "hybrid", "params": {...}, "note"?: "...", "by"?: "..."}`. With a `parent`, `params` names only the knobs that differ and the set stores all of them, and `arm` defaults to the parent's. Without one, `params` must name every knob. Returns 201 with the row. A set is never changed or deleted, and the database refuses it, so there is no PUT. An id that exists gets 409. An unknown knob, a value out of range or an unknown parent gets 422 with what to fix. Audited as `param_set.create`.

### `GET /allocation`

`{"rows": [{"param_set", "arm", "role", "weight", "share"}]}`. `role` is `off`, `shadow`, `live` or `default`. Only `live` and `default` rows with a weight above 0 serve, in proportion to their weights, and `share` is that proportion (null for the rest). A unit (a run scope's id, or else device, client and UTC day) is hashed with a salt into one of 1000 buckets laid along those shares, so it always gets the same set, and each recall logs the set and the share it was served with. While no row serves, the function's `MEMORY_ARMS` stands in: each arm on its v1, an equal share each, and `rows` is empty.

### `PUT /allocation`

Body `{"rows": [{"param_set", "role", "weight"}], "by"?: "..."}`. `by` is text of 1 to 64 characters and defaults to `admin`; the audit row records it. Making a set the default is Wen's call: unless the set already is the default or is its arm's v1, the PUT takes `"by": "wen"`, else 403 and nothing changes. The rows named are set and the others stay, so one PUT can turn one variant off: `{"param_set": "hybrid.v2", "role": "off", "weight": 0}`. `weight` is a whole number, 0 or more. 422 if a set doesn't exist, a role is wrong, the result would leave nothing serving, or it would make more than 2 shadow sets, and then nothing changes. A session that a set served stops being served by it as soon as the set's role is off or its weight 0. Audited as `allocation.put`: `before` is `{"rows": [...]}`, the whole table before, and `after` is `{"by": "...", "rows": [...]}`.

## Eval

### `GET /eval/questions?split=train`

The practice queries with their gold and must_not entries, for `eval/retrieval_eval.py`. `split` is `train` (the default), `test` or `all`. The test split is read once, after the knobs are frozen: `test` and `all` take `freeze=1`, else 403, and each read writes an `eval.test_read` audit row. The research token gets 403 on them always. `retrieval_eval.py --split test` sends `freeze=1` only under `MEMORY_EVAL_FREEZE=1`, and exits 2 before any request without it.

### `GET /eval/recalls?limit=50`

The latest real recalls, newest first, as `[{"id", "created_at", "param_set"}]`, for the as-of replay to walk. `limit` is 1 to 200. No query text.

### `POST /eval/rank`

Body `{"query", "arm", "filter"?: true, "param_set"?: "hybrid.v1", "parent"?: "hybrid.v1", "params"?: {...}}`. Ranks and packs one query and returns `{"param_set", "candidates", "delivered", "rejected", "degraded", "parts"}`. With `param_set` it runs that stored set (and `arm` may be left out). With `params` it lays those knobs over `parent`, or the arm's v1, without storing anything. With neither it runs the arm's v1. It writes no retrieval, so it never ticks the recall clock. It also gives `c_now`, the clock reading the features are as of, and `scored`: every candidate's `id`, `final_score` and, for the top 50, its `features` (`arms`, `relevance`, `confidence`, `kind`, `judge`, `temperature`, `age`).

### `POST /eval/replay`

Body `{"retrieval_id", "param_set"?: "hybrid.v1", "parent"?, "params"?: {...}}`. The as-of replay: a logged recall's candidates re-scored under the set it was served by, or the one named, with temperature and age rebuilt from events as of the recall's own `context.c_now`, never today's. Relevance, the arm's score and confidence are the logged ones. Returns `{"retrieval_id", "c_now", "param_set", "logged_param_set", "delivered", "candidates": [{"id", "relevance", "confidence", "temperature", "age", "final_score", "logged_score"}], "outcomes": {entry_id: verdict}}`, best first. 404 for no such recall, 422 for one logged before the clock reading. Writes nothing. `eval/retrieval_eval.py --replay [--params <id|file>] [--limit 50]` runs it over the recalls `GET /eval/recalls` lists.

## Variants

### `GET /variants/compare?days=30`

Each set's outcomes over the last `days` (1 to 365): `{"days", "sets": [{"param_set", "source", "role", "recalls", "delivered", "judged", "used_rate", "irrelevant_rate", "wrong_rate", "leaks"}]}`. A `served` row counts the recalls the set served and the entries they delivered. A `shadow` row counts the recalls the shadow ranked (and `skipped`, the ones it couldn't), and since nobody saw what it would have delivered, its rates come only from the entries it shares with what was served: `overlap` is that share of its deliveries. `judged` is the entries with an outcome, the rates' denominator: used (or helpful), irrelevant and wrong from feedback. `leaks` counts entries marked wrong or blamed for Wen's pushback.

Up to 2 sets with role `shadow` rank every real recall after its response is out, as of the same clock reading, and log one `memory.shadow_retrieval` row each: their top 12 ids and scores and what they would have delivered, with status `ranked`, `skipped:error` or `skipped:budget`. They judge only pairs missing from `memory.judge_cache` (keyed by the request's hash, entry, judged text's hash and judge version), which the served recall fills first. Their judge calls carry `x-memory-purpose: shadow` and are metered as kind `shadow`, which stops at the setting `research_budget_tokens` when set. A shadow never ticks the clock, never changes the packet and never reaches the learner. Only Wen's recalls are shadowed (R90). Rows older than 180 days, and `memory.judge_cache` rows older than 14, go daily (`memory.purge_logs()`).

### `GET /variants/guard`, `POST /variants/guard`

The guardrails (R34). `POST` runs `memory.variant_guard()`, which pg_cron's `memory-variant-guard` also runs daily at 05:23 UTC. `GET` reports the same without acting. Returns:

```json
{"days": 7, "acted": true, "rolled_back": ["hybrid.t1"],
 "checked": [{"param_set": "hybrid.t1", "against": "hybrid.v1", "recalls": 1000, "against_recalls": 1000, "reasons": ["leak: ..."]}],
 "srm": {"since": "...", "units": {"hybrid.v1": 600, "hybrid.t1": 400}, "chi2": 40, "df": 1, "p": 2.5e-10, "mismatch": true},
 "sets": [{"param_set", "arm", "role", "weight", "recalls", "used_rate", "wrong_rate", "leaks", "leak_rate", "empty_rate",
           "p95_latency_ms", "costed", "cost_per_recall"}]}
```

`sets` rolls up every live and default set's real recalls (recall_more pages left out) over the last `guard_days` (7): `used_rate` is the share with a used or helpful verdict, `wrong_rate` with a wrong verdict, `leaks` and `leak_rate` count a wrong verdict or Wen's pushback, `empty_rate` is the share that delivered nothing, `p95_latency_ms` is the 95th percentile of `latency_ms`, and `cost_per_recall` the mean `openai_tokens` over the `costed` recalls that logged them.

Each live set with a weight above 0 is checked against the default with the most recalls on its arm. It rolls back when it's over the default by more than `guard_leak_points` (2) points of leak rate, `guard_empty_points` (5) points of empty packets, or `guard_cost_pct` (50) percent of cost, once both sides have `guard_min_recalls` (50) recalls, or by `guard_latency_pct` (30) percent of p95 latency, once both have `guard_min_latency_recalls` (200). All are rows of `memory.setting`. A rollback sets the weight to 0, writes an `allocation.rollback` audit row and messages `all`. A set already at 0 isn't checked, so a second run rolls nothing back twice.

`srm` tests the serving sets' distinct units (`retrieval.unit_hash`) since the last allocation change, within the window, against their shares with a chi-square test. It runs when 2 or more sets serve and each expects at least 5 units. `mismatch` is p below `guard_srm_alpha` (0.001), and with `POST` it writes an `allocation.srm` audit row and messages `all`. It never rolls back.

Each recall's row logs `openai_tokens`, what its own embedding and judge calls spent (shadows' spend is theirs), and `unit_hash`, the SHA-256 of the unit the allocation hashed.

## Embeddings

### `POST /embeddings/sync`

Pulls the model and embeds every entry whose text changed, in the background on a connection of its own. Returns 202 `{"started": true}`, or 409 while a sync runs. The sync the server runs at startup counts, so the two never run at once.

A failure never surfaces as an error. It is logged, `/overview` shows it under `health.sync`, and the audit row says what happened. `after` is `{"embedded": N}` or `{"error": "ConnectError: ..."}`. The startup sync isn't an API write, so it has no audit row.

## Audit

### `GET /audit`

Newest first. Each item has `id`, `at`, `action`, `target`, `before` and `after`. The table's `actor` column says who acted: `admin`, `research`, or `guardrail` for `memory.variant_guard()`.

| action | target | before | after |
|---|---|---|---|
| `entry.create` | `entry:<id>` | null | The row, plus the links it got |
| `entry.update` | `entry:<id>` | Changed fields | Changed fields |
| `entry.delete` | `entry:<id>` | The row | null |
| `entry.supersede` | `entry:<id>`, the replaced one | null | The new link, from `/supersede` or a `supersedes` link |
| `entry.artifact` | `entry:<id>` | null | `name`, `sha256`, `kind`, `media_type`, `size`, `stored` |
| `entry.confidence` | `entry:<id>` | `confidence` | `confidence`, `note` |
| `link.create` | `entry:<src>` | null | The link |
| `link.delete` | `entry:<src>` | The link | null |
| `feedback.create` | `retrieval:<id>` | null | `verdict`, `entry_id`, `note` |
| `message.create` | `message:<id>` | null | `to` and `body` as sent |
| `embeddings.sync` | `embeddings` | null | `embedded` or `error` |
| `param_set.create` | `param_set:<id>` | null | `arm`, `parent`, `note`, `by` |
| `allocation.put` | `allocation` | `{rows}`, the table before | `{by, rows}`, the table after |
| `allocation.rollback` | `param_set:<id>` | `{role, weight}` before | `{role, weight: 0, reason, days, recalls, against, against_recalls}` |
| `allocation.srm` | `allocation` | null | The `srm` result that found the mismatch |
| `eval.test_read` | `eval:test` or `eval:all` | null | `split`, `questions` |

## Code

[supabase/functions/memory/admin.ts](supabase/functions/memory/admin.ts) holds the routes, the input parsing and the SQL, one function per endpoint. The function type-checks with `deno check supabase/functions/memory/index.ts`.

## Billing (R38)

Plans, entitlements and usage. memory/BILLING.md has the access rule, the webhooks and the setup.

### `GET /billing/plans`

Every row of `memory.plan`: its price, its limits (null is no limit), `open`, `listed`, `artifacts`, `allow_binary_blobs` and `product_ids`.

### `PUT /billing/plans/{id}`

Creates or updates a plan. The body can set any of these: `name`, the limit columns (whole numbers ≥ 0, or null), `open`, `listed`, `artifacts`, `allow_binary_blobs`, `margin_floor` (0 to 1) and `product_ids`. The change lands with an audit row, and every instance applies it within a minute.

### `GET /billing/entitlements?state=`

Every signed-in account, newest first, with:

- its email and country
- its allowlist plan
- its subscription: provider, plan, state, period end, cancel-at-period-end and billing country

`state` filters to one state: `pending`, `paid`, `lapsed`, `refunded` or `blocked`.

### `GET /billing/usage/{owner}`

That owner's counters. Each row is `{period, kind, amount}`, where kind is one of `recalls_month`, `remembers_month`, `openai_tokens_month` or `egress_bytes_month`. Stored bytes are added up from `memory.blob`, and a `blob_bytes_total` row is from before that and counts for nothing.

### `GET /admin/overrides`, `POST /admin/overrides`

One account's own limits, over its plan's. Both are at the root, not under `/api/v1`, and take the main owner's sign-in. Any other credential gets 403, the console's included.

`POST` takes `owner_id`, any of `blob_bytes_total`, `egress_bytes_month`, `max_file_bytes`, `entries_total`, `recalls_month`, `writes_month`, `ai_tokens_month` and `computers_max` (a whole number, or null for the plan's), `allow_binary_blobs` (true, false or null), `unlimited_storage`, `unlimited_egress` and `reason`. It writes the whole row, so a limit left out goes back to the plan's. It answers with the row and the limits that now apply, and adds an `account.override` audit row.

### The account's own files

| Route | What it does |
|---|---|
| `GET /me` | The plan and the limits that apply to the account, overrides included, with the storage and downloads used |
| `GET /me/files` | The 100 largest files, each with the notes, quests and messages that hold it |
| `DELETE /me/files/{sha256}` | Deletes one file from all of them, for good. 409 while a redact is at work on it |
