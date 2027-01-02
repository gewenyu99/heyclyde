export const WAKE_TRIGGERS = ["urgent_quest", "handoff", "urgent_message"] as const;
export const AUTHORITY_MODES = ["read_only", "standard", "autonomous"] as const;
export type AuthorityMode = typeof AUTHORITY_MODES[number];
export const WAKE_SENDER = "clyde";
export const MAX_REQUESTED_GROUPS = 10;
const GROUP_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const SETUP_QUESTIONS = [
  { key: "role", question: "What am I?", fields: "description, context, projects, strict_projects" },
  { key: "wake", question: "Do I wake by myself for urgent work?", fields: `auto_wake, wake_triggers (${WAKE_TRIGGERS.join(", ")})` },
  { key: "memory", question: "What may I read beyond my realm and projects?", fields: "requested_groups" },
  { key: "authority", question: "How much may I do on my own?", fields: `authority_mode (${AUTHORITY_MODES.join(", ")})` },
] as const;

export type SetupAnswers = {
  autoWake?: boolean;
  wakeTriggers?: string[];
  requestedGroups?: string[];
  authorityMode?: AuthorityMode;
};

const listOf = (raw: unknown): string[] | null =>
  Array.isArray(raw) && raw.every((x) => typeof x === "string") ? [...new Set(raw.map((x) => x.trim().toLowerCase()))] : null;

export function parseSetup(args: Record<string, unknown>): { answers: SetupAnswers; errs: string[] } {
  const answers: SetupAnswers = {}, errs: string[] = [];
  const given = (key: string) => args[key] !== undefined && args[key] !== null;
  if (given("auto_wake")) {
    if (typeof args.auto_wake === "boolean") answers.autoWake = args.auto_wake;
    else errs.push("auto_wake must be true or false.");
  }
  if (given("wake_triggers")) {
    const list = listOf(args.wake_triggers);
    if (list?.every((t) => (WAKE_TRIGGERS as readonly string[]).includes(t))) answers.wakeTriggers = list;
    else errs.push(`wake_triggers must be a list of ${WAKE_TRIGGERS.join(", ")}.`);
  }
  if (given("requested_groups")) {
    const list = listOf(args.requested_groups);
    if (list && list.length <= MAX_REQUESTED_GROUPS && list.every((g) => GROUP_NAME.test(g))) answers.requestedGroups = list;
    else errs.push(`requested_groups must be a list of up to ${MAX_REQUESTED_GROUPS} access group names.`);
  }
  if (given("authority_mode")) {
    const mode = typeof args.authority_mode === "string" ? args.authority_mode.trim().toLowerCase() : "";
    if ((AUTHORITY_MODES as readonly string[]).includes(mode)) answers.authorityMode = mode as AuthorityMode;
    else errs.push(`authority_mode must be one of ${AUTHORITY_MODES.join(", ")}.`);
  }
  return { answers, errs };
}

export const setupComplete = (a: SetupAnswers): boolean =>
  a.autoWake !== undefined && a.requestedGroups !== undefined && a.authorityMode !== undefined;

const openQuestions = (a: SetupAnswers) =>
  SETUP_QUESTIONS.filter((q) => q.key === "wake" ? a.autoWake === undefined : q.key === "memory" ? a.requestedGroups === undefined : q.key === "authority" && a.authorityMode === undefined);

export function setupReminder(a: SetupAnswers): string {
  const open = openQuestions(a);
  return open.length
    ? `Setup isn't finished. Ask the person, then call register_agent again with the answers: ${open.map((q) => `${q.question} (${q.fields})`).join(" ")}`
    : "";
}

export const setupQuestionsText = (): string => SETUP_QUESTIONS.map((q, i) => `${i + 1}. ${q.question} (${q.fields})`).join(" ");
