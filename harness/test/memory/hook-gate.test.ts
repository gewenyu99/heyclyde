/**
 * R78 (like-vincent #83): the gate in clyde-hook.sh makes Clyde mandatory. An app that hasn't registered owes a register_agent,
 * a new task owes a recall, and while either is owed every other tool is refused (ToolSearch stays open, to load the tool).
 * A debt expires after 20 minutes. Writes to the app's own memory files are always refused. No token and no network here:
 * the gate is local, so it works for OAuth-only setups and through an outage.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { tempDir } from '../helpers.ts'
import { CLYDE_HOOK_SH } from '../../../memory/proxy/hook.js'

const dirs: string[] = []
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

function env() {
  const dir = tempDir('clyde-gate-')
  dirs.push(dir)
  const script = join(dir, 'clyde-hook.sh')
  writeFileSync(script, CLYDE_HOOK_SH)
  chmodSync(script, 0o700)
  const run = (client: string, event: string, payload: unknown, now = 1_800_000_000) => {
    const r = spawnSync(script, [client, event], {
      input: JSON.stringify(payload), encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(now), CLYDE_PASEO_AGENT: '', MEMORY_TOKEN: '', MEMORY_URL: '' },
    })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  /** The decision a PreToolUse (or Gemini BeforeTool) call comes back with: deny or allow. */
  const decide = (client: string, tool: string, input: Record<string, unknown> = {}, sid = 's1', now?: number) => {
    const out = run(client, client === 'gemini' ? 'BeforeTool' : 'PreToolUse', { session_id: sid, tool_name: tool, tool_input: input }, now)
    if (!out) return 'allow'
    const d = JSON.parse(out)
    return d.hookSpecificOutput?.permissionDecision ?? d.decision ?? 'allow'
  }
  return { run, decide }
}

const T0 = 1_800_000_000

test('R78 an unregistered app registers before anything else', () => {
  const g = env()
  const start = g.run('claude', 'SessionStart', { session_id: 's1' }, T0)
  assert.match(start, /register_agent \(name, context, surface, description, computer, type, projects\) before anything else/)
  assert.match(start, /only memory/)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 1), 'deny')
  assert.equal(g.decide('claude', 'ToolSearch', {}, 's1', T0 + 2), 'allow')
  assert.equal(g.decide('claude', 'mcp__claude_ai_Clyde__register_agent', {}, 's1', T0 + 3), 'allow')
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 4), 'allow')
  // Registered once, the app's next session isn't asked again.
  assert.doesNotMatch(g.run('claude', 'SessionStart', { session_id: 's2' }, T0 + 5), /not registered/)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's2', T0 + 6), 'allow')
})

test('R78 a new task is blocked before recall and allowed after', () => {
  const g = env()
  g.decide('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  const nudge = g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0)
  assert.match(nudge, /recall comes first/)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 1), 'deny')
  assert.equal(g.decide('claude', 'Read', { file_path: '/tmp/x' }, 's1', T0 + 2), 'deny')
  assert.equal(g.decide('claude', 'ToolSearch', {}, 's1', T0 + 3), 'allow')
  assert.equal(g.decide('claude', 'mcp__clyde__recall', { query: 'billing webhook' }, 's1', T0 + 4), 'allow')
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 5), 'allow')
  // A quick follow-up owes no recall, only the save reminder.
  assert.doesNotMatch(g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'push it' }, T0 + 60), /recall/)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 61), 'allow')
  // The same gate holds in Codex and Gemini CLI, each in its own output.
  g.run('codex', 'UserPromptSubmit', { session_id: 'c1', prompt: 'migrate the invoices table to the new schema today' }, T0)
  assert.equal(g.decide('codex', 'Bash', { command: ['bash', '-lc', 'ls'] }, 'c1', T0 + 1), 'deny')
  assert.equal(g.decide('codex', 'mcp__clyde__recall', {}, 'c1', T0 + 2), 'allow')
  assert.equal(g.decide('codex', 'Bash', { command: ['bash', '-lc', 'ls'] }, 'c1', T0 + 3), 'allow')
  g.run('gemini', 'BeforeAgent', { session_id: 'g1', prompt: 'migrate the invoices table to the new schema today' }, T0)
  assert.deepEqual(JSON.parse(g.run('gemini', 'BeforeTool', { session_id: 'g1', tool_name: 'run_shell_command', tool_input: { command: 'ls' } }, T0 + 1)).decision, 'deny')
  assert.equal(g.decide('gemini', 'mcp_clyde_recall', {}, 'g1', T0 + 2), 'allow')
  assert.equal(g.decide('gemini', 'run_shell_command', { command: 'ls' }, 'g1', T0 + 3), 'allow')
})

// R82 (like-vincent #87): a subagent's tool calls (Claude Code sends agent_id) are never held for the parent's recall debt,
// while the memory-file guard still binds them.
test('R82 subagents are never gated', () => {
  const g = env()
  g.decide('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  assert.match(g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0), /recall comes first/)
  const sub = (tool: string, input: Record<string, unknown>, now: number) => {
    const out = g.run('claude', 'PreToolUse', { session_id: 's1', agent_id: 'sub-1', agent_type: 'Explore', tool_name: tool, tool_input: input }, now)
    if (!out) return 'allow'
    return JSON.parse(out).hookSpecificOutput?.permissionDecision ?? 'allow'
  }
  const calls: [string, Record<string, unknown>][] = [['Bash', { command: 'ls' }], ['Read', { file_path: '/tmp/x' }], ['WebFetch', { url: 'https://example.com' }]]
  assert.deepEqual(calls.map(([t, i], k) => sub(t, i, T0 + 1 + k)), ['allow', 'allow', 'allow'])
  assert.deepEqual(calls.map(([t, i], k) => g.decide('claude', t, i, 's1', T0 + 10 + k)), ['deny', 'deny', 'deny'])
  assert.equal(sub('Write', { file_path: '/Users/x/.claude/projects/p/memory/MEMORY.md', content: 'x' }, T0 + 20), 'deny')
})

test('R78 a debt expires after 20 minutes', () => {
  const g = env()
  g.decide('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 1200), 'deny')
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 1201), 'allow')
  // And a registration debt the same way.
  const h = env()
  h.run('claude', 'SessionStart', { session_id: 'r1' }, T0)
  assert.equal(h.decide('claude', 'Bash', { command: 'ls' }, 'r1', T0 + 1201), 'allow')
})

test("R78 writes to the app's own memory files are always refused", () => {
  const g = env()
  g.decide('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  const home = '/Users/someone'
  const memFile = `${home}/.claude/projects/-Users-someone-repo/memory/notes.md`
  assert.equal(g.decide('claude', 'Write', { file_path: memFile, content: 'x' }), 'deny')
  assert.equal(g.decide('claude', 'Edit', { file_path: `${home}/.claude/memory/x.md`, old_string: 'a', new_string: 'b' }), 'deny')
  assert.equal(g.decide('claude', 'Bash', { command: `echo hi >> ${home}/repo/${'MEMORY'}.md` }), 'deny')
  assert.equal(g.decide('codex', 'apply_patch', { input: `*** Begin Patch\n*** Add File: ${home}/.codex/memories/x.md\n+hi\n*** End Patch` }), 'deny')
  assert.equal(g.decide('codex', 'Bash', { command: ['bash', '-lc', `cat > ${home}/.codex/memories_v2/a.json`] }), 'deny')
  assert.equal(g.decide('gemini', 'save_memory', { fact: 'x' }), 'deny')
  assert.equal(g.decide('antigravity', 'write_to_file', { TargetFile: `${home}/.gemini/antigravity/knowledge/k.md`, CodeContent: 'x' }), 'deny')
  // Content that only mentions memory, and ordinary files, pass.
  assert.equal(g.decide('claude', 'Write', { file_path: `${home}/repo/notes.md`, content: 'see .claude/projects/x/memory/ for nothing' }), 'allow')
  assert.equal(g.decide('claude', 'Edit', { file_path: `${home}/repo/src/memory/store.ts`, old_string: 'a', new_string: 'b' }), 'allow')
  assert.equal(JSON.parse(g.run('antigravity', 'PreToolUse', { conversationId: 'a1', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } })).decision, 'allow')
})

test('R78 the gate answers in under 300 ms', () => {
  const g = env()
  g.decide('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0)
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const t = performance.now()
    assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 10), 'deny')
    times.push(performance.now() - t)
  }
  times.sort((a, b) => a - b)
  const median = (times[9] + times[10]) / 2
  assert.ok(median <= 300, `median ${median.toFixed(0)} ms`)
})

test("Antigravity's recall through call_mcp_tool pays the debt; other tools wait for it", () => {
  const g = env()
  g.decide('antigravity', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'register_agent' }, 'a0', T0)
  g.run('antigravity', 'PreInvocation', { conversationId: 'a1', lastUserInput: 'migrate the invoices table to the new schema today' }, T0)
  assert.equal(g.decide('antigravity', 'run_command', { CommandLine: 'ls' }, 'a1', T0 + 1), 'deny')
  assert.equal(g.decide('antigravity', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'list_quests' }, 'a1', T0 + 2), 'deny')
  assert.equal(g.decide('antigravity', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'recall', Arguments: { query: 'invoices schema' } }, 'a1', T0 + 3), 'allow')
  assert.equal(g.decide('antigravity', 'run_command', { CommandLine: 'ls' }, 'a1', T0 + 4), 'allow')
})

test('Claude Desktop UUID connector tool names pay registration, recall, and remember gates', () => {
  const g = env()
  const cid = 'mcp__b49facd9-22e8-4aab-9606-3ce6c6a7d959'
  g.run('claude', 'SessionStart', { session_id: 'u1' }, T0)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 'u1', T0 + 1), 'deny')
  assert.equal(g.decide('claude', `${cid}__register_agent`, {}, 'u1', T0 + 2), 'allow')
  g.run('claude', 'UserPromptSubmit', { session_id: 'u1', prompt: 'explore the medical venture server read only' }, T0 + 3)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 'u1', T0 + 4), 'deny')
  assert.equal(g.decide('claude', `${cid}__list_quests`, {}, 'u1', T0 + 5), 'deny')
  assert.equal(g.decide('claude', `${cid}__recall`, { query: 'medical venture server' }, 'u1', T0 + 6), 'allow')
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 'u1', T0 + 7), 'allow')
  g.run('claude', 'PostToolUse', { session_id: 'u1', tool_name: `${cid}__remember`, tool_input: { title: 't', body: 'b' }, tool_response: {} }, T0 + 8)
  assert.equal(g.run('claude', 'Stop', { session_id: 'u1' }, T0 + 9), '')
})

test('Clyde down: nothing is owed or blocked, and the agent hears Clyde is busy', () => {
  const dir = tempDir('clyde-down-')
  dirs.push(dir)
  const script = join(dir, 'clyde-hook.sh')
  writeFileSync(script, CLYDE_HOOK_SH)
  chmodSync(script, 0o700)
  // A token and a server that refuses every connection: the hook's call to Clyde fails at once.
  const run = (event: string, payload: unknown, now: number) => {
    const r = spawnSync(script, ['claude', event], {
      input: JSON.stringify(payload), encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(now), MEMORY_TOKEN: 'tok', MEMORY_URL: 'http://127.0.0.1:9' },
    })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  const start = run('SessionStart', { session_id: 'd1' }, T0)
  assert.match(start, /busy right now/)
  assert.match(start, /support@heyclyde\.me/)
  assert.doesNotMatch(start, /refused/)
  const nudge = run('UserPromptSubmit', { session_id: 'd1', prompt: 'plan the billing webhook retry work for stripe' }, T0 + 1)
  assert.match(nudge, /busy right now/)
  assert.doesNotMatch(nudge, /refused/)
  assert.equal(run('PreToolUse', { session_id: 'd1', tool_name: 'Bash', tool_input: { command: 'ls' } }, T0 + 2), '')
})

test("a repository's address: never sent in metadata mode, and without its password in full mode", async () => {
  const dir = tempDir('clyde-remote-')
  dirs.push(dir)
  const script = join(dir, 'clyde-hook.sh'), repo = join(dir, 'repo')
  writeFileSync(script, CLYDE_HOOK_SH)
  chmodSync(script, 0o700)
  const git = (...args: string[]) => assert.equal(spawnSync('git', args, { env: { PATH: process.env.PATH, HOME: dir } }).status, 0)
  git('init', '-q', repo)
  git('-C', repo, 'remote', 'add', 'origin', 'x')
  let body: Record<string, unknown> = {}
  const server = http.createServer((req, res) => {
    let text = ''
    req.on('data', (d) => (text += d))
    req.on('end', () => { if (req.url?.startsWith('/hooks/')) body = JSON.parse(text); res.end('') })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const start = async (remote: string, mode: string, extra = {}) => {
    git('-C', repo, 'remote', 'set-url', 'origin', remote)
    body = {}
    await new Promise<void>((resolve) => {
      const child = spawn(script, ['claude', 'SessionStart'], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(T0),
          MEMORY_HOOKS: mode, MEMORY_TOKEN: 't', MEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, NO_PROXY: '*', no_proxy: '*' },
      })
      child.stdout.resume()
      child.stdin.end(JSON.stringify({ session_id: 'r1', cwd: repo, ...extra }))
      child.on('close', () => resolve())
    })
    assert.equal(body.session_id, 'r1', 'the call was made')
    return body.git_remote
  }
  try {
    for (const [remote, sent] of [
      ['https://ada:hunter2@github.com/kettle/tea.git', 'https://github.com/kettle/tea.git'],
      ['https://ghp_token@github.com/kettle/tea.git', 'https://github.com/kettle/tea.git'],
      ['https://ada:p@ss@example.com:8443/@kettle/tea.git', 'https://example.com:8443/@kettle/tea.git'],
      ['ssh://git:hunter2@example.com/tea.git', 'ssh://git@example.com/tea.git'],
      ['git@github.com:kettle/tea.git', 'git@github.com:kettle/tea.git'],
      ['https://github.com/kettle/tea.git', 'https://github.com/kettle/tea.git'],
    ]) assert.equal(await start(remote, 'full'), sent, remote)
    // What the app itself says is cleaned too.
    assert.equal(await start('x', 'full', { git_remote: 'https://ada:hunter2@example.com/a.git' }), 'https://example.com/a.git')
    assert.equal(await start('https://ada:hunter2@github.com/kettle/tea.git', 'metadata'), undefined)
    assert.ok(!JSON.stringify(body).includes('kettle/tea.git'))
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test("a sign-in that ended:the hook says so once a session, blocks nothing and stops sending", async () => {
  const dir = tempDir('clyde-ended-')
  dirs.push(dir)
  const script = join(dir, 'clyde-hook.sh')
  writeFileSync(script, CLYDE_HOOK_SH)
  chmodSync(script, 0o700)
  let calls = 0, status = 401
  const server = http.createServer((req, res) => { calls++; req.resume(); res.writeHead(status); res.end() })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const run = (event: string, payload: unknown, now: number, token = 'ended') => new Promise<string>((resolve) => {
    const child = spawn(script, ['claude', event], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(now),
        CLYDE_PASEO_AGENT: '', MEMORY_TOKEN: token, MEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, NO_PROXY: '*', no_proxy: '*' },
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stdin.end(JSON.stringify(payload))
    child.on('close', () => resolve(out.trim()))
  })
  const work = { session_id: 'e1', prompt: 'plan the billing webhook retry work for stripe' }
  try {
    const first = await run('UserPromptSubmit', work, T0)
    assert.match(first, /signed out/)
    assert.match(first, /curl -fsSL https:\/\/heyclyde\.me\/install \| sh/)
    assert.doesNotMatch(first, /busy right now|refused/)
    assert.equal(calls, 1)
    assert.equal(await run('PreToolUse', { session_id: 'e1', tool_name: 'Bash', tool_input: { command: 'ls' } }, T0 + 1), '')
    assert.equal(await run('UserPromptSubmit', { session_id: 'e1', prompt: 'now write the migration for the invoices table' }, T0 + 60), '', 'once is enough')
    assert.match(await run('SessionStart', { session_id: 'e2' }, T0 + 70), /signed out/)
    await run('Stop', { session_id: 'e1' }, T0 + 80)
    assert.equal(calls, 1, 'nothing more was sent')
    // A new token goes out at once, and an old one is tried again after an hour in case the server was wrong.
    status = 200
    assert.doesNotMatch(await run('SessionStart', { session_id: 'e3' }, T0 + 90, 'new'), /signed out/)
    assert.ok(calls > 1)
    status = 401
    await run('UserPromptSubmit', { ...work, session_id: 'e4' }, T0 + 100)
    const held = calls
    status = 200
    assert.doesNotMatch(await run('SessionStart', { session_id: 'e5' }, T0 + 3800), /signed out/)
    assert.ok(calls > held)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
