/**
 * install.sh when something goes wrong: a tool it needs is missing, the server is away or busy, the sign-in fails or is
 * stopped, or one app's settings can't be read. It runs by path from the checkout in an empty temp HOME, against a small fake
 * server. Each case must end in a plain line, leave nothing half done, and work on the next run.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { tempDir } from '../helpers.ts'

const INSTALL = join(repoRoot(), 'memory', 'supabase', 'functions', 'memory', 'client', 'install.sh')
const SYSTEM = '/usr/bin:/bin:/usr/sbin:/sbin'
const dirs: string[] = []
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const temp = () => { const d = tempDir('clyde-runs-'); dirs.push(d); return d }

/** A directory of commands: a script's text, or the path of a real one. */
function bin(commands: Record<string, string>) {
  const d = temp()
  for (const [name, what] of Object.entries(commands)) {
    if (what.startsWith('/')) symlinkSync(what, join(d, name))
    else { writeFileSync(join(d, name), `#!/bin/sh\n${what}\n`); chmodSync(join(d, name), 0o755) }
  }
  return d
}
// The python3 the tests were started with, and nothing else from its directory, so no real app's command is ever found.
const python = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim()
const PATH = dirname(python) === '/usr/bin' ? SYSTEM : `${bin({ python3: python })}:${SYSTEM}`
/** Every system command but these. */
const without = (...gone: string[]) => {
  const all: Record<string, string> = {}
  for (const d of ['/bin', '/usr/bin']) for (const n of readdirSync(d)) if (!all[n]) all[n] = join(d, n)
  all.python3 = python
  for (const g of gone) delete all[g]
  return bin(all)
}

/** With `delay` alone, the usual answer that many ms late. */
type Answer = { status?: number; body?: string; drop?: boolean; delay?: number }
type Fake = { url: string; hits: string[]; bodies: Record<string, string[]>; answer: Record<string, Answer>; live: Set<string>; close: () => Promise<void> }

/** Sign-in and /mcp on one address. `answer` replaces what a path says. A token works when it's in `live`. */
async function fakeServer(): Promise<Fake> {
  const fake = { hits: [], bodies: {}, answer: {}, live: new Set() } as unknown as Fake
  let minted = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', async () => {
      const path = (req.url ?? '').split('?')[0].replace(/^\/install\/claim\/.*/, '/install/claim')
      fake.hits.push(path)
      ;(fake.bodies[path] ??= []).push(body)
      const said = fake.answer[path]
      if (said?.drop) return void res.destroy()
      if (said?.delay) await new Promise((r) => setTimeout(r, said.delay).unref())
      else if (said) { res.statusCode = said.status ?? 200; return void res.end(said.body ?? '') }
      if (path === '/install/config') return void res.end(JSON.stringify({ auth: `${fake.url}/auth`, key: 'k' }))
      if (path === '/install/check') return void res.end(JSON.stringify({ allowed: true, create_user: true, code: 'ACDE-FGHJ' }))
      if (path === '/install/claim') return void res.end('{"auth_code":"c"}')
      if (path === '/auth/token') return void res.end('{"access_token":"session"}')
      if (path === '/devices/claim') {
        const token = `minted-token-${++minted}`
        fake.live.add(token)
        return void res.end(JSON.stringify({ name: 'mac-2', token, hooks: JSON.parse(body).hooks ?? 'full' }))
      }
      if (path === '/mcp') res.statusCode = fake.live.has(String(req.headers.authorization).slice(7)) ? 200 : 401
      res.end('{}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  fake.close = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()) })
  return fake
}

const envFor = (home: string, url: string, extra: Record<string, string> = {}) =>
  ({ PATH, HOME: home, LANG: 'C', MEMORY_URL: url, MEMORY_EMAIL: 'a@example.com', MEMORY_DEVICE: 'mac', NO_PROXY: '*', no_proxy: '*', ...extra })

type Ran = { code: number | null; out: string }
/** One run. `during` gets the process and what it has printed, each time it prints. */
function run(home: string, url: string, extra: Record<string, string> = {}, opts: { shell?: string; during?: (out: string, stop: () => void) => void; piped?: boolean } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(opts.shell ?? '/bin/sh', opts.piped ? [] : [INSTALL], { env: envFor(home, url, extra), stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    let out = ''
    const stop = () => { try { process.kill(-child.pid!, 'SIGINT') } catch { /* gone */ } }
    for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { out += c; opts.during?.(out, stop) })
    child.stdin.on('error', () => {})
    child.stdin.end(opts.piped ? readFileSync(INSTALL) : '')
    child.on('close', (code) => resolve({ code, out }))
  })
}
const saved = (home: string, name: string) => { const f = join(home, '.config/memory', name); return existsSync(f) ? readFileSync(f, 'utf8').trim() : '' }
/** Plain lines only: no Python or curl error, and no shell complaint with a line number. */
const plain = (r: Ran) => assert.doesNotMatch(r.out, /Traceback|File "|curl:|line \d+:|Error:/, r.out)
/** What is in a home, but for the Library cache Apple's own python3 makes whenever it runs. */
const has = (home: string) => readdirSync(home).filter((n) => n !== 'Library')
const untouched = (home: string) => assert.deepEqual(has(home), [], 'nothing was written')
/** A home whose earlier install left this token. */
function connected(url: string, token = 'old-token') {
  const home = temp()
  mkdirSync(join(home, '.config/memory'), { recursive: true })
  writeFileSync(join(home, '.config/memory/url'), `${url}\n`)
  writeFileSync(join(home, '.config/memory/token'), `${token}\n`)
  return home
}
async function withFake(work: (fake: Fake) => Promise<void>) {
  const fake = await fakeServer()
  try { await work(fake) } finally { await fake.close() }
}

test('a missing tool is one plain line before anything changes', () => withFake(async (fake) => {
  const apple = 'echo "You have not agreed to the Xcode license agreements. Please run \'sudo xcodebuild -license\' from within a Terminal window." >&2; exit 69'
  const cases: [string, string, RegExp, boolean][] = [
    ['no python3', without('python3'), /needs python3/, false],
    ['no curl', without('curl'), /needs curl/, false],
    ['no openssl, which checks what is fetched', without('openssl'), /needs openssl/, true],
    ["Apple's license not accepted", `${bin({ python3: apple })}:${SYSTEM}`, /run sudo xcodebuild -license, then/, false],
    ['a python3 that does not start', `${bin({ python3: 'echo broken >&2; exit 1' })}:${SYSTEM}`, /python3 .*doesn't start/, false],
  ]
  if (process.platform === 'darwin') cases.push(['no developer tools', `${bin({ 'xcode-select': 'exit 2' })}:${SYSTEM}`, /run xcode-select --install/, false])
  for (const [what, path, says, piped] of cases) {
    const home = temp(), r = await run(home, fake.url, { PATH: path }, { piped })
    assert.equal(r.code, 1, `${what}: ${r.out}`)
    assert.match(r.out, says, what)
    assert.match(r.out, /Nothing was changed\.\n$/, what)
    assert.equal(r.out.trim().split('\n').length, 1, `${what}: ${r.out}`)
    untouched(home)
  }
  assert.deepEqual(fake.hits, [], 'and before anything is sent')
}))

test('a privacy mode it does not know stops it before anything changes', () => withFake(async (fake) => {
  const home = temp(), r = await run(home, fake.url, { MEMORY_HOOKS: 'metdata' })
  assert.equal(r.code, 1)
  assert.match(r.out, /MEMORY_HOOKS is full or metadata/)
  untouched(home)
}))

test('a server that is away: it says so, and keeps an earlier sign-in', async () => {
  const fake = await fakeServer(), url = fake.url
  await fake.close()
  const home = temp(), fresh = await run(home, url)
  assert.equal(fresh.code, 1)
  assert.match(fresh.out, /is unreachable/)
  plain(fresh)
  untouched(home)
  const before = connected(url), again = await run(before, url)
  assert.equal(again.code, 1)
  assert.match(again.out, /is unreachable.*sign-in is kept/)
  plain(again)
  assert.equal(saved(before, 'token'), 'old-token')
  const piped = await run(temp(), url, {}, { piped: true })
  assert.equal(piped.code, 1)
  assert.match(piped.out, /is unreachable/)
  plain(piped)
})

test('a busy server keeps the token, and only a refused token asks for a new sign-in', () => withFake(async (fake) => {
  const home = connected(fake.url)
  fake.live.add('old-token')
  for (const status of [429, 503]) {
    fake.answer['/mcp'] = { status }
    const r = await run(home, fake.url)
    assert.equal(r.code, 1)
    assert.match(r.out, new RegExp(`busy.*${status}.*sign-in is kept`))
    plain(r)
    assert.equal(saved(home, 'token'), 'old-token')
  }
  assert.ok(!fake.hits.includes('/install/check'), 'no sign-in was started')
  delete fake.answer['/mcp']
  assert.equal((await run(home, fake.url)).code, 0)
  assert.equal(saved(home, 'token'), 'old-token')
  fake.live.clear()
  const r = await run(home, fake.url)
  assert.equal(r.code, 0, r.out)
  assert.equal(saved(home, 'token'), 'minted-token-1')
  // What tells the server which computer this is.
  const sent = JSON.parse(fake.bodies['/devices/claim'][0])
  assert.match(sent.previous, /^[0-9a-f]{64}$/)
  assert.equal(sent.computer, saved(home, 'computer'))
  assert.match(sent.computer, /^[A-Za-z0-9_-]{16,64}$/)
  assert.match(r.out, /connected as mac-2/, 'the name the server gave')
  assert.equal(saved(home, 'device'), 'mac-2')
}))

test('a new token is saved before it is checked, so a rerun needs no new sign-in', () => withFake(async (fake) => {
  const home = temp()
  fake.answer['/mcp'] = { status: 503 }
  const r = await run(home, fake.url)
  assert.equal(r.code, 1)
  assert.match(r.out, /sign-in is kept/)
  plain(r)
  assert.equal(saved(home, 'token'), 'minted-token-1')
  assert.ok(!existsSync(join(home, '.claude.json')), 'no app is set up yet')
  delete fake.answer['/mcp']
  const again = await run(home, fake.url)
  assert.equal(again.code, 0, again.out)
  assert.equal(fake.hits.filter((h) => h === '/devices/claim').length, 1)
  assert.match(again.out, /already connected as mac-2/)
}))

test('each step of the sign-in that fails ends in a plain line, and a rerun works', () => withFake(async (fake) => {
  const html = '<html>oops</html>'
  const cases: [string, Answer, RegExp][] = [
    ['/install/config', { status: 503, body: html }, /503/],
    ['/install/config', { body: html }, /sign-in/],
    ['/install/check', { status: 403, body: '{"error":"Sign-up is closed right now."}' }, /Sign-up is closed right now\./],
    ['/install/check', { status: 502, body: html }, /502/],
    ['/install/check', { status: 503, body: `{"error":"Clyde couldn't check sign-ups just now, and nothing was sent. Try again in a minute."}` }, /^Clyde couldn't check sign-ups just now, and nothing was sent\. Try again in a minute\.$/m],
    ['/auth/otp', { status: 429, body: '{}' }, /email.*429/],
    ['/auth/otp', { status: 403, body: '{"error":"No free accounts are open right now."}' }, /^No free accounts are open right now\.$/m],
    ['/auth/otp', { status: 502, body: `{"error":"Couldn't send the sign-in email (x). Try again in a minute."}` }, /^Couldn't send the sign-in email \(x\)\. Try again in a minute\.$/m],
    ['/auth/token', { status: 403, body: '{"error":"Sign in at https://heyclyde.me, not this address."}' }, /^Sign in at https:\/\/heyclyde\.me, not this address\.$/m],
    ['/install/claim', { status: 410, body: '{"error":"That sign-in ended."}' }, /That sign-in ended\./],
    ['/auth/token', { status: 400, body: '{"error":"invalid_grant"}' }, /sign-in didn't finish.*400/],
    ['/auth/token', { drop: true }, /unreachable/],
    ['/devices/claim', { status: 429, body: '{"error":"Clyde: the Free plan connects at most 2 computers."}' }, /at most 2 computers/],
    ['/devices/claim', { status: 500, body: html }, /500/],
  ]
  for (const [path, answer, says] of cases) {
    const home = temp()
    fake.answer = { [path]: answer }
    const r = await run(home, fake.url), what = `${path} ${JSON.stringify(answer)}: ${r.out}`
    assert.equal(r.code, 1, what)
    assert.match(r.out, says, what)
    // The server's own sentence stands as it is. Anything else ends with what to do.
    if (!/"error":"[^"]* /.test(answer.body ?? '')) assert.match(r.out, /run the install command again/, what)
    plain(r)
    assert.equal(saved(home, 'token'), '', what)
    if (path === '/devices/claim') {
      // Only the id is kept, so a claim whose answer was lost is still this computer the next time.
      assert.deepEqual(has(home), ['.config'])
      assert.deepEqual(readdirSync(join(home, '.config/memory')), ['computer'])
    } else untouched(home)
    const id = saved(home, 'computer')
    fake.answer = {}
    const again = await run(home, fake.url)
    assert.equal(again.code, 0, again.out)
    if (id) assert.equal(saved(home, 'computer'), id)
  }
}))

test('Ctrl-C while it waits, or a link nobody clicks, leaves nothing behind and a rerun works', () => withFake(async (fake) => {
  for (const shell of ['/bin/sh', '/bin/dash', '/bin/bash'].filter((s) => existsSync(s))) {
    const home = temp()
    fake.answer = { '/install/claim': { status: 202, body: '{}' } }
    let stopped = false
    const r = await run(home, fake.url, {}, { shell, during: (out, stop) => { if (/Waiting/.test(out) && !stopped) { stopped = true; setTimeout(stop, 500) } } })
    assert.equal(r.code, 130, `${shell}: ${r.out}`)
    assert.match(r.out, /Stopped\. Nothing was changed\./, shell)
    plain(r)
    untouched(home)
    fake.answer = {}
    assert.equal((await run(home, fake.url, {}, { shell })).code, 0)
  }
  const home = temp()
  fake.answer = { '/install/claim': { status: 202, body: '{}' } }
  const r = await run(home, fake.url, { PATH: `${bin({ sleep: 'exit 0' })}:${PATH}` })
  assert.equal(r.code, 1)
  assert.match(r.out, /No click within 15 minutes\. Run the install command again/)
  untouched(home)
}))

test('Ctrl-C while the computer is being connected loses no token, and waits 15 seconds at most', () => withFake(async (fake) => {
  const asked = () => fake.hits.filter((h) => h === '/devices/claim').length
  const stopAtClaim = async (home: string) => {
    const n = asked()
    let stop = () => {}
    const timer = setInterval(() => { if (asked() > n) { clearInterval(timer); stop() } }, 20)
    const t0 = Date.now(), r = await run(home, fake.url, {}, { during: (_, s) => { stop = s } })
    clearInterval(timer)
    return { ...r, ms: Date.now() - t0 }
  }
  fake.answer = { '/devices/claim': { delay: 1500 } }
  const home = temp(), late = await stopAtClaim(home)
  assert.equal(late.code, 0, late.out)
  assert.equal(saved(home, 'token'), 'minted-token-1')
  // An answer that never comes.
  fake.answer = { '/devices/claim': { delay: 60_000 } }
  const other = temp(), never = await stopAtClaim(other)
  assert.equal(never.code, 1, never.out)
  assert.match(never.out, /is unreachable.*No app was changed\./)
  assert.ok(never.ms < 20_000, `${never.ms} ms`)
  plain(never)
}))

test('on a real terminal:it asks for the email, and Ctrl-C there stops it cleanly', () => withFake(async (fake) => {
  fake.answer = { '/install/claim': { status: 202, body: '{}' } }
  // A terminal of its own: wait for each text, then type.
  const drive = `
import os, pty, sys, time, select
steps = [("Your email: ", sys.argv[2]), ("Waiting...", "\\x03")] if sys.argv[3] == "wait" else [("Your email: ", "\\x03")]
pid, fd = pty.fork()
if pid == 0:
    os.execv("/bin/sh", ["sh", sys.argv[1]])
seen, end = "", time.time() + 30
while time.time() < end:
    if select.select([fd], [], [], 0.2)[0]:
        try: data = os.read(fd, 4096)
        except OSError: break
        if not data: break
        seen += data.decode("utf-8", "replace")
    if steps and steps[0][0] in seen:
        time.sleep(0.3); os.write(fd, steps.pop(0)[1].encode())
print(seen)
print("exit", os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) if hasattr(os, "waitstatus_to_exitcode") else os.waitpid(pid, 0)[1] >> 8)
`
  for (const when of ['wait', 'email']) {
    const home = temp(), env: Record<string, string> = envFor(home, fake.url)
    delete env.MEMORY_EMAIL
    const out = await new Promise<string>((resolve) => {
      const child = spawn(python, ['-c', drive, INSTALL, 'typed@example.com\n', when], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let got = ''
      for (const s of [child.stdout, child.stderr]) s.on('data', (c) => (got += c))
      child.on('close', () => resolve(got))
    })
    assert.match(out, /Stopped\. Nothing was changed\./, out)
    assert.match(out, /exit 130/, out)
    if (when === 'wait') {
      assert.match(out, /Your code is ACDE-FGHJ/)
      assert.equal(JSON.parse(fake.bodies['/install/check'].at(-1)!).email, 'typed@example.com')
    }
    untouched(home)
  }
}))

test("one app's broken settings stop only that app, and its file stays as it was", () => withFake(async (fake) => {
  const files: [string, string, string, string][] = [
    ['Claude Code', '.claude.json', '{ "mcpServers": ', '.codex/config.toml'],
    ['Claude Code', '.claude/settings.json', '{ broken', '.codex/config.toml'],
    ['Codex', '.codex/hooks.json', '{ broken', '.claude.json'],
    ['Gemini CLI', '.gemini/settings.json', '{ // mine\n "mcpServers": { "clyde": { "httpUrl": "https://heyclyde.me/mcp" } } }', '.gemini/config/mcp_config.json'],
    ['Antigravity', '.gemini/config/mcp_config.json', '{ broken', '.claude.json'],
  ]
  for (const [app, file, text, other] of files) {
    const home = temp()
    mkdirSync(join(home, '.gemini/config'), { recursive: true })
    mkdirSync(dirname(join(home, file)), { recursive: true })
    writeFileSync(join(home, file), text)
    const r = await run(home, fake.url)
    assert.equal(r.code, 1, `${file}: ${r.out}`)
    assert.ok(r.out.includes(file) && /left as it was/.test(r.out), `${file} is named: ${r.out}`)
    assert.ok(r.out.includes(`Done, except ${app}.`), `${file}: ${r.out}`)
    plain(r)
    assert.equal(readFileSync(join(home, file), 'utf8'), text)
    assert.match(readFileSync(join(home, other), 'utf8'), /clyde/, `${other} was set up`)
    // Hooks that ask for Clyde never arrive without Clyde itself.
    if (file === '.claude.json') assert.ok(!existsSync(join(home, '.claude/settings.json')))
    rmSync(join(home, file))
    const again = await run(home, fake.url)
    assert.equal(again.code, 0, again.out)
    assert.match(again.out, /Done\. /)
  }
}))

/** python3 as it was before 3.11, with no TOML reader. */
const noToml = () => `${bin({ python3: `[ "$1" = -c ] || exec ${python} "$@"\ncode=$2; shift 2\nexec ${python} -c "import sys; sys.modules['tomllib'] = None\n$code" "$@"` })}:${SYSTEM}`
const put = (home: string, file: string, text: string, mode = 0o600) => {
  mkdirSync(dirname(join(home, file)), { recursive: true })
  writeFileSync(join(home, file), text)
  chmodSync(join(home, file), mode)
}
const read = (home: string, file: string) => readFileSync(join(home, file), 'utf8')

test("another product's server named memory or kb stays, and only Clyde's own old ones go", () => withFake(async (fake) => {
  const theirs = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], env: { NOTE: 'not heyclyde.me' } }
  const old = 'https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory/mcp'
  for (const cli of [false, true]) {
    const home = temp()
    const path = cli ? `${bin({ claude: 'echo "$*" >> "$HOME/calls"; exit 1' })}:${PATH}` : PATH
    put(home, '.claude.json', JSON.stringify({ mcpServers: { memory: theirs, kb: { type: 'http', url: old }, clyde: { command: 'other-clyde' } } }))
    put(home, '.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: { kb: theirs, memory: { serverUrl: 'https://memory.heyclyde.me/mcp' }, clyde: { command: 'other-clyde' } } }))
    put(home, '.gemini/extensions/memory/gemini-extension.json', JSON.stringify({ name: 'memory', mcpServers: { memory: theirs } }))
    put(home, '.codex/config.toml', `[mcp_servers.memory]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-memory"]\n\n[mcp_servers.memory.env]\nA = "1"\n\n[mcp_servers.kb]\nurl = "${old}"\n\n# mine\n[mcp_servers."clyde"]\ncommand = "other-clyde"\n`)
    const r = await run(home, fake.url, { PATH: path })
    assert.equal(r.code, 0, r.out)
    const claude = JSON.parse(read(home, '.claude.json')).mcpServers, agy = JSON.parse(read(home, '.gemini/config/mcp_config.json')).mcpServers, toml = read(home, '.codex/config.toml')
    assert.deepEqual([Object.keys(claude).sort(), claude.memory], [['clyde', 'memory'], theirs])
    assert.equal(claude.clyde.url, `${fake.url}/mcp`)
    assert.deepEqual([Object.keys(agy).sort(), agy.kb], [['clyde', 'kb'], theirs])
    assert.ok(existsSync(join(home, '.gemini/extensions/memory/gemini-extension.json')))
    assert.match(toml, /^\[mcp_servers\.memory\]\ncommand = "npx"\nargs = \["-y", "@modelcontextprotocol\/server-memory"\]\n\n\[mcp_servers\.memory\.env\]\nA = "1"\n/)
    assert.doesNotMatch(toml, /mcp_servers\.kb|other-clyde/)
    assert.match(toml, /# mine/)
    for (const app of ['Claude Code', 'Codex', 'Antigravity']) assert.equal(r.out.split(`${app}: replaced a server named clyde that wasn't Clyde's.`).length, 2, `${app}: ${r.out}`)
    if (cli) assert.deepEqual(read(home, 'calls').split('\n').filter((l) => l.startsWith('mcp remove')), ['mcp remove kb --scope user', 'mcp remove clyde --scope user'])
    // Settled now, so a rerun changes nothing and has nothing to say.
    const before = [read(home, '.claude.json'), toml, read(home, '.gemini/config/mcp_config.json')], calls = cli ? read(home, 'calls') : ''
    const again = await run(home, fake.url, { PATH: path })
    assert.equal(again.code, 0, again.out)
    assert.doesNotMatch(again.out, /replaced a server/)
    assert.deepEqual([read(home, '.claude.json'), read(home, '.codex/config.toml'), read(home, '.gemini/config/mcp_config.json')], before)
    if (cli) assert.equal(read(home, 'calls'), calls)
  }
}))

test("Codex's config keeps its comments and order, and never gets a table twice", () => withFake(async (fake) => {
  const text = `# my config
model = "gpt-5" # the good one
notify = [
  "say",
  ["features"]
]
note = """
[features]


memories = true
"""

[features] # what I use
web_search = true
memories = true # for now

  [ memories ]   # theirs
generate_memories = true

# my server
[mcp_servers.github]
url = "https://example.com/mcp"
`
  const want = text.replace('memories = true # for now', 'memories = false # for now').replace('# theirs\ngenerate_memories = true', '# theirs\nuse_memories = false\ngenerate_memories = false')
  for (const PATH_ of [PATH, noToml()]) {
    const home = temp()
    put(home, '.codex/config.toml', text)
    const r = await run(home, fake.url, { PATH: PATH_ })
    assert.equal(r.code, 0, r.out)
    const got = read(home, '.codex/config.toml')
    assert.equal(got.slice(0, got.indexOf('\n[mcp_servers.clyde]')), want)
    assert.equal(got.split('[mcp_servers.clyde]').length, 2)
    assert.equal((await run(home, fake.url, { PATH: PATH_ })).code, 0)
    assert.equal(read(home, '.codex/config.toml'), got, 'a rerun changes nothing')
  }
}))

test("a Codex setting written in a form the installer won't edit is left alone, with what to change by hand", () => withFake(async (fake) => {
  const both = 'memories = { use_memories = false, generate_memories = false }\n'
  const cases: [string, RegExp, string][] = [
    ['features = { web_search = true }\n', /memories = false under features/, 'features = { web_search = true, memories = false }\n'],
    ['features.web_search = true\n', /memories = false under features/, 'features.web_search = true\nfeatures.memories = false\n'],
    ['features.memories = true\n', /memories = false under features/, 'features.memories = false\n'],
    ['memories = { use_memories = true }\n', /use_memories = false and generate_memories = false under memories/, both],
    ['mcp_servers = { mine = { command = "x" } }\n', /mcp_servers/, '[mcp_servers.mine]\ncommand = "x"\n'],
  ]
  for (const PATH_ of [PATH, noToml()]) for (const [text, says, fixed] of cases) {
    const home = temp()
    put(home, '.codex/config.toml', text)
    const r = await run(home, fake.url, { PATH: PATH_ })
    assert.equal(r.code, 1, `${text}${r.out}`)
    assert.match(r.out, says)
    assert.match(r.out, /config\.toml.*left as it was/)
    assert.match(r.out, /Done, except Codex\./)
    plain(r)
    assert.equal(read(home, '.codex/config.toml'), text)
    assert.ok(!existsSync(join(home, '.codex/hooks.json')))
    put(home, '.codex/config.toml', fixed)
    const again = await run(home, fake.url, { PATH: PATH_ })
    assert.equal(again.code, 0, `${fixed}${again.out}`)
    assert.ok(read(home, '.codex/config.toml').startsWith(fixed.trimEnd()), 'and what they wrote stays')
  }
}))

test('settings kept as links stay links, with the modes they had, and a token is never left readable', () => withFake(async (fake) => {
  const home = temp()
  const files: [string, string, number, number][] = [
    ['.claude/settings.json', '{}', 0o644, 0o644], ['.claude/CLAUDE.md', '# Mine\n', 0o664, 0o664], ['.codex/hooks.json', '{}', 0o640, 0o640],
    ['.codex/AGENTS.md', '# Mine\n', 0o600, 0o600], ['.gemini/config/mcp_config.json', '{}', 0o644, 0o644],
    ['.claude.json', '{}', 0o644, 0o600], ['.codex/config.toml', 'model = "x"\n', 0o664, 0o600],
  ]
  for (const [file, text, mode] of files) {
    put(home, `dotfiles/${file}`, text, mode)
    mkdirSync(dirname(join(home, file)), { recursive: true })
    symlinkSync(join(home, 'dotfiles', file), join(home, file))
  }
  const check = () => {
    for (const [file, , , after] of files) {
      assert.ok(lstatSync(join(home, file)).isSymbolicLink(), `${file} is still a link`)
      assert.match(read(home, `dotfiles/${file}`), /clyde/i, file)
      assert.equal((statSync(join(home, 'dotfiles', file)).mode & 0o777).toString(8), after.toString(8), file)
    }
  }
  const r = await run(home, fake.url)
  assert.equal(r.code, 0, r.out)
  check()
  // Nothing to write now, but a token someone opened up is closed again.
  for (const f of ['.claude.json', '.codex/config.toml']) chmodSync(join(home, 'dotfiles', f), 0o644)
  assert.equal((await run(home, fake.url)).code, 0)
  check()
}))

test('a computer name Clyde refuses is said before anything starts', () => withFake(async (fake) => {
  // The last is a computer whose own name is no use, with MEMORY_DEVICE unset.
  for (const name of ['My Mac', 'Caf\u00e9', 'x'.repeat(65), 'a/b', 'mac\n', '']) {
    const home = temp(), r = await run(home, fake.url, { MEMORY_DEVICE: name, PATH: `${bin({ hostname: 'echo -' })}:${PATH}` })
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^MEMORY_DEVICE .*Set MEMORY_DEVICE to a name like that, then run the install command again\. Nothing was changed\.\n$/)
    untouched(home)
  }
  assert.deepEqual(fake.hits, [])
}))

test("a rule file that isn't UTF-8 is named and left as it was", () => withFake(async (fake) => {
  const home = temp(), bytes = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a])
  mkdirSync(join(home, '.codex'))
  writeFileSync(join(home, '.codex/AGENTS.md'), bytes)
  const r = await run(home, fake.url)
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /AGENTS\.md is not UTF-8 text, so it was left as it was\./)
  assert.match(r.out, /Done, except Codex\./)
  plain(r)
  assert.deepEqual(readFileSync(join(home, '.codex/AGENTS.md')), bytes)
}))

test("a comment in Gemini CLI's settings is fine when nothing there is Clyde's", () => withFake(async (fake) => {
  const home = temp(), text = '{\n  // my theme\n  "theme": "dark"\n}\n'
  mkdirSync(join(home, '.gemini'), { recursive: true })
  writeFileSync(join(home, '.gemini/settings.json'), text)
  const r = await run(home, fake.url)
  assert.equal(r.code, 0, r.out)
  assert.equal(readFileSync(join(home, '.gemini/settings.json'), 'utf8'), text)
  assert.ok(existsSync(join(home, '.gemini/extensions/clyde/gemini-extension.json')))
}))

test("item 138: Gemini CLI settings with comments and a hook that only sounds like Clyde's don't stop the setup, and a real one still does", () => withFake(async (fake) => {
  const settings = (command: string) => `{\n  // memory-hook, for my notes\n  "hooks": { "AfterAgent": [{ "hooks": [{ "type": "command", "command": ${JSON.stringify(command)} }] }] }\n}\n`
  for (const [command, code] of [['~/bin/obsidian-memory-hook', 0], ['python3 ~/.gemini/hooks/memory-hook.py', 0], ['~/.config/memory/memory-hook Stop', 1], ['"$HOME"/.config/memory/memory-hook Stop', 1]] as const) {
    const home = temp(), text = settings(command)
    put(home, '.gemini/settings.json', text)
    const r = await run(home, fake.url)
    assert.equal(r.code, code, r.out)
    assert.equal(read(home, '.gemini/settings.json'), text)
    assert.equal(existsSync(join(home, '.gemini/extensions/clyde/gemini-extension.json')), code === 0, command)
    if (code) assert.match(r.out, /has an old Clyde entry to remove, so it was left as it was/)
  }
}))

test('it ends with the privacy mode, and tells the server the same one', () => withFake(async (fake) => {
  const mode = (r: Ran) => { assert.equal(r.code, 0, r.out); return /^Privacy mode: (\w+)\./m.exec(r.out.trim().split('\n').at(-1)!)?.[1] }
  const plainHome = temp()
  assert.equal(mode(await run(plainHome, fake.url)), 'full')
  const home = temp()
  assert.equal(mode(await run(home, fake.url, { MEMORY_HOOKS: 'metadata' })), 'metadata')
  assert.equal(JSON.parse(fake.bodies['/devices/claim'].at(-1)!).hooks, 'metadata')
  // A plain rerun keeps it, and so does a new sign-in.
  assert.equal(mode(await run(home, fake.url)), 'metadata')
  fake.live.clear()
  assert.equal(mode(await run(home, fake.url)), 'metadata')
  assert.equal(JSON.parse(fake.bodies['/devices/claim'].at(-1)!).hooks, 'metadata')
  assert.equal(mode(await run(home, fake.url, { MEMORY_HOOKS: 'full' })), 'full')
}))
