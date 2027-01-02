import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, before, test } from 'node:test'
import { ensureOwnToken } from '../../../plugins/orca/core/bot-token.ts'
import { parseBotsCli, setupEngineerBot } from '../../../plugins/orca/core/bots.ts'
import { openHome } from '../../../plugins/orca/core/home.ts'
import { createBridge, detectBotSlot } from '../../../plugins/orca/core/mcp-bridge.ts'
import { connect } from './ask-bed.ts'
import { newOwner } from './cleanup-bed.ts'
import { SKIP, sql, startStorageBed, type RealMemory } from './server.ts'
let memory: RealMemory
before(async () => { if (!SKIP) memory = await startStorageBed({}) })
after(async () => { await memory?.close() })
test('the setup command gives a bot its own token and profile, and the bridge then writes as that bot', { skip: SKIP }, async (t) => {
  const o = newOwner('lv'), shared = connect(o, 'lv-mac'), dir = mkdtempSync(join(tmpdir(), 'clyde-setup-')), root = join(dir, 'bots'), config = join(dir, 'config')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(root, 'web'), { recursive: true }), mkdirSync(config)
  writeFileSync(join(root, 'web/bot.json'), JSON.stringify({ id: 'web-id', name: 'Web Engineer' }))
  writeFileSync(join(config, 'url'), memory.url), writeFileSync(join(config, 'token'), shared)
  process.env.CLYDE_CONFIG_DIR = config
  const orca = async (args: string[]) => args[1] === 'list' ? { ok: true, result: { bots: [{ id: 'web-id', name: 'Web Engineer', agent: 'claude' }] } } : { ok: true, result: { agent: 'claude', own: [], inherited: [] } }
  const parsed = parseBotsCli(['setup', 'Web Engineer', '--repo', 'acme/web', '--context', 'work', '--auto-wake', 'yes', '--wake-on', 'handoff', '--groups', 'none', '--authority', 'standard']) as any
  const r = await setupEngineerBot({ orca: orca as any, home: openHome(join(dir, 'home')) }, 'Web Engineer', parsed.opts, root)
  assert.equal(r.registerError, undefined)
  assert.deepEqual(sql(`select name, auto_wake, wake_triggers, authority_mode, projects, setup_confirmed_at is not null as done from memory.agent where owner_id = '${o.id}'`), [{ name: 'web-engineer', auto_wake: true, wake_triggers: ['handoff'], authority_mode: 'standard', projects: ['acme/web'], done: true }])
  const input = new PassThrough(), output = new PassThrough(), slot = detectBotSlot(join(root, 'web'), root), { done } = createBridge({ input, output, slot, configDir: config })
  const lines = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '1' } } }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'remember', arguments: { pattern: 'observations', title: 'Through the bridge', body: 'Saved by the bot.', evidence: 'Live.' } } }]
  input.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  await done
  assert.deepEqual(sql(`select agent, device from memory.entry_provenance where owner_id = '${o.id}'`), [{ agent: 'web-engineer', device: 'lv-mac' }], String(output.read()))
})

test('setup repairs a damaged token file, and two bots whose names come out the same each keep their own token', { skip: SKIP }, async (t) => {
  const o = newOwner('lw'), shared = connect(o, 'lw-mac'), config = mkdtempSync(join(tmpdir(), 'clyde-setup-')), server = { mcp: new URL(`${memory.url}/mcp`), computerToken: shared }
  t.after(() => rmSync(config, { recursive: true, force: true }))
  writeFileSync(join(config, 'url'), memory.url), writeFileSync(join(config, 'token'), shared)
  const ensure = (slot: string, bot: string, wanted?: string) => ensureOwnToken(server, config, slot, bot, wanted), file = (slot: string) => join(config, 'bots', `${slot}.json`)
  const works = async (token: string) => (await fetch(server.mcp, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status
  const one = await ensure('one', 'Same Name'), two = await ensure('two', 'Same-Name')
  assert.deepEqual([one.name, two.name, await works(one.token), await works(two.token)], ['same-name', 'same-name-2', 200, 200])
  for (const [slot, was] of [['one', one], ['two', two]] as const) {
    writeFileSync(file(slot), '{broken', { mode: 0o644 })
    const input = new PassThrough(), output = new PassThrough(), { done } = createBridge({ input, output, slot, configDir: config })
    input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`)
    await done
    assert.ok(JSON.parse(String(output.read())).error, 'the bridge stops, and does not fall back to the shared token')
    const again = await ensure(slot, 'Same Name')
    assert.deepEqual([again.name, again.made, statSync(file(slot)).mode & 0o777, await works(again.token), await works(was.token)], [was.name, true, 0o600, 200, 401])
  }
  rmSync(join(config, 'bots'), { recursive: true })
  assert.equal((await ensure('three', 'Same Name')).name, 'same-name-3', 'the server knows the slots when this computer forgot them')
  assert.equal((await ensure('four', 'Other', 'same-name')).name, 'same-name', 'a name that was asked for is taken over')
})

test('setup takes over a token that was made without a slot, under the same name', { skip: SKIP }, async (t) => {
  const o = newOwner('lx'), shared = connect(o, 'lx-mac'), config = mkdtempSync(join(tmpdir(), 'clyde-setup-')), server = { mcp: new URL(`${memory.url}/mcp`), computerToken: shared }
  t.after(() => rmSync(config, { recursive: true, force: true }))
  const ask = (path: string, token: string, body: object) => fetch(`${memory.url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const works = async (token: string) => (await ask('/mcp', token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status
  const made = (await (await ask('/bots/token', shared, { bot: 'web-engineer' })).json() as { token: string }).token
  const [web, twin] = await Promise.all([ensureOwnToken(server, config, 'web', 'Web Engineer', undefined), ensureOwnToken(server, config, 'twin', 'Web-Engineer', undefined)])
  assert.deepEqual([web.name, twin.name].sort(), ['web-engineer', 'web-engineer-2'], 'two setups at once share nothing')
  assert.deepEqual([await works(made), await works(web.token), await works(twin.token)], [401, 200, 200])
})
