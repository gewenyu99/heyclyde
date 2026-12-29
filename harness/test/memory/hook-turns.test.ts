/**
 * Quest #140: Clyde's hook speaks when a turn starts and when it really ends, and never while the agent works. Whole turns run
 * here in all four apps, in each app's own payloads, against a server that has something to say to every event. The server's
 * words must not reach a tool call either.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { tempDir, waitFor } from '../helpers.ts'
import { CLYDE_HOOK_SH } from '../../../memory/proxy/hook.js'

const T0 = 1_800_000_000
const TASK = 'plan the billing webhook retry work for stripe'
const dirs: string[] = []
/** Every hook event the server heard, as "event session". */
const heard: string[] = []
/** The server's words, two lines on purpose. */
const BOARD = 'Clyde: quest 7 is open.\nClyde: one message waits for you.'
let delayMs = 0
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    const event = /^\/hooks\/(\w+)/.exec(req.url ?? '')?.[1]
    if (event) heard.push(`${event} ${JSON.parse(body).session_id}`)
    setTimeout(() => {
      // One agent per connection, which the server doesn't know yet.
      res.writeHead(200, { 'x-clyde-registered': '0', 'x-clyde-registered-scope': 'client' })
      res.end(event ? BOARD : 'Clyde: your inbox has 1 message.')
    }, delayMs)
  })
})
before(() => new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r())))
after(() => {
  server.closeAllConnections()
  server.close()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

type App = { client: string; start: string; prompt: string; pre: string; post: string; stop: string; edit: string; shell: string }
const APPS: App[] = [
  { client: 'claude', start: 'SessionStart', prompt: 'UserPromptSubmit', pre: 'PreToolUse', post: 'PostToolUse', stop: 'Stop', edit: 'Edit', shell: 'Bash' },
  { client: 'codex', start: 'SessionStart', prompt: 'UserPromptSubmit', pre: 'PreToolUse', post: 'PostToolUse', stop: 'Stop', edit: 'apply_patch', shell: 'Bash' },
  { client: 'gemini', start: 'SessionStart', prompt: 'BeforeAgent', pre: 'BeforeTool', post: 'AfterTool', stop: 'AfterAgent', edit: 'replace', shell: 'run_shell_command' },
  { client: 'antigravity', start: 'SessionStart', prompt: 'PreInvocation', pre: 'PreToolUse', post: 'PostToolUse', stop: 'Stop', edit: 'replace_file_content', shell: 'run_command' },
]

/** Where each app keeps its own memory. Joined, so no path to one stands in this file. */
const MEMORY_FILE: Record<string, string> = {
  claude: ['/Users/x', '.claude', 'projects', 'p', 'memory', 'notes.md'].join('/'),
  codex: ['/Users/x', '.codex', 'memories', 'notes.md'].join('/'),
  gemini: ['/Users/x', '.gemini', 'GEMINI.md'].join('/'),
  antigravity: ['/Users/x', '.gemini', 'antigravity', 'knowledge', 'k.md'].join('/'),
}

/** Ten tool calls in a row: reads, edits, shells, MCP tools, and one on the app's own memory. */
const TEN = (app: App): [string, Record<string, unknown>][] => [
  ['Read', { file_path: '/repo/a.ts' }],
  [app.shell, { command: 'ls', CommandLine: 'ls' }],
  [app.edit, { file_path: '/repo/a.ts', TargetFile: '/repo/a.ts' }],
  ['Write', { file_path: MEMORY_FILE[app.client], TargetFile: MEMORY_FILE[app.client], content: 'x' }],
  ['mcp__github__create_issue', { title: 'x' }],
  [app.shell, { command: `cat ${MEMORY_FILE[app.client]}`, CommandLine: `cat ${MEMORY_FILE[app.client]}` }],
  ['mcp__clyde__list_quests', {}],
  ['WebFetch', { url: 'https://example.com' }],
  [app.shell, { command: 'git commit -m x', CommandLine: 'git commit -m x' }],
  ['save_memory', { fact: 'x' }],
]

type Out = { raw: string; err: string; ms: number }
/** One computer with one app: `run` is one hook call, and `now` moves a second with each. */
function computer(app: App) {
  const dir = realpathSync(tempDir('clyde-turns-'))
  dirs.push(dir)
  const script = join(dir, 'clyde-hook.sh')
  writeFileSync(script, CLYDE_HOOK_SH)
  chmodSync(script, 0o700)
  let now = T0
  const run = (event: string, payload: Record<string, unknown>) => new Promise<Out>((resolve, reject) => {
    const t = performance.now()
    const child = spawn(script, [app.client, event], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(now++),
        CLYDE_PASEO_AGENT: '', MEMORY_TOKEN: 'dev-tok', MEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, NO_PROXY: '*', no_proxy: '*' },
    })
    let raw = '', err = ''
    child.stdout.on('data', (d) => (raw += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve({ raw, err, ms: performance.now() - t }) : reject(new Error(`${event} exited ${code}: ${err}`))))
    child.stdin.end(JSON.stringify(payload))
  })
  const agy = app.client === 'antigravity'
  const id = (sid: string) => (agy ? { conversationId: sid, rootConversationId: sid, workspacePaths: ['/repo'] } : { session_id: sid, cwd: '/repo' })
  const call = (tool: string, input: Record<string, unknown>) => (agy ? { toolCall: { name: tool, args: input } } : { tool_name: tool, tool_input: input })
  return {
    start: (sid: string, extra = {}) => run(app.start, { ...id(sid), source: 'startup', ...extra }),
    prompt: (sid: string, words: string, extra = {}) => run(app.prompt, { ...id(sid), [agy ? 'lastUserInput' : 'prompt']: words, ...extra }),
    pre: (sid: string, tool: string, input: Record<string, unknown> = {}, extra = {}) => run(app.pre, { ...id(sid), ...call(tool, input), ...extra }),
    post: (sid: string, tool: string, input: Record<string, unknown> = {}, extra = {}) => run(app.post, { ...id(sid), ...call(tool, input), tool_response: 'ok', ...extra }),
    stop: (sid: string, extra = {}) => run(app.stop, { ...id(sid), ...(agy ? { fullyIdle: true } : { stop_hook_active: false }), ...extra }),
  }
}

/** What the app would show or feed its agent, whatever wrapper it came in. */
function words(out: Out): string {
  const raw = out.raw.trim()
  if (!raw.startsWith('{')) return raw
  const d = JSON.parse(raw)
  return d.injectSteps?.[0]?.ephemeralMessage ?? d.hookSpecificOutput?.additionalContext ?? d.hookSpecificOutput?.permissionDecisionReason ?? d.reason ?? ''
}
const nothing = (out: Out, what: string) => assert.deepEqual([out.raw, out.err], ['', ''], `${what} prints nothing`)
const quiet = (out: Out, what: string) => assert.equal(words(out), '', `${what} says nothing`)
const oneLine = (out: Out, what: string) => {
  assert.notEqual(words(out), '', `${what} speaks`)
  assert.equal(words(out).split('\n').length, 1, `${what} speaks in one line: ${words(out)}`)
  assert.equal(out.raw.trim().split('\n').length, 1, what)
}
const asksToSave = (out: Out, what: string) => {
  oneLine(out, what)
  assert.match(JSON.parse(out.raw).decision, /^(block|deny|continue)$/, what)
  assert.match(words(out), /without Clyde remember/, what)
}

for (const app of APPS) {
  test(`${app.client}: ten tool calls in a turn print nothing, with one line at the start and one ask at the end`, async () => {
    const c = computer(app)
    const start = await c.start('s1')
    oneLine(start, 'SessionStart')
    assert.match(words(start), /not registered.*register_agent/)
    const prompt = await c.prompt('s1', TASK)
    oneLine(prompt, 'the prompt')
    assert.match(words(prompt), /register_agent.*Call Clyde recall/, 'both asks are in the one line')
    // Neither a registration nor a recall was made, and nothing is held for that.
    for (const [i, [tool, input]] of TEN(app).entries()) {
      nothing(await c.pre('s1', tool, input), `${tool}, before`)
      nothing(await c.post('s1', tool, input), `${tool}, after`)
      // Antigravity calls PreInvocation again before every step, and the folder can change on the way.
      if (app.client === 'antigravity') quiet(await c.prompt('s1', TASK, { workspacePaths: [i % 2 ? '/repo' : '/repo/sub'] }), `step ${i}`)
    }
    asksToSave(await c.stop('s1'), 'the end of the turn')
    quiet(await c.stop('s1', app.client === 'antigravity' ? { continuationActive: true } : { stop_hook_active: true }), 'the end after the ask')
    quiet(await c.stop('s1'), 'and a third one')
  })

  test(`${app.client}: a prompt while a subagent runs holds neither of them, and the subagent hears nothing`, async () => {
    const c = computer(app)
    const agy = app.client === 'antigravity'
    await c.start('p1')
    await c.prompt('p1', TASK)
    if (agy) nothing(await c.pre('p1', 'invoke_subagent', { Subagents: [{ Prompt: 'Audit every icon on the site' }] }), 'starting a subagent')
    // Antigravity gives a subagent a conversation that names its parent, and Claude Code and Codex send agent_id. Gemini CLI
    // doesn't tell a subagent's calls apart, so there they are plain calls of the session.
    const sid = agy ? 'sub-1' : 'p1'
    const sub = agy ? { rootConversationId: 'p1' } : app.client === 'gemini' ? {} : { agent_id: 'sub-1', agent_type: 'Explore' }
    if (agy) quiet(await c.start(sid, sub), "a subagent's start")
    if (app.client !== 'gemini') quiet(await c.prompt(sid, 'audit every icon in the marketing site', sub), "a subagent's prompt")
    const steps = TEN(app)
    for (const [tool, input] of steps.slice(0, 4)) {
      nothing(await c.pre(sid, tool, input, sub), `the subagent's ${tool}`)
      nothing(await c.post(sid, tool, input, sub), `the subagent's ${tool}, after`)
    }
    // The person writes again while it runs: the parent gets its one line, and both go on.
    oneLine(await c.prompt('p1', 'switch to the hiring page copy for designers'), "the parent's prompt")
    for (const [tool, input] of steps.slice(4, 8)) {
      const [theirs, ours] = await Promise.all([c.pre(sid, tool, input, sub), c.pre('p1', tool, input)])
      nothing(theirs, `the subagent's ${tool}`)
      nothing(ours, `the parent's ${tool}`)
    }
    if (agy) quiet(await c.stop(sid, sub), "a subagent's end")
  })

  test(`${app.client}: the end asks once, and only when a turn changed something and said nothing of it`, async () => {
    const said = app.client === 'gemini' ? 'prompt_response' : 'last_assistant_message'
    const turn = async (sid: string) => {
      const c = computer(app)
      await c.prompt(sid, TASK)
      nothing(await c.pre(sid, app.edit, { file_path: '/repo/a.ts' }), 'the edit')
      return c
    }
    // It changed nothing.
    const read = computer(app)
    await read.prompt('r1', TASK)
    await read.pre('r1', 'Read', { file_path: '/repo/a.ts' })
    quiet(await read.stop('r1'), 'a turn that only read')
    // It saved.
    const saved = await turn('r2')
    nothing(await saved.pre('r2', 'mcp__clyde__remember', { title: 't' }), 'remember')
    nothing(await saved.post('r2', 'mcp__clyde__remember', { title: 't' }, { tool_response: 'Remembered x.' }), 'remember, after')
    quiet(await saved.stop('r2'), 'a turn that saved')
    // It said there was nothing.
    quiet(await (await turn('r3')).stop('r3', { [said]: 'Fixed the typo.\n\nNothing to save.' }), 'a turn that said so')
    // Otherwise it is asked, once.
    const c = await turn('r4')
    asksToSave(await c.stop('r4', { [said]: 'Fixed the typo.' }), 'a turn that said nothing')
    quiet(await c.stop('r4', { [said]: 'Fixed the typo.' }), 'the same turn again')
  })
}

// Claude Code sends background_tasks with Stop, and Antigravity fullyIdle. Codex and Gemini CLI say nothing of the kind.
for (const [client, busy, idle] of [
  ['claude', { background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', description: 'audit' }] }, { background_tasks: [] }],
  ['claude', { background_tasks: [{ id: 'b1', type: 'shell', status: 'completed' }, { id: 'b2', type: 'shell', status: 'running' }] }, { background_tasks: [{ id: 'b1', type: 'shell', status: 'completed' }] }],
  ['antigravity', { fullyIdle: false }, { fullyIdle: true }],
] as const) {
  test(`${client}: a Stop with ${JSON.stringify(busy).slice(0, 60)} is not the end, so the ask waits for the real one`, async () => {
    const app = APPS.find((a) => a.client === client)!
    const c = computer(app)
    await c.prompt('b1', TASK)
    await c.pre('b1', app.edit, { file_path: '/repo/a.ts' })
    quiet(await c.stop('b1', busy), 'the first pause')
    quiet(await c.stop('b1', busy), 'the second pause')
    asksToSave(await c.stop('b1', idle), 'the end')
    quiet(await c.stop('b1', idle), 'after the ask')
    // Saved during the pause: nothing to ask for.
    await c.prompt('b2', TASK)
    await c.pre('b2', app.edit, { file_path: '/repo/a.ts' })
    quiet(await c.stop('b2', busy), 'a pause')
    await c.post('b2', 'mcp__clyde__remember', { title: 't' }, { tool_response: 'Remembered x.' })
    quiet(await c.stop('b2', idle), 'the end of a saved turn')
  })
}

test('a compaction prints nothing, and what the server said then comes with the next prompt, in its one line', async () => {
  const c = computer(APPS[0])
  await c.start('k1')
  await c.prompt('k1', TASK)
  nothing(await c.start('k1', { source: 'compact' }), 'a compaction')
  nothing(await c.pre('k1', 'Bash', { command: 'ls' }), 'the next tool call')
  const next = await c.prompt('k1', 'also cover the refunds that arrive late')
  oneLine(next, 'the next prompt')
  assert.match(words(next), /not registered/)
  // The prompt's own answer and the one from the compaction.
  assert.equal(words(next).split('quest 7 is open').length - 1, 2)
})

test('a finished tool call does not wait for the server, which still hears of it', async () => {
  const c = computer(APPS[0])
  await c.prompt('w1', TASK)
  delayMs = 1500
  try {
    const out = await c.post('w1', 'mcp__clyde__recall', { query: 'billing' })
    nothing(out, 'recall, after')
    assert.ok(out.ms < 1200, `took ${out.ms.toFixed(0)} ms`)
    await waitFor(() => heard.includes('PostToolUse w1'), 10_000, 'the server to hear of the call')
  } finally {
    delayMs = 0
  }
  assert.equal(heard.filter((h) => h === 'PostToolUse w1').length, 1, 'once')
})
