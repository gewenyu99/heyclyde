/**
 * Item 136: `curl -fsSL https://heyclyde.me/uninstall | sh` takes off exactly what install.sh put on. Both scripts run for real
 * here, one after the other, for all four apps, each in a throwaway HOME with a TMPDIR of its own, so nothing on the computer
 * running the tests is read or written. The uninstaller comes from memory/proxy/uninstall.js through stdin, as curl | sh gives it.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { tempDir, waitFor } from '../helpers.ts'
import { CLIENT_SURFACE_FILES } from './surface-hash.ts'
import { UNINSTALL_SH } from '../../../memory/proxy/uninstall.js'

const CLIENT = join(repoRoot(), 'memory', 'supabase', 'functions', 'memory', 'client')
const MCP = 'https://heyclyde.me/mcp'
const TOKEN = 'device-token-for-the-uninstall-test'
// UNINSTALL_TEST_PATH puts another python3 first, such as 3.11 or newer, which reads TOML itself.
const PATH = `${process.env.UNINSTALL_TEST_PATH ? `${process.env.UNINSTALL_TEST_PATH}:` : ''}/usr/bin:/bin:/usr/sbin:/sbin`
const RULES = ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/GEMINI.md']
const PRIOR = '.config/memory/install-prior.json'

const temps: string[] = []
let server: http.Server
let url = ''
before(async () => {
  // Enough of Clyde's server for install.sh to accept the token, and for a hook to have nothing to say.
  server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => res.end(req.url === '/mcp' ? '{"jsonrpc":"2.0","id":1,"result":{}}' : ''))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(() => {
  server.closeAllConnections()
  server.close()
  for (const t of temps) rmSync(t, { recursive: true, force: true })
})

type Home = { h: string; tmp: string }
function home(files: Record<string, unknown> = {}, name = 'home'): Home {
  const root = tempDir('uninstall-')
  temps.push(root)
  const h = join(root, name), tmp = join(root, 'tmp')
  mkdirSync(h)
  mkdirSync(tmp)
  for (const [f, body] of Object.entries(files)) put(h, f, body)
  return { h, tmp }
}
function put(h: string, f: string, body: unknown) {
  mkdirSync(dirname(join(h, f)), { recursive: true })
  writeFileSync(join(h, f), typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
}

type Ran = { status: number | null; stdout: string; stderr: string }
/** PYTHONDONTWRITEBYTECODE, since Apple's python3 otherwise keeps its own cache in ~/Library/Caches, whichever script starts it. */
function run(cmd: string, args: string[], { h, tmp }: Home, env: Record<string, string> = {}, input = ''): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: h, env: { PATH, HOME: h, TMPDIR: tmp, LANG: 'C', PYTHONDONTWRITEBYTECODE: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

/** Stubs that say all four apps are here: the installer looks for gemini and agy on PATH, and ~/.gemini may not be there yet. */
function apps(c: Home): string {
  const bin = join(dirname(c.h), 'bin')
  mkdirSync(bin, { recursive: true })
  for (const n of ['gemini', 'agy']) writeFileSync(join(bin, n), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return `${bin}:${PATH}`
}
async function install(c: Home): Promise<Ran> {
  const r = await run('sh', [join(CLIENT, 'install.sh')], c, { PATH: apps(c), MEMORY_URL: url, CLYDE_MCP_URL: MCP, MEMORY_TOKEN: TOKEN, MEMORY_DEVICE: 'uninstall-test' })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  return r
}
/** What memory-hook runs after it verified a release. It reads the server from the url file, and only over https. */
async function update(c: Home): Promise<Ran> {
  put(c.h, '.config/memory/url', 'https://clyde.invalid\n')
  const r = await run('sh', [join(CLIENT, 'install.sh'), '--update'], c, { CLYDE_MCP_URL: MCP })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  return r
}
async function uninstall(c: Home, env: Record<string, string> = {}, shell = 'sh'): Promise<Ran> {
  const r = await run(shell, [], c, env, UNINSTALL_SH)
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(r.stderr, '')
  return r
}

/** Everything under a folder: folders, links and files, with their modes and bytes. */
function tree(root: string, modes = true): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n), st = lstatSync(p), mode = modes ? (st.mode & 0o777).toString(8) : ''
      const name = p.slice(root.length + 1)
      if (st.isSymbolicLink()) out[name] = `link ${readlinkSync(p)}`
      else if (st.isDirectory()) { out[name] = `dir ${mode}`; walk(p) } else out[name] = `file ${mode} ${readFileSync(p, 'utf8')}`
    }
  }
  walk(root)
  return out
}
const text = (h: string, f: string) => readFileSync(join(h, f), 'utf8')
const json = (h: string, f: string) => JSON.parse(text(h, f))
const nothingOfClyde = (h: string) => {
  for (const [f, body] of Object.entries(tree(h))) assert.doesNotMatch(body, /clyde|memory-hook|device-token/i, f)
}

const userHook = (n: string) => ({ hooks: [{ type: 'command', command: `echo ${n}` }] })
/** A person with settings, servers, hooks and notes of their own in every app. */
const MINE = {
  '.claude.json': { numStartups: 7, mcpServers: { notion: { type: 'http', url: 'https://mcp.notion.com/mcp' } }, projects: { '/x': { allowedTools: [] } } },
  '.claude/settings.json': { model: 'opus', autoMemoryEnabled: true, permissions: { allow: ['Bash(ls:*)'] }, hooks: { SessionStart: [userHook('mine')], PreToolUse: [{ matcher: 'Bash', ...userHook('guard') }] } },
  '.claude/CLAUDE.md': '# Mine\n\nKeep tabs. 保留\n',
  '.codex/config.toml': 'model = "gpt-5" # the good one\n\n[features]\nmemories = true # I like these\nweb_search = true\n\n[memories]\nuse_memories = true\n\n[mcp_servers.github]\nurl = "https://api.githubcopilot.com/mcp/"\n',
  '.codex/hooks.json': { hooks: { Stop: [userHook('done')] } },
  '.codex/AGENTS.md': '# Agents\n\nBe brief.\n',
  '.gemini/GEMINI.md': '# Gemini\n\nBe kind.\n',
  '.gemini/settings.json': { theme: 'dark', mcpServers: { mine: { httpUrl: 'https://example.com/mcp' } } },
  '.gemini/extensions/other/gemini-extension.json': { name: 'other', version: '1.0.0' },
  '.gemini/config/mcp_config.json': { mcpServers: { 'chrome-devtools': { command: 'npx' } } },
  '.gemini/config/hooks.json': { 'memory-lifecycle': { Stop: [{ type: 'command', command: 'python3 ./hooks/memory_hook.py', timeout: 10 }] } },
}

const SHELLS = ['sh', 'dash', 'bash', 'zsh'].filter((s) => spawnSync(s, ['-c', ':']).status === 0)

test('install.sh and the uninstaller parse in every shell here, and a download cut short does nothing', async () => {
  for (const shell of SHELLS) {
    assert.equal(spawnSync(shell, ['-n', join(CLIENT, 'install.sh')]).status, 0, shell)
    assert.equal(spawnSync(shell, ['-n'], { input: UNINSTALL_SH }).status, 0, shell)
  }
  assert.match(UNINSTALL_SH, /^#!\/bin\/sh\n/)
  assert.doesNotMatch(UNINSTALL_SH, /^[^#\n]*(?:rm -[a-z]*r|rmtree)/m, 'nothing is deleted recursively')
  const c = home(MINE)
  await install(c)
  const was = tree(c.h)
  for (const part of [0.3, 0.7, 0.99]) await run('sh', [], c, {}, UNINSTALL_SH.slice(0, Math.floor(UNINSTALL_SH.length * part)))
  assert.deepEqual(tree(c.h), was)
})

for (const shell of SHELLS) {
  test(`a: an empty home is empty again after install and uninstall (${shell})`, async () => {
    const c = home()
    await install(c)
    for (const f of ['.claude.json', '.claude/settings.json', '.codex/config.toml', '.codex/hooks.json', '.gemini/extensions/clyde/hooks/hooks.json', '.gemini/config/mcp_config.json', '.gemini/config/hooks.json', ...RULES]) {
      assert.ok(existsSync(join(c.h, f)), `${f} was installed`)
    }
    assert.equal(statSync(join(c.h, PRIOR)).mode & 0o777, 0o600)
    const r = await uninstall(c, {}, shell)
    assert.deepEqual(tree(c.h), {})
    assert.match(r.stdout, /^Clyde is off this computer\.$/m)
    for (const kept of [/plugin/, /connector on claude\.ai/, /sign-ins/, /account and its notes/]) assert.match(r.stdout, kept)
  })
}

test("b: a person's own settings, servers, hooks and notes come back byte for byte in all four apps", async () => {
  const c = home(MINE)
  chmodSync(join(c.h, '.claude/settings.json'), 0o640)
  chmodSync(join(c.h, '.claude/CLAUDE.md'), 0o644)
  const was = tree(c.h, false)
  await install(c)
  assert.equal(json(c.h, '.claude/settings.json').autoMemoryEnabled, false)
  assert.match(text(c.h, '.codex/config.toml'), /memories = false # I like these/)
  assert.match(text(c.h, '.gemini/config/hooks.json'), /clyde-hook/)
  const r = await uninstall(c)
  assert.deepEqual(tree(c.h, false), was)
  assert.equal(statSync(join(c.h, '.claude/settings.json')).mode & 0o777, 0o640)
  assert.equal(statSync(join(c.h, '.claude/CLAUDE.md')).mode & 0o777, 0o644)
  nothingOfClyde(c.h)
  assert.match(r.stdout, /autoMemoryEnabled is true, as it was before Clyde/)
  assert.match(r.stdout, /features\.memories is true, as it was before Clyde/)
})

test('b: what the person added after the install stays, around the rule too', async () => {
  const c = home({ '.claude/CLAUDE.md': '# Before\n' })
  await install(c)
  writeFileSync(join(c.h, '.claude/CLAUDE.md'), `${text(c.h, '.claude/CLAUDE.md')}\n# After\n`)
  const settings = json(c.h, '.claude/settings.json')
  // Their hook sits inside one of Clyde's own groups.
  settings.hooks.Stop[0].hooks.push({ type: 'command', command: 'echo added' })
  settings.model = 'sonnet'
  put(c.h, '.claude/settings.json', settings)
  const toml = text(c.h, '.codex/config.toml')
  writeFileSync(join(c.h, '.codex/config.toml'), `${toml}\n[mcp_servers.clyde.tools.recall]\napproval_mode = "approve"\n\n[projects."/x"]\ntrust_level = "trusted"\n`)
  await uninstall(c)
  assert.equal(text(c.h, '.claude/CLAUDE.md'), '# Before\n\n# After\n')
  assert.deepEqual(json(c.h, '.claude/settings.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo added' }] }] }, model: 'sonnet' })
  assert.equal(text(c.h, '.codex/config.toml'), '[projects."/x"]\ntrust_level = "trusted"\n')
})

test("b: a server named clyde or memory that isn't Clyde's stays, and so does an unmarked or half-marked rule, which is named", async () => {
  const c = home(MINE)
  await install(c)
  const other = { type: 'http', url: 'https://notheyclyde.me.example.com/mcp' }
  put(c.h, '.claude.json', { mcpServers: { clyde: other, memory: { command: 'npx', args: ['server-memory'] }, work: { type: 'http', url: MCP } } })
  put(c.h, '.codex/AGENTS.md', '# Mine\n\n## Clyde\n\nClyde is your only memory.\n')
  put(c.h, '.gemini/GEMINI.md', '<!-- clyde:begin -->\nmy own words\n')
  const r = await uninstall(c)
  assert.deepEqual(Object.keys(json(c.h, '.claude.json').mcpServers), ['clyde', 'memory', 'work'])
  assert.match(r.stdout, /server named work that points at Clyde/)
  assert.equal(text(c.h, '.codex/AGENTS.md'), '# Mine\n\n## Clyde\n\nClyde is your only memory.\n')
  assert.match(r.stdout, /AGENTS\.md still has instructions about Clyde/)
  assert.equal(text(c.h, '.gemini/GEMINI.md'), '<!-- clyde:begin -->\nmy own words\n')
  assert.match(r.stdout, /GEMINI\.md has only one of the two Clyde markers/)
})

const OFF = {
  '.claude/settings.json': { autoMemoryEnabled: false },
  '.codex/config.toml': '[features]\nmemories = false\n\n[memories]\nuse_memories = false\ngenerate_memories = false\n',
}
test('c: app memory that was off before Clyde stays off, after a rerun of the installer and a second uninstall', async () => {
  const c = home(OFF)
  const was = tree(c.h, false)
  await install(c)
  const saved = text(c.h, PRIOR)
  assert.deepEqual(json(c.h, PRIOR).claude, { autoMemoryEnabled: { had_key: true, value: false } })
  await install(c)
  assert.equal(text(c.h, PRIOR), saved)
  await uninstall(c)
  assert.deepEqual(tree(c.h, false), was)
  await uninstall(c)
  assert.deepEqual(tree(c.h, false), was, 'the second run has no record any more, and still leaves the setting')
})

test('c: a rerun and an update never write over what was saved, and app memory that was unset is unset again', async () => {
  const c = home({ '.claude/settings.json': { model: 'opus' }, '.codex/config.toml': '[features]\nweb_search = true\n' })
  const was = tree(c.h, false)
  await install(c)
  const saved = text(c.h, PRIOR)
  assert.deepEqual(json(c.h, PRIOR).codex, {
    'features.memories': { had_key: false, had_table: true },
    'memories.use_memories': { had_key: false, had_table: false },
    'memories.generate_memories': { had_key: false, had_table: false },
  })
  await install(c)
  // The person turned it on again, and a rerun turned it off.
  put(c.h, '.claude/settings.json', { ...json(c.h, '.claude/settings.json'), autoMemoryEnabled: true })
  await install(c)
  writeFileSync(join(c.h, '.config/memory/url'), 'https://clyde.invalid\n')
  put(c.h, '.claude/settings.json', { ...json(c.h, '.claude/settings.json'), autoMemoryEnabled: true })
  const up = await run('sh', [join(CLIENT, 'install.sh'), '--update'], c)
  assert.equal(up.status, 0, up.stderr)
  assert.equal(json(c.h, '.claude/settings.json').autoMemoryEnabled, false)
  assert.equal(text(c.h, PRIOR), saved)
  await uninstall(c)
  assert.deepEqual(tree(c.h, false), was)
})

test("d: an install from before install-prior.json gets the apps' defaults back, and says so", async () => {
  const c = home(MINE)
  await install(c)
  rmSync(join(c.h, PRIOR))
  // The new installer over the old install can't tell whose false it is, so it doesn't call it the person's.
  await install(c)
  assert.ok(!existsSync(join(c.h, PRIOR)))
  const r = await uninstall(c)
  assert.deepEqual(json(c.h, '.claude/settings.json'), { model: 'opus', permissions: MINE['.claude/settings.json'].permissions, hooks: MINE['.claude/settings.json'].hooks })
  assert.equal(text(c.h, '.codex/config.toml'), 'model = "gpt-5" # the good one\n\n[features]\nweb_search = true\n\n[mcp_servers.github]\nurl = "https://api.githubcopilot.com/mcp/"\n')
  assert.match(r.stdout, /Claude Code's own memory is back to its default.*no record/)
  assert.match(r.stdout, /Codex's own memory is back to its default.*features\.memories, memories\.use_memories, memories\.generate_memories/)
  nothingOfClyde(c.h)
})

test('e: a signing key and any other file in ~/.config/memory is untouched', async () => {
  const c = home()
  await install(c)
  const dir = join(c.h, '.config/memory')
  const keep = { 'signing-key.pem': 'not a real key\n', 'clyde-hook.sh.before': 'mine\n', 'backups/token': 'mine\n', 'update.backup/install.sh': 'mine\n', 'hook-state/notes.txt': 'mine\n' }
  for (const [f, body] of Object.entries(keep)) put(dir, f, body)
  chmodSync(join(dir, 'signing-key.pem'), 0o600)
  const st = statSync(join(dir, 'signing-key.pem'))
  // And everything else that Clyde writes there, half-written files and a killed update's included.
  for (const f of ['computer', 'device', 'hooks', 'claude-mode', 'codex-retrust', 'update-failed', 'update.log', 'clyde-gate.sh', '.memory-hook.a1B2c3', '.install-prior.json.ab_12345',
    'update.Ab12Cd/manifest', 'update.Ab12Cd/install.sh', `hook-state/${'a'.repeat(24)}.json`, `hook-state/${'a'.repeat(24)}.registered`, 'hook-state/registered-claude.json', 'hook-state/signed-out.json']) put(dir, f, 'clyde')
  const uid = process.getuid!()
  for (const spare of [`clyde-hook-${uid}`, `clyde-hook-${uid}-ab_12345`]) put(c.tmp, `${spare}/${'b'.repeat(24)}.json`, '{}')
  put(c.tmp, 'clyde-hook-mine/x', 'mine')
  for (let i = 0; i < 2; i++) {
    const r = await uninstall(c)
    assert.match(r.stdout, /signing-key\.pem/)
    const now = tree(dir)
    assert.deepEqual(Object.keys(now).filter((f) => !now[f].startsWith('dir')).sort(), Object.keys(keep).sort())
    for (const [f, body] of Object.entries(keep)) assert.equal(text(dir, f), body)
    const key = statSync(join(dir, 'signing-key.pem'))
    assert.deepEqual([key.ino, key.mtimeMs, key.mode], [st.ino, st.mtimeMs, st.mode])
    assert.deepEqual(readdirSync(c.tmp), ['clyde-hook-mine'])
  }
})

test("f: a file that won't parse is left as it was and named, the rest is done, and a next run finishes with the right setting", async () => {
  const c = home(MINE)
  await install(c)
  const good: Record<string, string> = {}, broken: Record<string, string> = {}
  for (const f of ['.claude/settings.json', '.claude.json', '.codex/hooks.json', '.gemini/config/mcp_config.json', '.gemini/config/hooks.json']) {
    good[f] = text(c.h, f)
    broken[f] = good[f].replace(/\}\s*$/, '')
  }
  good['.codex/config.toml'] = text(c.h, '.codex/config.toml')
  broken['.codex/config.toml'] = good['.codex/config.toml'].replace('model = "gpt-5"', 'model = "gpt-5')
  for (const [f, body] of Object.entries(broken)) writeFileSync(join(c.h, f), body)
  const r = await uninstall(c)
  for (const [f, body] of Object.entries(broken)) {
    assert.equal(text(c.h, f), body, f)
    assert.ok(r.stdout.includes(`~/${f} is not valid ${f.endsWith('toml') ? 'TOML' : 'JSON'}.`), `${f} is named: ${r.stdout}`)
  }
  assert.match(r.stdout, /except for the files named below/)
  assert.equal(text(c.h, '.claude/CLAUDE.md'), MINE['.claude/CLAUDE.md'])
  assert.deepEqual(readdirSync(join(c.h, '.config/memory')), ['install-prior.json'])
  for (const [f, body] of Object.entries(good)) writeFileSync(join(c.h, f), body)
  await uninstall(c)
  assert.deepEqual(json(c.h, '.claude/settings.json'), MINE['.claude/settings.json'])
  assert.equal(text(c.h, '.codex/config.toml'), MINE['.codex/config.toml'])
  assert.ok(!existsSync(join(c.h, '.config/memory')))
  nothingOfClyde(c.h)
})

test('f: other broken TOML, and Clyde in a form only a person should change, are left alone', async () => {
  for (const [bad, why] of [['[features\nmemories = false\n', /not valid TOML/], ['x = [1, 2\n', /not valid TOML/], ['just words\n', /not valid TOML/],
    [`mcp_servers = { clyde = { url = "${MCP}" } }\n`, /Remove clyde from mcp_servers by hand/]] as const) {
    const c = home({ '.codex/config.toml': bad, '.codex/hooks.json': { hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/.config/memory/clyde-hook.sh codex Stop' }] }] } } })
    const r = await uninstall(c)
    assert.equal(text(c.h, '.codex/config.toml'), bad)
    assert.match(r.stdout, why)
    assert.ok(!existsSync(join(c.h, '.codex/hooks.json')))
  }
})

test('g: links stay links, and the files they name keep everything else', async () => {
  const c = home()
  const links: string[] = []
  for (const [f, body] of Object.entries(MINE)) {
    if (f.includes('extensions')) continue
    put(c.h, `dotfiles/${f.replaceAll('/', '_')}`, body)
    mkdirSync(dirname(join(c.h, f)), { recursive: true })
    symlinkSync(join(c.h, 'dotfiles', f.replaceAll('/', '_')), join(c.h, f))
    links.push(f)
  }
  const was = tree(c.h, false)
  await install(c)
  await uninstall(c)
  assert.deepEqual(tree(c.h, false), was)
  for (const f of links) assert.ok(lstatSync(join(c.h, f)).isSymbolicLink(), f)
})

test('g: two rule files that are one file, and a linked file that held nothing else, come out whole', async () => {
  const c = home({ '.claude/CLAUDE.md': '# Shared\n', 'dotfiles/settings.json': '{}\n' })
  mkdirSync(join(c.h, '.codex'))
  symlinkSync('../.claude/CLAUDE.md', join(c.h, '.codex/AGENTS.md'))
  symlinkSync('../dotfiles/settings.json', join(c.h, '.claude/settings.json'))
  const was = tree(c.h, false)
  await install(c)
  await uninstall(c)
  assert.deepEqual(tree(c.h, false), was)
})

/** The lock memory-hook --update takes, held by another process until it is killed or its time is up. */
const HOLD = `
import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_RDONLY)
fcntl.flock(fd, fcntl.LOCK_EX)
print("held", flush=True)
time.sleep(float(sys.argv[2]))
`
test('h: an update that never lets go stops the uninstall before it changes anything', async () => {
  const c = home(MINE)
  await install(c)
  const dir = join(c.h, '.config/memory'), was = tree(c.h)
  const holder = spawn('python3', ['-c', HOLD, dir, '60'], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    await new Promise((r) => holder.stdout.once('data', r))
    const r = await run('sh', [], c, { CLYDE_UNINSTALL_WAIT: '1' }, UNINSTALL_SH)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /still updating itself.*Nothing was changed/)
    assert.deepEqual(tree(c.h), was)
  } finally {
    const gone = new Promise((r) => holder.once('close', r))
    holder.kill('SIGKILL')
    await gone
  }
  // An older updater has only the folder. A live one is waited for, and one from a dead update is cleared after 10 minutes.
  mkdirSync(join(dir, 'update.lock'))
  assert.equal((await run('sh', [], c, { CLYDE_UNINSTALL_WAIT: '1' }, UNINSTALL_SH)).status, 1)
  assert.ok(existsSync(join(dir, 'update.lock')))
  const old = new Date(Date.now() - 11 * 60_000)
  utimesSync(join(dir, 'update.lock'), old, old)
  await uninstall(c)
  assert.ok(!existsSync(dir))
})

test('h: a real memory-hook --update that is putting hooks in is waited for, and its hooks go too', async () => {
  const c = home()
  await install(c)
  const root = dirname(c.h), dir = join(c.h, '.config/memory'), served = join(root, 'served'), bin = join(root, 'slow')
  mkdirSync(served)
  mkdirSync(bin)
  // A release signed by a key made here, served by a curl that only copies files, slowly.
  const ssl = (...args: string[]) => { const r = spawnSync('openssl', args, { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr) }
  const key = join(root, 'test-key.pem'), pub = join(root, 'test-pub.pem')
  ssl('genrsa', '-out', key, '2048')
  ssl('rsa', '-in', key, '-pubout', '-out', pub)
  const NEW = '20991231.1'
  let manifest = `version=${NEW}\n`
  for (const f of CLIENT_SURFACE_FILES) {
    let body = readFileSync(f === 'signing-pub.pem' ? pub : join(CLIENT, f), 'utf8')
    if (f === 'memory-hook') body = body.replace('VERSION=@MEMORY_VERSION@', `VERSION=${NEW}`)
    if (f === 'claude-settings.json') body = body.replaceAll('claude Stop', 'claude Stop updated')
    writeFileSync(join(served, f), body)
    manifest += `${f} ${createHash('sha256').update(body).digest('hex')}\n`
  }
  writeFileSync(join(served, 'manifest'), manifest)
  ssl('dgst', '-sha256', '-sign', key, '-out', join(root, 'sig'), join(served, 'manifest'))
  writeFileSync(join(served, 'manifest.sig'), readFileSync(join(root, 'sig')).toString('base64'))
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\nfor a; do case $a in https://*) f=\${a##*/} ;; esac; o=$a; done\nsleep 0.1\ncp "${served}/$f" "$o"\n`, { mode: 0o755 })
  copyFileSync(pub, join(dir, 'signing-pub.pem'))
  writeFileSync(join(dir, 'url'), 'https://clyde.invalid\n')
  const hook = join(dir, 'memory-hook')
  writeFileSync(hook, readFileSync(hook, 'utf8').replace(/^VERSION=.*$/m, 'VERSION=20260101.1'))

  const update = run(hook, ['--update'], c, { PATH: `${bin}:${PATH}` })
  await waitFor(() => existsSync(join(dir, 'update.lock')), 5000, 'the update to start')
  let merged = false
  const watch = setInterval(() => {
    try { merged ||= text(c.h, '.claude/settings.json').includes('claude Stop updated') } catch { /* gone by now */ }
  }, 2)
  const r = await uninstall(c)
  clearInterval(watch)
  assert.equal((await update).status, 0)
  assert.match(r.stdout, /Waiting for that to finish/)
  assert.ok(merged, 'the update did put its hooks in while the uninstaller waited')
  assert.deepEqual(tree(c.h), {})
})

test('i: twice in a row, offline, with no token or a refused one, and on a computer that never had Clyde', async () => {
  for (const token of [null, 'refused-token-0000']) {
    const c = home(MINE)
    const was = tree(c.h, false)
    await install(c)
    if (token === null) rmSync(join(c.h, '.config/memory/token'))
    else writeFileSync(join(c.h, '.config/memory/token'), token)
    // Any network command fails and leaves a trace.
    const bin = join(dirname(c.h), 'offline')
    mkdirSync(bin)
    for (const n of ['curl', 'wget', 'nc']) writeFileSync(join(bin, n), `#!/bin/sh\ntouch "${bin}/called"\nexit 7\n`, { mode: 0o755 })
    await uninstall(c, { PATH: `${bin}:${PATH}` })
    assert.deepEqual(tree(c.h, false), was)
    const again = await uninstall(c, { PATH: `${bin}:${PATH}` })
    assert.match(again.stdout, /^Nothing of Clyde's installer was found/)
    assert.deepEqual(tree(c.h, false), was)
    assert.ok(!existsSync(join(bin, 'called')))
  }
  const never = home({ ...MINE, ...OFF })
  const was = tree(never.h)
  await uninstall(never)
  assert.deepEqual(tree(never.h), was)
})

test("i: a planted json.py in the folder it runs from is not loaded, and with no python3 nothing changes", async () => {
  const c = home()
  await install(c)
  put(c.h, 'json.py', 'open("planted", "w").write("ran")\n')
  const was = tree(c.h)
  const bin = join(dirname(c.h), 'bare')
  mkdirSync(bin)
  const r = await run('/bin/sh', [], c, { PATH: bin }, UNINSTALL_SH)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /needs python3.*Nothing was changed/)
  assert.deepEqual(tree(c.h), was)
  await uninstall(c)
  assert.deepEqual(Object.keys(tree(c.h)), ['json.py'])
})

test('j: clyde-hook.sh no longer stops an app from writing its own memory files', async () => {
  const c = home()
  await install(c)
  /** What the app would run before a tool call, from its own hook config, and whether any of it refuses the call. */
  const refused = async (config: string, file: string) => {
    const hooks = existsSync(join(c.h, config)) ? json(c.h, config).hooks ?? {} : {}
    let no = false
    for (const g of hooks.PreToolUse ?? []) {
      for (const x of g.hooks) {
        const r = await run('sh', ['-c', x.command], c, {}, JSON.stringify({ session_id: 's', cwd: c.h, tool_name: 'Write', tool_input: { file_path: join(c.h, file), content: 'x' } }))
        no ||= r.stdout.includes('memory files of this app are off')
      }
    }
    return no
  }
  const claude = ['.claude/settings.json', '.claude/projects/p/memory/MEMORY.md'] as const, codex = ['.codex/hooks.json', '.codex/memories/note.md'] as const
  assert.deepEqual([await refused(...claude), await refused(...codex)], [true, true])
  await uninstall(c)
  assert.deepEqual([await refused(...claude), await refused(...codex)], [false, false])
  assert.ok(!existsSync(join(c.h, '.config')))
})

test("an extension Gemini CLI itself installed keeps its files and loses only Clyde's hooks", async () => {
  const c = home({ '.gemini/extensions/clyde/.gemini-extension-install.json': { type: 'git' }, '.gemini/extensions/clyde/GEMINI.md': 'theirs\n' })
  await install(c)
  const r = await uninstall(c)
  assert.ok(existsSync(join(c.h, '.gemini/extensions/clyde/gemini-extension.json')))
  assert.doesNotMatch(Object.entries(tree(join(c.h, '.gemini/extensions/clyde/hooks'))).join(), /clyde-hook/)
  assert.match(r.stdout, /gemini extensions uninstall clyde/)
})

/** Something of the person's own whose name only sounds like a script of Clyde's. */
const LOOKALIKES = ['python3 ~/.claude/hooks/memory-hook.py', '~/bin/obsidian-memory-hook', 'curl -s https://example.com/messages/codex', 'python3 ~/bin/my-memory-hook.py', '~/tools/memory-hook-lint', '/opt/tools/team-memory-hook', '~/tools/clyde-hook.sh Stop', '~/.config/memory/clyde-hook.sh.mine', 'echo clyde-guard gemini-hook kb-hook']
const lookalike = { hooks: LOOKALIKES.map((command) => ({ type: 'command', command })) }
test("breaker P2-2: hooks and an extension of the person's own that sound like Clyde's are untouched, with Clyde and without", async () => {
  const OWN = {
    '.claude/settings.json': { autoMemoryEnabled: false, hooks: { Stop: [lookalike] } },
    '.codex/hooks.json': { hooks: { Stop: [lookalike] } },
    '.codex/config.toml': '[features]\nmemories = false\n',
    '.gemini/settings.json': { hooks: { AfterAgent: [lookalike] } },
    '.gemini/config/hooks.json': { mine: { Stop: lookalike.hooks } },
    '.gemini/extensions/memory/gemini-extension.json': { name: 'memory', version: '3.0.0', mcpServers: { memory: { command: 'my-memory' } } },
    '.gemini/extensions/memory/hooks/hooks.json': { hooks: { AfterAgent: [lookalike] } },
  }
  const never = home(OWN)
  const was = tree(never.h)
  const r = await uninstall(never)
  assert.deepEqual(tree(never.h), was)
  assert.match(r.stdout, /^Nothing of Clyde's installer was found/)

  // The same things, added after the installer ran.
  const c = home()
  await install(c)
  const claude = json(c.h, '.claude/settings.json'), codex = json(c.h, '.codex/hooks.json'), agy = json(c.h, '.gemini/config/hooks.json')
  claude.hooks.Stop.push(lookalike)
  codex.hooks.Stop.push(lookalike)
  put(c.h, '.claude/settings.json', claude)
  put(c.h, '.codex/hooks.json', codex)
  put(c.h, '.gemini/config/hooks.json', { ...agy, mine: { Stop: lookalike.hooks } })
  for (const f of ['.gemini/settings.json', '.gemini/extensions/memory/gemini-extension.json', '.gemini/extensions/memory/hooks/hooks.json'] as const) put(c.h, f, OWN[f])
  await uninstall(c)
  assert.deepEqual(json(c.h, '.claude/settings.json'), { hooks: { Stop: [lookalike] } })
  assert.deepEqual(json(c.h, '.codex/hooks.json'), { hooks: { Stop: [lookalike] } })
  assert.deepEqual(json(c.h, '.gemini/config/hooks.json'), { mine: { Stop: lookalike.hooks } })
  for (const f of ['.gemini/settings.json', '.gemini/extensions/memory/gemini-extension.json', '.gemini/extensions/memory/hooks/hooks.json'] as const) assert.deepEqual(json(c.h, f), OWN[f])
})

test("item 138: the person's own hooks, extension, settings and rule text from before Clyde come through install, update, rerun and uninstall", async () => {
  const OWN = {
    '.claude/settings.json': { autoMemoryEnabled: false, hooks: { Stop: [lookalike] } },
    '.claude/CLAUDE.md': '# Mine\n\nClyde writes between <!-- clyde:begin --> and\nmy own line\n<!-- clyde:end --> here.\n\n## Clyde\n\nClyde is my cat.\n\n### Vet\n\nUse Clyde MCP tools to book.\n',
    '.codex/hooks.json': { hooks: { Stop: [lookalike] } },
    '.codex/config.toml': '[features]\nmemories = false\n\n[memories]\nuse_memories = false\ngenerate_memories = false\n',
    '.gemini/settings.json': { hooks: { AfterAgent: [lookalike] } },
    '.gemini/config/hooks.json': { mine: { Stop: lookalike.hooks } },
    '.gemini/extensions/memory/gemini-extension.json': { name: 'memory', version: '3.0.0', mcpServers: { memory: { command: 'my-memory' } } },
    '.gemini/extensions/memory/hooks/hooks.json': { hooks: { AfterAgent: [lookalike] } },
    '.gemini/extensions/memory/notes.md': 'my notes\n',
  }
  const c = home(OWN)
  const was = tree(c.h, false)
  const there = () => {
    assert.deepEqual(json(c.h, '.claude/settings.json').hooks.Stop[0], lookalike)
    assert.deepEqual(json(c.h, '.codex/hooks.json').hooks.Stop[0], lookalike)
    assert.deepEqual(json(c.h, '.gemini/config/hooks.json').mine, { Stop: lookalike.hooks })
    for (const f of Object.keys(OWN).filter((f) => /^\.gemini\/(settings|extensions)/.test(f))) assert.equal(`file  ${text(c.h, f)}`, was[f], f)
    assert.ok(text(c.h, '.claude/CLAUDE.md').startsWith(OWN['.claude/CLAUDE.md']))
    // A name that only sounds like Clyde's doesn't make the person's own false look like Clyde's.
    assert.deepEqual(json(c.h, PRIOR).claude, { autoMemoryEnabled: { had_key: true, value: false } })
    assert.deepEqual(json(c.h, PRIOR).codex, Object.fromEntries(['features.memories', 'memories.use_memories', 'memories.generate_memories'].map((k) => [k, { had_key: true, value: false }])))
  }
  await install(c)
  there()
  await update(c)
  there()
  await install(c)
  there()
  await uninstall(c)
  assert.deepEqual(tree(c.h, false), was)
})

/** Every form Clyde's own hooks have had, in this home folder. */
const allForms = (h: string) => ['~/.config/memory/clyde-hook.sh claude Stop', 'MEMORY_AGENT=codex ~/.config/memory/memory-hook Stop', '~/.config/memory/clyde-gate.sh pre', '~/.config/memory/clyde-guard.sh', '~/.config/memory/gemini-hook AfterAgent',
  '~/.config/kb/kb-hook Stop', 'sh "$HOME/.config/memory/clyde-hook.sh" claude Stop', '"$HOME"/.config/memory/memory-hook Stop', '"${HOME}"/.config/memory/memory-hook Stop', `${h}/.config/memory/clyde-hook.sh claude Stop`, `"${h}"/.config/memory/clyde-hook.sh claude Stop`,
  'curl -fsS https://memory.heyclyde.me/messages/codex', 'curl -fsS https://heyclyde.me/messages/codex', 'curl -fsS -H "Authorization: Bearer x" https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory/messages/codex']
for (const name of ['home', "Zoé O'Neil 保"]) {
  for (const [how, act] of [['install', install], ['update', update], ['uninstall', uninstall]] as const) {
    test(`item 138: ${how} takes every old form of Clyde's hooks out of all four apps, one at a time, in a home named ${name}`, async () => {
      const root = home({}, name)
      for (const command of allForms(root.h)) {
        const c = home({}, name), form = command.replaceAll(root.h, c.h), old = { type: 'command', command: form }
        put(c.h, '.claude/settings.json', { hooks: { Stop: [{ hooks: [old] }, userHook('mine')] } })
        put(c.h, '.codex/hooks.json', { hooks: { Stop: [{ hooks: [old] }, userHook('mine')] } })
        put(c.h, '.gemini/config/hooks.json', { old: { Stop: [old] }, mine: { Stop: userHook('mine').hooks } })
        put(c.h, '.gemini/extensions/memory/gemini-extension.json', { name: 'memory', mcpServers: { memory: { command: 'my-memory' } } })
        put(c.h, '.gemini/extensions/memory/hooks/hooks.json', { hooks: { AfterAgent: [{ hooks: [old] }, userHook('mine')] } })
        await act(c)
        const claude = json(c.h, '.claude/settings.json'), codex = json(c.h, '.codex/hooks.json'), agy = json(c.h, '.gemini/config/hooks.json')
        for (const doc of [claude, codex]) {
          assert.deepEqual(doc.hooks.Stop[0], userHook('mine'), form)
          assert.equal(doc.hooks.Stop.length, how === 'uninstall' ? 1 : 2, form)
          if (how !== 'uninstall') assert.match(doc.hooks.Stop[1].hooks[0].command, /^~\/\.config\/memory\/clyde-hook\.sh (claude|codex) Stop$/)
        }
        assert.equal(agy.old, undefined, form)
        assert.deepEqual(agy.mine, { Stop: userHook('mine').hooks })
        assert.equal(Object.keys(agy).length > 1, how !== 'uninstall', form)
        assert.deepEqual(json(c.h, '.gemini/extensions/memory/hooks/hooks.json'), { hooks: { AfterAgent: [userHook('mine')] } }, form)
        assert.equal(existsSync(join(c.h, '.gemini/extensions/clyde/hooks/hooks.json')), how !== 'uninstall', form)
        rmSync(dirname(c.h), { recursive: true, force: true })
      }
    })
  }
}

test("item 138: a false beside an old quoted hook of Clyde's is not taken for the person's, in Codex too", async () => {
  // Its config has no Clyde server, so only the hook says Clyde was here.
  const old = { hooks: { Stop: [{ hooks: [{ type: 'command', command: '"$HOME"/.config/memory/memory-hook Stop' }] }] } }
  const c = home({ '.claude/settings.json': { autoMemoryEnabled: false, ...old }, '.codex/hooks.json': old, '.codex/config.toml': '[features]\nmemories = false\n' })
  await install(c)
  assert.equal(json(c.h, PRIOR).claude, undefined)
  assert.equal(json(c.h, PRIOR).codex?.['features.memories'], undefined)
  // The uninstaller reads the same quoted form in hooks.json when nothing was saved.
  const d = home({ '.codex/hooks.json': old, '.codex/config.toml': '[features]\nmemories = false\n' })
  const r = await uninstall(d)
  assert.deepEqual(tree(d.h), { '.codex': tree(d.h)['.codex'] })
  assert.match(r.stdout, /Codex's own memory is back to its default/)
})

test('item 138: the installer and the uninstaller tell a hook of ours by the same rule, to the letter', () => {
  const rule = (script: string) => /^OURS = [\s\S]*?messages\/codex"\)$/m.exec(script)?.[0]
  assert.ok(rule(UNINSTALL_SH))
  assert.equal(rule(readFileSync(join(CLIENT, 'install.sh'), 'utf8')), rule(UNINSTALL_SH))
})

test("breaker P2-2: every form Clyde's own hooks have had goes, and one in someone else's extension goes alone", async () => {
  const c = home()
  const forms = ['~/.config/memory/clyde-hook.sh claude Stop', 'MEMORY_AGENT=codex ~/.config/memory/memory-hook Stop', '~/.config/memory/clyde-gate.sh pre', '~/.config/memory/clyde-guard.sh', '~/.config/memory/gemini-hook AfterAgent',
    '~/.config/kb/kb-hook Stop', 'sh "$HOME/.config/memory/clyde-hook.sh" claude Stop', '"$HOME"/.config/memory/memory-hook Stop', `${c.h}/.config/memory/clyde-hook.sh claude Stop`, 'curl -fsS https://memory.heyclyde.me/messages/codex']
  put(c.h, '.claude/settings.json', { hooks: { Stop: [...forms.map((command) => ({ hooks: [{ type: 'command', command }] })), userHook('mine')] } })
  const manifest = { name: 'memory', version: '3.0.0', mcpServers: { memory: { command: 'my-memory' } } }
  put(c.h, '.gemini/extensions/memory/gemini-extension.json', manifest)
  put(c.h, '.gemini/extensions/memory/hooks/hooks.json', { hooks: { AfterAgent: [{ hooks: [{ type: 'command', command: '~/.config/memory/gemini-hook AfterAgent' }] }, userHook('mine')] } })
  await uninstall(c)
  assert.deepEqual(json(c.h, '.claude/settings.json'), { hooks: { Stop: [userHook('mine')] } })
  assert.deepEqual(json(c.h, '.gemini/extensions/memory/gemini-extension.json'), manifest)
  assert.deepEqual(json(c.h, '.gemini/extensions/memory/hooks/hooks.json'), { hooks: { AfterAgent: [userHook('mine')] } })
})

test("breaker P2-1: Codex hooks that can't be edited keep the saved setting, so the next run leaves the person's own false", async () => {
  for (const how of ['broken', 'unwritable'] as const) {
    const c = home({ ...OFF, 'locked/hooks.json': { hooks: { Stop: [userHook('mine')] } } })
    mkdirSync(join(c.h, '.codex'), { recursive: true })
    symlinkSync('../locked/hooks.json', join(c.h, '.codex/hooks.json'))
    await install(c)
    const good = text(c.h, '.codex/hooks.json')
    if (how === 'broken') writeFileSync(join(c.h, '.codex/hooks.json'), good.replace(/\}\s*$/, ''))
    else chmodSync(join(c.h, 'locked'), 0o555)
    const r = await run('sh', [], c, {}, UNINSTALL_SH)
    chmodSync(join(c.h, 'locked'), 0o755)
    assert.equal(r.status, how === 'broken' ? 0 : 1, r.stderr)
    assert.match(r.stdout, /~\/\.codex\/hooks\.json (is not valid JSON|could not be changed)/)
    assert.deepEqual(Object.keys(json(c.h, PRIOR)).sort(), ['codex', 'created'])
    assert.equal(text(c.h, '.codex/config.toml'), OFF['.codex/config.toml'])
    writeFileSync(join(c.h, '.codex/hooks.json'), good)
    await uninstall(c)
    assert.equal(text(c.h, '.codex/config.toml'), OFF['.codex/config.toml'], `${how}: their false stays`)
    assert.deepEqual(json(c.h, '.codex/hooks.json'), { hooks: { Stop: [userHook('mine')] } })
    assert.ok(!existsSync(join(c.h, '.config/memory')))
  }
})

test("breaker P3-1, P3-2: a config that can't be written keeps a clyde-hook.sh that does nothing, and a rule file is named once, for the right reason", async () => {
  const c = home({ '.claude/CLAUDE.md': '# Mine\n' })
  await install(c)
  chmodSync(join(c.h, '.claude'), 0o555)
  const hook = join(c.h, '.config/memory/clyde-hook.sh')
  const call = async (client: string, event: string) => (await run('sh', ['-c', `~/.config/memory/clyde-hook.sh ${client} ${event}`], c, {}, '{"session_id":"s","tool_name":"Bash","tool_input":{"command":"ls"}}'))
  const r = await run('sh', [], c, {}, UNINSTALL_SH)
  try {
    assert.equal(r.status, 1)
    assert.match(text(c.h, '.claude/settings.json'), /clyde-hook/)
    assert.ok(existsSync(hook), 'the script the hooks still call is there')
    assert.match(r.stdout, /clyde-hook\.sh stays, but does nothing now, since ~\/\.claude\/settings\.json may still run it/)
    // With its server gone the real script would refuse every tool until the agent registers.
    for (const event of ['SessionStart', 'PreToolUse', 'Stop']) {
      const { status, stdout, stderr } = await call('claude', event)
      assert.deepEqual([status, stdout, stderr], [0, '', ''], event)
    }
    assert.deepEqual([(await call('antigravity', 'PreToolUse')).stdout, (await call('gemini', 'BeforeTool')).stdout], ['{"decision":"allow"}\n', '{}\n'])
    assert.ok(!existsSync(join(c.h, '.config/memory/token')))
    assert.match(r.stdout, /CLAUDE\.md could not be changed/)
    assert.doesNotMatch(r.stdout, /only one of the two Clyde markers|outside the installer's markers/)
  } finally {
    chmodSync(join(c.h, '.claude'), 0o755)
  }
  await uninstall(c)
  assert.deepEqual(tree(c.h, false), { '.claude': 'dir ', '.claude/CLAUDE.md': 'file  # Mine\n' })
})

for (const mode of [0o755, 0o555]) {
  test(`breaker P3-1: a clyde-hook.sh that is a link to a ${mode & 0o200 ? 'writable' : 'read-only'} file is replaced, and the file it named is untouched`, async () => {
    const c = home()
    await install(c)
    const dir = join(c.h, '.config/memory'), hook = join(dir, 'clyde-hook.sh'), target = join(c.h, 'dotfiles/clyde-hook.sh'), key = join(dir, 'signing-key.pem')
    put(c.h, 'dotfiles/clyde-hook.sh', readFileSync(hook, 'utf8'))
    chmodSync(target, mode)
    rmSync(hook)
    symlinkSync(target, hook)
    writeFileSync(key, 'not a real key\n', { mode: 0o600 })
    const look = (f: string) => { const st = statSync(f); return [st.ino, st.mtimeMs, st.mode, readFileSync(f, 'utf8')] }
    const was = [look(target), look(key)]
    const payload = '{"session_id":"s","tool_name":"Bash","tool_input":{"command":"ls"}}'
    const call = (event: string) => run('sh', ['-c', `~/.config/memory/clyde-hook.sh claude ${event}`], c, {}, payload)
    chmodSync(join(c.h, '.claude'), 0o555)
    // Its folder too, or a new file could still take its place.
    chmodSync(join(c.h, 'dotfiles'), mode)
    try {
      const r = await run('sh', [], c, {}, UNINSTALL_SH)
      assert.equal(r.status, 1, r.stderr)
      assert.deepEqual([look(target), look(key)], was)
      assert.ok(lstatSync(hook).isFile(), 'the link itself was replaced')
      assert.equal(statSync(hook).mode & 0o777, 0o700)
      for (const event of ['SessionStart', 'PreToolUse']) {
        const { status, stdout, stderr } = await call(event)
        assert.deepEqual([status, stdout, stderr], [0, '', ''], event)
      }
      assert.deepEqual(readdirSync(dir).sort(), ['clyde-hook.sh', 'install-prior.json', 'signing-key.pem'])
      chmodSync(join(c.h, '.claude'), 0o755)
      await uninstall(c)
      assert.deepEqual(readdirSync(dir), ['signing-key.pem'])
      assert.deepEqual([look(target), look(key)], was)
    } finally {
      for (const d of ['.claude', 'dotfiles']) if (existsSync(join(c.h, d))) chmodSync(join(c.h, d), 0o755)
    }
  })
}

test('breaker P3-3: the markers count only at the start of a line, not in a sentence about them', async () => {
  const prose = '# Notes\n\nClyde writes between <!-- clyde:begin --> and <!-- clyde:end --> in this file.\n<!-- clyde:begin --> to <!-- clyde:end --> is its part.\n'
  const c = home({ '.claude/CLAUDE.md': prose })
  const r = await uninstall(c)
  assert.equal(text(c.h, '.claude/CLAUDE.md'), prose)
  assert.doesNotMatch(r.stdout, /markers/)
  const rule = '<!-- clyde:begin -->\n## Clyde\n\nthe rule\n<!-- clyde:end -->\n'
  for (const eol of ['\n', '\r\n']) {
    put(c.h, '.claude/CLAUDE.md', `${prose}\n${rule}\n# After\n`.replaceAll('\n', eol))
    await uninstall(c)
    assert.equal(text(c.h, '.claude/CLAUDE.md'), `${prose}\n# After\n`.replaceAll('\n', eol))
  }
})

/** Runs the uninstaller up to where it reads this file, and calls back while it waits there. The file is a pipe with nothing in
 * it, so the script holds its lock and can't go on. */
async function heldAt(c: Home, file: string, then: (pid: number) => void | Promise<void>): Promise<Ran & { signal: string | null }> {
  rmSync(join(c.h, file))
  assert.equal(spawnSync('mkfifo', [join(c.h, file)]).status, 0)
  const child = spawn('sh', [], { cwd: c.h, env: { PATH, HOME: c.h, TMPDIR: c.tmp, LANG: 'C' }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  let stdout = '', stderr = '', writer = -1
  child.stdout.on('data', (d) => (stdout += d))
  child.stderr.on('data', (d) => (stderr += d))
  const exited = new Promise<{ status: number | null; signal: string | null }>((r) => child.once('exit', (status, signal) => r({ status, signal })))
  child.stdin.end(UNINSTALL_SH)
  try {
    // A pipe opens for writing without waiting only once someone is reading it.
    await waitFor(() => {
      try { writer = openSync(join(c.h, file), constants.O_WRONLY | constants.O_NONBLOCK); return true } catch { return false }
    }, 20_000, `the uninstaller to read ${file}`)
    await then(child.pid!)
    // The pipe ends now, as a real file would. A signal that came just before Python went to wait on it is seen only after that.
    closeSync(writer)
    writer = -1
    const end = await Promise.race([exited, new Promise<never>((_, no) => setTimeout(() => no(new Error('the uninstaller did not stop')), 10_000).unref())])
    return { ...end, stdout, stderr }
  } finally {
    // Whatever it left running in the background goes too.
    try { process.kill(-child.pid!, 'SIGKILL') } catch { /* nothing did */ }
    if (writer >= 0) closeSync(writer)
  }
}

for (const [name, group, code] of [['SIGTERM', false, 143], ['SIGHUP', true, 129], ['SIGINT', true, 130]] as const) {
  test(`prover: ${name} in the middle leaves no update.lock, and a rerun finishes at once`, async () => {
    const c = home()
    await install(c)
    const lock = join(c.h, '.config/memory/update.lock')
    // A closed terminal and Ctrl-C reach the whole group. A kill reaches the one process it names.
    const r = await heldAt(c, '.claude.json', (pid) => {
      assert.ok(existsSync(lock), 'it holds the lock')
      process.kill(group ? -pid : pid, name)
    })
    assert.ok(!existsSync(lock), 'the lock is gone')
    assert.equal(r.status, code)
    assert.match(r.stderr, /Stopped\. Run this again to finish/)
    rmSync(join(c.h, '.claude.json'))
    await uninstall(c, { CLYDE_UNINSTALL_WAIT: '0' })
    assert.deepEqual(tree(c.h), {})
  })
}

test("prover M4: every app has let go of clyde-hook.sh before the script is deleted", async () => {
  const c = home()
  await install(c)
  const hook = join(c.h, '.config/memory/clyde-hook.sh')
  // Before the first app, then at the last hook config, when the others are done.
  await heldAt(c, '.claude.json', (pid) => {
    assert.ok(existsSync(hook), 'there while no app is done')
    process.kill(-pid, 'SIGKILL')
  })
  rmSync(join(c.h, '.claude.json'))
  rmSync(join(c.h, '.config/memory/update.lock'), { recursive: true, force: true })
  await heldAt(c, '.gemini/config/hooks.json', (pid) => {
    for (const f of ['.claude/settings.json', '.codex/hooks.json', '.gemini/extensions/clyde']) assert.ok(!existsSync(join(c.h, f)), `${f} is done`)
    assert.ok(existsSync(hook), 'there while Antigravity still runs it')
    process.kill(-pid, 'SIGKILL')
  })
})
