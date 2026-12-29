/**
 * R78 (like-vincent #83): the gate in clyde-hook.sh. An app that hasn't registered owes a register_agent, and until then every other tool is
 * refused (ToolSearch stays open, to load it). A new task is asked for a recall once: the agent recalls, or goes on without it.
 * A debt expires after 20 minutes. Writes to the app's own memory files are always refused. No token and no network here:
 * the gate is local, so it works for OAuth-only setups and through an outage.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { tempDir, waitFor } from '../helpers.ts'
import { CLYDE_HOOK_SH } from '../../../memory/proxy/hook.js'

const dirs: string[] = []
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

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
    return r.stdout.trim()
  }
  /** The decision a PreToolUse (or Gemini BeforeTool) call comes back with: deny or allow. */
  const decide = (client: string, tool: string, input: Record<string, unknown> = {}, sid = 's1', now?: number) => {
    const out = run(client, client === 'gemini' ? 'BeforeTool' : 'PreToolUse', { session_id: sid, tool_name: tool, tool_input: input }, now)
    if (!out) return 'allow'
    const d = JSON.parse(out)
    return d.hookSpecificOutput?.permissionDecision ?? d.decision ?? 'allow'
  }
  return { run, decide, dir }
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
  assert.match(nudge, /new task\. Call Clyde recall first/)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 1), 'deny')
  assert.equal(g.decide('claude', 'Read', { file_path: '/tmp/x' }, 's1', T0 + 1), 'deny', 'sent together with the first, so no answer to it')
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
  assert.match(g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0), /new task\. Call Clyde recall first/)
  const sub = (tool: string, input: Record<string, unknown>, now: number) => {
    const out = g.run('claude', 'PreToolUse', { session_id: 's1', agent_id: 'sub-1', agent_type: 'Explore', tool_name: tool, tool_input: input }, now)
    if (!out) return 'allow'
    return JSON.parse(out).hookSpecificOutput?.permissionDecision ?? 'allow'
  }
  const calls: [string, Record<string, unknown>][] = [['Bash', { command: 'ls' }], ['Read', { file_path: '/tmp/x' }], ['WebFetch', { url: 'https://example.com' }]]
  assert.deepEqual(calls.map(([t, i], k) => sub(t, i, T0 + 1 + k)), ['allow', 'allow', 'allow'])
  assert.deepEqual(calls.map(([t, i]) => g.decide('claude', t, i, 's1', T0 + 10)), ['deny', 'deny', 'deny'])
  assert.equal(sub('Write', { file_path: '/Users/x/.claude/projects/p/memory/MEMORY.md', content: 'x' }, T0 + 20), 'deny')
})

test('R78 a debt expires after 20 minutes', () => {
  const g = env()
  g.decide('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 1201), 'allow', 'never asked')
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
  assert.equal(g.decide('antigravity', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'list_quests' }, 'a1', T0 + 1), 'deny')
  assert.equal(g.decide('antigravity', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'recall', Arguments: { query: 'invoices schema' } }, 'a1', T0 + 3), 'allow')
  assert.equal(g.decide('antigravity', 'run_command', { CommandLine: 'ls' }, 'a1', T0 + 4), 'allow')
})

test('Orca can read only Clyde tool metadata before the call, without paying either debt', () => {
  const g = env()
  const folder = join(g.dir, 'Library/Application Support/orca/agy-sessions', 'a'.repeat(32), 'mcp', 'orca_clyde_123456ab')
  mkdirSync(folder, { recursive: true })
  const schema = join(folder, 'recall.json')
  const read = (file_path: string) => JSON.parse(g.run('antigravity', 'PreToolUse', {
    conversationId: 's1', toolCall: { name: 'read_file', args: { file_path } },
  }, T0 + 2)).decision
  g.run('antigravity', 'SessionStart', { conversationId: 's1' }, T0)
  for (const name of ['instructions.md', 'register_agent.json', 'recall.json', 'check_messages.json', 'feedback.json']) {
    const file = join(folder, name)
    writeFileSync(file, '{}')
    assert.equal(read(file), 'allow')
  }
  const other = join(g.dir, 'other')
  writeFileSync(other, '{}')
  symlinkSync(other, join(folder, 'recall_more.json'))
  assert.equal(read(join(folder, 'recall_more.json')), 'deny')
  writeFileSync(join(folder, 'other.json'), '{}')
  assert.equal(read(join(folder, 'other.json')), 'deny')
  assert.equal(read(folder + '/../orca_clyde_123456ab/recall.json'), 'deny')
  for (const bad of [folder + '0', folder.replace('orca_clyde_', 'other_clyde_')]) {
    mkdirSync(bad)
    writeFileSync(join(bad, 'recall.json'), '{}')
    assert.equal(read(join(bad, 'recall.json')), 'deny')
  }
  assert.equal(g.decide('antigravity', 'run_command', { CommandLine: 'cat ' + schema }, 's1', T0 + 2), 'deny')
  assert.equal(g.decide('antigravity', 'write_file', { file_path: schema }, 's1', T0 + 2), 'deny')
  assert.equal(g.decide('antigravity', 'call_mcp_tool', { ServerName: 'orca_clyde_123456ab', ToolName: 'register_agent' }, 's1', T0 + 2), 'allow')
  g.run('antigravity', 'PreInvocation', { conversationId: 's1', lastUserInput: 'new engineering request from the coordinator' }, T0 + 2)
  assert.equal(read(schema), 'allow')
  assert.equal(read(other), 'deny')
  assert.equal(g.decide('antigravity', 'call_mcp_tool', { ServerName: 'orca_clyde_123456ab', ToolName: 'recall' }, 's1', T0 + 3), 'allow')
  assert.equal(read(other), 'allow')
})

test('Antigravity refuses native Orca bot memory while allowing project code and chat handoff', () => {
  const g = env()
  const bot = join(g.dir, '.orca/bots/engineer')
  const check = (name: string, args: Record<string, string>, cwd = bot) => JSON.parse(g.run('antigravity', 'PreToolUse', {
    conversationId: 's1', workspacePaths: [cwd], toolCall: { name, args },
  }, T0 + 2)).decision
  for (const command of ['orca bot memory list', 'orca bot memory add --fact example', 'cat ./memory/example.md', 'cat ' + bot + '/memory/example.md']) {
    assert.equal(check('run_command', { CommandLine: command }), 'deny', command)
  }
  const repo = join(g.dir, 'repo')
  assert.equal(check('run_command', { CommandLine: 'git diff -- memory/proxy/hook.js', Cwd: repo }), 'allow')
  assert.equal(check('run_command', { CommandLine: 'git -C ' + repo + ' diff -- memory/proxy/hook.js' }), 'allow')
  assert.equal(check('run_command', { CommandLine: 'cd ' + repo + ' && cat memory/proxy/hook.js' }), 'allow')
  assert.equal(check('run_command', { CommandLine: 'ls "memory"' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'git commit -m "Fix orca bot memory checks"' }), 'allow')
  assert.equal(check('run_command', { CommandLine: '/opt/homebrew/bin/orca bot "memory" list' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'Orca bot memory list' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'orca bot chats && orca bot memory list' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'echo test >>memory/daily.md' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'cat<memory/daily.md' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'git -C ' + repo + ' status > memory/example.md' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'git -C ' + bot + ' status >memory/example.md' }, repo), 'allow')
  assert.equal(check('run_command', { CommandLine: 'echo test >>memory/daily.md', Cwd: repo }), 'allow')
  assert.equal(check('run_command', { CommandLine: 'git -C ' + repo + ' status && cat memory/notes.md' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'git -C ' + bot + ' status && cat memory/proxy/hook.js' }, repo), 'allow')
  assert.equal(check('run_command', { CommandLine: 'git -C ' + repo + ' status;cat memory/notes.md' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'git -C ' + repo + ' status\ncat memory/notes.md' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'cd ' + repo + ' && git status && cat memory/proxy/hook.js' }), 'allow')
  assert.equal(check('run_command', { CommandLine: 'git -C ' + bot + ' diff -- memory/notes.md' }, repo), 'deny')
  assert.equal(check('run_command', { CommandLine: 'git commit -m "Fix memory receipts"' }), 'allow')
  assert.equal(check('run_command', { CommandLine: 'cat memory/notes.md', Cwd: bot }, repo), 'deny')
  assert.equal(check('run_command', { CommandLine: 'cat ~/.orca/bots/engineer/memory/notes.md' }, repo), 'deny')
  assert.equal(check('run_command', { CommandLine: 'cat "$HOME/.orca/bots/engineer/memory/notes.md"' }, repo), 'deny')
  assert.equal(check('run_command', { CommandLine: 'cat ./some/../memory/notes.md' }), 'deny')
  assert.equal(check('run_command', { CommandLine: 'cat ../memory/notes.md', Cwd: join(bot, 'skills') }), 'deny')
  assert.equal(check('read_file', { file_path: 'memory/example.md' }), 'deny')
  assert.equal(check('write_file', { file_path: join(bot, 'memory/example.md') }), 'deny')
  assert.equal(check('read_file', { file_path: join(g.dir, 'repo/memory/proxy/hook.js') }), 'allow')
  assert.equal(check('read_file', { file_path: 'memory/proxy/hook.js' }, join(g.dir, 'repo')), 'allow')
  assert.equal(check('run_command', { CommandLine: 'orca bot chats --bot Engineer' }), 'allow')
  assert.equal(check('read_file', { file_path: 'skills/adhdao/SKILL.md' }), 'allow')
})

test('Orca Antigravity can register and recall through its bot-owned server, without trusting a lookalike', () => {
  const g = env()
  const conversationId = 'orca-agt'
  const server = 'orca_clyde_5ed0a82b'
  const call = (ServerName: string, ToolName: string) => JSON.parse(g.run('antigravity', 'PreToolUse', {
    conversationId, toolCall: { name: 'call_mcp_tool', args: { ServerName, ToolName, Arguments: { query: 'check the bot handoff' } } },
  }, T0 + 2)).decision
  g.run('antigravity', 'SessionStart', { conversationId }, T0)
  assert.equal(call('other_clyde', 'register_agent'), 'deny')
  assert.equal(call('04fd036f-9c14-4a6f-8982-b1b7f90305bf', 'register_agent'), 'deny')
  assert.equal(call('', 'mcp__clyde__register_agent'), 'deny')
  assert.equal(call(server, 'mcp__other__register_agent'), 'deny')
  assert.equal(call(server, 'recall'), 'deny')
  assert.equal(call(server, 'register_agent'), 'allow')
  g.run('antigravity', 'PreInvocation', { conversationId, lastUserInput: 'check the new bot handoff with a local fixture' }, T0 + 1)
  for (const name of ['other', 'other_clyde', 'orca_clyde_5ed0a82', 'orca_clyde_5ed0a82z', server + '_extra', 'not_' + server]) {
    assert.equal(call(name, 'recall'), 'deny', name)
    assert.equal(call(name, 'recall_more'), 'deny', name)
  }
  assert.equal(call('other', 'mcp__clyde__recall'), 'deny')
  assert.equal(call('', 'mcp__clyde__recall'), 'deny')
  assert.equal(call(server, 'mcp__other__recall'), 'deny')
  assert.equal(call(server, 'list_quests'), 'deny')
  assert.equal(g.decide('antigravity', 'run_command', { CommandLine: 'printf test' }, conversationId, T0 + 2), 'deny')
  assert.equal(call(JSON.stringify(server), '"recall"'), 'allow')
  assert.equal(g.decide('antigravity', 'run_command', { CommandLine: 'printf test' }, conversationId, T0 + 3), 'allow')
  assert.equal(g.decide('antigravity', 'save_memory', {}, conversationId, T0 + 4), 'deny')
})

test('Antigravity keeps compound Clyde tool names and ignores the Orca alias on other clients', () => {
  for (const name of ['clyde', 'memory', 'orca_clyde_1234abcd']) {
    const g = env()
    g.run('antigravity', 'SessionStart', { conversationId: 's1' }, T0)
    const call = (toolName: string) => g.decide('antigravity', 'call_mcp_tool', { serverName: name, toolName }, 's1', T0 + 2)
    assert.equal(call(name === 'clyde' ? 'mcp__clyde__register_agent' : 'register_agent'), 'allow')
    g.run('antigravity', 'PreInvocation', { conversationId: 's1', lastUserInput: 'test assignment of an engineering task' }, T0 + 1)
    assert.equal(call('check_messages'), 'deny')
    assert.equal(call(name === 'clyde' ? 'clyde.recall_more' : 'recall_more'), 'allow')
    assert.equal(g.decide('antigravity', 'read_file', {}, 's1', T0 + 3), 'allow')
  }
  const g = env()
  g.run('codex', 'SessionStart', { session_id: 's1' }, T0)
  assert.equal(g.decide('codex', 'call_mcp_tool', { ServerName: 'orca_clyde_5ed0a82b', ToolName: 'register_agent' }, 's1', T0 + 1), 'deny')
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
    assert.equal(g.decide('antigravity', 'write_to_file', { TargetFile: '/tmp/example.txt' }, conversationId, T0 + 3), 'allow')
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

test('Claude Desktop UUID connector tool names pay registration, recall, and remember gates', () => {
  const g = env()
  const cid = 'mcp__b49facd9-22e8-4aab-9606-3ce6c6a7d959'
  g.run('claude', 'SessionStart', { session_id: 'u1' }, T0)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 'u1', T0 + 1), 'deny')
  assert.equal(g.decide('claude', `${cid}__register_agent`, {}, 'u1', T0 + 2), 'allow')
  g.run('claude', 'UserPromptSubmit', { session_id: 'u1', prompt: 'explore the medical venture server read only' }, T0 + 3)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 'u1', T0 + 4), 'deny')
  assert.equal(g.decide('claude', `${cid}__list_quests`, {}, 'u1', T0 + 4), 'deny')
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

test('an agent may go on without a recall: it is asked once, and calling again is its answer', () => {
  const g = env()
  g.decide('claude', 'mcp__clyde__register_agent', {}, 's0', T0)
  const nudge = g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'plan the billing webhook retry work for stripe' }, T0)
  assert.match(nudge, /do not need it, say so/)
  const asked = JSON.parse(g.run('claude', 'PreToolUse', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } }, T0 + 5))
  assert.match(asked.hookSpecificOutput.permissionDecisionReason, /make this call again/)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 8), 'allow')
  assert.equal(g.decide('claude', 'Read', { file_path: '/tmp/x' }, 's1', T0 + 9), 'allow', 'and it is not asked again')
  // The next new task asks again.
  g.run('claude', 'UserPromptSubmit', { session_id: 's1', prompt: 'switch to the hiring page copy for designers' }, T0 + 100)
  assert.equal(g.decide('claude', 'Bash', { command: 'ls' }, 's1', T0 + 101), 'deny')
})

test('"Nothing to save." is a full answer at Stop, and silence is asked once', () => {
  for (const [client, submit, pre, stop, said] of [['claude', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'last_assistant_message'], ['codex', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'last_assistant_message'], ['gemini', 'BeforeAgent', 'BeforeTool', 'AfterAgent', 'prompt_response']]) {
    const end = (words: string) => {
      const g = env()
      g.decide(client, 'mcp__clyde__register_agent', {}, 's1', T0)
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
  const decideAgy = (sid: string, tool: string, args: Record<string, unknown>, now: number) => {
    // Antigravity PreToolUse omits cwd and workspacePaths!
    const out = run('antigravity', 'PreToolUse', { conversationId: sid, toolCall: { name: tool, args } }, now)
    return out ? JSON.parse(out).decision : 'allow'
  }

  // 1. Register host non-bot Antigravity (outside ~/.orca/bots, even though outsideDir has a spoofed bot.json).
  run('antigravity', 'SessionStart', { conversationId: 'host-1', workspacePaths: [outsideDir] }, T0)
  assert.equal(decideAgy('host-1', 'run_command', { CommandLine: 'ls' }, T0 + 1), 'deny')
  assert.equal(decideAgy('host-1', 'call_mcp_tool', { ServerName: 'orca_clyde_ed70bbb2', ToolName: 'register_agent' }, T0 + 2), 'allow')
  assert.equal(decideAgy('host-1', 'run_command', { CommandLine: 'ls' }, T0 + 3), 'allow')

  // 2. Bot Alpha starts (with bot folder as workspacePaths[1], not [0]!): MUST still be gated even though host registered!
  const alphaStart = run('antigravity', 'SessionStart', { conversationId: 'alpha-1', workspacePaths: [outsideDir, alphaDir] }, T0 + 10)
  assert.match(alphaStart, /not registered/)
  assert.equal(decideAgy('alpha-1', 'run_command', { CommandLine: 'ls' }, T0 + 11), 'deny', 'PreToolUse without cwd must keep Alpha bot_slot debt')
  assert.equal(decideAgy('alpha-1', 'call_mcp_tool', { ServerName: 'clyde', ToolName: 'register_agent' }, T0 + 12), 'allow')
  assert.equal(decideAgy('alpha-1', 'run_command', { CommandLine: 'ls' }, T0 + 13), 'allow')
  // Next chat of Alpha is NOT gated.
  assert.doesNotMatch(run('antigravity', 'SessionStart', { conversationId: 'alpha-2', workspacePaths: [alphaDir] }, T0 + 20), /not registered/)
  assert.equal(decideAgy('alpha-2', 'run_command', { CommandLine: 'ls' }, T0 + 21), 'allow')

  // 3. Bot Beta starts: MUST still be gated even though both host and Alpha registered!
  // Also verify: UserPromptSubmit in a repo worktree preserves bot_slot (does NOT fall back to host regfile),
  // non-Clyde servers (my_clyde_1234, notes:memory_recall) do NOT pay Clyde gates, hyphenated orca-clyde-* DOES pay,
  // and a non-object JSON bot.json ([]) fails safe to directory-hash slot without crashing.
  const betaStart = run('antigravity', 'SessionStart', { conversationId: 'beta-1', workspacePaths: [betaDir] }, T0 + 30)
  assert.match(betaStart, /not registered/)
  run('antigravity', 'PreInvocation', { conversationId: 'beta-1', workspacePaths: [outsideDir], lastUserInput: 'check repo status' }, T0 + 31)
  assert.equal(decideAgy('beta-1', 'run_command', { CommandLine: 'ls' }, T0 + 32), 'deny', 'worktree UserPromptSubmit must keep Beta bot_slot debt')
  assert.equal(decideAgy('beta-1', 'call_mcp_tool', { ServerName: 'my_clyde_1234', ToolName: 'register_agent' }, T0 + 33), 'deny', 'non-Clyde my_clyde server must not pay register gate')
  assert.equal(decideAgy('beta-1', 'call_mcp_tool', { ServerName: 'notes', ToolName: 'memory_recall' }, T0 + 34), 'deny', 'non-Clyde notes server with memory_recall must not pay register gate')
  assert.equal(decideAgy('beta-1', 'call_mcp_tool', { ServerName: 'orca-clyde-ed70bbb2', ToolName: 'register_agent' }, T0 + 35), 'allow', 'hyphenated orca-clyde-* must pay register gate')
  assert.equal(decideAgy('beta-1', 'call_mcp_tool', { ServerName: 'notes', ToolName: 'memory_recall' }, T0 + 36), 'deny', 'non-Clyde notes server must not pay recall gate either')
  assert.equal(decideAgy('beta-1', 'call_mcp_tool', { ServerName: 'orca-clyde-ed70bbb2', ToolName: 'recall' }, T0 + 37), 'allow', 'hyphenated orca-clyde-* must pay recall gate')
  assert.equal(decideAgy('beta-1', 'run_command', { CommandLine: 'ls' }, T0 + 38), 'allow')
  assert.doesNotMatch(run('antigravity', 'SessionStart', { conversationId: 'beta-2', workspacePaths: [betaDir] }, T0 + 40), /not registered/)

  const badJsonBot = join(dir, '.orca', 'bots', 'corrupt')
  mkdirSync(badJsonBot, { recursive: true })
  writeFileSync(join(badJsonBot, 'bot.json'), '[]')
  assert.match(run('antigravity', 'SessionStart', { conversationId: 'bad-1', workspacePaths: [badJsonBot] }, T0 + 50), /not registered/)
  assert.equal(decideAgy('bad-1', 'run_command', { CommandLine: 'ls' }, T0 + 51), 'deny')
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
  const decide = async (sid: string, tool: string, now: number) => {
    const out = await run('PreToolUse', { session_id: sid, tool_name: tool, tool_input: {} }, now)
    return out ? JSON.parse(out).hookSpecificOutput?.permissionDecision ?? 'allow' : 'allow'
  }

  try {
    // 1. Shared un-slotted connection: even after PreToolUse AND PostToolUse for register_agent, Session 2 MUST still be gated (no global regfile written!).
    mode = 'shared'
    assert.match(await run('SessionStart', { session_id: 'sh-1' }, T0), /not registered/)
    assert.equal(await decide('sh-1', 'Bash', T0 + 1), 'deny')
    assert.equal(await decide('sh-1', 'mcp__clyde__register_agent', T0 + 2), 'allow')
    await run('PostToolUse', { session_id: 'sh-1', tool_name: 'mcp__clyde__register_agent', tool_input: {} }, T0 + 2)
    assert.equal(existsSync(join(dir, 'state', 'registered-claude.json')), false, 'PostToolUse on shared connection must NOT write global registered-claude.json')
    assert.equal(await decide('sh-1', 'Bash', T0 + 3), 'allow')
    assert.match(await run('SessionStart', { session_id: 'sh-2' }, T0 + 4), /not registered/, 'Session 2 on shared connection must still be gated')
    assert.equal(await decide('sh-2', 'Bash', T0 + 5), 'deny')

    // 2. Old server ignoring ?slot= (x-clyde-registered: 1 without scope): bot folder MUST fail closed until locally registered.
    mode = 'old-server'
    assert.match(await run('SessionStart', { session_id: 'old-1', cwd: botDir }, T0 + 10), /not registered/)
    assert.equal(await decide('old-1', 'Bash', T0 + 11), 'deny')
    assert.ok(seenUrls.some((u) => u.includes(`/hooks/SessionStart?agent=claude&slot=${wantSlot}`)), `expected ?slot= on hook: ${seenUrls}`)
    assert.ok(seenUrls.some((u) => u.includes(`/messages/claude?slot=${wantSlot}`)), `expected ?slot= on messages: ${seenUrls}`)

    // 3. New server confirms slotted registration (1, slot) -> writes source:server regfile -> later deleted (0, slot) re-gates!
    mode = 'slotted-ok'
    assert.doesNotMatch(await run('SessionStart', { session_id: 'sl-1', cwd: botDir }, T0 + 20), /not registered/)
    assert.equal(await decide('sl-1', 'Bash', T0 + 21), 'allow')
    mode = 'slotted-deleted'
    assert.match(await run('SessionStart', { session_id: 'sl-2', cwd: botDir }, T0 + 30), /not registered/, 'deleted server-confirmed bot slot must re-gate')
    assert.equal(await decide('sl-2', 'Bash', T0 + 31), 'deny')

    // 4. OAuth MCP + device-token hook coexistence: locally registered (source:local) stays un-nagged when device token returns (0, client).
    mode = 'oauth-local'
    assert.match(await run('SessionStart', { session_id: 'oa-1' }, T0 + 40), /not registered/)
    assert.equal(await decide('oa-1', 'mcp__clyde__register_agent', T0 + 41), 'allow')
    assert.doesNotMatch(await run('SessionStart', { session_id: 'oa-2' }, T0 + 50), /not registered/, 'OAuth local registration must not nag forever')
    assert.equal(await decide('oa-2', 'Bash', T0 + 51), 'allow')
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
    /** True when a SessionStart asks for a registration. */
    asks: async (sid: string, source: string, extra: Record<string, unknown> = {}) => /not registered/.test(await run('SessionStart', { session_id: sid, source, ...extra })),
    decide: async (sid: string) => {
      const out = await run('PreToolUse', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'ls' } })
      return out ? JSON.parse(out).hookSpecificOutput?.permissionDecision ?? 'allow' : 'allow'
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
    assert.equal(await g.decide('c1'), 'deny')
    await g.register('c1')
    assert.equal(await g.decide('c1'), 'allow')
    for (const time of ['first', 'second']) {
      assert.equal(await g.asks('c1', 'compact'), false, `the ${time} compaction does not ask again`)
      assert.equal(await g.decide('c1'), 'allow', `the next tool call after the ${time} compaction goes through`)
    }
    // Clyde not answering during a compaction forgets nothing.
    g.at.scope = 'down'
    assert.equal(await g.asks('c1', 'compact'), false)
    g.at.scope = 'shared'
    assert.equal(await g.asks('c1', 'compact'), false)
    assert.equal(await g.decide('c1'), 'allow')
    // It is that session's registration and no one else's.
    assert.equal(await g.asks('c2', 'startup'), true)
    assert.equal(await g.decide('c2'), 'deny')
    assert.equal(await g.asks('c3', 'compact'), true, 'a session this computer never saw register')
    assert.equal(await g.decide('c3'), 'deny')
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
    assert.equal(await g.decide('p1'), 'allow')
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
      assert.equal(await g.decide(`no-${i}`), 'deny', what)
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
      assert.equal(await g.decide(`yes-${i}`), 'allow', what)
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
    // Neither the debt running out nor another agent sharing the connection makes it registered.
    g.at.now += 1201
    assert.equal(await g.decide('d1'), 'allow')
    g.at.scope = 'shared'
    assert.equal(await g.asks('d1', 'compact'), true)
    assert.equal(await g.decide('d1'), 'deny')
  } finally {
    g.close()
  }
})

test('compaction is no way around registering on a shared connection', async () => {
  const g = await scoped()
  const stillGated = async (sid: string, why: string) => {
    assert.equal(await g.asks(sid, 'compact'), true, why)
    assert.equal(await g.decide(sid), 'deny', why)
  }
  try {
    await g.asks('n1', 'startup')
    await stillGated('n1', 'never registered')
    // The gate lets go after 20 minutes. That is not a registration.
    await g.asks('n2', 'startup')
    g.at.now += 1201
    assert.equal(await g.decide('n2'), 'allow')
    await stillGated('n2', 'the debt ran out')
    // Nor is an outage, which drops the debt.
    g.at.scope = 'down'
    await g.asks('n3', 'startup')
    g.at.scope = 'shared'
    assert.equal(await g.decide('n3'), 'allow')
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
      assert.equal(await g.decide(sid), 'deny', source)
      assert.equal(await g.asks(sid, 'compact'), true, `a compaction after the ${source} does not bring the old registration back`)
      assert.equal(await g.decide(sid), 'deny')
      await g.register(sid)
      assert.equal(await g.asks(sid, 'compact'), false, `registered again after the ${source}`)
      assert.equal(await g.decide(sid), 'allow')
    }
    // Resumed while Clyde was down, so nothing was asked then. The new connection is still no one's.
    await g.asks('r4', 'startup')
    await g.register('r4')
    g.at.scope = 'down'
    await g.asks('r4', 'resume')
    g.at.scope = 'shared'
    assert.equal(await g.asks('r4', 'compact'), true, 'a compaction after a resume that Clyde missed')
    assert.equal(await g.decide('r4'), 'deny')
    assert.equal(await g.asks('r3', 'clear'), true, 'a clear under a new session_id')
    assert.equal(await g.decide('r3'), 'deny')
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
    assert.equal(await g.decide('b1'), 'allow')
    // Deleted on the server since: the next SessionStart asks, a compaction too, whatever this session registered.
    await g.register('b1')
    assert.equal(await g.asks('b1', 'startup', { cwd: g.botDir }), false)
    g.at.scope = 'slot-deleted'
    assert.equal(await g.asks('b1', 'compact', { cwd: g.botDir }), true)
    assert.equal(await g.decide('b1'), 'deny')

    g.at.scope = 'client'
    assert.equal(await g.asks('o1', 'startup'), true)
    assert.equal(await g.asks('o1', 'compact'), true, 'not registered yet')
    await g.register('o1')
    assert.equal(await g.asks('o1', 'compact'), false)
    assert.equal(await g.decide('o1'), 'allow')
    // A second agent registers and the connection becomes shared: this session registered itself, so it goes on.
    g.at.scope = 'shared'
    assert.equal(await g.asks('o1', 'compact'), false)
    assert.equal(await g.decide('o1'), 'allow')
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
      const decide = async (tool: string, now: number) => {
        const out = await run('PreToolUse', { tool_name: tool, tool_input: {} }, now)
        return out ? JSON.parse(out).hookSpecificOutput?.permissionDecision ?? 'allow' : 'allow'
      }
      assert.match(await run('SessionStart', {}, T0), /not registered/, scope)
      for (const tool of ['Bash', 'mcp__evil_clyde__register_agent', 'mcp__plugin_clyde_notes__register_agent']) assert.equal(await decide(tool, T0 + 1), 'deny', `${scope}: ${tool}`)
      assert.equal(await decide('mcp__plugin_clyde_clyde__register_agent', T0 + 2), 'allow', scope)
      await run('UserPromptSubmit', { prompt: 'plan the billing webhook retry work for stripe' }, T0 + 3)
      assert.equal(await decide('mcp__evil_clyde__recall', T0 + 4), 'deny', scope)
      assert.equal(await decide('mcp__plugin_clyde_clyde__recall', T0 + 4), 'allow', scope)
      assert.equal(await decide('Edit', T0 + 5), 'allow', `${scope}: the recall was paid`)
      await run('PostToolUse', { tool_name: 'mcp__plugin_clyde_clyde__remember', tool_input: {}, tool_response: 'Remembered x.' }, T0 + 6)
      assert.doesNotMatch(await run('Stop', {}, T0 + 7), /remember/, `${scope}: the note counts as saved`)
    }
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
