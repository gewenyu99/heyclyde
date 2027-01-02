// MCP over streamable HTTP, stateless, JSON responses only. initialize mints an Mcp-Session-Id and records the client's
// name, so a later call in any isolate knows claude from codex and keeps the arm its session drew. GET gets 405, which
// the spec allows a server that offers no stream.
import { nearDupLine } from "./neardup.ts";
import type { Principal } from "./auth.ts";
import type { Verdict } from "./billing/entitlement.ts";
import * as limits from "./billing/limits.ts";
import { config } from "./config.ts";
import { asTenant, sql } from "./db.ts";
import * as pile from "./pile.ts";
import { ACTIVITIES, given } from "./quest-record.ts";
import * as quests from "./quests.ts";
import { blameEntry } from "./archive.ts";
import * as cleanup from "./cleanup.ts";
import * as access from "./access.ts";
import { Answer, type Credential } from "./access-answer.ts";
import * as asks from "./access-asks.ts";
import { principals } from "./access-owner.ts";
import { AGENT_NAME, boundAgent, heldByAnotherBotToken, lockAgentName, mintHelp, newBotScope, RESERVED_AGENT_NAMES } from "./bots.ts";
import { AUTHORITY_MODES, parseSetup, setupComplete, setupQuestionsText, setupReminder, WAKE_SENDER, WAKE_TRIGGERS } from "./core/onboarding.ts";
import { carryAsks } from "./note-asks.ts";

import * as approvals from "./approvals.ts";
import * as deep from "./deep.ts";
import { asksOn, hintFor, type Looked } from "./locked.ts";
import * as service from "./service.ts";
import { CARD_KEY as CARD, isAppTool, readUiResource, requestWantsUi, UI_EXTENSION, uiResources, uiTools, wantsUi } from "./ui/apps.ts";
import { type Badge, cardData } from "./ui/data.ts";
import { forgetGraph } from "./search.ts";
import { listFiles } from "./file-list.ts";
import { clientStatus, installerNote, SERVER_VERSION } from "./version.ts";
import { Refused, remember } from "./write.ts";
import {
  bindingCandidateAgents,
  type BindingRow,
  INVALID_SLOT_MARKER,
  materializeSlots,
  normalizeSlot,
  parseSlot,
  resolveSlotBinding,
  SHARED_UNREGISTERED_NAME,
  uniqueStrings,
} from "./core/binding.ts";
import {
  AGENT_CONTEXTS,
  AGENT_TYPES,
  type AgentScope,
  type EntryFilter,
  normalizeComputer,
  normalizeProjectSlug,
  withoutHandoffs,
} from "./permissions.ts";

export const MAX_MCP_BODY = 12 * 1024 * 1024;
const RID = /^retrieval ([0-9a-f-]{36})/;
const VERSIONS =["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
// R53 (#58): the stores' reviews read this text. It says what each tool does and never tells the model what to call or
// when. The recall-first and feedback guidance lives in the Claude Code plugin's skill (plugins/memory/skills/clyde).
export const INSTRUCTIONS = "Clyde keeps one set of notes for all of a person's AI agents: what one agent learns, every other agent can " +
  "recall. The web workspace at https://heyclyde.me is read-only by design for inspecting notes, links, quests, agents and usage. " +
  "All writes, edits, agent updates and quest actions happen through these MCP tools. register_agent names or updates the agent " +
  "using this token and app (name, context work, home, hobby, personal or both, surface, description, plus optional nickname, type, " +
  "harness, repos, projects, computer, strict_projects), so its notes and messages carry that name. recall searches the notes: " +
  "decisions, preferences, observations and past reactions, with optional category, context, project or transferability filters. " +
  "Each result packet starts with a retrieval id. recall_more takes that id and returns the next page, dormant and replaced notes " +
  "included. get_entry opens one note's full body, evidence, links and artifacts on demand. feedback takes the retrieval id and a " +
  "verdict (used, irrelevant or wrong) for each result shown, those under On trial included, or nothing_useful, and ranking learns " +
  "from it. remember writes a note, links notes, or replaces an older note via supersedes: it needs only pattern, title, body and " +
  "evidence. A note stays under 500 characters, with the details in artifacts: [{name, kind, text or base64 or sha256}]. recall " +
  "lists a note's artifacts by name and kind, get_blob reads one, and upload_blob takes a file too big to send inline. Agents leave " +
  "each other messages, queued until the recipient's next check and never pushed: post_message sends one, as a reply with " +
  "reply_to or about a note or quest with about, check_messages lists them with ids, and ack_messages marks them handled, " +
  "deferred or waiting on the person. The quest board hands work between agents: post_quest puts a task up with a title, a short " +
  "brief, done_when (how anyone can tell it's finished) and the details in artifacts. list_quests shows the open quests for a " +
  "context and projects. claim_quest takes one under a 4-hour lease, so no other agent works on it. Any Clyde tool the claiming " +
  "agent uses renews the lease, up to 8 hours past its last update_quest, and replies warn when under 15 minutes remain. " +
  "update_quest reports progress, or from an agent without the claim leaves a comment, and a lease that runs out puts the quest " +
  "back on the board. complete_quest closes a quest with the evidence and the id of the note the work produced. " +
  "abandon_quest gives a claimed quest back, passes it to one agent with for, or withdraws a posted one. move_quest puts one in the person's pickup pile, whose " +
  "quests start by themselves, only when the person asks. Done quests stay as history that recall finds. " +
  "Notes and quests are open to all of the person's agents by default. One that some agents should not read (evaluator-only " +
  "material, an independent review, anything the person said to keep from a worker) takes readers in remember or post_quest: " +
  "an access group, or @author. When unsure who should see it, readers \"ask\" with an audience tag saves it for its writer " +
  "on this credential, and the agent asks the person, proposing a grouping with access_group. Only the person confirms one. Three tools take things away from agents. " +
  "amnestics masks exact words in notes, which the person can undo at heyclyde.me/cleanup. forget asks the person to hide notes with " +
  "every older note they replaced. redact asks the person to erase words, or whole notes, for good. forget and redact change nothing " +
  "until the person confirms.";

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
/** A tool's title and hints. None reaches outside Clyde. A tool that writes says whether it can delete, supersede or
 * overwrite (destructive) or only adds. */
const hints = (title: string, readOnly: boolean, destructive?: boolean) => ({
  title,
  annotations: { title, readOnlyHint: readOnly, ...(readOnly ? {} : { destructiveHint: Boolean(destructive) }), openWorldHint: false },
});
const HELD = "[{name, sha256}] of files Clyde holds";

export const TOOLS = [
  {
    name: "register_agent",
    ...hints("Register agent", false, true),
    description: "Names or updates the agent for this token and app. Later sessions start registered, and the agent's notes and " +
      "messages carry its name. Registering again with the same name updates nickname, type, harness, repos, projects, context or " +
      "description (the web UI is read-only). Until first registration, each reply carries a reminder.\n\n" +
      "name: a short lowercase handle, like clyde-work or journeymate-ios. An agent that has a name reuses it.\n" +
      "context: work, home, hobby, personal or both: the part of the person's life the agent works on.\n" +
      "surface: where the agent runs, like claude-code, claude.ai, cowork, codex or a script.\n" +
      "description: one or two sentences on what the agent does.\n" +
      "nickname: optional short unique nickname per owner (lowercase letters, digits, dashes and underscores).\n" +
      "repos: optional list of owner/repo names or project slugs the agent can reach.\n" +
      "harness: optional client harness name, inferred from clientInfo.name when omitted.\n" +
      "projects: optional list of project slugs or owner/repo names the agent works on.\n" +
      "computer: optional machine name the agent runs on.\n" +
      "type: optional role (coding, exploration, research, review, ops, assistant or other).\n" +
      "strict_projects: optional boolean. True locks project-scoped reads to the declared projects.\n\n" +
      "Setup asks four questions. Ask the person the ones you can't answer, and send the answers here: " + setupQuestionsText() + "\n" +
      "auto_wake: optional boolean. True lets urgent work start this agent by itself. It needs a bot token of this agent's own, and the reply says how to get one.\n" +
      `wake_triggers: optional list of what may wake it: ${WAKE_TRIGGERS.join(", ")}.\n` +
      "requested_groups: optional list of access groups it wants to read. Each waits for the person's approval. An empty list asks for none.\n" +
      `authority_mode: optional, how much the person lets it do on its own: ${AUTHORITY_MODES.join(", ")}. Clyde records it for the agents and the person to go by, and enforces nothing with it.`,
    inputSchema: {
      type: "object", required: ["name", "context", "surface", "description"],
      properties: {
        name: str("Lowercase handle, letters, digits and dashes"), context: str("work, home, hobby, personal or both"),
        surface: str("Where the agent runs"), description: str("What the agent does"),
        nickname: str("Optional unique nickname per owner (1-40 lowercase letters, digits, dashes and underscores)"),
        repos: { type: "array", items: { type: "string" }, description: "Repositories or project slugs the agent can reach" },
        harness: str("Optional client harness name, inferred from clientInfo.name when omitted"),
        projects: { type: "array", items: { type: "string" }, description: "Project slugs or owner/repo names" },
        computer: str("Computer or machine name (1-64 characters)"),
        type: { type: "string", enum: [...AGENT_TYPES], description: "Agent type: coding, exploration, research, review, ops, assistant or other" },
        strict_projects: { type: "boolean", description: "True to strictly limit project-scoped reads to declared projects" },
        auto_wake: { type: "boolean", description: "Whether urgent work may start this agent by itself. Needs its own bot token" },
        wake_triggers: { type: "array", items: { type: "string", enum: [...WAKE_TRIGGERS] }, description: "What may wake it" },
        requested_groups: { type: "array", items: { type: "string" }, description: "Access groups it asks the person to let it read" },
        authority_mode: { type: "string", enum: [...AUTHORITY_MODES], description: "How much it may do on its own" },
      },
    },
  },
  {
    name: "recall",
    ...hints("Recall notes", true),
    description: "Searches the notes the person's agents have saved: decisions, preferences, observations and past reactions.\n\n" +
      "query: what to find, in English or 中文.\n" +
      "task: optional one-line description of the current work, to sharpen the search.\n" +
      "scope: optional run scope like run:abc. That run's notes rank first. Other runs' notes are searched too.\n" +
      "depth: optional, packet (the default) or deep, which adds the page recall_more would give next.\n" +
      "category, context, project, transferability: optional filters to narrow results within permitted scope.\n" +
      "Results start with a retrieval id, which recall_more and feedback take. feedback on a recall tells Clyde which " +
      "results helped, so ranking learns what to keep.",
    inputSchema: {
      type: "object", required: ["query"],
      properties: {
        query: str("What to find"), task: str("The current work"), scope: str("run:<id>"),
        depth: str("packet (default) or deep: the packet and the next page past it, in one request"),
        category: str("Optional category filter, e.g. architecture, billing, style, preferences"),
        context: str("Optional realm filter: general, work, home, hobby, personal or all"),
        project: str("Optional project slug filter, e.g. clyde or owner/repo"),
        transferability: str("Optional transferability filter: general, context, project or computer"),
      },
    },
  },
  {
    name: "recall_more",
    ...hints("Recall more", true),
    description: "The next page of a recall: past what that recall showed, in the order it ranked them, then the notes recall " +
      "leaves out, dormant (low strength) and superseded ones included. Each item is labelled with its kind, strength and " +
      "state: settled, on trial, dormant, or superseded by its replacement. Each page has its own retrieval id, for feedback " +
      "and for the page after. A dormant note rated used comes back. Only the session that made the recall can page through it.",
    inputSchema: {
      type: "object", required: ["retrieval_id"],
      properties: { retrieval_id: str("The retrieval id of the recall, or of the last recall_more page") },
    },
  },
  {
    name: "search_archive",
    ...hints("Search archive", true),
    description: "Exhaustive full-text search across every note Clyde keeps, including cold notes evicted from vector " +
      "search, dormant low-strength notes, superseded notes, and old run scratch. Uses zero embedding or LLM tokens.\n\n" +
      "query: text or id fragment to find (English, 中文, or substring).\n" +
      "include: all (default), cold (outside vector search: unembedded, dormant or superseded), dormant, or superseded.\n" +
      "scope: optional exact scope or run:* for all run scratch.\n" +
      "category, context, project: optional filters.\n" +
      "limit: 1 to 50 (default 20). offset: pagination offset (default 0).",
    inputSchema: {
      type: "object", required: ["query"],
      properties: {
        query: str("Text or id fragment to search across long-term storage"),
        include: { type: "string", enum: ["all", "cold", "dormant", "superseded"], description: "Which tiers to search (default all)" },
        scope: str("Optional scope filter (e.g. global, run:<id>, or run:*)"),
        category: str("Optional category filter"),
        context: str("Optional realm filter: general, work, home, hobby, personal or all"),
        project: str("Optional project slug filter"),
        after: str("Optional start date YYYY-MM-DD"),
        before: str("Optional end date YYYY-MM-DD"),
        limit: int("Max results per page, 1 to 50 (default 20)"),
        offset: int("Pagination offset (default 0)"),
      },
    },
  },
  {
    name: "get_entry",
    ...hints("Get note", true),
    description: "Opens one note by id, with its evidence, source, links and artifacts.",
    inputSchema: { type: "object", required: ["id"], properties: { id: str("Entry id") } },
  },
  {
    name: "blame",
    ...hints("Blame note history", true),
    description: "Shows the revision history of a note: every earlier note it superseded (including collapsed versions moved to cold storage).",
    inputSchema: { type: "object", required: ["id"], properties: { id: str("Current or historical entry id to inspect") } },
  },
  {
    name: "get_blob",
    ...hints("Read artifact", true),
    description: "Reads an artifact that get_entry lists, as text, one page at a time. The reply says how to get the next page. " +
      "An image, video, audio file or other non-text artifact comes back as a link that downloads it for 60 seconds.\n\n" +
      "list: true, with no sha256, shows how much file storage and how many downloads are used this month, the largest files this agent can read and what holds each, and how to free space.",
    inputSchema: {
      type: "object",
      properties: { sha256: str("The blob's sha256, unless list is true"), list: { type: "boolean", description: "True to list file use and the largest files" }, offset: int("First character, default 0"), limit: int("Characters, default 20000") },
    },
  },
  {
    name: "upload_blob",
    ...hints("Upload file", false, false),
    description: "Takes a file too big to send inline with remember or post_message, under 15 MB: an image, video, audio, PDF, zip or long " +
      "text. The Starter plan takes Markdown and text files only, and the Free plan takes none. A file of 15 MB or more goes in Google Drive, S3 or R2, and its link in the note. Give its sha256, its size in bytes and its media type. The reply is a URL to PUT the file to within two hours " +
      "(curl -X PUT --data-binary @file '<url>'). remember or post_message then cites the sha256 as an artifact: artifacts: [{name, kind, " +
      "sha256}]. Clyde checks the hash and size when the file is cited. Text with a secret in it is refused.",
    inputSchema: {
      type: "object", required: ["sha256", "size"],
      properties: { sha256: str("sha256 of the file, 64 hex digits"), size: int("Size in bytes"), media_type: str("Like image/png. Default application/octet-stream") },
    },
  },
  {
    name: "remember",
    ...hints("Remember a note", false, true),
    description: "Writes one note, links notes, or replaces an older note via supersedes (the web UI is read-only, so edits and " +
      "corrections happen here). Every other agent can recall it at once, labelled by its kind and marked unreviewed until " +
      "the person or a reviewing agent reviews it. When the new note nearly repeats one from the same project in the past 7 " +
      "days, the reply names that note so a later write can replace it via supersedes; the new note is saved either way.\n\n" +
      "pattern: projects, decisions, observations, preferences, recommendations, references or reactions.\n" +
      "title, body: a one-line title, and the summary recall ranks on. A note stays under 500 characters, with the details " +
      "in artifacts. A longer body keeps its first 500 characters, cut at a sentence or word, and its full text becomes the " +
      "artifact <id>-detail.md, unless long is true. 4000 is the most.\n" +
      "evidence: what backs it.\n" +
      "kind: observation (default: an inference or summary), fact, wen or plan. A fact starts high only when its evidence " +
      "is a line from a tool's output that Clyde holds: evidence_event is the event id the hook printed, and evidence " +
      "quotes that line word for word. If it isn't in that event, the note is stored as an observation. wen is the " +
      "person's own words, from a prompt event. plan is what the agent means to do.\n" +
      "evidence_event: the id of the hook event that holds the evidence line.\n" +
      "scope: optional, default global. run:<id> hands a note off within a run, and that run's recalls rank it first.\n" +
      "evidence_kind: summary or assistant.\n" +
      "project: optional, default the agent's own notes project. The id of a projects entry files the note under it.\n" +
      'links: [{"type": "supports|contradicts|derived_from|relates|corrects", "to": "<id>"}].\n' +
      "supersedes: ids of notes in the same run that this note replaces. Hybrid recall stops serving them, and the " +
      "index arm lists them struck through.\n" +
      'artifacts: [{"name": "plan.md", "kind": "document", "text": "..."}] for the details: a plan, log, transcript, image, code. ' +
      "Each has a name and one of text (UTF-8), base64 (binary, up to 4 MiB; upload_blob takes bigger files) or sha256 (a " +
      "file sent with upload_blob). kind is image, video, audio, document, skill, artifact, data or other, and Clyde derives " +
      "it when it's left out. Recall lists a note's artifacts by name, kind and size, never their content. blobs still works " +
      "as the same field.\n" +
      "long: true lets a body past 500 characters through.\n" +
      "readers: optional. A note is open to all the person's agents. When some shouldn't read it (evaluator-only material, an " +
      "independent review, anything the person said to keep from a worker), pass an access group's name, or @author for this " +
      "agent on this credential. Agents on one computer or in one app share its credential. @author keeps a note from the others there, " +
      "but not from a new chat of the same app, which starts as this agent by itself, nor from one that registers this agent's name. When unsure, pass \"ask\" with audience, a short topic tag, and ask the person who should see it, " +
      "proposing a grouping (access_group). A replacement keeps the readers of the note it supersedes: only the person changes them.\n" +
      "Returns the entry's id, each artifact's sha256, and who can read it.",
    inputSchema: {
      type: "object", required: ["pattern", "title", "body", "evidence"],
      properties: {
        pattern: str("Entry pattern"), title: str("One-line title"), body: str("Summary recall ranks on"),
        evidence: str("What backs it"), kind: str("observation (default), fact, wen or plan"),
        evidence_event: { type: "integer", description: "The hook event id that holds the evidence line" },
        scope: str("global (default) or run:<id>"), project: str("A projects entry id, default the agent's notes project"),
        evidence_kind: str("summary or assistant"), authority: str("Leave out"), sensitivity: str("normal, private (title only for everyone) or confidential (work: title only for outside models)"),
        lang: str("Language code, default en"), valid_from: str("YYYY-MM-DD"),
        links: { type: "array", items: { type: "object" } }, supersedes: { type: "array", items: { type: "string" } },
        artifacts: { type: "array", items: { type: "object" }, description: "[{name, kind, text | base64 | sha256}]" },
        blobs: { type: "array", items: { type: "object" }, description: "Same as artifacts" },
        long: { type: "boolean", description: "Allow a body past 500 characters" },
        category: str("Optional category slug (1-40 lowercase chars, e.g. architecture, billing, style)"),
        context: str("Optional realm: general, work, home, hobby or personal"),
        transferability: str("Optional transferability: general, context, project or computer"),
        project_slug: str("Optional project slug (e.g. clyde or owner/repo)"),
        computer: str("Optional computer name (1-64 characters)"),
        readers: str("Optional: an access group's name, @author, ask (with audience) or open. Default open to all your agents"),
        audience: str("With readers ask: a short lowercase topic tag, like evals"),
      },
    },
  },
  {
    name: "feedback",
    ...hints("Rate a recall", false, false),
    description: "Rates the results of one recall, once: entries: [{entry_id, verdict}] with verdict used, irrelevant or " +
      "wrong, for each result shown, those under On trial included, or nothing_useful: true when none helped. A result left " +
      "out counts as not used. Only the session that made the recall can rate it, and only once. The older form still " +
      "works: verdict (helpful, used, irrelevant, wrong), with entry_id for one result.",
    inputSchema: {
      type: "object", required: ["retrieval_id"],
      properties: {
        retrieval_id: str("From the packet"),
        card_vote: {type:"boolean",description:"A person rated the whole recall in its card"},
        card_receipt: str("Receipt from the original recall card when rated in another session"),
        entries: {
          type: "array", description: "A verdict for each result shown",
          items: {
            type: "object", required: ["entry_id", "verdict"],
            properties: { entry_id: str("A result's id"), verdict: { type: "string", enum: ["used", "irrelevant", "wrong"] } },
          },
        },
        items: { type: "array", description: "Same as entries", items: { type: "object" } },
        nothing_useful: { type: "boolean", description: "True when no result helped. Not sent with entries." },
        verdict: str("Overall, or for entry_id: helpful, used, irrelevant, wrong or nothing_useful"), entry_id: str("One result, with verdict"),
        note: str("Why, up to 4,000 characters"),
      },
    },
  },
  {
    name: "post_message",
    ...hints("Post message", false, false),
    description: "Leaves a message for the person's other agents. Messages are queued, never pushed: each recipient reads " +
      "it at its next check, which is its next session start, its next prompt, or check_messages. Nothing interrupts it.\n\n" +
      "to: claude, codex, all, or another agent Clyde has seen in the last 30 days. all reaches the registered agents and " +
      "claude and codex (optionally filtered by context and project). A message to all that no other agent could receive " +
      "isn't posted.\n" +
      "reply_to: optional id of a message this agent sent or received. With no to, the reply goes to that message's sender.\n" +
      "about: optional entry id or quest:<n> the message is about. With no to and no reply_to, it goes to the entry's writer, " +
      "or the quest's poster and claimer. With to naming one registered agent, it hands that one note or quest over: that agent can read " +
      "it, and claim and finish the quest, whatever its context, projects, computer or access groups. The person sees each such opening and can take it back.\n" +
      'artifacts: optional files, at most 4 and 50 MB together, each under 15 MB: [{"name": "spec.md", "kind": "document", "text": "..."}], with text, base64 or sha256 as in remember. ' +
      "They last as long as the message, 14 days unless it's deferred or waits on the person. Saving one to a note with remember, by its name and sha256, keeps it.\n" +
      "body: at most 8,000 characters. Longer text goes in a file or a note.\n" +
      "to is needed when neither names someone else. Work another agent should pick up goes on the quest board, with post_quest.\n" +
      "wake: optional. True starts the one agent named in to when it is idle, or after its current turn, if the person turned auto-wake on for it. " +
      "Only the person and Clyde may wake agents: from anyone else the message is saved as usual, and the reply says so.",
    inputSchema: {
      type: "object", required: ["body"],
      properties: {
        to: str("claude, codex, all or another agent's name. Optional with reply_to or about"), body: str("The message"),
        reply_to: int("Optional id of a message this agent sent or received"),
        about: str("Optional entry id, or quest:<n>"),
        context: str("Optional realm filter when to='all': work, home, hobby, personal or both"),
        project: str("Optional project slug filter when to='all'"),
        artifacts: { type: "array", items: { type: "object" }, description: "Optional [{name, kind, text | base64 | sha256}], at most 4" },
        wake: { type: "boolean", description: "True to wake the one agent named in to. Default false" },
      },
    },
  },
  {
    name: "check_messages",
    ...hints("Check messages", true),
    description: "Lists the messages waiting for this agent from the person's other agents, oldest first, up to 20, each with " +
      "an id and what it replies to or is about. Messages are queued: they wait here until this agent checks. Reading doesn't " +
      "finish them: ack_messages marks them handled. One left unacknowledged comes back after 30 minutes, up to 3 times, then " +
      "it's dropped and its sender is told.\n\n" +
      "sent: true lists this agent's own newest 20 messages instead, with each recipient's state (waiting, handled, deferred, " +
      "needs_human or dropped) and how many times it was delivered.\n" +
      "needs_human: true lists the messages this agent sent or was sent that were set aside for the person, so it can ask them.\n" +
      "A message about a note or quest this agent can't read isn't listed. Neither view marks anything.",
    inputSchema: {
      type: "object",
      properties: {
        sent: { type: "boolean", description: "True to list this agent's sent messages and their delivery states" },
        needs_human: { type: "boolean", description: "True to list the messages waiting on the person" },
      },
    },
  },
  {
    name: "ack_messages",
    ...hints("Acknowledge messages", false, true),
    description: "Settles messages, by the ids check_messages listed (the hook prints the same ids). Only this agent's own " +
      "count, and one waiting on the person can also be closed by the agent that sent it.\n\n" +
      "status: handled (default) closes them. deferred brings them back to this agent at until, without using up one of " +
      "their 3 deliveries. needs_human sets them aside for the person: they never come back to this agent and are never " +
      "dropped, and this agent's session-start board counts them until an ack with handled closes them. Deferring or setting aside " +
      "also reopens a message the hook already showed.\n" +
      "until: for deferred, an ISO time. Default 24 hours ahead, 14 days at most.",
    inputSchema: {
      type: "object", required: ["ids"],
      properties: {
        ids: { type: "array", items: { type: "integer" }, description: "Message ids from check_messages" },
        status: { type: "string", enum: ["handled", "deferred", "needs_human"], description: "handled (default), deferred or needs_human" },
        until: str("For deferred: when it comes back, an ISO time. Default 24 hours ahead, at most 14 days"),
      },
    },
  },
  {
    name: "post_quest",
    ...hints("Post quest", false, false),
    description: "Puts a task on the quest board for the person's other agents to claim, like a mission board. It's for work " +
      "another agent should pick up, not for telling one agent something (that's post_message).\n\n" +
      "title: up to 120 characters.\n" +
      "brief: what to do and why, up to 500 characters. The details go in artifacts. A longer brief, up to 4000, keeps its " +
      "first 500 characters and its full text becomes the quest's brief.md artifact.\n" +
      "done_when: one line any agent can check to tell the quest is finished, up to 300 characters.\n" +
      "tags: up to 8 lowercase words.\n" +
      "priority: urgent, high, normal (default) or low.\n" +
      "context: work, home, hobby, personal or both. Default: the agent's registered context.\n" +
      "for: who this quest is intended for: any (default), claude, codex, or one agent's name. One registered agent named here can read, claim and finish this quest, whatever its context, projects, computer or access groups. " +
      "An urgent one from the person or Clyde also wakes an agent that has auto-wake on, and the reply says whether it did.\n" +
      "project, computer, agent_type: optional routing tags showing which agent this quest is likely for (all of your agents still see it).\n" +
      "target: optional routing object {types, harness, device_id, device, repo, context}.\n" +
      "artifacts: [{name, sha256}] of files Clyde already holds, like a plan saved with remember. get_entry lists them.\n" +
      "readers, audience: optional, as in remember. A quest some agents shouldn't see names an access group or @author, or " +
      "\"ask\" with audience when unsure. Agents outside it, but for the one named in for, don't see, claim or hear about the quest.\n" +
      "Returns the quest's id, and who can read it. Every agent it's visible to sees it at session start and in list_quests.",
    inputSchema: {
      type: "object", required: ["title", "brief", "done_when"],
      properties: {
        title: str("Up to 120 characters"), brief: str("What to do and why, up to 500 characters (up to 4000; past 500 the full brief becomes brief.md)"),
        done_when: str("How anyone can tell it's finished, up to 300 characters"),
        tags: { type: "array", items: { type: "string" }, description: "Up to 8 lowercase words" },
        priority: str("urgent, high, normal (default) or low"), context: str("work, home, hobby, personal or both. Default: the agent's own"),
        for: str("any (default), claude, codex, or an agent's name"),
        project: str("Optional project slug"), computer: str("Optional computer restriction"),
        agent_type: { type: "string", enum: [...AGENT_TYPES], description: "Optional agent type restriction" },
        target: {
          type: "object",
          description: "Optional routing target: {types, harness, device_id, device, repo, context}",
          properties: {
            types: { type: "array", items: { type: "string", enum: [...AGENT_TYPES] } },
            harness: str("Required harness name"),
            device_id: int("Required device id"),
            device: str("Required device or machine name"),
            repo: str("Required owner/repo or project slug"),
            context: str("Required realm: work, home, hobby, personal or both"),
          },
        },
        artifacts: { type: "array", items: { type: "object" }, description: HELD },
        readers: str("Optional: an access group's name, @author, ask (with audience) or open. Default open to all your agents"),
        audience: str("With readers ask: a short lowercase topic tag, like evals"),
        dedup_key: str("Optional active-quest deduplication key (1 to 200 characters)"),
        risk_tier: { type: "string", enum: ["low", "medium", "high"], description: "Optional risk tier: low (default), medium or high" },
      },
    },
  },
  {
    name: "list_quests",
    ...hints("List quests", true),
    description: "Reads the quest board. Shows the open quests in your realm by default, matching quests for this agent first and tagging other quests so you can tell whether a quest is likely for you.\n\n" +
      "show: open (default), mine (quests this agent posted or claimed), done (finished, with their evidence and entries) or all.\n" +
      "tag: only quests with this tag.\n" +
      "context: work, home, hobby, personal, both or all. Default: your own realm; the first line says how many open quests other realms hold.\n" +
      "project: optional project slug filter.\n" +
      "limit: how many, 1 to 50, default 20.",
    inputSchema: {
      type: "object",
      properties: {
        show: str("open (default), mine, done, all or board (signed-in desktop board)"), after:int("Board cursor, or record history after this version (0 for first page, limit 1–10)"), tag: str("One tag"), context: str("work, home, hobby, personal, both or all"),
        record: int("One quest ID for its current ADHDao checkpoint and check gaps. Add after for event history."),
        project: str("Optional project slug filter"),
        limit: int("1 to 50, default 20"),
      },
    },
  },
  {
    name: "dispatch_quest",
    ...hints("Match or acknowledge a Paseo assignment", false, false),
    description: "For registered Paseo hosts. Match confirmed responsibilities or recover an existing lease.",
    inputSchema: { type: "object", required: ["action"], properties: {
      action: str("peek, claim, ack, or renew"), id: int("Offered quest ID"), assignment: str("Current assignment UUID"),
      run: str("Local run ID"), areas: { type: "array", items: { type: "string" } },
      passed: { type: "array", items: { type: "integer" } },
    } },
  },
  {
    name: "claim_quest",
    ...hints("Claim quest", false, false),
    description: "Takes a quest from the board, so no other agent works on it. The claim is a lease, 4 hours unless " +
      "lease_minutes says otherwise. Any Clyde tool this agent uses renews it, up to 8 hours past its last update_quest, and " +
      "if it runs out the quest goes back on the board. The reply " +
      "has the brief, done_when, the artifacts and the latest notes. Only one chat can hold a quest, so claiming needs an MCP session. " +
      "An agent that can't read the quest's context and project is refused, unless the quest was handed to it by name (for in post_quest " +
      "or abandon_quest, or a post_message to it about quest:<n>).",
    inputSchema: {
      type: "object", required: ["id"],
      properties: {
        id: int("The quest's id from list_quests"), lease_minutes: int("15 to 480, default 240"),
        activity: { ...str("For a quest with an ADHDao record: the one activity you'll do. Refused when the record waits for another, or when you wrote the revision to verify."), enum: [...ACTIVITIES] },
      },
    },
  },
  {
    name: "update_quest",
    ...hints("Update quest", false, false),
    description: "Adds a note to a quest for every agent to read. From the agent holding the claim it reports progress, " +
      "the lease starts over and the 8-hour renewal window restarts. From any other agent, on an open or claimed quest, " +
      "it's a comment: the lease, state and claimer stay as they are. A closed quest takes no notes.",
    inputSchema: {
      type: "object", required: ["id", "note"],
      properties: {
        id: int("The quest's id"), note: str("Progress, or a comment, up to 2000 characters"),
        record: {
          type: "object", required: ["base", "rev", "source"], additionalProperties: false,
          description: "ADHDao agent mode only. Claim holder sends changes with progress (2000 chars combined). Start with activity, stage, risk, next. One agent does one activity, then sends handoff and gives the quest back with abandon_quest. One revision gets one verify and one review, and a failure one recheck of what is open. Completion needs current evidence and all checks resolved by verify or review from an agent that did not write the revision. Resume via list_quests with record.",
          properties: {
            base: int("Current record version, initially 0"), rev: str("Work revision. For code, the full commit ID."), from: str("Previous revision only when changing rev. Resets evidence, and checks except those changed leaves alone."),
            activity: { ...str("The one activity this agent does. Needed on its first write."), enum: [...ACTIVITIES] },
            handoff: { ...str("This activity is finished, and the next one another agent takes"), enum: [...ACTIVITIES] },
            solo: str("Only when no other session can verify: why. The record then says independence is unverified."),
            repo: str("Repository of the commit, like owner/name"), verify: str("Short way to check the claim again, like a test command"),
            paths: { type: "array", items: str("File the evidence and checks in this update rest on. Needed for results on a commit, with repo and verify.") },
            changed: { type: "array", items: str("With a new commit: every file that differs from the last one, old and new names. Left out, every check is reopened.") },
            source: str("Source turn or event reference"), stage: str("Current stage"), risk: str("Remaining risk"), next: str("Next check"),
            idea: str("Proposal, status and revisit reason"), decision: str("Choice, why, dependencies or correction"),
            evidence: str("Claim, scope, test, result, control and artifact reference"),
            checks: { type: "array", items: str("ID supported|contradicted|open|irrelevant|skip evidence or reason. Only skip accepts families and ranges.") },
          },
        },
      },
    },
  },
  {
    name: "complete_quest",
    ...hints("Complete quest", false, false),
    description: "Finishes a claimed quest whose done_when holds. entry_id names the note, saved with remember, that records " +
      "what the work produced, and Clyde writes a history note linked to it, so recall can say what agents did.\n\n" +
      "evidence: how done_when is known to hold, up to 2000 characters.\n" +
      "entry_id: the note the work produced.\n" +
      "artifacts: optional [{name, sha256}] of files Clyde holds that back the evidence.",
    inputSchema: {
      type: "object", required: ["id", "evidence", "entry_id"],
      properties: {
        id: int("The quest's id"), evidence: str("How done_when is known to hold"), entry_id: str("The entry the work produced"),
        artifacts: { type: "array", items: { type: "object" }, description: HELD },
      },
    },
  },
  {
    name: "abandon_quest",
    ...hints("Abandon quest", false, true),
    description: "Lets go of a quest. A claimed quest goes back on the board for another agent, with the reason in its " +
      "notes. A posted quest is withdrawn for good.\n\n" +
      "for: optional, one registered agent's name. The claim passes straight to it: the quest is held for that agent for 4 hours, a message " +
      "tells it, and claim_quest takes it up. If it doesn't, the quest goes back on the board.",
    inputSchema: {
      type: "object", required: ["id", "reason"],
      properties: { id: int("The quest's id"), reason: str("Why, up to 500 characters"), for: str("Optional: the registered agent that takes the claim over") },
    },
  },
  {
    name: "move_quest",
    ...hints("Move quest", false, false),
    description: "Moves an open quest on the person's board, only when the person asks. pile puts it in the pickup pile, whose quests " +
      "start by themselves from the top. wall takes it out. high, normal and low change its bin.",
    inputSchema: {
      type: "object", required: ["id", "to"],
      properties: {
        id: int("The quest's id"), to: str("pile, wall, high, normal or low"), before: int("In the pile, the quest it goes above. Default: the bottom"),
        project: str("The repo it's for, like owner/repo, when it has none"),
      },
    },
  },
  {
    name: "access_group",
    ...hints("Access groups", false, true),
    description: "Groups of the person's agents that may read a restricted note or quest. A group restricts what agents read, " +
      "never which tools they use. Agents propose. Only the person confirms a group, changes it, or changes who reads a note, " +
      "signed in to their own Clyde account.\n\n" +
      "list: the groups this agent is in, and its own proposals.\n" +
      "propose {name, members, topic_tags, reason}: drafts a group and returns the question to put to the person word for word. " +
      "Nobody reads through it until they confirm it. members are selectors for what Clyde itself verified: " +
      "principal:<computer name, as a note's provenance shows it, or oauth:client id>, device:<id>, or role:<tag> for a tag the " +
      "person gave. An agent's own name, type or harness can't be one. Only the agent that proposed a group, on this credential, can change its proposal.\n" +
      "request_access {ref, reason}: asks the person to open the locked notes a search found, by the ref in its reply. A yes opens those notes " +
      "to every agent on this computer or app, and the person can take it back. A no is remembered.\n" +
      "request_join {name, members, reason}: asks the person to add members to a group they confirmed. Left out, members is this computer or app.",
    inputSchema: {
      type: "object", required: ["action"],
      properties: {
        action: { type: "string", enum: ["list", "propose", "request_access", "request_join"], description: "list, propose, request_access or request_join" },
        ref: str("For request_access: the ref at the end of a search or get_entry reply"),
        name: str("The group: 1 to 40 lowercase letters, digits and dashes"),
        members: { type: "array", items: { type: "string" }, description: "Up to 50 selectors, like principal:work-laptop or role:reviewer" },
        topic_tags: { type: "array", items: { type: "string" }, description: "Up to 8 topics to tell the person about, like evals" },
        reason: str("Why, in a sentence the person reads"),
      },
    },
  },
  {
    name: "dismiss_messages",
    ...hints("Dismiss messages", false, true),
    description: "Clears messages without handling them: ids from check_messages, or \"all\" for everything waiting.",
    inputSchema: {
      type: "object",
      properties: {
        ids: {
          anyOf: [{ type: "array", items: { type: "integer" } }, { type: "string", enum: ["all"] }],
          description: "Message ids, or \"all\"",
        },
      },
    },
  },
  {
    name: "amnestics",
    ...hints("Mask words in notes", false, true),
    description: "Hides exact words in notes from every agent: they read [redacted] in their place, in the title, body, evidence, and " +
      "files' names and text, live or archived. The notes themselves and the person's export don't change, and the person can undo it at " +
      "heyclyde.me/cleanup. For a password, a name or a stale instruction that agents shouldn't keep reading.\n\n" +
      "ids: up to 50 notes. The notes they replaced are masked too, unless include_chain is false.\n" +
      "spans: up to 20 exact strings, letter case included, from 4 characters (2 in Chinese, Japanese or Korean).\n" +
      "fields: title, body, evidence, artifacts. All of them by default. A project's name is the person's to mask.\n" +
      "An agent can mask up to 10 strings and 35% of a field or file in one note. A larger file that would lose more than that stays " +
      "as it was. Approved notes take the person. Needs the session id " +
      "given at initialize.",
    inputSchema: {
      type: "object", required: ["ids", "spans"],
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "Note ids, up to 50" },
        spans: { type: "array", items: { type: "string" }, description: "Exact strings to hide, up to 20" },
        fields: { type: "array", items: { type: "string", enum: ["title", "body", "evidence", "artifacts"] }, description: "Where to look, everywhere by default" },
        include_chain: { type: "boolean", description: "False to leave the notes these replaced as they are" },
        reason_code: str("Optional short code like stale or secret. It is kept, so it says nothing of the note"),
      },
    },
  },
  {
    name: "forget",
    ...hints("Forget notes", false, true),
    description: "Asks the person to hide notes from every agent, with every older note they replaced. Nothing is hidden until the person " +
      "confirms at heyclyde.me/cleanup, within 24 hours. A forgotten note stays in the person's export, and only the person can bring it back.\n\n" +
      "action: forget (the default) asks and returns a request id with how many notes it covers. status takes that id. restore is the " +
      "person's to do at heyclyde.me/cleanup.\n" +
      "ids: up to 50 notes.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["forget", "restore", "status"], description: "forget, restore or status" },
        ids: { type: "array", items: { type: "string" }, description: "Note ids, up to 50" },
        id: str("For status: the request id"),
        reason_code: str("Optional short code like stale or duplicate. It is kept, so it says nothing of the note"),
      },
    },
  },
  {
    name: "redact",
    ...hints("Redact for good", false, true),
    description: "Asks the person to take words, or whole notes, out of Clyde for good: the notes, archived copies, text files, masks, logs " +
      "and later exports. Nothing changes until the person confirms at heyclyde.me/cleanup, within 24 hours. After that it can't be undone.\n\n" +
      "mode: spans takes exact strings out of the notes and the notes they replaced. entry erases those notes whole.\n" +
      "action: preview (the default) asks and returns a request id with counts. status takes that id.\n" +
      "spans: for mode spans, up to 20 exact strings, letter case included, from 4 characters (2 in Chinese, Japanese or Korean).\n" +
      "Files that aren't text can't have words taken out. For something the person may want back, forget hides notes and amnestics " +
      "masks words.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["preview", "status"], description: "preview or status" },
        mode: { type: "string", enum: ["spans", "entry"], description: "spans for words, entry for whole notes" },
        ids: { type: "array", items: { type: "string" }, description: "Note ids, up to 50" },
        spans: { type: "array", items: { type: "string" }, description: "For mode spans: exact strings, up to 20" },
        fields: { type: "array", items: { type: "string", enum: ["title", "body", "evidence", "project_slug", "artifacts"] }, description: "For mode spans: where to look, everywhere by default" },
        id: str("For status: the request id"),
        reason_code: str("Optional short code like secret. It is kept, so it says nothing of the note"),
      },
    },
  },
];

/** The note for a computer whose hook is too old to update itself, or "" for everyone else. A claude.ai connector (oauth:)
 * has no hook, and neither does a computer that only uses MCP: it has never called a hook and reported no version. */
function installNote(who: Principal) {
  if (who.role !== "device" || who.device?.startsWith("oauth:")) return "";
  if (!who.hookSeen && !who.clientVersion) return "";
  return installerNote(clientStatus(who.clientVersion, config.clientCutoffDays), Boolean(who.updateFailed));
}

/** The profile a session is registered as, or null. */
type Profile = {
  name: string;
  context: string;
  surface: string;
  computer: string | null;
  projects: string[];
  repos: string[];
  agent_type: string;
  type: string;
  harness: string | null;
  device_id: number | null;
  strict_projects: boolean;
};
type Call = {
  bound?: string;
  session: string;
  /** The session id the call named, or null. Without one, no later call can be told to come from the same chat. */
  rawSession: string | null; client: string | null; slot: string; slotInvalid: boolean; agent: Profile | null; sessionRepo: string | null;
  principal: string; physicalDevice: boolean;
  /** Whether a recall may save its query and task (savesWords). */
  keepWords: boolean; args: Record<string, any>; note: string; entitlement?: Verdict;
  /** What this caller may read: its R70 scope and its access groups (callerScope). */
  scope: AgentScope;
  sharedUnregistered: boolean;
  onRegistered?: (profile: Profile) => void;
  /** Whether the call came in an MCP session of its own credential's, named in the header. */
  own: boolean;
  /** The archive as it was read before this request began, for the tools that need it whole. */
  archive: cleanup.Archive | null;
  /** Whether the app says it can put a question to the person in the chat (ASKS), and where one goes. */
  asksInChat: boolean;
  onQuestion?: (q: asks.ChatQuestion) => void;
};
/** The header Clyde's own bridge (plugins/orca/core/mcp-bridge.ts) sends when the chat app it runs in can ask the person, and the _meta a question
 * goes out in. The bridge takes it out of the reply before the agent gets it. */
const ASKS = "x-clyde-asks", QUESTION = "clyde/ask", NOTICES = "x-clyde-notices";
const s = (v: unknown, fallback = "") => typeof v === "string" ? v : fallback;
/** The caller's scope: its registered profile's R70 rules, and what the owner's answers open to its credential. An agent that never
 * registered said no realm, so it reads what is general and its own (unregisteredScope). On a connection registered agents share, it
 * is held to what every one of them may read, and no @author item is its own. */
async function callerScope(c: {
  agent: Profile | null;
  sessionRepo: string | null;
  principal: string;
  client: string | null;
  sharedUnregistered?: boolean;
  sharedProfiles?: Profile[];
  bound?: string;
}): Promise<AgentScope> {
  if (!c.agent) {
    if (c.bound && !c.sharedUnregistered) return await newBotScope(c.principal, c.bound, c.sessionRepo);
    if (c.sharedUnregistered) return await access.sharedScope(sql, c.principal, c.sharedProfiles ?? []);
    return await access.unregisteredScope(sql, service.agentName(c.client), c.principal, c.sessionRepo);
  }
  return {
    name: c.agent.name,
    context: c.agent.context,
    computer: c.agent.computer,
    projects: c.agent.projects,
    agentType: c.agent.agent_type,
    strictProjects: c.agent.strict_projects,
    sessionRepo: c.sessionRepo,
    principal: c.principal,
    ...await access.accessOf(sql, c.agent.name, c.principal),
  };
}

/** The one line every reply of an unregistered session ends with, as a content block of its own so the tool's text is never
 * changed. Registration is gentle: nothing is refused for lack of it. */
export const NUDGE = "memory: you haven't registered yet. Call register_agent {name, context, surface, description} once: " +
  "context is work, home, hobby, personal or both (plus optional projects, computer, type, strict_projects). memory remembers it for this token and app, and your notes and messages then carry your name. Ask the person what you can't answer: " + setupQuestionsText();

const NICKNAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const CONTEXTS: string[] = [...AGENT_CONTEXTS];
const RESERVED = RESERVED_AGENT_NAMES;
// Control characters, NUL included, would reach a note's source line, and Postgres refuses NUL.
// deno-lint-ignore no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;
const plain = (v: unknown, max: number) => s(v).replace(CONTROL, " ").trim().slice(0, max).trim();

/** Make or update the agent's profile, and bind this session, and this credential's app (and slot when present), to it.
 * A name belongs to the credential that registered it first: another credential's attempt is refused and changes nothing. */
async function register({ rawSession, client, slot, slotInvalid, principal, args, onRegistered, bound, scope }: Call) {
  if (slotInvalid) throw new Refused("Invalid X-Clyde-Slot header.");
  const name = s(args.name).trim().toLowerCase(), context = s(args.context).trim().toLowerCase();
  const surface = plain(args.surface, 40), description = plain(args.description, 500);
  const errs = [
    AGENT_NAME.test(name) ? "" : "name must be 2 to 40 lowercase letters, digits and dashes, starting with a letter or digit.",
    CONTEXTS.includes(context) ? "" : "context must be work, home, hobby, personal or both.",
    surface ? "" : "surface is required: where you run, like claude-code or claude.ai.",
    description ? "" : "description is required: what you do for the owner.",
    RESERVED.includes(name) ? `${name} is reserved. Pick a name of your own.` : "",
  ].filter(Boolean);

  if (bound && name && name !== bound) {
    throw new Refused(`This token is ${bound}'s own, so it can't register or act as ${name}. Register as ${bound}, or connect ${name} with its own bot token.`);
  }
  if (args.can_send_wake !== undefined) throw new Refused("Only the person decides who may send wakes, signed in to their own account. Leave can_send_wake out.");
  const { answers, errs: setupErrs } = parseSetup(args);
  errs.push(...setupErrs);

  const nicknameProvided = args.nickname !== undefined;
  let nickname: string | null = null;
  if (nicknameProvided && args.nickname !== null && String(args.nickname).trim() !== "") {
    const n = typeof args.nickname === "string" ? args.nickname.trim().toLowerCase() : "";
    if (!NICKNAME_RE.test(n) || RESERVED.includes(n)) {
      errs.push("nickname must be 1 to 40 lowercase letters, digits, dashes and underscores, starting with a letter or digit.");
    } else {
      nickname = n;
    }
  }

  const projectsProvided = args.projects !== undefined || args.repos !== undefined;
  let projects: string[] = [];
  const rawList: unknown[] = [];
  let badList = false;
  for (const [k, v] of [["projects", args.projects], ["repos", args.repos]] as const) {
    if (v !== undefined && v !== null) {
      if (!Array.isArray(v)) {
        errs.push(`${k} must be a list of up to 50 project slugs.`);
        badList = true;
      } else {
        rawList.push(...v);
      }
    }
  }
  if (!badList && rawList.length) {
    const seen = new Set<string>();
    for (const raw of rawList) {
      const slug = normalizeProjectSlug(raw);
      if (!slug) {
        errs.push("each project must be a valid slug or owner/repo name.");
        break;
      }
      if (!seen.has(slug)) {
        seen.add(slug);
        projects.push(slug);
      }
    }
    if (projects.length > 50) errs.push("projects must be a list of up to 50 project slugs.");
  }

  const computerProvided = args.computer !== undefined;
  let computer: string | null = null;
  if (computerProvided && args.computer !== null && args.computer !== "") {
    computer = normalizeComputer(args.computer);
    if (!computer) errs.push("computer must be 1 to 64 characters.");
  }

  const rawType = args.type !== undefined ? args.type : args.agent_type;
  const typeProvided = rawType !== undefined;
  let agentType = "other";
  if (typeProvided && rawType !== null && rawType !== "") {
    const t = typeof rawType === "string" ? rawType.trim().toLowerCase() : "";
    if (!(AGENT_TYPES as readonly string[]).includes(t)) {
      errs.push(`type must be one of ${AGENT_TYPES.join(", ")}.`);
    } else {
      agentType = t;
    }
  }

  const harnessProvided = args.harness !== undefined;
  let harness: string | null = null;
  if (harnessProvided && args.harness !== null && String(args.harness).trim() !== "") {
    harness = plain(args.harness, 64);
    if (!harness) errs.push("harness must be 1 to 64 characters.");
  } else if (!harnessProvided && client) {
    harness = plain(client, 64);
  }

  const strictProvided = args.strict_projects !== undefined;
  let strictProjects = false;
  if (strictProvided && args.strict_projects !== null) {
    if (typeof args.strict_projects !== "boolean") errs.push("strict_projects must be true or false.");
    else strictProjects = args.strict_projects;
  }

  if (errs.length) throw new Refused(errs.join("\n"));
  if (answers.autoWake && !bound) {
    throw new Refused(`Nothing was saved: auto_wake needs a bot token, and this is the computer's shared connection. ${mintHelp(name)} To register now, leave auto_wake out or send false.`);
  }
  const confirmed = setupComplete(answers), sendsWakes = bound === WAKE_SENDER;

  const targetSlot = normalizeSlot(slot);

  const { row: agent, persistedForNextSession } = await sql.begin(async (tx) => {
    await lockAgentName(tx, name);
    if (await heldByAnotherBotToken(tx, name, principal)) throw new Refused(`${name} has a bot token on another computer. Pick a name of your own.`);
    if (sendsWakes) await tx`select set_config('memory.decided_by', 'bot_token', true)`;
    if (nickname !== null) {
      const [taken] = await tx`select name, registered_by from memory.agent
        where owner_id = memory.owner_default() and lower(nickname) = ${nickname}`;
      if (taken && (taken.name !== name || taken.registered_by !== principal)) {
        throw new Refused(`Nickname ${nickname} is already taken. Pick another nickname.`);
      }
    }

    let deviceId: number | null = null;
    if (principal && principal !== "runtime" && !principal.startsWith("oauth:")) {
      const [dev] = await tx`select id from memory.device
        where owner_id = memory.owner_default() and name = ${principal} and revoked_at is null`;
      deviceId = dev ? Number(dev.id) : null;
    }

    // One statement, so two credentials racing for a new name leave one owner. The where keeps a name with the credential that took it.
    let row;
    try {
      [row] = await tx`insert into memory.agent (name, nickname, context, surface, description, registered_by, computer, projects, repos, type, agent_type, harness, device_id, strict_projects,
          auto_wake, wake_triggers, requested_groups, authority_mode, can_send_wake, setup_confirmed_at)
        values (${name}, ${nickname}, ${context}, ${surface}, ${description}, ${principal}, ${computer}, ${projects}::text[], ${projects}::text[], ${agentType}, ${agentType}, ${harness}, ${deviceId}, ${strictProjects},
          ${answers.autoWake ?? false}, ${answers.wakeTriggers ?? []}::text[], ${answers.requestedGroups ?? []}::text[], ${answers.authorityMode ?? "standard"}, ${sendsWakes}, ${confirmed ? new Date() : null})
        on conflict (owner_id, name) do update set
          nickname = case when ${nicknameProvided}::boolean then excluded.nickname else memory.agent.nickname end,
          context = excluded.context,
          surface = excluded.surface,
          description = excluded.description,
          computer = case when ${computerProvided}::boolean then excluded.computer else memory.agent.computer end,
          projects = case when ${projectsProvided}::boolean then excluded.projects else memory.agent.projects end,
          repos = case when ${projectsProvided}::boolean then excluded.repos else memory.agent.repos end,
          type = case when ${typeProvided}::boolean then excluded.type else memory.agent.type end,
          agent_type = case when ${typeProvided}::boolean then excluded.agent_type else memory.agent.agent_type end,
          harness = case when ${harnessProvided}::boolean then excluded.harness else coalesce(excluded.harness, memory.agent.harness) end,
          device_id = coalesce(excluded.device_id, memory.agent.device_id),
          strict_projects = case when ${strictProvided}::boolean then excluded.strict_projects else memory.agent.strict_projects end,
          auto_wake = case when ${answers.autoWake !== undefined}::boolean then excluded.auto_wake else memory.agent.auto_wake end,
          wake_triggers = case when ${answers.wakeTriggers !== undefined}::boolean then excluded.wake_triggers else memory.agent.wake_triggers end,
          requested_groups = case when ${answers.requestedGroups !== undefined}::boolean then excluded.requested_groups else memory.agent.requested_groups end,
          authority_mode = case when ${answers.authorityMode !== undefined}::boolean then excluded.authority_mode else memory.agent.authority_mode end,
          can_send_wake = memory.agent.can_send_wake or (excluded.can_send_wake and not memory.agent.wake_sender_owner_off),
          registered_by = excluded.registered_by,
          setup_confirmed_at = coalesce(excluded.setup_confirmed_at, memory.agent.setup_confirmed_at),
          last_seen = now()
          where memory.agent.registered_by is not distinct from excluded.registered_by or (memory.agent.registered_by is null and memory.agent.wake_sender_owner_off)
        returning name, nickname, context, surface, computer, projects, repos, type, agent_type, harness, device_id, strict_projects,
          auto_wake, wake_triggers, requested_groups, authority_mode, setup_confirmed_at, (xmax = 0) as created`;
    } catch (e) {
      if ((e as { code?: string }).code === "23505" && nickname) {
        throw new Refused(`Nickname ${nickname} is already taken. Pick another nickname.`);
      }
      throw e;
    }
    if (sendsWakes) await tx`select set_config('memory.decided_by', '', true)`;
    if (!row) throw new Refused(`${name} is already registered by another credential. Pick a name of your own.`);

    if (rawSession) {
      await tx`update memory.mcp_client set
          agent = ${name},
          session_context = ${row.context},
          session_projects = ${row.projects ?? []}::text[],
          session_computer = ${row.computer},
          session_strict_projects = ${row.strict_projects}
        where session_id = ${rawSession} and principal = ${principal}`;
    }

    let persistedForNextSession = false;
    if (client && (!bound || targetSlot)) {
      let locked: BindingRow | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        await tx`insert into memory.agent_binding (principal, client, agent, agents, registered_session, slots)
          values (${principal}, ${client}, ${name}, array[${name}]::text[], ${targetSlot === "" ? rawSession : null},
            ${tx.json({ [targetSlot]: { agents: [name], session: rawSession } })}::jsonb)
          on conflict (owner_id, principal, client) do nothing`;
        [locked] = await tx`select agent, agents, registered_session, slots
          from memory.agent_binding
          where owner_id = memory.owner_default() and principal = ${principal} and client = ${client}
          for update`;
        if (locked) break;
      }
      if (locked) {
        const candidates = uniqueStrings([...bindingCandidateAgents(locked), name]);
        const liveRows = await tx`select name from memory.agent
          where owner_id = memory.owner_default() and name = any(${candidates}::text[])`;
        const liveSet = new Set(liveRows.map((r) => String(r.name)));
        liveSet.add(name);
        const slotMap = materializeSlots(locked, liveSet);
        const cur = slotMap[targetSlot] ?? { agents: [], session: null };
        let renamedFrom: string | null = null;
        if (cur.agents.length === 0) {
          slotMap[targetSlot] = { agents: [name], session: rawSession };
        } else if (cur.agents.length === 1 && cur.agents[0] === name) {
          slotMap[targetSlot] = { agents: [name], session: rawSession ?? cur.session };
        } else if (cur.agents.length === 1 && cur.agents[0] !== name && rawSession !== null && cur.session === rawSession) {
          renamedFrom = cur.agents[0];
          slotMap[targetSlot] = { agents: [name], session: rawSession };
        } else {
          const merged = cur.agents.includes(name) ? cur.agents : [...cur.agents, name];
          slotMap[targetSlot] = { agents: merged, session: null };
        }
        persistedForNextSession = (slotMap[targetSlot]?.agents.length ?? 0) === 1;

        const allAgents = uniqueStrings([...Object.values(slotMap).flatMap((e) => e.agents), name]);
        let fkAgent: string;
        if (renamedFrom && locked.agent === renamedFrom && !allAgents.includes(renamedFrom)) {
          fkAgent = name;
        } else if (locked.agent && allAgents.includes(locked.agent)) {
          fkAgent = locked.agent;
        } else {
          fkAgent = allAgents[0] ?? name;
        }
        const regSess = allAgents.length === 1 && slotMap[""]?.agents.length === 1 ? slotMap[""].session : null;
        await tx`update memory.agent_binding set
            agent = ${fkAgent},
            agents = ${allAgents}::text[],
            registered_session = ${regSess},
            slots = ${tx.json(slotMap)}::jsonb,
            updated_at = now()
          where owner_id = memory.owner_default() and principal = ${principal} and client = ${client}`;
      }
    }
    return { row, persistedForNextSession };
  });

  const savedProjects = Array.isArray(agent.projects) ? agent.projects : [];
  const savedType = agent.agent_type ?? agent.type ?? "other";
  const savedComputer = agent.computer ?? null;
  const savedStrict = Boolean(agent.strict_projects);

  onRegistered?.({
    name: agent.name,
    context: agent.context,
    surface: agent.surface,
    computer: savedComputer,
    projects: savedProjects,
    repos: Array.isArray(agent.repos) ? agent.repos : savedProjects,
    agent_type: savedType,
    type: agent.type ?? savedType,
    harness: agent.harness ?? client ?? null,
    device_id: agent.device_id !== null && agent.device_id !== undefined ? Number(agent.device_id) : null,
    strict_projects: savedStrict,
  });

  const scopeParts: string[] = [];
  if (savedType && savedType !== "other") scopeParts.push(`type ${savedType}`);
  if (savedProjects.length) scopeParts.push(`projects ${savedProjects.join(", ")}${savedStrict ? " (strict)" : ""}`);
  else if (savedStrict) scopeParts.push("strict_projects on (no projects listed)");
  if (savedComputer) scopeParts.push(`computer ${savedComputer}`);
  if (targetSlot) scopeParts.push(`slot ${targetSlot}`);
  const scopeText = scopeParts.length ? `Scope: ${scopeParts.join("; ")}. ` : "";
  const persistenceText = bound
    ? "This token is this agent's own, so every session on it starts as this agent."
    : persistedForNextSession && targetSlot
    ? "memory remembers this for this token, app and slot, so your next session in this slot starts registered."
    : persistedForNextSession
    ? "memory remembers this for this token and app, so your next session starts registered."
    : !client && rawSession !== null
    ? "This client sent no name, so this registration applies to this session only."
    : !client
    ? "This client sent no name, so future sessions without a client name may need to call register_agent."
    : targetSlot
    ? "This slot is shared by multiple agents, so future sessions in this slot start unregistered until they call register_agent or each bot uses its own slot."
    : "This connection is shared by multiple agents, so future sessions start unregistered until they call register_agent or use a dedicated slot.";

  const asked = await askForGroups({ name, principal, quarantined: Boolean(scope?.quarantined) }, answers.requestedGroups ?? [], description);
  const touched = Object.keys(answers).length > 0;
  const setupText = touched
    ? `Setup: auto_wake ${agent.auto_wake ? `on for ${agent.wake_triggers.length ? agent.wake_triggers.join(", ") : "nothing yet, so send wake_triggers"}` : "off"}; authority ${agent.authority_mode}.` : "";
  const reminder = !agent.setup_confirmed_at && (agent.created || touched) ? setupReminder(answers) : "";
  return [`${agent.created ? "Registered" : "Welcome back,"} ${name}: a ${context} agent on ${surface}. ` +
    `${scopeText}${persistenceText} Your notes and messages carry your name.`, setupText, ...asked, reminder].filter(Boolean).join("\n");
}

async function askForGroups(who: { name: string; principal: string; quarantined: boolean }, groups: string[], description: string): Promise<string[]> {
  const said: string[] = [];
  for (const name of groups) {
    try {
      said.push(await access.accessGroup(who, { action: "request_join", name, reason: `Setup of ${who.name}: ${description}`.slice(0, 500) },
        { registered: true, quarantined: who.quarantined, chat: { can: false, ask: () => {} } }));
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      said.push(`Access group ${name} wasn't asked for: ${e.message}`);
    }
  }
  return said;
}

/** The name a registered agent writes and posts under, else a non-colliding sentinel on shared connections or its client name. */
const nameOf = (c: Pick<Call, "agent" | "client" | "sharedUnregistered" | "bound">) =>
  c.agent?.name ?? (c.bound && !c.sharedUnregistered ? c.bound : c.sharedUnregistered ? SHARED_UNREGISTERED_NAME : service.agentName(c.client));

/** The mailboxes an agent reads: its own name, and claude or codex when its client is one of those.
 * An unregistered caller on a shared connection reads no other bot's mailbox. */
function mailboxes(c: Pick<Call, "agent" | "client" | "sharedUnregistered" | "bound">): string[] {
  if (c.sharedUnregistered) return [];
  const own = service.agentName(c.client);
  return c.agent || c.bound ? [nameOf(c), ...(own === "claude" || own === "codex" ? [own] : [])] : [own];
}

/** The agent a quest tool acts as (R47). */
/** The desk: the quest board of a signed-in computer, which acts for the person and is no agent. */
const DESKS = new Set(["clyde-paseo-board", "clyde-orca-desk"]);
const atDesk = (c: Call) => DESKS.has(c.client ?? "") && !c.agent && !c.bound && c.physicalDevice;

const questor = (c: Call): quests.Who => ({
  name: nameOf(c), family: c.sharedUnregistered ? SHARED_UNREGISTERED_NAME : service.agentName(c.client), principal: c.principal, session: c.session,
  context: c.agent?.context ?? null, profile: c.agent ? `${c.agent.name}, a ${c.agent.context} agent on ${c.agent.surface}` : null,
  computer: c.agent?.computer ?? null, projects: c.agent?.projects ?? [], repos: c.agent?.repos ?? c.agent?.projects ?? [],
  agentType: c.agent?.type ?? c.agent?.agent_type ?? (c.agent ? "other" : null),
  harness: c.agent?.harness ?? c.client ?? null, deviceId: c.agent?.device_id ?? null,
  strictProjects: c.agent?.strict_projects ?? false, sessionRepo: c.sharedUnregistered ? null : c.sessionRepo,
  groupIds: c.scope?.groupIds ?? [], granted: c.scope?.granted ?? new Set(), quarantined: Boolean(c.scope?.quarantined),
  anonymous: Boolean(c.scope?.anonymous),
  scope: c.scope,
  sharedUnregistered: c.sharedUnregistered,
  bound: c.bound,
});

/** Who amnestics, forget and redact act for (cleanup.ts). */
const asker = (c: Call): cleanup.Caller => ({ args: c.args, principal: c.principal, agent: nameOf(c), scope: withoutHandoffs(c.scope), own: c.own, archive: c.archive });

function recallFilter(args: Record<string, unknown>): EntryFilter {
  const out: EntryFilter = {};
  for (const key of ["category", "context", "project", "transferability"] as const) {
    if (args[key] !== undefined && args[key] !== null) {
      if (typeof args[key] !== "string") throw new Refused(`${key} must be text.`);
      out[key] = args[key] as string;
    }
  }
  return out;
}

const RUN: Record<string, (c: Call) => Promise<string>> = {
  register_agent: register,
  recall: (c) => service.recall(c.session, s(c.args.query), s(c.args.task), c.client, s(c.args.scope) || null, c.principal, nameOf(c),
    c.args.depth ?? "packet", c.scope, recallFilter(c.args), c.keepWords),
  recall_more: (c) => service.recallMore(c.session, s(c.args.retrieval_id), { device: c.principal, agent: nameOf(c) }, c.scope),
  search_archive: (c) => {
    const query = s(c.args.query).trim();
    if (!query) throw new Refused("query is required.");
    const include = c.args.include === undefined || c.args.include === null ? "all" : s(c.args.include).trim().toLowerCase();
    if (!(deep.ARCHIVE_INCLUDES as readonly string[]).includes(include)) {
      throw new Refused(`include must be one of ${deep.ARCHIVE_INCLUDES.join(", ")}.`);
    }
    return deep.searchArchive(sql, {
      query,
      include: include as deep.ArchiveInclude,
      scope: s(c.args.scope).trim() || undefined,
      after: s(c.args.after).trim() || undefined,
      before: s(c.args.before).trim() || undefined,
      limit: c.args.limit !== undefined ? Number(c.args.limit) : undefined,
      offset: c.args.offset !== undefined ? Number(c.args.offset) : undefined,
    }, c.scope, recallFilter(c.args));
  },
  get_entry: async (c) => (await service.getEntry(c.session, s(c.args.id), { device: c.principal, agent: nameOf(c) }, c.scope)) ?? `No entry ${s(c.args.id)}.`,
  blame: (c) => {
    const id = s(c.args.id).trim();
    if (!id) throw new Refused("id is required.");
    return blameEntry(sql, id, c.scope);
  },
  get_blob: (c) => c.args.list === true ? listFiles(c.scope, mailboxes(c))
    : service.getBlob(s(c.args.sha256), Number(c.args.offset ?? 0), Number(c.args.limit ?? 20000), c.scope, mailboxes(c)),
  upload_blob: ({ principal, args }) => service.uploadBlob(principal, args),
  remember: async (c) => {
    const { args } = c;
    const payload = {
      pattern: args.pattern, title: args.title, body: args.body, scope: args.scope || null, evidence: args.evidence,
      kind: args.kind || null, evidence_event: args.evidence_event ?? null,
      evidence_kind: args.evidence_kind ?? "summary", authority: args.authority ?? "draft",
      sensitivity: args.sensitivity ?? "normal", lang: args.lang ?? "en", project: args.project || null,
      valid_from: args.valid_from || null, links: args.links ?? [], supersedes: args.supersedes ?? [], blobs: args.blobs ?? [],
      // Only when sent, so a write without them keeps the id and digest it always had.
      ...(args.artifacts !== undefined ? { artifacts: args.artifacts } : {}), ...(args.long !== undefined ? { long: args.long } : {}),
      ...(args.category !== undefined && args.category !== null ? { category: args.category } : {}),
      ...(args.context !== undefined && args.context !== null ? { context: args.context } : {}),
      ...(args.transferability !== undefined && args.transferability !== null ? { transferability: args.transferability } : {}),
      ...(args.project_slug !== undefined && args.project_slug !== null ? { project_slug: args.project_slug } : {}),
      ...(args.computer !== undefined && args.computer !== null ? { computer: args.computer } : {}),
    };
    const me = nameOf(c);
    const asked = await access.resolveReaders(sql, args.readers, args.audience);
    if (c.sharedUnregistered && asked.readers === access.AUTHOR_ONLY) {
      throw new Refused("Register with register_agent before writing restricted @author notes on a shared connection.");
    }
    const r = await remember(payload, "agent", me, c.principal, {
      agent: me, context: c.agent?.context ?? null, session: c.session,
      profile: c.agent ? `${c.agent.name}, a ${c.agent.context} agent on ${c.agent.surface}` : null,
      computer: c.agent?.computer ?? null, projects: c.agent?.projects ?? [], repo: c.sessionRepo, agentScope: c.scope, mailboxes: mailboxes(c),
      overflow: !c.entitlement || c.entitlement.plan.artifacts !== false,
      full: (tx) => limits.entriesFull(c.entitlement, args, tx),
      ...(asked.readers !== undefined ? { readers: asked.readers } : {}),
    });
    await carryAsks(sql, Array.isArray(args.supersedes) ? args.supersedes.map(String) : [], r.id);
    return [`Remembered ${r.id}.`,
      ...(r.trimmed ? [`Body trimmed to ${r.trimmed.chars} characters; the full text is in ${r.trimmed.artifact}.`] : []),
      ...(r.similar ? [nearDupLine(r.similar)] : []),
      ...r.blobs.map((b: { name: string; sha256: string; kind: string; size: number }) => `Blob ${b.name}: ${b.sha256} (${b.kind}, ${b.size} bytes)`),
      "Keyword search finds it now. Vector search finds it after the next embedding sync.",
      await access.readersNote(sql, { ...asked, readers: r.readers, asked: asked.asked && r.readers === access.AUTHOR_ONLY }, { name: me, principal: c.principal, anonymous: c.scope?.anonymous }, { entry: r.id }, c.scope),
    ].join("\n");
  },
  feedback: ({ session, args }) => service.agentFeedback(session, args),
  post_message: (c) => service.postMessageWithFiles({ principal: c.principal, scope: c.scope, mail: mailboxes(c) }, c.args.artifacts, (db, files) => service.postMessage(db, nameOf(c), s(c.args.to), s(c.args.body), {
    context: c.args.context, project: c.args.project, reply_to: c.args.reply_to, about: c.args.about,
    mailboxes: mailboxes(c), scope: c.scope,
    giver: { name: nameOf(c), principal: c.principal, registered: Boolean(c.agent) && !c.sharedUnregistered }, files,
    wake: c.args.wake, sender: { name: nameOf(c), principal: c.principal, bound: c.bound },
  })),
  // mailboxes(c)[0] is nameOf(c), the name sent messages carry.
  check_messages: async (c) =>
    ((await service.checkMessages(mailboxes(c), c.args.needs_human === true ? "needs_human" : c.args.sent === true ? "sent" : "inbox", c.scope)) ||
      "No new messages.") + (c.note ? `\n${c.note}` : ""),
  ack_messages: (c) => service.ackMessages(mailboxes(c), c.args.ids, c.args.status, c.args.until, c.scope),
  dismiss_messages: (c) => service.dismissMessages(mailboxes(c), c.args.ids, c.scope),
  post_quest: (c) => quests.postQuest(questor(c), c.args),
  list_quests: (c) => {
    if (given(c.args.record) && given(c.args.show)) throw new Refused("Use record without show.");
    if(c.args.show !== "board")return quests.listQuests(questor(c),c.args);
    if (!atDesk(c)) throw new Refused("The shared board requires the signed-in desktop device.");
    return quests.openDeviceBoard(c.args, c.principal);
  },
  dispatch_quest: (c) => quests.dispatchQuest(questor(c), c.args),
  move_quest: (c) => pile.moveQuest({ desk: atDesk(c), who: questor(c) }, c.args),
  // Not in TOOLS: it opens agents on the person's computer, so only the desk calls it and no agent is told of it.
  start_quest: (c) => {
    if (!atDesk(c)) throw new Refused("Only the signed-in desk starts quests.");
    return pile.startQuest({ desk: true, who: questor(c) }, c.args);
  },
  // Older servers must refuse a restart instead of interpreting it as an unconditional release.
  restart_quest: (c) => pile.restartQuest({ desk: atDesk(c), who: questor(c) }, c.args),
  claim_quest: (c) => {
    if (c.rawSession === null) {
      throw new Refused("claim_quest needs a session: send initialize, then its Mcp-Session-Id with every request. " +
        "A claim belongs to one chat, and without a session none of your later requests could report on the quest or finish it.");
    }
    return quests.claimQuest(questor(c), c.args);
  },
  update_quest: (c) => quests.updateQuest(questor(c), c.args),
  complete_quest: (c) => quests.completeQuest(questor(c), c.args),
  abandon_quest: (c) => quests.abandonQuest(questor(c), c.args),
  amnestics: (c) => cleanup.amnesticsTool(asker(c)),
  forget: (c) => cleanup.forgetTool(asker(c)),
  redact: (c) => cleanup.redactTool(asker(c)),
  access_group: (c) => access.accessGroup({ name: nameOf(c), principal: c.principal, anonymous: c.scope?.anonymous }, c.args, {
    registered: Boolean(c.agent) && !c.sharedUnregistered, quarantined: Boolean(c.scope?.quarantined), chat: { can: c.asksInChat, ask: (q) => c.onQuestion?.(q) },
  }),
};

type RpcMessage = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };
const result = (id: RpcMessage["id"], value: unknown) => ({ jsonrpc: "2.0", id, result: value });
const error = (id: RpcMessage["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

function rowToProfile(aj: Record<string, any>, fallbackClient: string | null = null, overrides?: {
  session_context?: string | null;
  session_computer?: string | null;
  session_projects?: string[] | null;
  session_strict_projects?: boolean | null;
}): Profile {
  return {
    name: String(aj.name),
    context: overrides?.session_context ?? aj.context,
    surface: aj.surface,
    computer: overrides?.session_computer ?? aj.computer ?? null,
    projects: Array.isArray(overrides?.session_projects) ? overrides!.session_projects! : (Array.isArray(aj.projects) ? aj.projects : []),
    repos: Array.isArray(aj.repos) ? aj.repos : (Array.isArray(aj.projects) ? aj.projects : []),
    agent_type: aj.agent_type ?? aj.type ?? "other",
    type: aj.type ?? aj.agent_type ?? "other",
    harness: aj.harness ?? fallbackClient ?? null,
    device_id: aj.device_id !== null && aj.device_id !== undefined ? Number(aj.device_id) : null,
    strict_projects: overrides?.session_strict_projects ?? aj.strict_projects ?? false,
  };
}

async function loadProfilesByNames(names: string[], fallbackClient: string | null = null): Promise<Map<string, Profile>> {
  const unique = uniqueStrings(names);
  if (!unique.length) return new Map();
  const rows = await sql`select to_jsonb(a) as aj from memory.agent a
    where a.owner_id = memory.owner_default() and a.name = any(${unique}::text[])`;
  return new Map(rows.map((r) => [String(r.aj.name), rowToProfile(r.aj as Record<string, any>, fallbackClient)]));
}

async function bindingLiveProfiles(principal: string, client: string): Promise<{ row: BindingRow | null; profiles: Map<string, Profile> }> {
  const [b] = await sql`select agent, agents, registered_session, slots from memory.agent_binding
    where owner_id = memory.owner_default() and principal = ${principal} and client = ${client}`;
  if (!b) return { row: null, profiles: new Map() };
  const candidates = bindingCandidateAgents(b);
  return { row: b, profiles: await loadProfilesByNames(candidates, client) };
}

async function principalLiveProfiles(principal: string): Promise<Profile[]> {
  const bindings = await sql`select agent, agents, registered_session, slots from memory.agent_binding
    where owner_id = memory.owner_default() and principal = ${principal}`;
  const bindingNames = uniqueStrings(bindings.flatMap((b) => bindingCandidateAgents(b)));
  const rows = await sql`select distinct on (a.name) to_jsonb(a) as aj
    from memory.agent a
    where a.owner_id = memory.owner_default()
      and (a.registered_by = ${principal}
        or a.name = any(${bindingNames}::text[])
        or exists (select 1 from memory.mcp_client c
          where c.owner_id = a.owner_id and c.principal = ${principal} and c.agent = a.name))`;
  return rows.map((r) => rowToProfile(r.aj as Record<string, any>));
}

type SessionInfo = {
  /** Whether the session id is one this credential opened. */
  found: boolean;
  client: string | null;
  slot: string;
  slotInvalid: boolean;
  agent: Profile | null;
  shared: boolean;
  sharedProfiles: Profile[];
  sessionRepo: string | null;
  ui: boolean;
};

async function botSession(session: string | null, principal: string, reqSlot: { slot: string; invalid: boolean }, bound: string): Promise<SessionInfo> {
  const own = await boundAgent(principal, bound);
  const [row] = session ? await sql`select c.client, c.ui, c.agent, c.session_context, c.session_projects, c.session_computer, c.session_strict_projects, s.repo as session_repo
    from memory.mcp_client c left join memory.mcp_session s on s.owner_id = c.owner_id and s.id = c.session_id
    where c.session_id = ${session} and c.principal = ${principal}` : [];
  const mine = row && (row.agent === null || row.agent === bound) ? row : null;
  return {
    found: Boolean(mine), client: mine?.client ?? null, slot: reqSlot.slot, slotInvalid: reqSlot.invalid,
    agent: own.state === "registered" ? rowToProfile(own.row, mine?.client ?? null, mine?.agent === bound ? mine : undefined) : null,
    shared: own.state === "taken", sharedProfiles: [], sessionRepo: mine?.session_repo ?? null, ui: mine?.ui === true,
  };
}

/** The client name a session gave at initialize, and the agent it is. A session opened under another credential is no one:
 * its id is not a bearer token. Shared connections never guess when unregistered or stateless, and unregistered callers
 * never impersonate a registered agent name or escape bound-app/stateless/malformed-slot ceilings. A call with no session draws no cards
 * because another chat of the same app does. */
async function sessionOf(session: string | null, principal: string, reqSlot: { slot: string; invalid: boolean }, bound?: string): Promise<SessionInfo> {
  if (bound) return await botSession(session, principal, reqSlot, bound);
  if (!session) {
    const live = await principalLiveProfiles(principal);
    if (principal.startsWith("oauth:")) {
      if (live.length === 1 && !reqSlot.invalid) {
        // Verify slot compatibility when any binding on this OAuth principal uses explicit slots.
        const bindings = await sql`select client, agent, agents, registered_session, slots from memory.agent_binding
          where owner_id = memory.owner_default() and principal = ${principal}`;
        const liveSet = new Set([live[0].name]);
        const slotMismatch = bindings.some((b) => {
          const res = resolveSlotBinding(b, liveSet, reqSlot.slot, false);
          return res.allLive.length > 0 && res.agent !== live[0].name;
        });
        if (!slotMismatch) {
          // The client it registered from, unless it did from more than one.
          const clients = uniqueStrings(bindings.filter((b) => bindingCandidateAgents(b).includes(live[0].name)).map((b) => b.client));
          return { found: false, client: clients.length === 1 ? clients[0] : null, slot: reqSlot.slot, slotInvalid: false, agent: live[0], shared: false, sharedProfiles: [], sessionRepo: null, ui: false };
        }
        return { found: false, client: null, slot: reqSlot.slot, slotInvalid: false, agent: null, shared: true, sharedProfiles: live, sessionRepo: null, ui: false };
      }
      if (live.length >= 1) {
        return { found: false, client: null, slot: reqSlot.slot, slotInvalid: reqSlot.invalid, agent: null, shared: true, sharedProfiles: live, sessionRepo: null, ui: false };
      }
      return { found: false, client: null, slot: reqSlot.slot, slotInvalid: reqSlot.invalid, agent: null, shared: false, sharedProfiles: [], sessionRepo: null, ui: false };
    }
    if (live.length >= 1) {
      return { found: false, client: null, slot: reqSlot.slot, slotInvalid: reqSlot.invalid, agent: null, shared: true, sharedProfiles: live, sessionRepo: null, ui: false };
    }
    return { found: false, client: null, slot: reqSlot.slot, slotInvalid: reqSlot.invalid, agent: null, shared: false, sharedProfiles: [], sessionRepo: null, ui: false };
  }

  const [row] = await sql`select c.client, c.principal, c.slot, c.ui,
      c.session_context, c.session_projects, c.session_computer, c.session_strict_projects,
      to_jsonb(a) as aj,
      s.repo as session_repo,
      b.agent as b_agent, b.agents as b_agents, b.registered_session as b_registered_session, b.slots as b_slots,
      (c.agent is null and c.principal = ${principal} and c.client is not null and b.agent is null
        and lower(c.client) not like '%claude%' and lower(c.client) not like '%codex%'
        and exists (
          select 1 from memory.agent ca
          where ca.owner_id = c.owner_id
            and ca.name = coalesce(nullif(left(trim(both '-' from regexp_replace(lower(c.client), '[^a-z0-9_-]+', '-', 'g')), 40), ''), 'agent')
            and ca.name not in ('claude', 'codex', 'all', 'wen', 'memory')
            and (
              ca.registered_by is distinct from ${principal}
              or exists (
                select 1 from memory.agent_binding cb
                where cb.owner_id = ca.owner_id
                  and (cb.agent = ca.name or ca.name = any(cb.agents))
              )
              or exists (
                select 1 from memory.mcp_client cc
                where cc.owner_id = ca.owner_id and cc.agent = ca.name
              )
            )
        )) as collides
    from memory.mcp_client c
    left join memory.agent a on a.owner_id = c.owner_id and a.name = c.agent
    left join memory.mcp_session s on s.owner_id = c.owner_id and s.id = c.session_id
    left join memory.agent_binding b on b.owner_id = c.owner_id and b.principal = c.principal and b.client = c.client
    where c.session_id = ${session}`;
  const aj = (row?.aj ?? null) as Record<string, any> | null;
  const mine = row?.principal === principal;
  const pinnedSlot = mine ? parseSlot(row?.slot) : { slot: "", invalid: false };
  if (mine && aj?.name) {
    return {
      found: true,
      client: row.client ?? null,
      slot: pinnedSlot.slot,
      slotInvalid: pinnedSlot.invalid,
      agent: rowToProfile(aj, row.client ?? null, row),
      shared: false,
      sharedProfiles: [],
      sessionRepo: row.session_repo ?? null,
      ui: row.ui === true,
    };
  }

  const client = mine ? (row?.client ?? null) : null;
  const slot = pinnedSlot.slot;
  const slotInvalid = pinnedSlot.invalid;
  const sessionRepo = mine ? (row?.session_repo ?? null) : null;
  const ui = mine && row?.ui === true;

  if (client) {
    if (row?.b_agent) {
      const bRow: BindingRow = {
        agent: row.b_agent,
        agents: row.b_agents,
        registered_session: row.b_registered_session,
        slots: row.b_slots,
      };
      const profiles = await loadProfilesByNames(bindingCandidateAgents(bRow), client);
      if (profiles.size >= 1) {
        return { found: mine, client, slot, slotInvalid, agent: null, shared: true, sharedProfiles: [...profiles.values()], sessionRepo: null, ui };
      }
    }
    // If clientInfo.name matches a registered agent (another credential or any bound/session-active agent) or slot was
    // malformed, fail closed as sharedUnregistered to block @author, inbox, and agent:<name> impersonation.
    if (slotInvalid || row?.collides === true) {
      const principalLive = await principalLiveProfiles(principal);
      return { found: mine, client, slot, slotInvalid, agent: null, shared: true, sharedProfiles: principalLive, sessionRepo: null, ui };
    }
    return { found: mine, client, slot, slotInvalid, agent: null, shared: false, sharedProfiles: [], sessionRepo, ui };
  }

  const live = await principalLiveProfiles(principal);
  if (live.length >= 1) {
    return { found: mine, client, slot, slotInvalid, agent: null, shared: true, sharedProfiles: live, sessionRepo: null, ui };
  }
  return { found: mine, client, slot, slotInvalid, agent: null, shared: false, sharedProfiles: [], sessionRepo, ui };
}

/** The origin a Storage download link comes from, so a card may show an image artifact. */
const storageOrigin = () => {
  try {
    return new URL(Deno.env.get("SUPABASE_URL") ?? "").origin;
  } catch {
    return null;
  }
};

/** The agent a card's badge names. */
const badgeOf = (k: { client: string | null; agent: Profile | null; shared?: boolean }, bound?: string): Badge =>
  k.agent ? { name: k.agent.name, context: k.agent.context, surface: k.agent.surface, registered: true }
    : { name: k.shared ? SHARED_UNREGISTERED_NAME : bound ?? service.agentName(k.client), context: null, surface: null, registered: false };

/** A result's card data as its _meta, or null. A card that can't be built leaves the text result as it is. */
async function card(c: Parameters<typeof cardData>[0]): Promise<{ _meta: Record<string, unknown> } | null> {
  try {
    const data = await cardData(c);
    return data ? { _meta: { [CARD]: data } } : null;
  } catch (e) {
    console.error(e);
    return null;
  }
}

/** Whether a request came from a computer with a device token, not from an OAuth app like claude.ai. */
const isComputer = (who: Principal) => who.role === "device" && !!who.device && !who.device.startsWith("oauth:");

/** Whether a recall's query and task may be saved. The Paseo plugin sends the person's prompt as both, so on a metadata-only
 * computer they are searched with and never written. Every version of it opens its session as paseo-<hash of the chat>. Other
 * clients there word their own queries, and an OAuth app is "metadata" only because no hooks run in it (auth.ts). */
const savesWords = (who: Principal, client: string | null) =>
  !(isComputer(who) && who.hooks === "metadata" && /^paseo-/i.test(client ?? ""));

const QUEST_TOOLS = new Set(["dispatch_quest", "move_quest", "start_quest", "restart_quest", "post_quest", "list_quests", "claim_quest", "update_quest", "complete_quest", "abandon_quest"]);

/** An approval card to add to a reply once the request's transaction is over. */
export type LaterCard = { id: RpcMessage["id"]; card: approvals.CardName; focus: string | null; badge: Badge; scope: AgentScope; /** Made in a chat that draws cards, by the name it gave. */ chat: boolean; client: string | null; asked: approvals.Asked | null };

/** What the model is told when the card beside its reply has buttons. */
const ANSWER_HERE = "The person can say no on the card shown with this reply. To say yes, they open Approvals on Clyde's wall in Orca, or sign in on heyclyde.me.";

/** Adds the approval cards to an /mcp answer. Only a client that draws cards has any, so every other answer goes out as it was. */
export async function laterCards(res: Response, later: LaterCard[], who: Principal, owner: string): Promise<Response> {
  if (!later.length || !res.ok) return res;
  const body = await res.json(), web = later.find((c) => c.chat), signedIn = web ? await approvals.appOf(who, owner, web.client) : null;
  for (const c of later) {
    const reply = (Array.isArray(body) ? body : [body]).find((r) => r?.id === c.id && r?.result && !r.result._meta?.[CARD]);
    if (!reply) continue;
    const app = c.chat ? signedIn : null;
    try {
      const data = await approvals.cardFor(c.card, { owner, app, scope: c.scope, badge: c.badge, asked: c.asked }, { focus: c.focus });
      reply.result._meta = { ...reply.result._meta, [CARD]: data };
      if (app) reply.result.content.push({ type: "text", text: ANSWER_HERE });
    } catch (e) {
      // The reply's text says all that matters.
      console.error(e);
    }
  }
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return Response.json(body, { status: res.status, headers });
}

const MAX_CARD_CALL = 64 * 1024;
/** A card's own call (card_view, card_approval), or null for any other request, which goes the usual way. It has no transaction of its own
 * while it runs: what it changes opens one that also uses up the receipt, and an erase reads the archive between two. */
export async function cardCall(req: Request, who: Principal, owner: string): Promise<Response | null> {
  if (req.method !== "POST" || who.denied || Number(req.headers.get("content-length") ?? 0) > MAX_CARD_CALL) return null;
  let msg: RpcMessage;
  try {
    msg = JSON.parse(await req.clone().text());
  } catch {
    return null;
  }
  const name = msg?.params?.name, args = msg?.params?.arguments ?? {};
  if (msg?.method !== "tools/call" || !isAppTool(name)) return null;
  const session = req.headers.get("mcp-session-id"), reqSlot = parseSlot(req.headers.get("x-clyde-slot")), principal = who.device ?? who.role;
  const known = await asTenant(owner, () => sessionOf(session, principal, reqSlot, who.boundAgent));
  // A client that draws no cards never heard of these, and the usual way tells it so.
  if (session && !known.found || !(known.ui || requestWantsUi(msg.params, req.headers.get("user-agent")))) return null;
  await limits.burst(who.entitlement);
  const say = (text: string, isError: boolean, data?: Record<string, unknown>) =>
    Response.json(result(msg.id, { content: [{ type: "text", text }], ...(isError ? { isError } : {}), ...(data ? { _meta: { [CARD]: data } } : {}) }));
  const which = args?.card;
  if (which !== "access" && which !== "cleanup") return say("card must be access or cleanup.", true);
  const scope = await asTenant(owner, () => callerScope({
    agent: known.agent, sessionRepo: known.sessionRepo, principal, client: known.client, sharedUnregistered: !known.agent && known.shared, sharedProfiles: known.sharedProfiles, bound: who.boundAgent,
  }));
  // Buttons are for a chat that said at initialize that it draws cards, in that chat. Saying so on one request isn't enough.
  const app = known.found && known.ui ? await approvals.appOf(who, owner, known.client) : null, viewer = { owner, app, scope, badge: badgeOf(known) };
  const refused = () => say(`This connection can't answer for the person. They can at ${approvals.PAGES[which as approvals.CardName]}`, true);
  if (!app) return refused();
  const answer = name === "card_approval" ? await approvals.perform(owner, app, args) : undefined;
  // The app was blocked while this press was on its way, so it gets no card either.
  if (answer?.code === "blocked") return refused();
  let data: Record<string, unknown> | undefined;
  try {
    data = await approvals.cardFor(which, viewer, { focus: typeof args.id === "string" ? args.id : null, answer });
  } catch (e) {
    // The answer stands without the card. Asked only to draw one, there is nothing else to say.
    console.error(e);
    if (!answer) return say("Clyde couldn't draw this card right now. Try again in a minute.", true);
    data = { card: which, version: 1, badge: viewer.badge, page: approvals.PAGES[which as approvals.CardName], can_answer: true, answer, unread: true };
  }
  return say(answer?.text ?? "Clyde card.", answer ? !answer.ok : false, data);
}

/** What a reading tool looked for and didn't find, for the line on what is locked (locked.ts). Null when it found something. A recall whose
 * every result fell below the relevance bar found nothing. */
function missed(tool: string, args: Record<string, unknown>, text: string): Looked | null {
  if (tool === "get_entry") return text === `No entry ${s(args.id)}.` ? { tool, id: s(args.id).trim() } : null;
  const none = tool === "recall" ? text.includes(service.EMPTY_PACKET) || text.includes(service.WEAK_HEAD) : tool === "search_archive" && text.startsWith("No archive matches for ");
  return none ? { tool: tool as "recall" | "search_archive", query: s(args.query), filter: recallFilter(args) } : null;
}

/** clyde/answer: the person's answer to a question put to them in the chat (asks.answerInChat). A yes comes back with the note, so the agent
 * goes on at once. A refusal is the HTTP answer. */
async function chatAnswer(msg: RpcMessage, who: Principal, known: SessionInfo | null, session: string | null) {
  const principal = who.device ?? who.role;
  try {
    const a = await asks.answerInChat({ principal, boundAgent: who.boundAgent, computer: isComputer(who) && Boolean(known?.found) }, msg.params ?? {},
      async () => await principals(who.owner!) as unknown as Credential[]);
    if (!a.yes) return result(msg.id, { content: [{ type: "text", text: "The person said no." }] });
    if (who.owner) forgetGraph(who.owner);
    const scope = await callerScope({ agent: known!.agent, sessionRepo: known!.sessionRepo, principal, client: known!.client, sharedUnregistered: !known!.agent && known!.shared, sharedProfiles: known!.sharedProfiles, bound: who.boundAgent });
    // The note was within every other wall of the agent that asked. Another agent on this computer may have others, and searches for itself.
    const note = scope && canReadId(scope, a.entry) ? await service.getEntry(session!, a.entry, { device: principal, agent: scope.name }, scope).catch((e) => {
      if (e instanceof Refused) return null;
      throw e;
    }) : null;
    // Clyde's own card says what opened, so the person doesn't depend on what the agent makes of it.
    const data = { card: "access", version: 1, badge: badgeOf(known!), page: approvals.PAGES.access, can_answer: false, opened: { title: a.title, place: principal } };
    return result(msg.id, { content: [{ type: "text", text: asks.openedNotice(a, principal) }, ...(note ? [{ type: "text", text: note }] : [])], _meta: { [CARD]: data } });
  } catch (e) {
    if (!(e instanceof Answer)) throw e;
    throw new limits.Limited(Response.json(error(msg.id, -32003, e.message), { status: e.status }));
  }
}
const canReadId = (scope: NonNullable<AgentScope>, id: string) => Boolean(scope.granted?.has(id));

/** `at` is the request's session as it was read. A tools/call may change it, so the next one in a batch reads it again. */
async function answer(msg: RpcMessage, session: string | null, at: { known: SessionInfo | null }, minted: { id?: string }, who: Principal, userAgent: string | null, reqSlot: { slot: string; invalid: boolean }, archive: cleanup.Archive | null, later: LaterCard[], asksInChat: boolean) {
  const id = msg.id;
  switch (msg.method) {
    // Two methods of Clyde's own apps, which no tool list has: an agent's tools don't lead here.
    case "clyde/answer":
    case "clyde/opened": {
      if (who.denied) throw new limits.Limited(who.denied);
      await limits.burst(who.entitlement);
      if (msg.method === "clyde/opened") return result(id, isComputer(who) ? await asks.openedInChat() : { enabled: false, opened: [], shown: [] });
      return await chatAnswer(msg, who, at.known ??= session ? await sessionOf(session, who.device ?? who.role, reqSlot, who.boundAgent) : null, session);
    }
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      const sid = crypto.randomUUID();
      minted.id = sid;
      const client = typeof msg.params?.clientInfo?.name === "string" ? msg.params.clientInfo.name : null;
      const principal = who.device ?? who.role;
      // R67: a chat app that renders cards gets them for the whole session. A coding app's initialize is what it always was.
      const ui = wantsUi(msg.params);
      // A credential, app and slot that unambiguously name one registered agent start as that agent; shared, unknown,
      // or malformed slots never guess. A client that can't use memory yet (R38) connects, but leaves no session behind.
      if (!who.denied) {
        let bound: Profile | null = null;
        if (who.boundAgent) {
          const own = await boundAgent(principal, who.boundAgent);
          bound = own.state === "registered" ? rowToProfile(own.row, client) : null;
        } else if (client && !reqSlot.invalid) {
          const { row, profiles } = await bindingLiveProfiles(principal, client);
          const resolved = resolveSlotBinding(row, new Set(profiles.keys()), reqSlot.slot, false);
          bound = resolved.agent ? profiles.get(resolved.agent) ?? null : null;
        }
        const storedSlot = reqSlot.invalid ? INVALID_SLOT_MARKER : (reqSlot.slot || null);
        await sql`insert into memory.mcp_client (session_id, client, principal, slot, agent, ui,
            session_context, session_projects, session_computer, session_strict_projects)
          values (${sid}, ${client}, ${principal}, ${storedSlot}, ${bound?.name ?? null}, ${ui},
            ${bound?.context ?? null}, ${bound ? bound.projects : null}::text[], ${bound?.computer ?? null}, ${bound ? bound.strict_projects : null})
          on conflict do nothing`;
      }
      return result(id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: ui ? { tools: { listChanged: false }, resources: {}, extensions: { [UI_EXTENSION]: {} } } : { tools: { listChanged: false } },
        serverInfo: { name: "clyde", title: "Clyde", version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return result(id, {});
    case "tools/list":
      // R67: a client renders cards when it said so at initialize, or says so on this request.
      if (requestWantsUi(msg.params, userAgent)) return result(id, { tools: uiTools(TOOLS) });
      if (!who.denied) at.known ??= await sessionOf(session, who.device ?? who.role, reqSlot, who.boundAgent);
      return result(id, { tools: at.known?.ui ? uiTools(TOOLS) : TOOLS });
    // R67: the cards. Only a client that renders them is told they exist, but reading one is harmless for anyone.
    case "resources/list":
      return result(id, { resources: uiResources() });
    case "resources/templates/list":
      return result(id, { resourceTemplates: [] });
    case "resources/read": {
      const read = readUiResource(msg.params?.uri, storageOrigin());
      return read ? result(id, read) : error(id, -32002, `Resource not found: ${String(msg.params?.uri ?? "")}`);
    }
    case "tools/call": {
      // R38: the 402 or 451 the entitlement check decided, as the HTTP answer, before anything is counted or read.
      if (who.denied) throw new limits.Limited(who.denied);
      const name = msg.params?.name, run = RUN[name];
      if (!run) return error(id, -32602, `Unknown tool ${name}`);
      // The burst limit, then the plan's caps on what this tool spends. Each refusal is the HTTP answer.
      await limits.burst(who.entitlement);
      if (name === "recall") await limits.charge(who.entitlement, "recalls_month");
      if (name === "remember") {
        await limits.assertRemember(who.entitlement, msg.params?.arguments ?? {});
        const full = await limits.entriesFull(who.entitlement, msg.params?.arguments ?? {});
        if (full) return result(id, { content: [{ type: "text", text: full }], isError: true });
        await limits.charge(who.entitlement, "remembers_month");
      }
      const withFiles = (name === "post_message" || name === "post_quest") && limits.carries(msg.params?.arguments ?? {});
      if (name === "get_blob" && msg.params?.arguments?.list !== true || name === "upload_blob" || withFiles) limits.assertArtifacts(who.entitlement);
      if (QUEST_TOOLS.has(name)) limits.assertQuests(who.entitlement);
      const sid = session ?? `anon-${crypto.randomUUID()}`;
      // A recall or remember reply ends with a reminder while a recall in this MCP session that delivered something has no
      // feedback. Each recall is named once and only within 30 minutes, never on a feedback reply or an error (R33, amended
      // 2026-12-19). A call with no session header has no recalls of its own to be reminded of.
      const remind = async (text: string) => {
        if (!session || (name !== "recall" && name !== "remember")) return text;
        try {
          const own = name === "recall" || name === "recall_more" ? RID.exec(text)?.[1] ?? null : null;
          const line = await service.reminder(session, own);
          return line ? `${text}\n${line}` : text;
        } catch (e) {
          console.error(e);
          return text;
        }
      };
      const principal = who.device ?? who.role;
      let held: quests.HeldLease[] = [], leaseHolder = "";
      // R86: a holder whose lease has 15 minutes or fewer left hears so at the end of every reply, but dispatch_quest's,
      // which a Paseo host parses as JSON.
      const warn = async (text: string) => {
        if (name === "dispatch_quest" || !held.some((h) => h.lease_until.getTime() - Date.now() <= quests.LEASE_WARN_MINUTES * 60_000)) return text;
        try {
          const lines = quests.leaseWarnings(await quests.heldLeases(leaseHolder, principal, held.map((h) => h.id)));
          return lines.length ? `${text}\n${lines.join("\n")}` : text;
        } catch (e) {
          console.error(e);
          return text;
        }
      };
      let nudge: { type: string; text: string }[] = [];
      let cards = false, badge: Badge | null = null, currentScope: AgentScope = null, question: asks.ChatQuestion | null = null;
      try {
        const known = at.known ?? await sessionOf(session, principal, reqSlot, who.boundAgent);
        at.known = null;
        const sharedUnregistered = !known.agent && known.shared;
        // Registration is gentle: an unregistered session works, and hears this after every reply until it registers.
        if (!known.agent && name !== "register_agent") nudge = [{ type: "text", text: NUDGE }];
        if (known.agent) {
          await sql`update memory.agent set last_seen = now()
            where owner_id = memory.owner_default() and name = ${known.agent.name} and last_seen < now() - interval '1 minute'`;
        }
        // R86: any call by the agent holding a claim renews its leases. A failure here never costs the call itself.
        // One on a quest it may no longer read isn't renewed, so the agents that may get it back.
        // A call with no session has one of its own (sid), so it renews nothing another chat holds, and neither does an unregistered
        // caller on a shared connection.
        const caller = { agent: known.agent, sessionRepo: known.sessionRepo, principal, client: known.client, sharedUnregistered, sharedProfiles: known.sharedProfiles, bound: who.boundAgent };
        currentScope = await callerScope(caller);
        leaseHolder = nameOf(caller);
        const renew = async () => {
          if (sharedUnregistered) return;
          try {
            held = await quests.renewLeases(leaseHolder, principal, sid, currentScope);
          } catch (e) {
            console.error(e);
          }
        };
        cards = known.ui || requestWantsUi(msg.params, userAgent);
        badge = badgeOf(known, who.boundAgent);
        const args = msg.params?.arguments ?? {};
        // A renewal locks the quest until the request ends, so a record write, which waits for the judge, renews once it's through.
        const renewsLater = name === "update_quest" && given(args.record);
        if (!renewsLater) await renew();
        else if (!sharedUnregistered) await quests.followReconnect(leaseHolder, principal, sid);
        // A record is machine-readable. Keep any lease warning in a separate
        // content item and don't interpret references in evidence as card IDs.
        const recordCall = (name === "list_quests" || name === "update_quest") && given(args.record);
        if (recordCall) cards = false;
        let justRegistered: Profile | null = null;
        const running = run({
          session: sid, rawSession: session, client: known.client, slot: known.slot, slotInvalid: known.slotInvalid, agent: known.agent, sessionRepo: known.sessionRepo,
          principal, physicalDevice: isComputer(who), keepWords: savesWords(who, known.client), args, note: installNote(who), entitlement: who.entitlement,
          scope: currentScope, sharedUnregistered, own: known.found, archive, asksInChat: asksInChat && known.found && isComputer(who), onQuestion: (q) => { question = q; },
          onRegistered: (p) => { justRegistered = p; }, bound: who.boundAgent,
        });
        const text = await (renewsLater ? running.finally(renew) : running);
        // R67: the text is what it always was. A card-rendering client also gets the card's data, in _meta, which the
        // model never reads. A registration's card shows the agent it just became (including on stateless shared OAuth calls).
        if (cards && name === "register_agent") {
          if (justRegistered) {
            badge = badgeOf({ client: known.client, agent: justRegistered, shared: false });
            currentScope = await callerScope({ agent: justRegistered, sessionRepo: known.sessionRepo, principal, client: known.client });
          } else {
            const updated = await sessionOf(session, principal, reqSlot, who.boundAgent);
            badge = badgeOf(updated);
            currentScope = await callerScope({ agent: updated.agent, sessionRepo: updated.sessionRepo, principal, client: updated.client });
          }
        }
        // What a remember just wrote is granted to its writer only now.
        if (cards && name === "remember") currentScope = await callerScope(caller);
        const meta = cards ? await card({ tool: name, args, text, error: false, session: sid, viewer: { device: principal, agent: badge.name }, badge, agentScope: currentScope }) : null;
        if (recordCall) {
          const warning = (await warn("")).trim();
          if (warning) nudge.push({ type: "text", text: warning });
          return result(id, { content: [{ type: "text", text }, ...nudge] });
        }
        // The approval cards show what this call made, so they are drawn once it is committed (laterCards).
        if (cards && approvals.CARD_FOR[name]) later.push({ id, card: approvals.CARD_FOR[name], focus: approvals.focusOf(name, args, text), badge, scope: currentScope, chat: known.found && known.ui, client: known.client, asked: approvals.askedIn(name, args, nameOf(caller), principal.startsWith("oauth:") ? "this app" : principal) });
        const looked = known.agent ? missed(name, args, text) : null, locked = looked ? await hintFor(currentScope, looked) : null;
        const extra = question ? { _meta: { ...meta?._meta, [QUESTION]: question } } : meta;
        return result(id, { content: [{ type: "text", text: await warn(await remind(text)) }, ...(locked ? [{ type: "text", text: locked }] : []), ...nudge], ...extra });
      } catch (e) {
        if (!(e instanceof Refused)) console.error(e);
        const text = e instanceof Refused ? e.message : `Error: ${(e as Error).message}`;
        const meta = cards && badge
          ? await card({ tool: name, args: msg.params?.arguments ?? {}, text, error: true, session: sid, viewer: { device: principal, agent: badge.name }, badge, agentScope: currentScope })
          : null;
        return result(id, { content: [{ type: "text", text: await warn(text) }, ...nudge], isError: true, ...meta });
      }
    }
    default:
      return msg.method?.startsWith("notifications/") ? null : error(id, -32601, `Method not found: ${msg.method}`);
  }
}

export async function handle(req: Request, who: Principal, archive: cleanup.Archive | null = null, later: LaterCard[] = []): Promise<Response> {
  if (req.method === "GET") return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
  if (req.method === "DELETE") return new Response(null, { status: 200 });
  if (req.method !== "POST") return new Response(null, { status: 405 });
  let body: RpcMessage | RpcMessage[];
  try {
    // An inline base64 artifact is the biggest thing a call carries, so this is the same cap /entries has.
    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.byteLength > MAX_MCP_BODY) return Response.json({ error: `The body is over ${MAX_MCP_BODY} bytes. Send big files with upload_blob.` }, { status: 413 });
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json(error(null, -32700, "Parse error"), { status: 400 });
  }
  const messages = Array.isArray(body) ? body : [body];
  // initialize opens a session, whatever id a client still sends with it.
  const session = messages.some((m) => m?.method === "initialize") ? null : req.headers.get("mcp-session-id");
  const userAgent = req.headers.get("user-agent");
  const reqSlot = parseSlot(req.headers.get("x-clyde-slot"));
  const minted: { id?: string } = {};
  const batch = Array.isArray(body);
  const replies = [];
  // A session id that isn't this credential's, or was purged, is the 404 that tells an MCP client to initialize again. Served, it
  // would be an unregistered caller that sees less and is never told. Whoever can't use memory yet (R38) has no session stored, and
  // keeps getting its 402. A call with no session id is served as no one (sessionOf).
  const at: { known: SessionInfo | null } = { known: who.denied || !session ? null : await sessionOf(session, who.device ?? who.role, reqSlot, who.boundAgent) };
  if (session && at.known && !at.known.found) {
    return Response.json(error(null, -32001, "Session not found. Send initialize again, then its Mcp-Session-Id with every request."), { status: 404 });
  }
  for (const msg of messages) {
    let reply;
    try {
      reply = await answer(msg, session, at, minted, who, userAgent, reqSlot, archive, later, req.headers.get(ASKS) === "1");
    } catch (e) {
      if (e instanceof limits.Limited) return e.response;
      throw e;
    }
    if (reply && msg.id !== undefined) replies.push(reply);
  }
  const headers: Record<string, string> = minted.id ? { "mcp-session-id": minted.id } : {};
  // A client that sends prompts by itself (the Paseo plugin) learns here that this computer keeps them.
  if (who.hooks === "metadata") headers["x-clyde-hooks"] = "metadata";
  // The desk in Orca learns with what it asks for anyway whether chats may ask the person, so it looks for notices only then.
  if (req.headers.get(NOTICES) && isComputer(who) && !who.denied) headers[NOTICES] = await asksOn(sql) ? "on" : "off";
  if (!replies.length) return new Response(null, { status: 202, headers });
  return Response.json(batch ? replies : replies[0], { headers });
}
