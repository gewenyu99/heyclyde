import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { noteSchema, badgeSchema } from "./recall.ts";

export const projectChat = z.object({
  id: z.string(),
  title: z.string(),
  provider: z.string(),
  updatedAt: z.string(),
});
export type ProjectChat = z.infer<typeof projectChat>;

export const projectsRpc = defineRpc({
  name:"clyde.projects",
  input:z.object({workspaceId:z.string().optional()}),
  output:z.array(z.object({id:z.string(),name:z.string(),kind:z.string(),eligible:z.boolean(),ineligibleReason:z.string().optional(),slug:z.string(),path:z.string(),chats:z.array(projectChat)})),
});
export const activitySchema = z.discriminatedUnion("kind",[
  z.object({kind:z.literal("recall"),retrieval:z.string(),badge:badgeSchema.nullish(),page:z.string().optional(),degraded:z.string().nullish(),requested:z.boolean().optional(),used:z.array(z.string()).optional(),notes:z.array(noteSchema),rated:z.boolean(),native:z.boolean().optional(),query:z.string().optional(),receipt:z.string().optional(),choice:z.enum(["helpful","nothing_useful"]).optional(),pendingSync:z.boolean().optional()}),
  z.object({kind:z.literal("notice"),text:z.string()}),
  z.object({kind:z.literal("saved"),title:z.string()}),
]);
export type Activity = z.infer<typeof activitySchema>;
export const feedbackRpc = defineRpc({name:"clyde.feedback",input:z.object({agent:z.string(),retrieval:z.string(),verdict:z.enum(["helpful","nothing_useful"]),receipt:z.string().optional()}),output:z.object({ok:z.boolean(),pendingSync:z.boolean()})});
export const boardQuest = z.object({id:z.number(),title:z.string(),brief:z.string(),done_when:z.string(),priority:z.string(),state:z.string().optional(),claimed_by:z.string().nullish(),project:z.string().nullish(),assignee:z.string().optional(),tags:z.array(z.string()).optional()});
/** The quest service also accepts historical project names without an owner. */
export function questProjectMatches(slug: string, project?: string | null): boolean {
  if (!project) return true;
  const actual = slug.trim().toLowerCase();
  const expected = project.trim().toLowerCase();
  if (actual === expected) return true;
  if (actual.includes("/") === expected.includes("/")) return false;
  return actual.split("/").pop() === expected.split("/").pop();
}

export type BoardQuest = z.infer<typeof boardQuest>;
export const boardRpc = defineRpc({name:"clyde.quests",input:z.object({agent:z.string()}),output:z.array(boardQuest)});
const accepted = z.object({agentId:z.string().min(1)});
/** Accept a quest: Paseo starts a new agent on it, in a workspace of its own. */
export const newQuestRpc = defineRpc({name:"clyde.new-quest",input:z.object({quest:z.number().int().positive(),project:z.string().min(1)}),output:accepted});
/** Accept a quest in a chat that is already open. */
export const spawnQuestRpc = defineRpc({name:"clyde.spawn-quest",input:z.object({agent:z.string(),quest:z.number().int().positive()}),output:accepted});

export const recallRpc=defineRpc({name:"clyde.recall",input:z.object({agent:z.string(),query:z.string().trim().min(1).max(500)}),output:z.object({retrieval:z.string(),notes:z.number()})});

export const ratingRpc=defineRpc({name:"clyde.recall-rating",input:z.object({agent:z.string(),retrieval:z.string()}),output:z.object({used:z.array(z.string()).optional(),choice:z.enum(["helpful","nothing_useful"]).optional(),pendingSync:z.boolean()})});

export const sharedBoardRpc=defineRpc({name:"clyde.shared-quests",input:z.object({}),output:z.object({quests:z.array(boardQuest),legacy:z.boolean()})});

export const readNoteRpc=defineRpc({name:"clyde.read-note",input:z.object({agent:z.string(),id:z.string().min(1)}),output:z.object({text:z.string()})});
