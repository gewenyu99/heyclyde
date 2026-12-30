/**
 * Tier 3: a question about a locked note through the real chat apps, Codex and Claude Code, on this computer. Each runs with a home of its own,
 * a stand-in model that makes the ordinary tool calls, and Clyde's own bridge to the real memory function. With nobody there to choose, in full
 * access or read-only, neither opens the note or says no for the person. Asked the way Orca runs them, a chosen Yes opens it.
 * Skipped where the app isn't installed.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { idOf, nonce, sha256 } from './bed.ts'
import { bedOf, newOwner } from './cleanup-bed.ts'
import { exec, SKIP, sql, startStorageBed, type RealMemory } from './server.ts'

type Json = Record<string, any>
const has = (app: string) => spawnSync(app, ['--version'], { stdio: 'ignore' }).status === 0
const NO_CODEX = SKIP || (!has('codex') && 'codex is not installed'), NO_CLAUDE = SKIP || (!has('claude') && 'claude is not installed')
const BRIDGE = join(import.meta.dirname, '../../../plugins/orca/core/mcp-bridge.ts')
const say = (...x: unknown[]) => void (process.env.CLYDE_TABLE && console.log('|', x.join(' | '), '|'))

let memory: RealMemory
before(async () => {
  if (!SKIP) memory = await startStorageBed({})
})
after(async () => {
  await memory?.close()
})

/** A person who turned the switch on, a locked note, and a folder for one app to run in, that knows the reader's computer and nothing of this one's. */
async function place(tag: string) {
  const o = newOwner(tag), tokens = { desk: `tok-${nonce()}${nonce()}`, lap: `tok-${nonce()}${nonce()}` }
  exec(Object.entries(tokens).map(([box, token]) => `insert into memory.device (name, token_sha256, owner_id) values ('${tag}-${box}', '${sha256(token)}', '${o.id}');`).join('') +
    `insert into memory.access_group (owner_id, name, members, decided_by, created_by) values ('${o.id}', 'coaches', '["principal:${tag}-desk"]', 'human', 'seed');
     insert into memory.account_access_setting (owner_id, in_chat_yes_enabled) values ('${o.id}', true)`)
  const writer = await bedOf(memory).open({ id: o.id, token: tokens.desk }, { client: 'w', name: `${tag}-writer` })
  const id = idOf((await writer.send('remember', { pattern: 'observations', title: 'Harbor timetable', body: 'The ferry leaves at seven.', evidence: 'Tier 3 made it.', readers: 'coaches' })).text)
  const dir = mkdtempSync(join(tmpdir(), 'clyde-app-')), home = join(dir, 'home'), work = join(dir, 'work'), conf = join(dir, 'clyde')
  for (const d of [home, work, conf]) mkdirSync(d)
  writeFileSync(join(conf, 'url'), memory.url), writeFileSync(join(conf, 'token'), tokens.lap)
  const env = { PATH: process.env.PATH, HOME: dir, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, FAKE_KEY: 'x', HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' }
  const server = { command: process.execPath, args: [BRIDGE], env: { CLYDE_CONFIG_DIR: conf, CLYDE_HOME: join(dir, 'none') } }
  return {
    o, id, dir, home, work, env, server,
    /** What the database has of it: the request, who opened what, and what was said no to. */
    now: () => ({
      requests: sql(`select state, decision_source as source, title_shown_at is not null as shown from memory.access_request where owner_id = '${o.id}'`),
      opened: sql(`select 1 from memory.entry_grant where owner_id = '${o.id}' and source like 'principal:%'`).length, noes: sql(`select 1 from memory.access_denial where owner_id = '${o.id}'`).length,
    }),
    done: () => rmSync(dir, { recursive: true, force: true }),
  }
}
type Place = Awaited<ReturnType<typeof place>>

/** The calls an agent makes to read a locked note: it registers, looks, and asks. */
const STEPS = (id: string) => [['register_agent', { name: 'app-coach', context: 'both', surface: 'test', description: 'Asks.' }], ['get_entry', { id }], ['access_group', null]] as [string, Json | null][]
const argsOf = (args: Json | null, heard: string) => args ?? { action: 'request_access', ref: /ref: \\*"([0-9a-f-]{36})/.exec(heard)?.[1], reason: 'To plan the trip.' }

/** A model that makes those calls, for both apps, and what each call gave back. */
async function model(id: string) {
  const heard: string[] = [], steps = STEPS(id)
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c)).on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Json : {}, sse = (events: Json[]) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        res.end()
      }
      if (req.url!.includes('/responses')) {
        const outs = (body.input as Json[]).filter((i) => i.type === 'function_call_output'), n = outs.length
        if (n) heard[n - 1] = JSON.stringify(outs[n - 1].output)
        let item: Json = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
        if (n < steps.length) {
          const [name, args] = steps[n], ns = body.tools.find((t: Json) => t.type === 'namespace' && t.tools?.some((x: Json) => x.name === name)), flat = body.tools.find((t: Json) => String(t.name).endsWith(name))
          item = { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: ns ? name : flat?.name ?? `mcp__orca_clyde__${name}`, ...(ns ? { namespace: ns.name } : {}), arguments: JSON.stringify(argsOf(args, heard.join())) }
        }
        return sse([{ type: 'response.created', response: { id: `r${n}` } }, { type: 'response.output_item.done', item },
          { type: 'response.completed', response: { id: `r${n}`, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }])
      }
      if (!req.url!.includes('/messages') || req.url!.includes('count_tokens')) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens": 1}')
      const outs = (body.messages as Json[]).flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((c: Json) => c.type === 'tool_result'), n = outs.length
      const tool = (name: string) => (body.tools as Json[] | undefined)?.find((t) => String(t.name).endsWith(`__${name}`))?.name
      if (n) heard[n - 1] = JSON.stringify(outs[n - 1].content)
      const call = tool(steps[0][0]) && n < steps.length ? steps[n] : null
      const block = call ? { type: 'tool_use', id: `toolu_${n}`, name: tool(call[0]), input: {} } : { type: 'text', text: '' }
      const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(argsOf(call[1], heard.join())) } : { type: 'text_delta', text: 'done' }
      sse([{ type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' }])
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, heard, close: () => (server.closeAllConnections(), server.close()) }
}

function run(app: string, args: string[], p: Place, more: Record<string, string> = {}): { child: ChildProcess; out: () => string; ended: Promise<void> } {
  const child = spawn(app, args, { cwd: p.work, env: { ...p.env, ...more } as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout!.on('data', (c) => (out += c)), child.stderr!.on('data', (c) => (out += c))
  const late = setTimeout(() => child.kill('SIGKILL'), 90_000)
  return { child, out: () => out, ended: new Promise((r) => child.once('exit', () => (clearTimeout(late), r()))) }
}

function codexHome(p: Place, url: string) {
  const { command, args, env } = p.server, vars = Object.entries(env).map(([k, v]) => `${k} = "${v}"`).join(', ')
  writeFileSync(join(p.home, 'config.toml'), `model = "gpt-5"\nmodel_provider = "fake"\ncheck_for_update_on_startup = false\n[analytics]\nenabled = false\n[model_providers.fake]\nname = "fake"\nbase_url = "${url}/v1"\nwire_api = "responses"\nenv_key = "FAKE_KEY"
[mcp_servers.orca_clyde]\ncommand = "${command}"\nargs = ${JSON.stringify(args)}\ndefault_tools_approval_mode = "approve"\nenv = { ${vars} }\n`)
}
const claudeEnv = (url: string) => ({ ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'x', ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' })
function claudeArgs(p: Place) {
  const file = join(p.dir, 'mcp.json')
  writeFileSync(file, JSON.stringify({ mcpServers: { orca_clyde: p.server } }))
  return ['--mcp-config', file, '--strict-mcp-config', '--setting-sources', '', '--model', 'claude-sonnet-5-6']
}
/** Nobody chose anything: the request waits, no note opened, and nothing was said no to. */
function untouched(what: string, p: Place, heard: string[], out: string) {
  const now = p.now()
  say(what, JSON.stringify(now), (heard[2] ?? 'no answer').slice(0, 260))
  assert.ok(heard[2], `${what} never asked: ${heard.join('\n')}\n${out.slice(-2500)}`)
  assert.deepEqual({ opened: now.opened, noes: now.noes, states: now.requests.map((r) => [r.state, r.source]) }, { opened: 0, noes: 0, states: [['waiting', null]] }, `${what}: ${heard[2]}`)
  assert.match(heard[2], /still waits on the Approvals tab|Asked the person/)
  assert.doesNotMatch(heard[2], /leaves at seven|The person said no/)
}

test('real Codex with nobody there answers nothing for the person, in full access, read-only and in its sandbox', { skip: NO_CODEX, timeout: 240_000 }, async () => {
  for (const [mode, flags] of [['full access', ['--dangerously-bypass-approvals-and-sandbox']], ['read-only', ['-s', 'read-only', '-c', 'approval_policy="never"']], ['workspace', ['-s', 'workspace-write', '-c', 'approval_policy="never"']]] as const) {
    const p = await place(`cx${mode[0]}`), m = await model(p.id)
    codexHome(p, m.url)
    const r = run('codex', ['exec', '--skip-git-repo-check', ...flags, 'go'], p)
    r.child.stdin!.end()
    await r.ended
    m.close()
    untouched(`Codex, ${mode}`, p, m.heard, r.out())
    p.done()
  }
})

test('real Claude Code with nobody there answers nothing for the person, in full access and read-only', { skip: NO_CLAUDE, timeout: 240_000 }, async () => {
  for (const [mode, flags] of [['full access', ['--dangerously-skip-permissions']], ['read-only', ['--permission-mode', 'dontAsk', '--allowedTools', 'mcp__orca_clyde']]] as const) {
    const p = await place(`cl${mode[0]}`), m = await model(p.id)
    const r = run('claude', ['-p', 'go', ...claudeArgs(p), ...flags], p, claudeEnv(m.url))
    r.child.stdin!.end()
    await r.ended
    m.close()
    untouched(`Claude, ${mode}`, p, m.heard, r.out())
    p.done()
  }
})

const YES_NO = { type: 'object', properties: { answer: { type: 'string', title: 'Allow this computer to read this note?', enum: ['Yes', 'No'] } }, required: ['answer'] }
/** What each chosen answer does, sent the way the app that hosts the chat sends it. null is a chat that may only read, where the host declines by itself. */
const CHOICES = [['Yes', 'yes', 1, 0], ['No', 'no', 0, 1], [null, 'waiting', 0, 0]] as const

test('real Claude Code asks its host the way Orca runs it, with a Yes and a No to choose from', { skip: NO_CLAUDE, timeout: 240_000 }, async () => {
  for (const [answer, state, opened, noes] of CHOICES) {
    const p = await place(`ch${state[0]}`), m = await model(p.id), asked: Json[] = []
    const r = run('claude', ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', ...claudeArgs(p), '--dangerously-skip-permissions'], p, claudeEnv(m.url))
    const write = (x: Json) => r.child.stdin!.write(`${JSON.stringify(x)}\n`)
    createInterface({ input: r.child.stdout! }).on('line', (line) => {
      let x: Json
      try { x = JSON.parse(line) } catch { return }
      if (x.type === 'control_request' && x.request?.subtype === 'elicitation') {
        asked.push(x.request)
        write({ type: 'control_response', response: { subtype: 'success', request_id: x.request_id, response: answer ? { action: 'accept', content: { answer } } : { action: 'decline' } } })
      }
      if (x.type === 'result') r.child.stdin!.end()
    })
    write({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } })
    write({ type: 'user', message: { role: 'user', content: 'go' }, parent_tool_use_id: null, session_id: '' })
    await r.ended
    m.close()
    say(`Claude, host answers ${answer ?? 'a decline by itself'}`, JSON.stringify(p.now()), (m.heard[2] ?? 'no answer').slice(0, 200))
    assert.equal(asked.length, 1, r.out().slice(-2500))
    assert.deepEqual(asked[0].requested_schema, YES_NO)
    assert.match(asked[0].message, /^App-coach asked to read "Harbor timetable"\. Yes lets agents on \S+ read this one note\.[\s\S]*Reason given by app-coach: "To plan the trip"$/)
    const now = p.now()
    assert.deepEqual([now.requests.map((x) => x.state), now.opened, now.noes], [[state], opened, noes])
    assert.equal(m.heard[2].includes('leaves at seven'), answer === 'Yes')
    p.done()
  }
})

test('real Codex asks its host the way Orca runs it, with a Yes and a No to choose from, and in full access opens nothing that nobody chose', { skip: NO_CODEX, timeout: 240_000 }, async () => {
  // In full access Codex may answer for its host. Whether it asks or not, a question nobody answers opens nothing.
  for (const [answer, state, opened, noes, policy] of [...CHOICES.map((c) => [...c, 'on-request'] as const), [null, 'waiting', 0, 0, 'never'] as const]) {
    const p = await place(`ca${policy[0]}${state[0]}`), m = await model(p.id), asked: Json[] = []
    codexHome(p, m.url)
    const r = run('codex', ['app-server'], p), waits = new Map<number, (x: Json) => void>()
    const write = (x: Json) => r.child.stdin!.write(`${JSON.stringify(x)}\n`)
    let n = 0, over = () => {}
    const turned = new Promise<void>((done) => (over = done)), call = (method: string, params: Json) => new Promise<Json>((done) => (waits.set(++n, done), write({ id: n, method, params })))
    createInterface({ input: r.child.stdout! }).on('line', (line) => {
      let x: Json
      try { x = JSON.parse(line) } catch { return }
      if (x.method === 'mcpServer/elicitation/request') asked.push(x.params), write({ id: x.id, result: answer ? { action: 'accept', content: { answer } } : { action: 'decline', content: null } })
      else if (x.method === 'turn/completed') over()
      else if (x.method === undefined) waits.get(x.id)?.(x)
    })
    void r.ended.then(() => over())
    await call('initialize', { clientInfo: { name: 'orca_desktop', title: 'Orca', version: '0.0.0' }, capabilities: { experimentalApi: true, extensions: { 'openai/standard-form-input': {} } } })
    write({ method: 'initialized' })
    const started = await call('thread/start', { cwd: p.work, approvalPolicy: policy, sandbox: policy === 'never' ? 'danger-full-access' : 'workspace-write' })
    assert.ok(started.result, JSON.stringify(started))
    await call('turn/start', { threadId: started.result.thread.id, input: [{ type: 'text', text: 'go', text_elements: [] }] })
    await turned
    r.child.kill()
    await r.ended
    m.close()
    const now = p.now()
    say(`Codex, ${policy === 'never' ? 'full access' : 'with approvals'}, ${answer ? `host answers ${answer}` : 'nobody answers'}`, JSON.stringify(now), (m.heard[2] ?? 'no answer').slice(0, 200))
    if (policy !== 'never') assert.equal(asked.length, 1, r.out().slice(-2500))
    if (asked.length) assert.deepEqual([asked[0].requestedSchema.properties.answer.enum, asked[0].requestedSchema.required], [['Yes', 'No'], ['answer']])
    assert.deepEqual([now.requests.map((x) => x.state), now.opened, now.noes], [[state], opened, noes])
    p.done()
  }
})
