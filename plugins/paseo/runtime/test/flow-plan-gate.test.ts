import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { extractDesign, run as design, validate as validateDesign } from '../flows/design.ts'
import { extractPlan, run as ship } from '../flows/ship.ts'
import { DESIGN_CRITERIA, judgePrompt, PLAN_ADVISORY, PLAN_CRITERIA } from '../src/flow/prompts.ts'
import { runStage } from '../src/flow/stage.ts'
import type { Driver } from '../src/flow/runtime.ts'
import type { Run, StageSpec } from '../src/flow/types.ts'
import type { Thread } from '../src/types.ts'

const at = '2026-11-20T16:00:00Z'
const draft = (n: number) => ({ intent: 'Always-on agents.', slices: [{ id: 's1', title: `Draft ${n}`, acceptance: ['node --test a.test.ts'] }] })

/** A planner that always returns a plan and a judge that fails the first `fails` verdicts. Asks answer from `answers`. */
function fixture(t: TestContext, o: { fails: number; answers?: string[]; rounds?: string }) {
  const old = process.env.CLYDE_PLAN_JUDGE_ROUNDS, oldMax = process.env.CLYDE_MAX_STAGE_ATTEMPTS
  if (o.rounds) process.env.CLYDE_PLAN_JUDGE_ROUNDS = o.rounds; else delete process.env.CLYDE_PLAN_JUDGE_ROUNDS
  process.env.CLYDE_MAX_STAGE_ATTEMPTS = '12'
  t.after(() => {
    if (old === undefined) delete process.env.CLYDE_PLAN_JUDGE_ROUNDS; else process.env.CLYDE_PLAN_JUDGE_ROUNDS = old
    if (oldMax === undefined) delete process.env.CLYDE_MAX_STAGE_ATTEMPTS; else process.env.CLYDE_MAX_STAGE_ATTEMPTS = oldMax
  })
  const run = { id: 'r-gate', flow: 'ship', title: 'Gate', status: 'running', cwd: '/tmp/r-gate', repo: '/tmp/r-gate', branch: 'b', base: 'abc', directory: true, input: { intent: 'x' }, stages: [], asks: [], answers: [], entries: [], log: [], plans: [], agents: {}, createdAt: at, updatedAt: at } as unknown as Run
  const threads = new Map<string, Thread>()
  const started: Parameters<Driver['startThread']>[0][] = []
  const asks: { key: string; kind: string; question: string }[] = []
  const answers = [...(o.answers ?? [])]
  let workers = 0, judges = 0
  const driver = {
    run, threads: { get: (id: string) => threads.get(id), result: () => undefined },
    race: <T>(p: Promise<T>) => p, save: () => {}, log: () => {}, remember: async () => 'mem', emit: () => {},
    stopped: (why: string) => new Error(why), check: async () => ({ code: 0, output: '' }),
    ask: async (key: string, kind: string, question: string) => { asks.push({ key, kind, question }); return answers.shift() ?? 'stop' },
    startThread: (opts: Parameters<Driver['startThread']>[0]) => {
      started.push(opts)
      const id = opts.readOnly ? `judge-${++judges}` : `planner-${++workers}`
      const pass = opts.readOnly ? judges > o.fails : true
      const count = (opts.prompt.match(/^\d+\. /gm) ?? []).length
      const json = { verdict: pass ? 'pass' : 'fail', criteria: Array.from({ length: count }, (_, n) => ({ criterion: `gate ${n + 1}`, pass, evidence: `finding ${judges}` })), notes: pass ? 'ok' : `fix finding ${judges}` }
      const text = '```json\n' + JSON.stringify({ status: 'done', summary: `draft ${workers}`, evidence: [], plan: draft(workers) }) + '\n```'
      const rec: Thread = { id, title: opts.title, rung: opts.rung, cwd: run.cwd, runId: run.id, stage: opts.stage, status: 'idle', readOnly: opts.readOnly, queue: [], createdAt: at, updatedAt: at,
        turns: [{ n: 1, prompt: opts.prompt, startedAt: at, endedAt: at, ok: true, ...(opts.readOnly ? { json } : { text }) }] } as Thread
      threads.set(id, rec)
      return rec
    },
    waitThread: async (id: string) => threads.get(id)!,
  } as unknown as Driver
  const spec: StageSpec = { name: 'plan', role: 'planner', prompt: 'Plan it.', criteria: PLAN_CRITERIA, advisory: PLAN_ADVISORY, extract: extractPlan }
  return { driver, spec, started, asks, judges: () => started.filter(s => s.readOnly) }
}

test('plan criteria are facts a judge can check; taste is advice the judge never fails on', () => {
  for (const c of PLAN_CRITERIA) assert.doesNotMatch(c, /right size|cheap rung|no smaller/i)
  const prompt = judgePrompt({ run: { id: 'r', cwd: '/r', branch: 'b', directory: false } as Run, spec: { name: 'plan', role: 'planner', prompt: 'p', criteria: PLAN_CRITERIA, advisory: PLAN_ADVISORY }, base: 'a', commits: '', diff: '', checks: [] })
  const gate = prompt.split('## Advice only')[0]
  assert.equal((gate.match(/^\d+\. /gm) ?? []).length, PLAN_CRITERIA.length, 'advice is not numbered as a gate item')
  assert.match(prompt, /## Advice only[\s\S]*never fail the stage[\s\S]*cheap rung/)
})

test('after the first fail, the next judge may only fail on earlier findings or repo facts', async t => {
  const f = fixture(t, { fails: 1 })
  const result = await runStage(f.driver, f.spec)
  assert.equal(result.passed, true)
  const [first, second] = f.judges()
  assert.doesNotMatch(first.prompt, /## Earlier findings/)
  assert.match(second.prompt, /## Earlier findings[\s\S]*attempt 1[\s\S]*finding 1[\s\S]*Don't raise new coverage, sizing or style demands/)
})

test('a plan the judge keeps failing goes to Wen after three rounds instead of looping to the cap', async t => {
  const f = fixture(t, { fails: 99, answers: ['approved'] })
  const result = await runStage(f.driver, f.spec)
  assert.equal(f.judges().length, 3, 'three judged rounds, then Wen decides')
  assert.equal(f.asks.length, 1)
  assert.equal(f.asks[0].kind, 'approve')
  assert.match(f.asks[0].question, /failed stage plan of run r-gate 3 times[\s\S]*fix finding 3[\s\S]*Answer approved/)
  assert.equal(result.passed, true)
  assert.equal(result.acceptedByWen, true)
  assert.deepEqual(result.artifact, draft(3), 'Wen accepts the last draft as it is')
  assert.match(result.verdict.notes, /Wen accepted this draft/)
})

test("Wen's direction goes to the next planner and resets the escalation count", async t => {
  const f = fixture(t, { fails: 4, answers: ['Skip the Linux service.'] })
  const result = await runStage(f.driver, f.spec)
  assert.equal(result.passed, true)
  assert.equal(result.acceptedByWen, undefined)
  assert.equal(f.asks.length, 1)
  const planners = f.started.filter(s => !s.readOnly)
  assert.match(planners[3].prompt, /Wen answered the escalation[\s\S]*Skip the Linux service/)
  assert.equal(f.driver.run.stages[0].escalatedAt, 3)
})

test('stop at the escalation stops the stage', async t => {
  const f = fixture(t, { fails: 99, answers: ['stop'] })
  await assert.rejects(runStage(f.driver, f.spec), /stopped by the user/)
  assert.equal(f.driver.run.stages[0].status, 'failed')
})

test('CLYDE_PLAN_JUDGE_ROUNDS changes when a plan escalates', async t => {
  const f = fixture(t, { fails: 99, answers: ['approved'], rounds: '1' })
  await runStage(f.driver, f.spec)
  assert.equal(f.judges().length, 1)
})

test('code stages never escalate; they keep their checks and the attempt cap', async t => {
  const f = fixture(t, { fails: 99 })
  process.env.CLYDE_MAX_STAGE_ATTEMPTS = '4'
  const spec: StageSpec = { name: 'code-it-works:s1', prompt: 'Build.', criteria: ['Red then green.'] }
  await assert.rejects(runStage(f.driver, spec), /maximum of 4 attempts/)
  assert.equal(f.asks.length, 0)
})

test('ship skips the second approval when Wen already accepted the plan at the escalation', async t => {
  const f = fixture(t, { fails: 99, answers: ['approved'] })
  const asked: string[] = []
  await assert.rejects(ship({
    run: f.driver.run, stage: (spec: StageSpec) => spec.name.startsWith('plan') ? runStage(f.driver, spec) : Promise.reject(new Error('building ' + spec.name)),
    setPlan: async () => 'plan-mem', gate: () => ['Red then green.'],
    ask: async (q: string) => { asked.push(q); return 'approved' },
  } as unknown as Parameters<typeof ship>[0], { intent: 'x' }), /building code-it-works:s1/)
  assert.equal(asked.length, 0, 'the escalation was the approval')
})

test('extractDesign keeps code blocks inside the doc', () => {
  const doc = '# Always-on agents\n\n```ts\nconst x = 1\n```\n\n## Open questions\n- Which harness?'
  const text = `Here it is.\n\n\`\`\`markdown\n${doc}\n\`\`\`\n\n\`\`\`json\n{"status":"done","summary":"s","evidence":[]}\n\`\`\``
  assert.equal(extractDesign({ text, result: null }).doc, doc)
  assert.throws(() => extractDesign({ text: '```json\n{}\n```', result: null }), /no design doc/)
})

test('design flow judges facts, saves the doc, and asks Wen to approve or revise', async t => {
  assert.throws(() => validateDesign({}), /intent/)
  const doc = '# Design\n\n## Open questions\n- One'
  const specs: StageSpec[] = [], asked: string[] = [], saved: Record<string, unknown>[] = []
  const answers = ['Compare OpenClaw too.', 'approved']
  const out = await design({
    run: { id: 'r-d', title: 'Always-on agents' } as Run,
    stage: async (spec: StageSpec) => { specs.push(spec); return { passed: true, attempts: 1, verdict: { verdict: 'pass', criteria: [], notes: '' }, summary: 'Two harnesses compared.', artifact: { doc } } },
    remember: async (e: Record<string, unknown>) => { saved.push(e); return `mem-${saved.length}` },
    ask: async (q: string) => { asked.push(q); return answers.shift()! },
  } as unknown as Parameters<typeof design>[0], { intent: 'Plan always-on agents.' })
  assert.deepEqual(specs.map(s => s.name), ['design', 'design-2'])
  assert.deepEqual(specs[0].criteria, DESIGN_CRITERIA)
  assert.ok(specs[0].advisory?.length)
  assert.match(specs[1].prompt, /Compare OpenClaw too/)
  assert.match(specs[1].prompt, /Your last draft, which Wen reviewed:\n\n````markdown\n# Design\n\n## Open questions\n- One\n````/, 'the revision starts from the reviewed draft')
  assert.doesNotMatch(specs[0].prompt, /Your last draft/)
  assert.ok(specs[1].criteria.some(c => /Wen's feedback is applied/.test(c)), "the judge checks Wen's feedback landed")
  assert.ok(!specs[0].criteria.some(c => /Wen's feedback is applied/.test(c)))
  assert.match(asked[0], /^\*\*The design doc for run r-d is ready\.\*\*\n\nTwo harnesses compared\.\n\nApprove[\s\S]*`mem-1`/)
  assert.equal((saved[0].blobs as { text: string }[])[0].text, doc)
  assert.deepEqual(out, { entry: 'mem-2', doc })
})
