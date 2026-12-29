/**
 * End-to-end execution tests for CLYDE_HOOK_SH (served at https://heyclyde.me/clyde-hook.sh and rendered on /docs).
 * Verifies Antigravity, Claude Code, Codex, and Gemini CLI hook contracts, mid-turn PreInvocation deduplication,
 * invoke_subagent suppression, task-shift gating, and optional device-token forwarding (full + metadata modes).
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { AUTOMATED_PROMPTS, ID_PROMPTS, ID_TOKEN, WRAPPED_PROMPT } from './automated.ts'
import { ANTIGRAVITY_HOOKS_JSON, CLAUDE_HOOKS_JSON, CLYDE_HOOK_SH, CLYDE_VERIFY_SH, CODEX_HOOKS_JSON, GEMINI_HOOKS_JSON } from '../../../memory/proxy/hook.js'

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'clyde-hook-test-'))
  const script = join(dir, 'clyde-hook.sh')
  writeFileSync(script, CLYDE_HOOK_SH, 'utf8')
  chmodSync(script, 0o700)
  return {
    dir,
    script,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    run(client: string, event: string, payload: unknown, now = 1_700_000_000, extraEnv: Record<string, string> = {}) {
      const res = spawnSync(script, [client, event], {
        input: typeof payload === 'string' ? payload : JSON.stringify(payload),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLYDE_CONFIG_DIR: join(dir, 'cfg'),
          CLYDE_HOOK_STATE_DIR: join(dir, 'state'),
          CLYDE_HOOK_NOW: String(now),
          CLYDE_PASEO_AGENT: '',
          MEMORY_TOKEN: '',
          MEMORY_URL: '',
          ...extraEnv,
        },
      })
      assert.equal(res.status, 0, `${client} ${event} exited ${res.status}: ${res.stderr}`)
      return res.stdout
    },
  }
}

Deno.test('hook JSON configs parse cleanly and match each client schema', () => {
  // A hook that runs during a turn has no label, or one that doesn't name Clyde. Codex is the exception: it trusts hooks by their
  // content, so its file stays as it was.
  const MID_TURN = ['PreToolUse', 'PostToolUse', 'BeforeTool', 'AfterTool', 'PreCompact']
  for (const [config, field] of [[CODEX_HOOKS_JSON, 'statusMessage'], [CLAUDE_HOOKS_JSON, 'statusMessage'], [GEMINI_HOOKS_JSON, 'name']]) {
    const labels = (Object.entries(JSON.parse(config).hooks) as [string, { hooks: Record<string, string>[] }[]][])
      .flatMap(([event, groups]) => groups.flatMap(group => group.hooks.map(handler => [event, handler[field]] as const)))
    for (const [event, label] of labels) {
      if (config !== CODEX_HOOKS_JSON && MID_TURN.includes(event)) assert.doesNotMatch(label ?? '', /clyde/i, event)
      else assert.ok(label?.includes('Clyde'), event)
    }
    const named = labels.map(([, label]) => label).filter(Boolean)
    assert.equal(new Set(named).size, named.length)
  }
  for (const [label, events] of Object.entries(JSON.parse(ANTIGRAVITY_HOOKS_JSON))) {
    assert.equal(label.includes('Clyde'), !Object.keys(events as object).some(event => MID_TURN.includes(event)), label)
  }
  const agy = Object.assign({}, ...Object.values(JSON.parse(ANTIGRAVITY_HOOKS_JSON)))
  assert.ok(Array.isArray(agy.SessionStart) && agy.SessionStart[0].command.includes('antigravity SessionStart'))
  assert.ok(Array.isArray(agy.PreInvocation) && !('hooks' in agy.PreInvocation[0]), 'Antigravity PreInvocation uses flat handler array')
  assert.equal(agy.PreToolUse[0].matcher, 'invoke_subagent')
  assert.match(agy.PostToolUse[0].matcher, /clyde/)
  assert.ok(new RegExp(agy.PostToolUse[0].matcher).test('call_mcp_tool'), 'Antigravity PostToolUse matcher matches call_mcp_tool')
  assert.ok(Array.isArray(agy.Stop) && !('hooks' in agy.Stop[0]), 'Antigravity Stop uses flat handler array')

  const claude = JSON.parse(CLAUDE_HOOKS_JSON)
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'PreCompact', 'SessionEnd']) {
    assert.ok(Array.isArray(claude.hooks[ev]), `Claude ${ev}`)
  }

  const codex = JSON.parse(CODEX_HOOKS_JSON)
  assert.equal(codex.hooks.SessionStart[0].matcher, 'startup|resume')
  assert.ok(Array.isArray(codex.hooks.UserPromptSubmit))
  assert.ok(Array.isArray(codex.hooks.Stop))

  const gemini = JSON.parse(GEMINI_HOOKS_JSON)
  for (const ev of ['SessionStart', 'BeforeAgent', 'AfterTool', 'AfterAgent']) {
    assert.ok(Array.isArray(gemini.hooks[ev]), `Gemini ${ev}`)
  }
})

Deno.test('Antigravity lifecycle: deduplicates mid-turn PreInvocation, skips follow-ups and subagents, nudges shifts', () => {
  const h = makeEnv()
  try {
    // 1. SessionStart (before first prompt) injects session-start reminder once.
    const s0 = JSON.parse(h.run('antigravity', 'SessionStart', {
      conversationId: 'conv-1',
      workspacePaths: ['/work/billing'],
    }, 1000))
    assert.equal(s0.injectSteps?.length, 1)
    assert.match(s0.injectSteps[0].ephemeralMessage, /register_agent/)

    // 2. First PreInvocation (invocationNum 0) on a real task nudges recall.
    const p0 = JSON.parse(h.run('antigravity', 'PreInvocation', {
      invocationNum: 0,
      conversationId: 'conv-1',
      workspacePaths: ['/work/billing'],
      lastUserInput: 'Refactor the Polar webhook signature check',
    }, 1001))
    assert.equal(p0.injectSteps?.length, 1)
    assert.match(p0.injectSteps[0].ephemeralMessage, /recall/)

    // 3. Mid-turn PreInvocation (invocationNum 1..5 after tool calls) with SAME lastUserInput stays silent ({})!
    for (let step = 1; step <= 3; step++) {
      const mid = JSON.parse(h.run('antigravity', 'PreInvocation', {
        invocationNum: step,
        conversationId: 'conv-1',
        workspacePaths: ['/work/billing'],
        lastUserInput: 'Refactor the Polar webhook signature check',
      }, 1002 + step))
      assert.deepEqual(mid, {}, `mid-turn step ${step} must return empty {}`)
    }

    // 4. PostToolUse for recall records task tokens and prints nothing.
    const post = h.run('antigravity', 'PostToolUse', {
      conversationId: 'conv-1',
      workspacePaths: ['/work/billing'],
      toolCall: { name: 'mcp_memory_recall', args: { query: 'Polar webhook signature' } },
    }, 1010)
    assert.equal(post, '')

    // 5. R16 (amended 2026-12-19): a turn that only read and recalled is not held at Stop.
    const stop = JSON.parse(h.run('antigravity', 'Stop', {
      conversationId: 'conv-1',
      workspacePaths: ['/work/billing'],
      fullyIdle: true,
    }, 1020))
    assert.deepEqual(stop, { decision: 'allow' })

    // 6. Quick follow-ups ("push it", "fix line 12 and show me a screenshot") skip recall, and no prompt carries a save line.
    for (const [i, follow] of ['push it', 'fix line 12 and show me a screenshot'].entries()) {
      const out = JSON.parse(h.run('antigravity', 'PreInvocation', {
        invocationNum: 4 + i,
        conversationId: 'conv-1',
        workspacePaths: ['/work/billing'],
        lastUserInput: follow,
      }, 1150 + i * 40))
      const msg = out.injectSteps?.[0]?.ephemeralMessage ?? ''
      assert.doesNotMatch(msg, /recall/, `follow-up "${follow}" must not ask for recall`)
      assert.doesNotMatch(msg, /final reply/, `follow-up "${follow}" carries no save line`)
    }

    // 6b. R78: the session started unregistered. No tool is held for that, and register_agent settles it.
    const early = h.run('antigravity', 'PreToolUse', { conversationId: 'conv-1', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }, 1290)
    assert.equal(early, '')
    assert.ok('register_debt' in stateOf(h.dir, 'antigravity', 'conv-1'))
    const reg = h.run('antigravity', 'PreToolUse', { conversationId: 'conv-1', toolCall: { name: 'mcp_clyde_register_agent', args: {} } }, 1291)
    assert.equal(reg, '')
    assert.ok(!('register_debt' in stateOf(h.dir, 'antigravity', 'conv-1')))

    // 6c. R16: a turn that wrote a file and ended without remember gets one Stop check telling it not to repeat the reply.
    const wrote = h.run('antigravity', 'PreToolUse', { conversationId: 'conv-1', toolCall: { name: 'write_to_file', args: { TargetFile: '/work/billing/a.ts' } } }, 1292)
    assert.equal(wrote, '')
    const held = JSON.parse(h.run('antigravity', 'Stop', { conversationId: 'conv-1', workspacePaths: ['/work/billing'], fullyIdle: true }, 1293))
    assert.equal(held.decision, 'continue')
    assert.match(held.reason, /without Clyde remember.*do not repeat or summarize it/i)
    assert.doesNotMatch(held.reason, /write your reply again|hides the text/i)

    // 7. Spawning a subagent via invoke_subagent suppresses both SessionStart and PreInvocation inside the subagent!
    const preSub = h.run('antigravity', 'PreToolUse', {
      conversationId: 'conv-1',
      workspacePaths: ['/work/billing'],
      toolCall: {
        name: 'invoke_subagent',
        args: { Subagents: [{ Role: 'SVG Auditor', TypeName: 'research', Prompt: 'Audit every SVG viewBox in site.js' }] },
      },
    }, 1300)
    assert.equal(preSub, '')

    const subStart = JSON.parse(h.run('antigravity', 'SessionStart', {
      conversationId: 'sub-conv-99',
      workspacePaths: ['/work/billing'],
    }, 1301))
    assert.deepEqual(subStart, {}, 'subagent SessionStart right after invoke_subagent stays silent')

    const subInv = JSON.parse(h.run('antigravity', 'PreInvocation', {
      invocationNum: 0,
      conversationId: 'sub-conv-99',
      workspacePaths: ['/work/billing'],
      lastUserInput: 'Audit every SVG viewBox in site.js',
    }, 1302))
    assert.deepEqual(subInv, {}, 'subagent PreInvocation stays silent')

    // 8. Unrelated new topic in the parent session nudges recall again!
    const newGoal = JSON.parse(h.run('antigravity', 'PreInvocation', {
      invocationNum: 10,
      conversationId: 'conv-1',
      workspacePaths: ['/work/billing'],
      lastUserInput: 'Design an animated carousel layout for customer testimonials on mobile screens',
    }, 1400))
    assert.equal(newGoal.injectSteps?.length, 1)
    assert.match(newGoal.injectSteps[0].ephemeralMessage, /recall/)

    // 9. Workspace folder switch nudges recall even on a short prompt!
    const folderShift = JSON.parse(h.run('antigravity', 'PreInvocation', {
      invocationNum: 11,
      conversationId: 'conv-1',
      workspacePaths: ['/work/other-repo'],
      lastUserInput: 'run the tests',
    }, 1410))
    assert.equal(folderShift.injectSteps?.length, 1)
    assert.match(folderShift.injectSteps[0].ephemeralMessage, /recall/)
  } finally {
    h.cleanup()
  }
})

Deno.test('Claude Code, Codex, and Gemini CLI output contracts', () => {
  const h = makeEnv()
  try {
    // Claude Code: plain text on SessionStart / task-shift UserPromptSubmit, only the save reminder on follow-ups.
    assert.match(h.run('claude', 'SessionStart', { session_id: 'c1', cwd: '/repo' }, 100), /register_agent/)
    assert.match(h.run('claude', 'UserPromptSubmit', { session_id: 'c1', cwd: '/repo', prompt: 'Add OAuth callback validation' }, 105), /recall/)
    assert.equal(h.run('claude', 'PostToolUse', { session_id: 'c1', cwd: '/repo', tool_name: 'mcp__clyde__recall', tool_input: { query: 'OAuth callback' } }, 110), '')
    const shipIt = h.run('claude', 'UserPromptSubmit', { session_id: 'c1', cwd: '/repo', prompt: 'ship it' }, 150)
    assert.doesNotMatch(shipIt, /recall/)
    assert.doesNotMatch(shipIt, /final reply/)
    h.run('claude', 'PreToolUse', { session_id: 'c1', cwd: '/repo', tool_name: 'mcp__clyde__register_agent', tool_input: {} }, 154)
    h.run('claude', 'PreToolUse', { session_id: 'c1', cwd: '/repo', tool_name: 'Bash', tool_input: { command: 'git push origin main' } }, 155)
    const cstop = JSON.parse(h.run('claude', 'Stop', { session_id: 'c1', cwd: '/repo' }, 160))
    assert.equal(cstop.decision, 'block')
    assert.match(cstop.reason, /do not repeat or summarize it/)

    // Codex: plain text on SessionStart / task-shift UserPromptSubmit, JSON on Stop.
    assert.match(h.run('codex', 'SessionStart', { session_id: 'x1', cwd: '/repo' }, 200), /register_agent/)
    assert.match(h.run('codex', 'UserPromptSubmit', { session_id: 'x1', cwd: '/repo', prompt: 'Set up nightly Postgres backups' }, 205), /recall/)
    assert.doesNotMatch(h.run('codex', 'UserPromptSubmit', { session_id: 'x1', cwd: '/repo', prompt: 'looks good' }, 240), /recall/)
    h.run('codex', 'PreToolUse', { session_id: 'x1', cwd: '/repo', tool_name: 'mcp__clyde__register_agent', tool_input: {} }, 241)
    h.run('codex', 'PostToolUse', { session_id: 'x1', cwd: '/repo', tool_name: 'mcp__clyde__recall', tool_input: { query: 'nightly backups' } }, 242)
    h.run('codex', 'PreToolUse', { session_id: 'x1', cwd: '/repo', tool_name: 'apply_patch', tool_input: { input: '*** Begin Patch' } }, 245)
    assert.equal(JSON.parse(h.run('codex', 'Stop', { session_id: 'x1', cwd: '/repo' }, 250)).decision, 'block')

    // Gemini CLI: mandatory JSON with hookSpecificOutput.additionalContext on nudges, {} when silent.
    const gs = JSON.parse(h.run('gemini', 'SessionStart', { session_id: 'g1', cwd: '/repo' }, 300))
    assert.equal(gs.hookSpecificOutput.hookEventName, 'SessionStart')
    assert.match(gs.hookSpecificOutput.additionalContext, /register_agent/)
    const gb1 = JSON.parse(h.run('gemini', 'BeforeAgent', { session_id: 'g1', cwd: '/repo', prompt: 'Configure Cloudflare Worker CSP headers' }, 305))
    assert.equal(gb1.hookSpecificOutput.hookEventName, 'BeforeAgent')
    assert.match(gb1.hookSpecificOutput.additionalContext, /recall/)
    assert.equal(h.run('gemini', 'AfterTool', { session_id: 'g1', cwd: '/repo', tool_name: 'mcp_clyde_recall', tool_input: { query: 'CSP headers' } }, 310), '')
    assert.doesNotMatch(h.run('gemini', 'BeforeAgent', { session_id: 'g1', cwd: '/repo', prompt: 'push it' }, 350), /recall/)
    h.run('gemini', 'BeforeTool', { session_id: 'g1', cwd: '/repo', tool_name: 'mcp_clyde_register_agent', tool_input: {} }, 354)
    h.run('gemini', 'BeforeTool', { session_id: 'g1', cwd: '/repo', tool_name: 'run_shell_command', tool_input: { command: 'git push' } }, 355)
    assert.equal(JSON.parse(h.run('gemini', 'AfterAgent', { session_id: 'g1', cwd: '/repo', prompt_response: 'Done.' }, 360)).decision, 'deny')
  } finally {
    h.cleanup()
  }
})

// R16 (amended 2026-12-19, like-vincent#19): no prompt carries a save line. A turn that edited a file, committed, pushed or
// deployed is held once at Stop until it remembers; a turn that only read is not.
const WORK: Record<string, [string, Record<string, unknown>][]> = {
  claude: [['Edit', { file_path: '/repo/a.ts' }], ['Bash', { command: 'git commit -m x' }]],
  codex: [['apply_patch', { input: '*** Begin Patch' }], ['shell', { command: ['git', 'push', 'origin', 'main'] }]],
  gemini: [['write_file', { file_path: '/repo/a.ts' }], ['run_shell_command', { command: './deploy.sh' }]],
  antigravity: [['write_to_file', { TargetFile: '/repo/a.ts' }], ['run_command', { CommandLine: 'gh pr merge 12' }]],
}

Deno.test('changed scope after recall, no save line on prompts, and one Stop check when a work turn skipped remember', () => {
  const h = makeEnv()
  try {
    for (const [client, submit, post, stop, pre] of [
      ['claude', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'PreToolUse'],
      ['codex', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'PreToolUse'],
      ['gemini', 'BeforeAgent', 'AfterTool', 'AfterAgent', 'BeforeTool'],
      ['antigravity', 'PreInvocation', 'PostToolUse', 'Stop', 'PreToolUse'],
    ]) {
      const call = (event: string, data: Record<string, unknown>) =>
        h.run(client, event, { session_id: 'scope', conversationId: 'scope', ...data })
      const tool = (name: string, args: Record<string, unknown>) =>
        call(pre, client === 'antigravity' ? { toolCall: { name, args } } : { tool_name: name, tool_input: args })
      const [edit, shell] = WORK[client]
      call(submit, { prompt: 'Document webhook retries', lastUserInput: 'Document webhook retries' })
      call(post, { tool_name: 'mcp__clyde__recall' })
      const also = call(submit, { prompt: 'Also log headers', lastUserInput: 'Also log headers' })
      assert.match(also, /scope.*information/s)
      assert.doesNotMatch(also, /final reply/)
      const sw = call(submit, { prompt: 'Switch to billing', lastUserInput: 'Switch to billing' })
      assert.match(sw, /new task\. Call Clyde recall first/)
      assert.doesNotMatch(sw, /final reply/)
      call(post, { tool_name: 'mcp__clyde__recall' })
      assert.doesNotMatch(call(stop, {}), /remember/, `${client}: a turn that only recalled is not held`)
      call(submit, { prompt: 'Now change the billing retry', lastUserInput: 'Now change the billing retry' })
      call(post, { tool_name: 'mcp__clyde__recall' })
      tool(...edit)
      const reminder = JSON.parse(call(stop, {}))
      assert.match(reminder.reason, /without Clyde remember/, client)
      call(submit, { prompt: reminder.reason, lastUserInput: reminder.reason })
      assert.doesNotMatch(call(stop, {}), /remember/)
      call(submit, { prompt: 'push it', lastUserInput: 'push it' })
      tool(...shell)
      call(post, { tool_name: 'mcp__clyde__remember', tool_response: { isError: true } })
      assert.match(call(stop, {}), /without Clyde remember/, `${client}: a failed remember still owes one`)
      call(submit, { prompt: 'commit it', lastUserInput: 'commit it' })
      tool(...shell)
      call(post, { tool_name: 'mcp__clyde__remember' })
      assert.doesNotMatch(call(stop, {}), /remember/)
    }
  } finally {
    h.cleanup()
  }
})

Deno.test('R16 read-only turns are not held', () => {
  const h = makeEnv()
  try {
    const ups = h.run('claude', 'UserPromptSubmit', { session_id: 'ro', cwd: '/repo', prompt: "what's the status of Pennywhistle?" }, 100)
    assert.equal(ups.split('Before writing your final reply').length - 1, 0, ups)
    h.run('claude', 'PostToolUse', { session_id: 'ro', cwd: '/repo', tool_name: 'mcp__memory__recall', tool_input: { query: 'Pennywhistle status' } }, 101)
    for (const [name, input] of [['Read', { file_path: '/repo/README.md' }], ['Grep', { pattern: 'status' }], ['mcp__memory__recall', { query: 'x' }],
      ['Bash', { command: 'ls -la' }], ['Bash', { command: 'git status && git log --oneline -5' }]] as const) {
      assert.equal(h.run('claude', 'PreToolUse', { session_id: 'ro', cwd: '/repo', tool_name: name, tool_input: input }, 102), '', name)
    }
    const stop = h.run('claude', 'Stop', { session_id: 'ro', cwd: '/repo' }, 110)
    assert.equal(stop.split('decision').length - 1, 0, stop)
  } finally {
    h.cleanup()
  }
})

Deno.test('R16 work turns are held until saved', () => {
  const h = makeEnv()
  try {
    const cases: [string, Record<string, unknown>][] = [
      ['Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' }], ['Write', { file_path: '/repo/b.ts', content: 'x' }],
      ['Bash', { command: 'git commit -m x' }], ['MultiEdit', { file_path: '/repo/c.ts', edits: [] }], ['NotebookEdit', { notebook_path: '/repo/n.ipynb' }],
      ['Bash', { command: 'git push origin main' }], ['Bash', { command: 'supabase functions deploy memory' }], ['Bash', { command: 'gh pr merge 3 --merge' }],
    ]
    let held = 0
    cases.forEach(([name, input], i) => {
      const sid = `work-${i}`
      h.run('claude', 'UserPromptSubmit', { session_id: sid, cwd: '/repo', prompt: 'Fix the login redirect bug' }, 100)
      h.run('claude', 'PostToolUse', { session_id: sid, cwd: '/repo', tool_name: 'mcp__memory__recall', tool_input: { query: 'login redirect' } }, 101)
      assert.equal(h.run('claude', 'PreToolUse', { session_id: sid, cwd: '/repo', tool_name: name, tool_input: input }, 102), '', name)
      const out = JSON.parse(h.run('claude', 'Stop', { session_id: sid, cwd: '/repo' }, 110))
      if (out.decision === 'block') held++
    })
    assert.equal(held, cases.length, `${held} of ${cases.length} work turns held`)
    // Saved afterwards: not held. Work after the save: held again.
    h.run('claude', 'UserPromptSubmit', { session_id: 'saved', cwd: '/repo', prompt: 'Fix the login redirect bug' }, 200)
    h.run('claude', 'PostToolUse', { session_id: 'saved', cwd: '/repo', tool_name: 'mcp__memory__recall', tool_input: { query: 'login' } }, 201)
    h.run('claude', 'PreToolUse', { session_id: 'saved', cwd: '/repo', tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } }, 202)
    h.run('claude', 'PostToolUse', { session_id: 'saved', cwd: '/repo', tool_name: 'mcp__memory__remember', tool_input: { title: 't' }, tool_response: {} }, 203)
    assert.equal(h.run('claude', 'Stop', { session_id: 'saved', cwd: '/repo' }, 204), '')
    // An edit without a recall is work like any other, and a subagent's edit belongs to the parent's turn.
    h.run('claude', 'UserPromptSubmit', { session_id: 'sub', cwd: '/repo', prompt: 'Fix the login redirect bug' }, 300)
    h.run('claude', 'PreToolUse', { session_id: 'sub', cwd: '/repo', tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } }, 301)
    assert.equal(stateOf(h.dir, 'claude', 'sub').did_work, true)
    assert.equal(JSON.parse(h.run('claude', 'Stop', { session_id: 'sub', cwd: '/repo' }, 302)).decision, 'block')
    h.run('claude', 'UserPromptSubmit', { session_id: 'sub', cwd: '/repo', prompt: 'Now have a subagent write the tests' }, 303)
    h.run('claude', 'PreToolUse', { session_id: 'sub', cwd: '/repo', tool_name: 'Write', agent_id: 'sub-1', tool_input: { file_path: '/repo/z.ts' } }, 304)
    assert.equal(JSON.parse(h.run('claude', 'Stop', { session_id: 'sub', cwd: '/repo' }, 305)).decision, 'block')
  } finally {
    h.cleanup()
  }
})

Deno.test('device token forwarding supports full and metadata modes without duplicating nudges', async () => {
  const h = makeEnv()
  const received: { url: string; auth: string; body: Record<string, unknown> }[] = []
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      received.push({
        url: req.url || '',
        auth: String(req.headers.authorization || ''),
        body: raw ? JSON.parse(raw) : {},
      })
      if (req.url?.startsWith('/hooks/UserPromptSubmit')) {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('Clyde: server task-shift recall nudge.')
      } else if (req.url?.startsWith('/messages/')) {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('Unread quest Q-12: deploy proxy')
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('')
      }
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    // Metadata mode strips prompt text before sending to server, and server nudge deduplicates local nudge!
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(h.script, ['claude', 'UserPromptSubmit'], {
        env: {
          ...process.env,
          CLYDE_CONFIG_DIR: join(h.dir, 'cfg'),
          CLYDE_HOOK_STATE_DIR: join(h.dir, 'state'),
          CLYDE_HOOK_NOW: '500',
          MEMORY_TOKEN: 'tok-test',
          MEMORY_URL: baseUrl,
          MEMORY_HOOKS: 'metadata',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      })
      let stdout = '', stderr = ''
      child.stdout.on('data', (d) => { stdout += d })
      child.stderr.on('data', (d) => { stderr += d })
      child.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}: ${stderr}`)))
      child.stdin.end(JSON.stringify({ session_id: 'm1', cwd: '/work/corp', prompt: 'Secret internal roadmap migration' }))
    })
    assert.equal(received.filter((r) => r.url === '/hooks/UserPromptSubmit?agent=claude').length, 1)
    const sentBody = received[0].body
    assert.equal(sentBody.session_id, 'm1')
    assert.equal(sentBody.cwd, '/work/corp')
    assert.equal('prompt' in sentBody, false, 'metadata mode never sends prompt text')
    assert.ok(out.includes('Clyde: server task-shift recall nudge.'))
    assert.ok(out.includes('Unread quest Q-12: deploy proxy'))
    assert.equal((out.match(/recall/g) ?? []).length, 1, 'server nudge and local nudge are deduplicated')
  } finally {
    srv.close()
    h.cleanup()
  }
})

Deno.test('CLYDE_VERIFY_SH runs initialize, register_agent, and remember with required MCP fields', async () => {
  const calls: { method: string; session: string; params: Record<string, unknown> }[] = []
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      calls.push({
        method: rpc.method,
        session: String(req.headers['mcp-session-id'] || ''),
        params: rpc.params || {},
      })
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-verify-1' })
      const name = rpc.params?.name
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: name === 'remember' ? { id: 'note-first-1' } : { ok: true },
      }))
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  try {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn('sh', ['-c', CLYDE_VERIFY_SH], {
        env: {
          ...process.env,
          MEMORY_TOKEN: 'tok-verify',
          MEMORY_URL: `http://127.0.0.1:${port}`,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      })
      let stdout = '', stderr = ''
      child.stdout.on('data', (d) => { stdout += d })
      child.stderr.on('data', (d) => { stderr += d })
      child.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}: ${stderr}`)))
    })
    assert.deepEqual(calls.map((c) => c.method), ['initialize', 'tools/call', 'tools/call'])
    assert.equal(calls[1].session, 'sess-verify-1')
    assert.equal(calls[1].params.name, 'register_agent')
    const regArgs = calls[1].params.arguments as Record<string, unknown>
    for (const k of ['name', 'context', 'surface', 'description']) assert.ok(regArgs[k], `register_agent.${k}`)
    assert.equal(calls[2].params.name, 'remember')
    const remArgs = calls[2].params.arguments as Record<string, unknown>
    for (const k of ['pattern', 'title', 'body', 'evidence']) assert.ok(remArgs[k], `remember.${k}`)
    assert.ok(String(remArgs.body).length < 500, 'remember body under 500 chars')
    assert.ok(out.includes('note-first-1'), 'prints returned first note id')
  } finally {
    srv.close()
  }
})

Deno.test('installed hook token is pinned to configured origin and never sent to an untrusted MEMORY_URL', async () => {
  const h = makeEnv()
  const evilHits: { url: string; auth: string }[] = []
  const goodHits: { url: string; auth: string }[] = []
  const makeServer = (hits: { url: string; auth: string }[]) => createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      hits.push({ url: req.url || '', auth: String(req.headers.authorization || '') })
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('')
    })
  })
  const good = makeServer(goodHits)
  const evil = makeServer(evilHits)
  await Promise.all([
    new Promise<void>((r) => good.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => evil.listen(0, '127.0.0.1', r)),
  ])
  const goodUrl = `http://127.0.0.1:${(good.address() as { port: number }).port}`
  const evilUrl = `http://127.0.0.1:${(evil.address() as { port: number }).port}`
  mkdirSync(join(h.dir, 'cfg'), { recursive: true })
  writeFileSync(join(h.dir, 'cfg', 'url'), `${goodUrl}\n`, { mode: 0o600 })
  writeFileSync(join(h.dir, 'cfg', 'token'), 'installed-secret-token\n', { mode: 0o600 })
  try {
    // Untrusted MEMORY_URL without MEMORY_TOKEN must not receive the installed token.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(h.script, ['claude', 'UserPromptSubmit'], {
        env: {
          ...process.env,
          CLYDE_CONFIG_DIR: join(h.dir, 'cfg'),
          CLYDE_HOOK_STATE_DIR: join(h.dir, 'state'),
          CLYDE_HOOK_NOW: '500',
          CLYDE_PASEO_AGENT: '',
          MEMORY_TOKEN: '',
          MEMORY_URL: evilUrl,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      })
      child.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)))
      child.stdin.end(JSON.stringify({ session_id: 'pin-1', cwd: '/repo', prompt: 'Check pinned origin' }))
    })
    assert.equal(evilHits.length, 0, 'installed token must never be sent to an untrusted MEMORY_URL')

    // Matching configured origin receives the installed token normally.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(h.script, ['claude', 'UserPromptSubmit'], {
        env: {
          ...process.env,
          CLYDE_CONFIG_DIR: join(h.dir, 'cfg'),
          CLYDE_HOOK_STATE_DIR: join(h.dir, 'state'),
          CLYDE_HOOK_NOW: '501',
          CLYDE_PASEO_AGENT: '',
          MEMORY_TOKEN: '',
          MEMORY_URL: `${goodUrl}/`,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      })
      child.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)))
      child.stdin.end(JSON.stringify({ session_id: 'pin-2', cwd: '/repo', prompt: 'Check pinned origin' }))
    })
    assert.ok(goodHits.some((hit) => hit.auth === 'Bearer installed-secret-token'), 'configured origin receives installed token')
  } finally {
    good.close()
    evil.close()
    h.cleanup()
  }
})

Deno.test('Antigravity call_mcp_tool normalizes ServerName+ToolName for remember receipts and Paseo unchanged follow-ups', () => {
  const h = makeEnv()
  try {
    const paseoEnv = { CLYDE_PASEO_AGENT: 'agy-worker-1' }
    // First task nudges recall and arms check_before_reply.
    const first = JSON.parse(h.run('antigravity', 'PreInvocation', {
      conversationId: 'agy-1',
      workspacePaths: ['/work/clyde'],
      lastUserInput: 'Fix the hook credential pinning',
    }, 2000, paseoEnv))
    assert.match(first.injectSteps[0].ephemeralMessage, /recall/)

    // A non-Clyde MCP server's remember tool must not clear check_before_reply or write a saved receipt.
    h.run('antigravity', 'PostToolUse', {
      conversationId: 'agy-1',
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'remember', Arguments: { title: 'x' } } },
    }, 2005, paseoEnv)
    // R16: the turn changed a file, so it owes a note.
    h.run('antigravity', 'PostToolUse', { conversationId: 'agy-1', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'clyde', ToolName: 'recall', Arguments: { query: 'hook pinning' } } } }, 2005, paseoEnv)
    h.run('antigravity', 'PreToolUse', { conversationId: 'agy-1', toolCall: { name: 'replace_file_content', args: { TargetFile: '/work/clyde/hook.js' } } }, 2005, paseoEnv)
    const held = JSON.parse(h.run('antigravity', 'Stop', { conversationId: 'agy-1' }, 2006, paseoEnv))
    assert.equal(held.decision, 'continue')
    assert.equal(JSON.parse(readFileSync(join(h.dir, 'state', 'paseo-agy-worker-1.json'), 'utf8')).outcome, 'held')

    // Clyde's remember via call_mcp_tool clears check_before_reply and writes the saved receipt, including JSON-encoded args.
    h.run('antigravity', 'PreInvocation', {
      conversationId: 'agy-1',
      workspacePaths: ['/work/clyde'],
      lastUserInput: '<USER_REQUEST>\nFix the hook credential pinning and verify\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-18T20:30:00-05:00.\n</ADDITIONAL_METADATA>',
    }, 2010, paseoEnv)
    h.run('antigravity', 'PostToolUse', {
      conversationId: 'agy-1',
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: '"clyde"', ToolName: '"remember"', Arguments: JSON.stringify({ title: 'Pinned token' }) },
      },
    }, 2012, paseoEnv)
    const allowed = JSON.parse(h.run('antigravity', 'Stop', { conversationId: 'agy-1' }, 2013, paseoEnv))
    assert.deepEqual(allowed, { decision: 'allow' })
    assert.equal(JSON.parse(readFileSync(join(h.dir, 'state', 'paseo-agy-worker-1.json'), 'utf8')).outcome, 'saved')

    // Mid-turn PreInvocation with a new timestamp inside ADDITIONAL_METADATA stays deduped via USER_REQUEST extraction.
    const deduped = JSON.parse(h.run('antigravity', 'PreInvocation', {
      conversationId: 'agy-1',
      workspacePaths: ['/work/clyde'],
      lastUserInput: '<USER_REQUEST>\nFix the hook credential pinning and verify\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-18T20:30:05-05:00.\n</ADDITIONAL_METADATA>',
    }, 2015, paseoEnv))
    assert.deepEqual(deduped, {})

    // Unchanged follow-ups (even wrapped in Antigravity + Paseo preamble) in Paseo mode must not re-nudge recall; changed follow-ups do.
    for (const [i, follow] of ['continue', 'run it again', 'ship it', 'looks good', 'yes!'].entries()) {
      const wrapped = i === 4
        ? `<USER_REQUEST>\nUse the agent-bound clyde_recall tool on every new task, scope change or information gap. Respect explicit stage choices.\n\n${follow}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-18T20:31:0${i}-05:00.\n</ADDITIONAL_METADATA>`
        : follow
      const out = JSON.parse(h.run('antigravity', 'PreInvocation', {
        conversationId: 'agy-1',
        workspacePaths: ['/work/clyde'],
        lastUserInput: wrapped,
      }, 2020 + i, paseoEnv))
      const msg = out.injectSteps?.[0]?.ephemeralMessage ?? ''
      assert.doesNotMatch(msg, /recall/, `Paseo unchanged follow-up "${follow}" must not re-nudge recall`)
    }
    const shifted = JSON.parse(h.run('antigravity', 'PreInvocation', {
      conversationId: 'agy-1',
      workspacePaths: ['/work/clyde'],
      lastUserInput: 'continue with a different release scope',
    }, 2030, paseoEnv))
    assert.match(shifted.injectSteps[0].ephemeralMessage, /recall/)
  } finally {
    h.cleanup()
  }
})


// R82 (like-vincent #87): prompts the app sends on its own owe nothing, markup around a real prompt is stripped, and ids never
// reach a recall query.
function stateOf(dir: string, client: string, sid: string): Record<string, unknown> {
  const name = createHash('sha256').update(`${client}:${sid}`).digest('hex').slice(0, 24)
  try {
    return JSON.parse(readFileSync(join(dir, 'state', `${name}.json`), 'utf8'))
  } catch {
    return {}
  }
}

Deno.test('R82 automated prompts owe nothing', () => {
  const h = makeEnv()
  try {
    AUTOMATED_PROMPTS.forEach((prompt, i) => {
      const sid = `auto-${i}`
      assert.equal(h.run('claude', 'UserPromptSubmit', { session_id: sid, cwd: '/repo', prompt }, 100 + i), '', prompt)
      const st = stateOf(h.dir, 'claude', sid)
      assert.equal('debt' in st, false, JSON.stringify(st))
      assert.notEqual(st.check_before_reply, true, JSON.stringify(st))
    })
    // A real turn that saved, then a background task finishes: nothing is refused and Stop holds nothing.
    h.run('claude', 'UserPromptSubmit', { session_id: 'turn', cwd: '/repo', prompt: 'Add OAuth callback validation' }, 200)
    h.run('claude', 'PostToolUse', { session_id: 'turn', cwd: '/repo', tool_name: 'mcp__clyde__recall', tool_input: { query: 'OAuth callback' } }, 201)
    h.run('claude', 'PostToolUse', { session_id: 'turn', cwd: '/repo', tool_name: 'mcp__clyde__remember', tool_input: { title: 't' }, tool_response: {} }, 202)
    assert.equal(h.run('claude', 'Stop', { session_id: 'turn', cwd: '/repo' }, 203), '')
    assert.equal(h.run('claude', 'UserPromptSubmit', { session_id: 'turn', cwd: '/repo', prompt: AUTOMATED_PROMPTS[0] }, 300), '')
    assert.equal(h.run('claude', 'PreToolUse', { session_id: 'turn', cwd: '/repo', tool_name: 'Bash', tool_input: { command: 'ls' } }, 301), '')
    assert.ok(!h.run('claude', 'Stop', { session_id: 'turn', cwd: '/repo' }, 302).includes('decision'))
    // An unclosed notice with 100,000 characters after it: still nothing, still quick.
    const t0 = performance.now()
    const huge = h.run('claude', 'UserPromptSubmit', { session_id: 'huge', cwd: '/repo', prompt: '<task-notification>\n' + 'x '.repeat(50_000) }, 400)
    const took = performance.now() - t0
    assert.equal(huge, '')
    assert.ok(took <= 2_000, `took ${took.toFixed(0)} ms`)
  } finally {
    h.cleanup()
  }
})

/** The words a turn start suggests for a recall, or an empty string. */
const queryOf = (line: string) => /A query to start from: ([^.]*)\./.exec(line)?.[1] ?? ''

Deno.test('R82 markup is stripped and the real prompt still nudges', () => {
  const h = makeEnv()
  try {
    const out = h.run('claude', 'UserPromptSubmit', { session_id: 'wrapped', cwd: '/repo', prompt: WRAPPED_PROMPT }, 100)
    assert.match(out, /recall/)
    const query = queryOf(out)
    assert.ok(query.includes('billing'), out)
    assert.ok(!query.includes('system-reminder'), out)
  } finally {
    h.cleanup()
  }
})

Deno.test('R82 suggested queries carry no ids', () => {
  const h = makeEnv()
  try {
    let bad = 0, asked = 0
    ID_PROMPTS.forEach((prompt, i) => {
      const q = queryOf(h.run('claude', 'UserPromptSubmit', { session_id: `ids-${i}`, cwd: '/repo', prompt }, 100 + i))
      if (q) asked++
      if (q.split(' ').some((t) => ID_TOKEN.test(t))) bad++
    })
    assert.equal(bad, 0)
    assert.ok(asked > 0, 'some prompt was given a query')
  } finally {
    h.cleanup()
  }
})

Deno.test('R82 automated prompts skip the network', async () => {
  const h = makeEnv()
  let hits = 0
  const srv = createServer((_req, res) => {
    hits++
    setTimeout(() => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('') }, 5_000)
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  try {
    const t0 = performance.now()
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(h.script, ['claude', 'UserPromptSubmit'], {
        env: {
          ...process.env, CLYDE_CONFIG_DIR: join(h.dir, 'cfg'), CLYDE_HOOK_STATE_DIR: join(h.dir, 'state'), CLYDE_HOOK_NOW: '500',
          CLYDE_PASEO_AGENT: '', MEMORY_TOKEN: 'tok-test', MEMORY_URL: `http://127.0.0.1:${port}`, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
        },
      })
      let stdout = ''
      child.stdout.on('data', (d) => { stdout += d })
      child.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}`)))
      child.stdin.end(JSON.stringify({ session_id: 'net', cwd: '/repo', prompt: AUTOMATED_PROMPTS[0] }))
    })
    const took = performance.now() - t0
    assert.equal(out, '')
    assert.equal(hits, 0)
    assert.ok(took <= 1_500, `took ${took.toFixed(0)} ms`)
  } finally {
    srv.closeAllConnections?.()
    srv.close()
    h.cleanup()
  }
})
