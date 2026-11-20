/** design: a design doc to discuss with Wen. One judged stage on checkable facts, then Wen reads it and approves or revises. Nothing is built. */
import { DESIGN_ADVISORY, DESIGN_CRITERIA, DESIGN_FEEDBACK_CRITERION, DESIGN_RESULT_BLOCK, designPrompt, designQuestion, isApproval } from '../src/flow/prompts.ts'
import type { FlowCtx, FlowMeta, WorkerOutput } from '../src/flow/types.ts'

export type DesignInput = { intent: string; notes?: string; cwd?: string }
export type Design = { doc: string }

export const meta: FlowMeta = {
  name: 'design',
  description: 'Research prior art and write a design doc to discuss. A judge checks facts only; Wen approves or asks for a revision. No code.',
  input: '{"intent": "...", "notes": "...", "cwd": "/repo"}',
}

const MAX_DESIGN_ROUNDS = 5

export function validate(input: unknown): void {
  const i = input as DesignInput
  if (typeof i?.intent !== 'string' || !i.intent.trim()) throw new Error('intent must be a non-empty string')
  if (i.notes !== undefined && typeof i.notes !== 'string') throw new Error('notes must be a string')
}

/**
 * The doc is the last fenced markdown block in the worker's message. It runs to the last fence before the json result, so
 * code blocks inside the doc stay in it.
 */
export function extractDesign(out: WorkerOutput): Design {
  const text = out.text
  const open = [...text.matchAll(/^```(?:markdown|md)[^\S\n]*$/gm)].at(-1)
  const json = text.lastIndexOf('```json')
  const end = json > (open?.index ?? -1) ? json : text.length
  const close = open ? text.lastIndexOf('\n```', end - 2) : -1
  const doc = open && close > open.index! ? text.slice(open.index! + open[0].length, close).trim() : ''
  if (!doc) throw new Error('The worker returned no design doc. Put the whole doc in one fenced markdown block before the json result.')
  return { doc }
}

export async function run(ctx: FlowCtx, input: DesignInput) {
  let notes = input.notes ?? ''
  let prior: string | undefined
  for (let round = 1; round <= MAX_DESIGN_ROUNDS; round++) {
    const stage = await ctx.stage({
      name: round === 1 ? 'design' : `design-${round}`, role: 'planner', route: 'planner',
      prompt: designPrompt(input.intent, round === 1 ? input.notes : notes, prior),
      criteria: prior ? [...DESIGN_CRITERIA, DESIGN_FEEDBACK_CRITERION] : DESIGN_CRITERIA, advisory: DESIGN_ADVISORY, extract: extractDesign, resultTemplate: DESIGN_RESULT_BLOCK,
    })
    if (!stage.passed) throw new Error('the design stage did not pass, so there is no doc to discuss')
    const { doc } = stage.artifact as Design
    const entry = await ctx.remember({
      pattern: 'decisions', title: `Design: ${ctx.run.title}`, body: stage.summary || doc.slice(0, 400),
      evidence_kind: 'assistant', evidence: `Design doc from run ${ctx.run.id}, stage ${round === 1 ? 'design' : `design-${round}`}.`,
      blobs: [{ name: 'design.md', media_type: 'text/markdown', text: doc }],
    })
    const answer = await ctx.ask(designQuestion(ctx.run, stage.summary, entry))
    if (isApproval(answer)) return { entry, doc }
    notes = answer
    prior = doc
  }
  throw new Error(`Design exceeded the maximum of ${MAX_DESIGN_ROUNDS} rounds`)
}
