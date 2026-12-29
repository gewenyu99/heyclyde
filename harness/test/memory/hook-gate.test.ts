/**
 * What clyde-hook.sh keeps between events. Quest #140 took the gate out: no tool call is refused, held or answered. An app that
 * hasn't registered still owes a register_agent (R78, like-vincent #83), a new task is still pointed at a recall, and both are said
 * when a turn starts. Every tool call in this file is checked to print nothing at all. hook-turns.test.ts walks whole turns.
 * Most tests here have no token and no network, as in OAuth-only setups.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { tempDir, waitFor } from '../helpers.ts'
import { CLYDE_HOOK_SH } from '../../../memory/proxy/hook.js'

const dirs: string[] = []
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'BeforeTool', 'AfterTool']
/** The state file one session's hooks share. */
function stateOf(dir: string, client: string, sid: string): Record<string, unknown> {
  const file = join(dir, 'state', `${createHash('sha256').update(`${client}:${sid}`).digest('hex').slice(0, 24)}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
}
/** True while the next turn start will ask the session to register. */
const owesRegistration = (dir: string, client: string, sid: string) => 'register_debt' in stateOf(dir, client, sid)

function env() {
  const dir = realpathSync(tempDir('clyde-gate-'))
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
    if (TOOL_EVENTS.includes(event)) assert.equal(r.stdout + r.stderr, '', `${client} ${event} prints nothing`)
    return r.stdout.trim()
  }
  /** Runs a PreToolUse (or Gemini BeforeTool) call, which must print nothing, and says whether the session still owes a registration. */
  const owed = (client: string, tool: string, input: Record<string, unknown> = {}, sid = 's1', now?: number) => {
    run(client, client === 'gemini' ? 'BeforeTool' : 'PreToolUse', { session_id: sid, tool_name: tool, tool_input: input }, now)
    return owesRegistration(dir, client, sid)
  }
  const words = (client: string, sid: string) => (stateOf(dir, client, sid).task_words ?? []) as string[]
  return { run, owed, words, dir }
}

const T0 = 1_800_000_000

test('R78 an unregistered app is asked to register before anything else, and only register_agent settles it', () => {
  const g = env()
  const start = g.run('claude', 'SessionStart', { session_id: 's1' }, T0)
  assert.match(start, /register_agent \(name, context, surface, description, computer, type, projects\) before anything else/)
  assert.match(start, /only memory/)
  assert.equal(g.owed('claude', 'Bash', { command: 'ls' }, 's1', T0 + 1), true)
  assert.equal(g.owed('claude', 'ToolSearch', {}, 's1', T0 + 2), true)
  assert.equal(g.owed('claude', 'mcp__claude_ai_Clyde__register_agent', {}, 's1', T0 + 3), false)
  assert.equal(g.owed('claude', 'Bash', { command: 'ls' }, 's1', T0 + 4), false)
  // Registered once, the app's next session isn't asked again.
  assert.doesNotMatch(g.run('claude', 'SessionStart', { session_id: 's2' }, T0 + 5), /not registered/)
  assert.equal(g.owed('claude', 'Bash', { command: 'ls' }, 's2', T0 + 6), false)
})

test('R78 a new task is pointed at a recall when the turn starts, and its tool calls go through without one', () => {
  const g = env()
  g.owed('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  const nudge = g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0)
  assert.match(nudge, /new task\. Call Clyde recall first/)
  // run() checks that each of these calls printed nothing.
  g.owed('claude', 'Bash', { command: 'ls' }, 's1', T0 + 1)
  g.owed('claude', 'Read', { file_path: '/tmp/x' }, 's1', T0 + 1)
  g.owed('claude', 'ToolSearch', {}, 's1', T0 + 3)
  g.owed('claude', 'mcp__clyde__recall', { query: 'billing webhook' }, 's1', T0 + 4)
  g.owed('claude', 'Bash', { command: 'ls' }, 's1', T0 + 5)
  // A quick follow-up owes no recall, only the save reminder.
  assert.doesNotMatch(g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'push it' }, T0 + 60), /recall/)
  g.owed('claude', 'Bash', { command: 'ls' }, 's1', T0 + 61)
  // The same in Codex and Gemini CLI, each in its own output.
  assert.match(g.run('codex', 'UserPromptSubmit', { session_id: 'c1', prompt: 'migrate the invoices table to the new schema today' }, T0), /new task\. Call Clyde recall first/)
  g.owed('codex', 'Bash', { command: ['bash', '-lc', 'ls'] }, 'c1', T0 + 1)
  g.owed('codex', 'mcp__clyde__recall', {}, 'c1', T0 + 2)
  g.owed('codex', 'Bash', { command: ['bash', '-lc', 'ls'] }, 'c1', T0 + 3)
  const gemini = JSON.parse(g.run('gemini', 'BeforeAgent', { session_id: 'g1', prompt: 'migrate the invoices table to the new schema today' }, T0))
  assert.match(gemini.hookSpecificOutput.additionalContext, /new task\. Call Clyde recall first/)
  g.owed('gemini', 'run_shell_command', { command: 'ls' }, 'g1', T0 + 1)
  g.owed('gemini', 'mcp_clyde_recall', {}, 'g1', T0 + 2)
  g.owed('gemini', 'run_shell_command', { command: 'ls' }, 'g1', T0 + 3)
})

// R82 (like-vincent #87): a subagent (Claude Code sends agent_id) hears nothing, whatever its parent was told.
test('R82 subagents are never gated', () => {
  const g = env()
  g.owed('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  assert.match(g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0), /new task\. Call Clyde recall first/)
  const calls: [string, Record<string, unknown>][] = [['Bash', { command: 'ls' }], ['Read', { file_path: '/tmp/x' }], ['WebFetch', { url: 'https://example.com' }],
    ['Write', { file_path: '/Users/x/.claude/projects/p/memory/MEMORY.md', content: 'x' }]]
  for (const [k, [tool_name, tool_input]] of calls.entries()) {
    assert.equal(g.run('claude', 'PreToolUse', { session_id: 's1', agent_id: 'sub-1', agent_type: 'Explore', tool_name, tool_input }, T0 + 1 + k), '')
    assert.equal(g.run('claude', 'PreToolUse', { session_id: 's1', tool_name, tool_input }, T0 + 10), '', 'nor is the parent')
  }
})

test('an unregistered session is asked again at its next task, however long that takes, and never in between', () => {
  const h = env()
  h.run('claude', 'SessionStart', { session_id: 'r1' }, T0)
  assert.equal(h.owed('claude', 'Bash', { command: 'ls' }, 'r1', T0 + 1201), true)
  assert.match(h.run('claude', 'UserPromptSubmit', { session_id: 'r1', prompt: 'plan the billing webhook retry work for stripe' }, T0 + 1202), /not registered/)
})

test("R78 no tool call is refused, not even one on the app's own memory files", () => {
  const g = env()
  g.owed('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  const home = '/Users/someone'
  const memFile = `${home}/.claude/projects/-Users-someone-repo/memory/notes.md`
  // run() checks that each of these calls printed nothing. The rule and SessionStart are what tell an agent to leave these alone.
  g.owed('claude', 'Write', { file_path: memFile, content: 'x' })
  g.owed('claude', 'Edit', { file_path: `${home}/.claude/memory/x.md`, old_string: 'a', new_string: 'b' })
  g.owed('claude', 'Bash', { command: `echo hi >> ${home}/repo/${'MEMORY'}.md` })
  g.owed('codex', 'apply_patch', { input: `*** Begin Patch\n*** Add File: ${home}/.codex/memories/x.md\n+hi\n*** End Patch` })
  g.owed('codex', 'Bash', { command: ['bash', '-lc', `cat > ${home}/.codex/memories_v2/a.json`] })
  g.owed('gemini', 'save_memory', { fact: 'x' })
  g.owed('antigravity', 'write_to_file', { TargetFile: `${home}/.gemini/antigravity/knowledge/k.md`, CodeContent: 'x' })
  g.owed('claude', 'Write', { file_path: `${home}/repo/notes.md`, content: 'see .claude/projects/x/memory/ for nothing' })
  g.owed('claude', 'Edit', { file_path: `${home}/repo/src/memory/store.ts`, old_string: 'a', new_string: 'b' })
  g.run('antigravity', 'PreToolUse', { conversationId: 'a1', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } })
  assert.match(g.run('claude', 'SessionStart', { session_id: 's9' }), /never use the built-in memory or memory files of this app/)
})

test('R78 the hook is done with a tool call in under 300 ms', () => {
  const g = env()
  g.owed('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0)
  const times: number[] = []
  for (let i = 0; i < 20; i++) {
    const t = performance.now()
    g.owed('claude', 'Bash', { command: 'ls' }, 's1', T0 + 10)
    times.push(performance.now() - t)
  }
  times.sort((a, b) => a - b)
  const median = (times[9] + times[10]) / 2
  assert.ok(median <= 300, `median ${median.toFixed(0)} ms`)
})

test("Antigravity hears about a recall when a turn starts, and nothing at the turn's later steps or tool calls", () => {
  const g = env()
  g.owed('antigravity', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'register_agent' }, 'a0', T0)
  const turn = { conversationId: 'a1', lastUserInput: 'migrate the invoices table to the new schema today' }
  assert.match(JSON.parse(g.run('antigravity', 'PreInvocation', turn, T0)).injectSteps[0].ephemeralMessage, /new task\. Call Clyde recall first/)
  g.owed('antigravity', 'run_command', { CommandLine: 'ls' }, 'a1', T0 + 1)
  assert.equal(g.run('antigravity', 'PreInvocation', turn, T0 + 2), '{}')
  g.owed('antigravity', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'list_quests' }, 'a1', T0 + 2)
  g.owed('antigravity', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'recall', Arguments: { query: 'invoices schema' } }, 'a1', T0 + 3)
  g.owed('antigravity', 'run_command', { CommandLine: 'ls' }, 'a1', T0 + 4)
})

test('Reading the description of register_agent registers no one', () => {
  const g = env()
  const folder = join(g.dir, 'Library/Application Support/orca/agy-sessions', 'a'.repeat(32), 'mcp', 'orca_clyde_123456ab')
  g.run('antigravity', 'SessionStart', { conversationId: 's1' }, T0)
  for (const name of ['instructions.md', 'register_agent.json', 'recall.json', 'other.json']) {
    assert.equal(g.owed('antigravity', 'read_file', { file_path: join(folder, name) }, 's1', T0 + 2), true, name)
  }
  assert.equal(g.owed('antigravity', 'run_command', { CommandLine: 'cat ' + join(folder, 'register_agent.json') }, 's1', T0 + 2), true)
  assert.equal(g.owed('antigravity', 'call_mcp_tool', { ServerName: 'orca_clyde_123456ab', ToolName: 'register_agent' }, 's1', T0 + 2), false)
})

test('Antigravity gets no word on native Orca bot memory, project code or chat handoff', () => {
  const g = env()
  const bot = join(g.dir, '.orca/bots/engineer')
  const repo = join(g.dir, 'repo')
  // run() checks that each of these calls printed nothing.
  const check = (name: string, args: Record<string, string>, cwd = bot) => g.run('antigravity', 'PreToolUse', {
    conversationId: 's1', workspacePaths: [cwd], toolCall: { name, args },
  }, T0 + 2)
  for (const command of ['orca bot memory list', 'orca bot memory add --fact example', 'cat ./memory/example.md', 'cat ' + bot + '/memory/example.md',
    'ls "memory"', 'echo test >>memory/daily.md', 'git -C ' + repo + ' status && cat memory/notes.md', 'git commit -m "Fix orca bot memory checks"',
    'orca bot chats --bot Engineer']) check('run_command', { CommandLine: command })
  check('run_command', { CommandLine: 'cat memory/notes.md', Cwd: bot }, repo)
  check('run_command', { CommandLine: 'git diff -- memory/proxy/hook.js', Cwd: repo })
  check('read_file', { file_path: 'memory/example.md' })
  check('write_file', { file_path: join(bot, 'memory/example.md') })
  check('read_file', { file_path: 'memory/proxy/hook.js' }, repo)
})

test('Orca Antigravity can register and recall through its bot-owned server, without trusting a lookalike', () => {
  const g = env()
  const conversationId = 'orca-agt'
  const server = 'orca_clyde_5ed0a82b'
  const args = (ServerName: string, ToolName: string) => ({ ServerName, ToolName, Arguments: { query: 'zanzibar' } })
  const register = (name: string, tool: string) => g.owed('antigravity', 'call_mcp_tool', args(name, tool), conversationId, T0 + 2)
  /** Whether the hook took a finished call for Clyde's recall: only then do its words join the task's. */
  const recalled = (name: string, tool: string) => {
    g.run('antigravity', 'PostToolUse', { conversationId, toolCall: { name: 'call_mcp_tool', args: args(name, tool) } }, T0 + 2)
    return g.words('antigravity', conversationId).includes('zanzibar')
  }
  g.run('antigravity', 'SessionStart', { conversationId }, T0)
  assert.equal(register('other_clyde', 'register_agent'), true)
  assert.equal(register('04fd036f-9c14-4a6f-8982-b1b7f90305bf', 'register_agent'), true)
  assert.equal(register('', 'mcp__clyde__register_agent'), true)
  assert.equal(register(server, 'mcp__other__register_agent'), true)
  assert.equal(register(server, 'recall'), true)
  assert.equal(register(server, 'register_agent'), false)
  g.run('antigravity', 'PreInvocation', { conversationId, lastUserInput: 'check the new bot handoff with a local fixture' }, T0 + 1)
  for (const name of ['other', 'other_clyde', 'orca_clyde_5ed0a82', 'orca_clyde_5ed0a82z', server + '_extra', 'not_' + server]) {
    assert.equal(recalled(name, 'recall'), false, name)
    assert.equal(recalled(name, 'recall_more'), false, name)
  }
  assert.equal(recalled('other', 'mcp__clyde__recall'), false)
  assert.equal(recalled('', 'mcp__clyde__recall'), false)
  assert.equal(recalled(server, 'mcp__other__recall'), false)
  assert.equal(recalled(server, 'list_quests'), false)
  assert.equal(recalled(JSON.stringify(server), '"recall"'), true)
})

test('Antigravity keeps compound Clyde tool names and ignores the Orca alias on other clients', () => {
  for (const name of ['clyde', 'memory', 'orca_clyde_1234abcd']) {
    const g = env()
    g.run('antigravity', 'SessionStart', { conversationId: 's1' }, T0)
    assert.equal(g.owed('antigravity', 'call_mcp_tool', { serverName: name, toolName: name === 'clyde' ? 'mcp__clyde__register_agent' : 'register_agent' }, 's1', T0 + 2), false)
    g.run('antigravity', 'PreInvocation', { conversationId: 's1', lastUserInput: 'test assignment of an engineering task' }, T0 + 1)
    const recalled = (toolName: string) => {
      g.run('antigravity', 'PostToolUse', { conversationId: 's1', toolCall: { name: 'call_mcp_tool', args: { serverName: name, toolName, arguments: { query: 'zanzibar' } } } }, T0 + 2)
      return g.words('antigravity', 's1').includes('zanzibar')
    }
    assert.equal(recalled('check_messages'), false)
    assert.equal(recalled(name === 'clyde' ? 'clyde.recall_more' : 'recall_more'), true)
  }
  const g = env()
  g.run('codex', 'SessionStart', { session_id: 's1' }, T0)
  assert.equal(g.owed('codex', 'call_mcp_tool', { ServerName: 'orca_clyde_5ed0a82b', ToolName: 'register_agent' }, 's1', T0 + 1), true)
})

test('Orca Antigravity requires a successful Clyde remember on every work turn', () => {
  const server = 'orca_clyde_012345ab'
  const cases = {
    omitted: {}, 'other server': { result: 'ok' }, error: { error: 'runtime failure' },
    envelope: { tool_response: { isError: true } }, encoded: { tool_response: '{"isError":true}' },
    bridge: { toolResult: { error: 'failed' } }, result: { result: '{"isError":true}' },
    missing: {}, empty: { result: '   ' }, padded: { result: '  {"isError":true}  ' },
    refused: { result: 'Not remembered: limit reached.' },
    flag: { isError: true, result: 'Remembered fixture.' },
    nested: { result: JSON.stringify({ jsonrpc: '2.0', id: 7, result: { isError: true, content: [{ type: 'text', text: 'Remembered fixture.' }] } }) },
    saved: { error: '', result: 'Remembered fixture.\nKeyword search finds it now.' },
    'saved envelope': { result: JSON.stringify({ result: { isError: false, content: [{ type: 'text', text: 'Remembered fixture.' }] } }) },
  }
  for (const [outcome, fields] of Object.entries(cases)) {
    const g = env()
    const conversationId = 'orca-work'
    const call = (ToolName: string, ServerName = server) => ({
      name: 'call_mcp_tool', args: { ServerName, ToolName, Arguments: JSON.stringify({ title: 'fixture' }) },
    })
    g.run('antigravity', 'PreToolUse', { conversationId, toolCall: call('register_agent') }, T0)
    g.run('antigravity', 'PreInvocation', { conversationId, lastUserInput: 'resolve the pending engineering request' }, T0 + 1)
    g.run('antigravity', 'PreToolUse', { conversationId, toolCall: call('recall') }, T0 + 2)
    g.owed('antigravity', 'write_to_file', { TargetFile: '/tmp/example.txt' }, conversationId, T0 + 3)
    if (outcome !== 'omitted') {
      g.run('antigravity', 'PostToolUse', {
        conversationId, toolCall: call('remember', outcome === 'other server' ? server + 'a' : server),
        ...fields,
      }, T0 + 4)
    }
    const stop = JSON.parse(g.run('antigravity', 'Stop', { conversationId }, T0 + 5))
    assert.equal(stop.decision, outcome.startsWith('saved') ? 'allow' : 'continue', outcome)
  }
})

test('Claude Desktop UUID connector tool names count as registering, recalling and remembering', () => {
  const g = env()
  const cid = 'mcp__b49facd9-22e8-4aab-9606-3ce6c6a7d959'
  g.run('claude', 'SessionStart', { session_id: 'u1' }, T0)
  assert.equal(g.owed('claude', 'Bash', { command: 'ls' }, 'u1', T0 + 1), true)
  assert.equal(g.owed('claude', `${cid}__register_agent`, {}, 'u1', T0 + 2), false)
  g.run('claude', 'UserPromptSubmit', { session_id: 'u1', prompt: 'explore the medical venture server read only' }, T0 + 3)
  g.run('claude', 'PostToolUse', { session_id: 'u1', tool_name: `${cid}__recall`, tool_input: { query: 'zanzibar' }, tool_response: {} }, T0 + 6)
  assert.ok(g.words('claude', 'u1').includes('zanzibar'))
  g.owed('claude', 'Edit', { file_path: '/repo/a.ts' }, 'u1', T0 + 7)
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

test('an agent may go on without a recall: it is asked once, when the task starts', () => {
  const g = env()
  g.owed('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  const nudge = g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0)
  assert.match(nudge, /do not need it, say so/)
  g.owed('claude', 'Bash', { command: 'ls' }, 's1', T0 + 5)
  g.owed('claude', 'Bash', { command: 'ls' }, 's1', T0 + 8)
  g.owed('claude', 'Read', { file_path: '/tmp/x' }, 's1', T0 + 9)
  // The next new task asks again.
  assert.match(g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'switch to the hiring page copy for designers' }, T0 + 100), /new task\. Call Clyde recall first/)
})

test('"Nothing to save." is a full answer at Stop, and silence is asked once', () => {
  for (const [client, submit, pre, stop, said] of [['claude', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'last_assistant_message'], ['codex', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'last_assistant_message'], ['gemini', 'BeforeAgent', 'BeforeTool', 'AfterAgent', 'prompt_response']]) {
    const end = (words: string) => {
      const g = env()
      g.owed(client, 'mcp__clyde__register_agent', {}, 's1', T0)
      g.run(client, submit, { session_id: 's1', prompt: 'fix the typo in the readme' }, T0)
      g.run(client, pre, { session_id: 's1', tool_name: 'mcp__clyde__recall', tool_input: {} }, T0 + 1)
      g.run(client, pre, { session_id: 's1', tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } }, T0 + 2)
      return g.run(client, stop, { session_id: 's1', [said]: words }, T0 + 3)
    }
    for (const words of ['Fixed the typo.\n\nNothing to save.', 'Done. Nothing new to remember.', 'Tidied the list. Nothing worth saving.']) assert.doesNotMatch(end(words), /remember/, `${client}: ${words}`)
    for (const words of ['Fixed the typo.', 'There is nothing to save you from this bug.' + ' More words follow.'.repeat(30)]) assert.match(end(words), /Nothing to save\./, `${client}: ${words.slice(0, 30)}`)
  }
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

// Clyde #129: per-bot registration state via ~/.orca/bots/*/bot.json (persisted across PreToolUse without cwd).
test('Q129 per-bot registration isolates bots on one app and ignores bot.json outside ~/.orca/bots', () => {
  const dir = tempDir('clyde-perbot-')
  dirs.push(dir)
  const script = join(dir, 'clyde-hook.sh')
  writeFileSync(script, CLYDE_HOOK_SH)
  chmodSync(script, 0o700)

  const alphaDir = join(dir, '.orca', 'bots', 'alpha')
  const betaDir = join(dir, '.orca', 'bots', 'beta')
  const outsideDir = join(dir, 'outside-repo')
  mkdirSync(alphaDir, { recursive: true })
  mkdirSync(betaDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(alphaDir, 'bot.json'), JSON.stringify({ id: 'bot-id-alpha', name: 'Alpha' }))
  writeFileSync(join(betaDir, 'bot.json'), JSON.stringify({ id: 'bot-id-beta', name: 'Beta' }))
  writeFileSync(join(outsideDir, 'bot.json'), JSON.stringify({ id: 'spoofed-outside', name: 'Repo' }))

  const run = (client: string, event: string, payload: unknown, now = T0) => {
    const r = spawnSync(script, [client, event], {
      input: JSON.stringify(payload), encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(now), CLYDE_PASEO_AGENT: '', MEMORY_TOKEN: '', MEMORY_URL: '' },
    })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  /** Makes the call, which must print nothing, and says whether the session still owes a registration. */
  const owedAgy = (sid: string, tool: string, args: Record<string, unknown>, now: number) => {
    // Antigravity PreToolUse omits cwd and workspacePaths!
    assert.equal(run('antigravity', 'PreToolUse', { conversationId: sid, toolCall: { name: tool, args } }, now), '')
    return owesRegistration(dir, 'antigravity', sid)
  }

  // 1. Register host non-bot Antigravity (outside ~/.orca/bots, even though outsideDir has a spoofed bot.json).
  run('antigravity', 'SessionStart', { conversationId: 'host-1', workspacePaths: [outsideDir] }, T0)
  assert.equal(owedAgy('host-1', 'run_command', { CommandLine: 'ls' }, T0 + 1), true)
  assert.equal(owedAgy('host-1', 'call_mcp_tool', { ServerName: 'orca_clyde_ed70bbb2', ToolName: 'register_agent' }, T0 + 2), false)
  assert.equal(owedAgy('host-1', 'run_command', { CommandLine: 'ls' }, T0 + 3), false)

  // 2. Bot Alpha starts (with bot folder as workspacePaths[1], not [0]!): MUST still be gated even though host registered!
  const alphaStart = run('antigravity', 'SessionStart', { conversationId: 'alpha-1', workspacePaths: [outsideDir, alphaDir] }, T0 + 10)
  assert.match(alphaStart, /not registered/)
  assert.equal(owedAgy('alpha-1', 'run_command', { CommandLine: 'ls' }, T0 + 11), true, 'PreToolUse without cwd must keep Alpha bot_slot debt')
  assert.equal(owedAgy('alpha-1', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'register_agent' }, T0 + 12), false)
  assert.equal(owedAgy('alpha-1', 'run_command', { CommandLine: 'ls' }, T0 + 13), false)
  // Next chat of Alpha is NOT gated.
  assert.doesNotMatch(run('antigravity', 'SessionStart', { conversationId: 'alpha-2', workspacePaths: [alphaDir] }, T0 + 20), /not registered/)
  assert.equal(owedAgy('alpha-2', 'run_command', { CommandLine: 'ls' }, T0 + 21), false)

  // 3. Bot Beta starts: MUST still be gated even though both host and Alpha registered!
  // Also verify: UserPromptSubmit in a repo worktree preserves bot_slot (does NOT fall back to host regfile),
  // non-Clyde servers (my_clyde_1234, notes:memory_recall) do NOT pay Clyde gates, hyphenated orca-clyde-* DOES pay,
  // and a non-object JSON bot.json ([]) fails safe to directory-hash slot without crashing.
  const betaStart = run('antigravity', 'SessionStart', { conversationId: 'beta-1', workspacePaths: [betaDir] }, T0 + 30)
  assert.match(betaStart, /not registered/)
  run('antigravity', 'PreInvocation', { conversationId: 'beta-1', workspacePaths: [outsideDir], lastUserInput: 'check repo status' }, T0 + 31)
  assert.equal(owedAgy('beta-1', 'run_command', { CommandLine: 'ls' }, T0 + 32), true, 'worktree UserPromptSubmit must keep Beta bot_slot debt')
  assert.equal(owedAgy('beta-1', 'call_mcp_tool', { ServerName: 'my_clyde_1234', ToolName: 'register_agent' }, T0 + 33), true, 'non-Clyde my_clyde server must not pay register gate')
  assert.equal(owedAgy('beta-1', 'call_mcp_tool', { ServerName: 'notes', ToolName: 'memory_recall' }, T0 + 34), true, 'non-Clyde notes server with memory_recall must not pay register gate')
  assert.equal(owedAgy('beta-1', 'call_mcp_tool', { ServerName: 'orca-clyde-ed70bbb2', ToolName: 'register_agent' }, T0 + 35), false, 'hyphenated orca-clyde-* must pay register gate')
  const recalled = (ServerName: string, ToolName: string, now: number) => {
    run('antigravity', 'PostToolUse', { conversationId: 'beta-1', toolCall: { name: 'call_mcp_tool', args: { ServerName, ToolName, Arguments: { query: 'zanzibar' } } } }, now)
    return ((stateOf(dir, 'antigravity', 'beta-1').task_words ?? []) as string[]).includes('zanzibar')
  }
  assert.equal(recalled('notes', 'memory_recall', T0 + 36), false, 'non-Clyde notes server must not count as a recall either')
  assert.equal(recalled('orca-clyde-ed70bbb2', 'recall', T0 + 37), true, 'hyphenated orca-clyde-* must count as a recall')
  assert.equal(owedAgy('beta-1', 'run_command', { CommandLine: 'ls' }, T0 + 38), false)
  assert.doesNotMatch(run('antigravity', 'SessionStart', { conversationId: 'beta-2', workspacePaths: [betaDir] }, T0 + 40), /not registered/)

  const badJsonBot = join(dir, '.orca', 'bots', 'corrupt')
  mkdirSync(badJsonBot, { recursive: true })
  writeFileSync(join(badJsonBot, 'bot.json'), '[]')
  assert.match(run('antigravity', 'SessionStart', { conversationId: 'bad-1', workspacePaths: [badJsonBot] }, T0 + 50), /not registered/)
  assert.equal(owedAgy('bad-1', 'run_command', { CommandLine: 'ls' }, T0 + 51), true)
})

// Clyde #129: x-clyde-registered-scope handling for shared connections, old servers, deleted server bindings, and OAuth coexistence.
test('Q129 hook honors shared scope, old-server fail-closed on bot slots, deleted-agent re-gate, and OAuth coexistence', async () => {
  const dir = tempDir('clyde-scope-')
  dirs.push(dir)
  const script = join(dir, 'clyde-hook.sh')
  writeFileSync(script, CLYDE_HOOK_SH)
  chmodSync(script, 0o700)

  const botDir = join(dir, '.orca', 'bots', 'eng')
  mkdirSync(botDir, { recursive: true })
  writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ id: 'uuid-eng-scope', name: 'Eng' }))
  const wantSlot = `orca-bot-${createHash('sha256').update('uuid-eng-scope').digest('hex').slice(0, 16)}`

  let mode: 'shared' | 'old-server' | 'slotted-ok' | 'slotted-deleted' | 'oauth-local' = 'shared'
  const seenUrls: string[] = []
  const server = http.createServer((req, res) => {
    seenUrls.push(req.url ?? '')
    req.resume()
    req.on('end', () => {
      if ((req.url ?? '').startsWith('/hooks/SessionStart')) {
        if (mode === 'shared') {
          res.writeHead(200, { 'x-clyde-registered': '0', 'x-clyde-registered-scope': 'shared' })
        } else if (mode === 'old-server') {
          res.writeHead(200, { 'x-clyde-registered': '1' }) // no x-clyde-registered-scope!
        } else if (mode === 'slotted-ok') {
          res.writeHead(200, { 'x-clyde-registered': '1', 'x-clyde-registered-scope': 'slot' })
        } else if (mode === 'slotted-deleted') {
          res.writeHead(200, { 'x-clyde-registered': '0', 'x-clyde-registered-scope': 'slot' })
        } else {
          res.writeHead(200, { 'x-clyde-registered': '0', 'x-clyde-registered-scope': 'client' })
        }
        res.end('')
        return
      }
      res.writeHead(200)
      res.end('')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const { port } = server.address() as { port: number }
  const url = `http://127.0.0.1:${port}`

  const run = (event: string, payload: unknown, now: number) => new Promise<string>((resolve, reject) => {
    const child = spawn(script, ['claude', event], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(now), MEMORY_TOKEN: 'dev-tok', MEMORY_URL: url, NO_PROXY: '*', no_proxy: '*' },
    })
    let out = '', err = ''
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', reject)
    child.on('close', (code) => {
      try {
        assert.equal(code, 0, err)
        resolve(out.trim())
      } catch (e) {
        reject(e)
      }
    })
    child.stdin.end(JSON.stringify(payload))
  })
  /** Makes the call, which must print nothing, and says whether the session still owes a registration. */
  const owed = async (sid: string, tool: string, now: number) => {
    assert.equal(await run('PreToolUse', { session_id: sid, tool_name: tool, tool_input: {} }, now), '')
    return owesRegistration(dir, 'claude', sid)
  }

  try {
    // 1. Shared un-slotted connection: even after PreToolUse AND PostToolUse for register_agent, Session 2 MUST still be gated (no global regfile written!).
    mode = 'shared'
    assert.match(await run('SessionStart', { session_id: 'sh-1' }, T0), /not registered/)
    assert.equal(await owed('sh-1', 'Bash', T0 + 1), true)
    assert.equal(await owed('sh-1', 'mcp__clyde__register_agent', T0 + 2), false)
    await run('PostToolUse', { session_id: 'sh-1', tool_name: 'mcp__clyde__register_agent', tool_input: {} }, T0 + 2)
    assert.equal(existsSync(join(dir, 'state', 'registered-claude.json')), false, 'PostToolUse on shared connection must NOT write global registered-claude.json')
    assert.equal(await owed('sh-1', 'Bash', T0 + 3), false)
    assert.match(await run('SessionStart', { session_id: 'sh-2' }, T0 + 4), /not registered/, 'Session 2 on shared connection must still be gated')
    assert.equal(await owed('sh-2', 'Bash', T0 + 5), true)

    // 2. Old server ignoring ?slot= (x-clyde-registered: 1 without scope): bot folder MUST fail closed until locally registered.
    mode = 'old-server'
    assert.match(await run('SessionStart', { session_id: 'old-1', cwd: botDir }, T0 + 10), /not registered/)
    assert.equal(await owed('old-1', 'Bash', T0 + 11), true)
    assert.ok(seenUrls.some((u) => u.includes(`/hooks/SessionStart?agent=claude&slot=${wantSlot}`)), `expected ?slot= on hook: ${seenUrls}`)
    assert.ok(seenUrls.some((u) => u.includes(`/messages/claude?slot=${wantSlot}`)), `expected ?slot= on messages: ${seenUrls}`)

    // 3. New server confirms slotted registration (1, slot) -> writes source:server regfile -> later deleted (0, slot) re-gates!
    mode = 'slotted-ok'
    assert.doesNotMatch(await run('SessionStart', { session_id: 'sl-1', cwd: botDir }, T0 + 20), /not registered/)
    assert.equal(await owed('sl-1', 'Bash', T0 + 21), false)
    mode = 'slotted-deleted'
    assert.match(await run('SessionStart', { session_id: 'sl-2', cwd: botDir }, T0 + 30), /not registered/, 'deleted server-confirmed bot slot must re-gate')
    assert.equal(await owed('sl-2', 'Bash', T0 + 31), true)

    // 4. OAuth MCP + device-token hook coexistence: locally registered (source:local) stays un-nagged when device token returns (0, client).
    mode = 'oauth-local'
    assert.match(await run('SessionStart', { session_id: 'oa-1' }, T0 + 40), /not registered/)
    assert.equal(await owed('oa-1', 'mcp__clyde__register_agent', T0 + 41), false)
    assert.doesNotMatch(await run('SessionStart', { session_id: 'oa-2' }, T0 + 50), /not registered/, 'OAuth local registration must not nag forever')
    assert.equal(await owed('oa-2', 'Bash', T0 + 51), false)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

// Item 126: Claude Code fires SessionStart again after it compacts a conversation, with source "compact" and the same session_id.
// The session goes on, and so does its MCP connection, which is what the server ties a registration to.
type Scope = 'shared' | 'slot' | 'slot-deleted' | 'client' | 'client-known' | 'down'
async function scoped() {
  const dir = realpathSync(tempDir('clyde-compact-'))
  dirs.push(dir)
  const script = join(dir, 'clyde-hook.sh')
  writeFileSync(script, CLYDE_HOOK_SH)
  chmodSync(script, 0o700)
  const botDir = join(dir, '.orca', 'bots', 'eng')
  mkdirSync(botDir, { recursive: true })
  writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ id: 'uuid-eng-compact', name: 'Eng' }))
  const at: { scope: Scope; now: number } = { scope: 'shared', now: T0 }
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (at.scope === 'down') res.writeHead(503)
      else if ((req.url ?? '').startsWith('/hooks/SessionStart')) {
        res.writeHead(200, { 'x-clyde-registered': at.scope === 'slot' || at.scope === 'client-known' ? '1' : '0', 'x-clyde-registered-scope': at.scope.split('-')[0] })
      }
      res.end('')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const run = (event: string, payload: Record<string, unknown>, extra: Record<string, string> = {}) => new Promise<string>((resolve, reject) => {
    const child = spawn(script, ['claude', event], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(at.now++), CLYDE_PASEO_AGENT: '', MEMORY_TOKEN: 'dev-tok', MEMORY_URL: url, NO_PROXY: '*', no_proxy: '*', ...extra },
    })
    let out = '', err = ''
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`exit ${code}: ${err}`))))
    child.stdin.end(JSON.stringify(payload))
  })
  const REG = { tool_name: 'mcp__clyde__register_agent', tool_input: {} }
  return {
    at, dir, botDir, run,
    /** True when a SessionStart asks for a registration. A compaction comes mid-turn, so it prints nothing and the next prompt asks. */
    asks: async (sid: string, source: string, extra: Record<string, unknown> = {}) => {
      const start = await run('SessionStart', { session_id: sid, source, ...extra })
      if (source !== 'compact') return /not registered/.test(start)
      assert.equal(start, '', 'a compaction prints nothing')
      return /not registered/.test(await run('UserPromptSubmit', { session_id: sid, prompt: 'plan the billing webhook retry work for stripe', ...extra }))
    },
    /** Makes a tool call, which must print nothing, and says whether the session still owes a registration. */
    owed: async (sid: string) => {
      assert.equal(await run('PreToolUse', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'ls' } }), '')
      return owesRegistration(dir, 'claude', sid)
    },
    /** register_agent called and answered, as Claude Code reports it. */
    register: async (sid: string, answer: Record<string, unknown> = { tool_response: [{ type: 'text', text: 'Registered eng.' }] }) => {
      await run('PreToolUse', { session_id: sid, ...REG })
      await run('PostToolUse', { session_id: sid, ...REG, ...answer })
    },
    tryRegister: (sid: string) => run('PreToolUse', { session_id: sid, ...REG }),
    close: () => { server.closeAllConnections(); server.close() },
  }
}

test('a session registered on a shared connection stays registered when its conversation is compacted', async () => {
  const g = await scoped()
  try {
    assert.equal(await g.asks('c1', 'startup'), true)
    assert.equal(await g.owed('c1'), true)
    await g.register('c1')
    assert.equal(await g.owed('c1'), false)
    for (const time of ['first', 'second']) {
      assert.equal(await g.asks('c1', 'compact'), false, `the ${time} compaction does not ask again`)
      assert.equal(await g.owed('c1'), false, `the next tool call after the ${time} compaction goes through`)
    }
    // Clyde not answering during a compaction forgets nothing.
    g.at.scope = 'down'
    assert.equal(await g.asks('c1', 'compact'), false)
    g.at.scope = 'shared'
    assert.equal(await g.asks('c1', 'compact'), false)
    assert.equal(await g.owed('c1'), false)
    // It is that session's registration and no one else's.
    assert.equal(await g.asks('c2', 'startup'), true)
    assert.equal(await g.owed('c2'), true)
    assert.equal(await g.asks('c3', 'compact'), true, 'a session this computer never saw register')
    assert.equal(await g.owed('c3'), true)
  } finally {
    g.close()
  }
})

// Claude Code runs the hooks of tool calls that finish together at the same time, and each writes the session's whole state file.
test('a Clyde call that finishes beside register_agent does not undo the registration', async () => {
  const g = await scoped()
  // The other call's hook stops once it has read the state and is about to write it back, until the registration has landed. It
  // gives up after 20 seconds, so a failed test leaves no process behind.
  const lib = join(g.dir, 'lib'), paused = join(g.dir, 'paused'), go = join(g.dir, 'go')
  mkdirSync(lib)
  writeFileSync(join(lib, 'sitecustomize.py'), `import os, time
real = os.replace
def replace(a, b, **k):
    open(${JSON.stringify(paused)}, "w").close()
    end = time.time() + 20
    while not os.path.exists(${JSON.stringify(go)}) and time.time() < end:
        time.sleep(0.02)
    return real(a, b, **k)
os.replace = replace
`)
  try {
    await g.asks('p1', 'startup')
    await g.tryRegister('p1')
    const beside = g.run('PostToolUse', { session_id: 'p1', tool_name: 'mcp__clyde__check_messages', tool_input: {}, tool_response: [{ type: 'text', text: 'No messages.' }] }, { PYTHONPATH: lib })
    await waitFor(() => existsSync(paused), 10_000, 'the other call to have read the state')
    await g.register('p1')
    writeFileSync(go, '')
    await beside
    assert.equal(await g.asks('p1', 'compact'), false)
    assert.equal(await g.owed('p1'), false)
  } finally {
    writeFileSync(go, '')
    g.close()
  }
})

test('only the answer Clyde gives a registration counts as one', async () => {
  const g = await scoped()
  const text = (t: string) => [{ type: 'text', text: t }]
  try {
    const no: [string, Record<string, unknown>][] = [
      ['no answer', {}],
      ['an empty string', { tool_response: '' }],
      ['an empty list', { tool_response: [] }],
      ['an empty text', { tool_response: text('') }],
      ['an error string', { tool_response: 'Error: timed out' }],
      ['an error in a text block', { tool_response: text('Error: name is taken') }],
      ['a refusal', { tool_response: text('eng is already registered by another credential. Pick a name of your own.') }],
      ['isError as a string', { tool_response: '{"isError":true}' }],
      ['isError as a string, around a good text', { tool_response: JSON.stringify({ isError: true, content: text('Registered eng.') }) }],
      ['an error beside a good text', { error: 'timed out', tool_response: text('Registered eng.') }],
    ]
    for (const [i, [what, answer]] of no.entries()) {
      await g.asks(`no-${i}`, 'startup')
      await g.register(`no-${i}`, answer)
      assert.equal(await g.asks(`no-${i}`, 'compact'), true, what)
      assert.equal(await g.owed(`no-${i}`), true, what)
    }
    // mcp.ts answers "Registered" to a new name and "Welcome back," to one it knows, and Claude Code passes the blocks on as they are.
    const rest = 'eng: a work agent on claude-code. This connection is shared by multiple agents. Your notes and messages carry your name.'
    const yes: [string, Record<string, unknown>][] = [
      ['a new name', { tool_response: text(`Registered ${rest}`) }],
      ['a known name', { tool_response: text(`Welcome back, ${rest}`) }],
      ['plain text', { tool_response: `Registered ${rest}` }],
      ['an MCP result', { tool_response: { content: text(`Welcome back, ${rest}`), isError: false } }],
      ['an MCP result as a string', { tool_response: JSON.stringify({ content: text(`Registered ${rest}`) }) }],
      ['tool_result', { tool_result: text(`Registered ${rest}`) }],
    ]
    for (const [i, [what, answer]] of yes.entries()) {
      await g.asks(`yes-${i}`, 'startup')
      await g.register(`yes-${i}`, answer)
      assert.equal(await g.asks(`yes-${i}`, 'compact'), false, what)
      assert.equal(await g.owed(`yes-${i}`), false, what)
    }
  } finally {
    g.close()
  }
})

test('a registration the server has dropped does not come back when the connection becomes shared', async () => {
  const g = await scoped()
  try {
    g.at.scope = 'client'
    await g.asks('d1', 'startup')
    await g.register('d1')
    g.at.scope = 'client-known'
    assert.equal(await g.asks('d1', 'compact'), false, 'the server knows it')
    g.at.scope = 'client'
    assert.equal(await g.asks('d1', 'compact'), true, 'and then it does not')
    // Neither time passing nor another agent sharing the connection makes it registered.
    g.at.now += 1201
    assert.equal(await g.owed('d1'), true)
    g.at.scope = 'shared'
    assert.equal(await g.asks('d1', 'compact'), true)
    assert.equal(await g.owed('d1'), true)
  } finally {
    g.close()
  }
})

test('compaction is no way around registering on a shared connection', async () => {
  const g = await scoped()
  const stillGated = async (sid: string, why: string) => {
    assert.equal(await g.asks(sid, 'compact'), true, why)
    assert.equal(await g.owed(sid), true, why)
  }
  try {
    await g.asks('n1', 'startup')
    await stillGated('n1', 'never registered')
    // Time passing is not a registration.
    await g.asks('n2', 'startup')
    g.at.now += 1201
    assert.equal(await g.owed('n2'), true)
    await stillGated('n2', 'twenty minutes on')
    // Nor is an outage, during which nothing is owed.
    g.at.scope = 'down'
    await g.asks('n3', 'startup')
    g.at.scope = 'shared'
    assert.equal(await g.owed('n3'), false)
    await stillGated('n3', 'started while Clyde was down')
    // Nor a register_agent that was refused, or never answered, or was a subagent's own.
    await g.asks('n4', 'startup')
    await g.register('n4', { tool_response: { isError: true, content: [{ type: 'text', text: 'name is taken' }] } })
    await stillGated('n4', 'the call failed')
    await g.asks('n5', 'startup')
    await g.tryRegister('n5')
    await stillGated('n5', 'the call never came back')
    await g.asks('n6', 'startup')
    await g.register('n6', { agent_id: 'sub-1', tool_response: [{ type: 'text', text: 'Registered sub.' }] })
    await stillGated('n6', 'a subagent registered')
  } finally {
    g.close()
  }
})

test('a resumed or cleared session on a shared connection registers again', async () => {
  const g = await scoped()
  try {
    // A resume is a new process with a new MCP session, which the server has no agent for. A clear leaves an agent that no
    // longer knows who it was. Claude Code gives a clear a new session_id; the same one is held to the same rule.
    for (const [sid, source] of [['r1', 'resume'], ['r2', 'clear']] as const) {
      await g.asks(sid, 'startup')
      await g.register(sid)
      assert.equal(await g.asks(sid, source), true, source)
      assert.equal(await g.owed(sid), true, source)
      assert.equal(await g.asks(sid, 'compact'), true, `a compaction after the ${source} does not bring the old registration back`)
      assert.equal(await g.owed(sid), true)
      await g.register(sid)
      assert.equal(await g.asks(sid, 'compact'), false, `registered again after the ${source}`)
      assert.equal(await g.owed(sid), false)
    }
    // Resumed while Clyde was down, so nothing was asked then. The new connection is still no one's.
    await g.asks('r4', 'startup')
    await g.register('r4')
    g.at.scope = 'down'
    await g.asks('r4', 'resume')
    g.at.scope = 'shared'
    assert.equal(await g.asks('r4', 'compact'), true, 'a compaction after a resume that Clyde missed')
    assert.equal(await g.owed('r4'), true)
    assert.equal(await g.asks('r3', 'clear'), true, 'a clear under a new session_id')
    assert.equal(await g.owed('r3'), true)
  } finally {
    g.close()
  }
})

test('compaction on a connection of one agent, or a bot with its own slot, goes by the server as before', async () => {
  const g = await scoped()
  try {
    g.at.scope = 'slot'
    assert.equal(await g.asks('b1', 'startup', { cwd: g.botDir }), false)
    assert.equal(await g.asks('b1', 'compact', { cwd: g.botDir }), false)
    assert.equal(await g.owed('b1'), false)
    // Deleted on the server since: the next SessionStart asks, a compaction too, whatever this session registered.
    await g.register('b1')
    assert.equal(await g.asks('b1', 'startup', { cwd: g.botDir }), false)
    g.at.scope = 'slot-deleted'
    assert.equal(await g.asks('b1', 'compact', { cwd: g.botDir }), true)
    assert.equal(await g.owed('b1'), true)

    g.at.scope = 'client'
    assert.equal(await g.asks('o1', 'startup'), true)
    assert.equal(await g.asks('o1', 'compact'), true, 'not registered yet')
    await g.register('o1')
    assert.equal(await g.asks('o1', 'compact'), false)
    assert.equal(await g.owed('o1'), false)
    // A second agent registers and the connection becomes shared: this session registered itself, so it goes on.
    g.at.scope = 'shared'
    assert.equal(await g.asks('o1', 'compact'), false)
    assert.equal(await g.owed('o1'), false)
    assert.equal(await g.asks('o2', 'startup'), true)
  } finally {
    g.close()
  }
})

// The Claude Code plugin in plugins/claude names its server plugin_clyde_clyde, so its tools pay the gates like any other Clyde's.
test("the Claude Code plugin's own tools register, recall and save, and a server that only ends in clyde does not", async () => {
  let scope = ''
  const server = http.createServer((req, res) => {
    req.resume()
    res.writeHead(200, (req.url ?? '').startsWith('/hooks/SessionStart') ? { 'x-clyde-registered': '0', 'x-clyde-registered-scope': scope } : {})
    res.end('')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    // app is what the function answers for one app on a computer, shared for a connection several agents use.
    for (scope of ['app', 'shared']) {
      const dir = tempDir('clyde-plugin-')
      dirs.push(dir)
      const script = join(dir, 'clyde-hook.sh')
      writeFileSync(script, CLYDE_HOOK_SH)
      chmodSync(script, 0o700)
      const run = (event: string, payload: Record<string, unknown>, now: number) => new Promise<string>((resolve) => {
        const child = spawn(script, ['claude', event], {
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, CLYDE_CONFIG_DIR: join(dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(dir, 'state'), CLYDE_HOOK_NOW: String(now),
            CLYDE_PASEO_AGENT: '', MEMORY_TOKEN: 'dev-tok', MEMORY_URL: url, NO_PROXY: '*', no_proxy: '*' },
        })
        let out = ''
        child.stdout.on('data', (d) => (out += d))
        child.stdin.end(JSON.stringify({ session_id: 'p1', ...payload }))
        child.on('close', () => resolve(out.trim()))
      })
      /** Makes the call, which must print nothing, and says whether the session still owes a registration. */
      const owed = async (tool: string, now: number) => {
        assert.equal(await run('PreToolUse', { tool_name: tool, tool_input: {} }, now), '')
        return owesRegistration(dir, 'claude', 'p1')
      }
      const recalled = async (tool: string, now: number) => {
        assert.equal(await run('PostToolUse', { tool_name: tool, tool_input: { query: 'zanzibar' }, tool_response: 'Nothing found.' }, now), '')
        return ((stateOf(dir, 'claude', 'p1').task_words ?? []) as string[]).includes('zanzibar')
      }
      assert.match(await run('SessionStart', {}, T0), /not registered/, scope)
      for (const tool of ['Bash', 'mcp__evil_clyde__register_agent', 'mcp__plugin_clyde_notes__register_agent']) assert.equal(await owed(tool, T0 + 1), true, `${scope}: ${tool}`)
      assert.equal(await owed('mcp__plugin_clyde_clyde__register_agent', T0 + 2), false, scope)
      await run('UserPromptSubmit', { prompt: 'plan the billing webhook retry work for stripe' }, T0 + 3)
      assert.equal(await recalled('mcp__evil_clyde__recall', T0 + 4), false, scope)
      assert.equal(await recalled('mcp__plugin_clyde_clyde__recall', T0 + 4), true, scope)
      await owed('Edit', T0 + 5)
      await run('PostToolUse', { tool_name: 'mcp__plugin_clyde_clyde__remember', tool_input: {}, tool_response: 'Remembered x.' }, T0 + 6)
      assert.doesNotMatch(await run('Stop', {}, T0 + 7), /remember/, `${scope}: the note counts as saved`)
    }
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
