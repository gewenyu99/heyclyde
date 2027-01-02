import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { tempDir } from '../helpers.ts'
import { UNINSTALL_SH } from '../../../memory/proxy/uninstall.js'

const INSTALL = join(repoRoot(), 'memory/supabase/functions/memory/client/install.sh')
const CONFIG = JSON.stringify({ endpoints: [{ slot: 'secret-slot', adapter: 'spool_only' }] })
const homes: string[] = []
let server: http.Server, url = ''
before(async () => {
  server = http.createServer((req, res) => (req.resume(), req.on('end', () => res.end(req.url === '/mcp' ? '{"jsonrpc":"2.0","id":1,"result":{}}' : ''))))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(() => {
  server.closeAllConnections()
  server.close()
  homes.forEach((h) => rmSync(h, { recursive: true, force: true }))
})

type System = 'Darwin' | 'Linux'
const UNIT = { Darwin: 'Library/LaunchAgents/me.heyclyde.wake.plist', Linux: '.config/systemd/user/clyde-wake.service' }

function computer(system: System, { node = process.execPath, configured = true, starts = true }: { node?: string | null; configured?: boolean; starts?: boolean } = {}) {
  const root = tempDir('wake-service-'), h = join(root, 'a home'), bin = join(root, 'bin'), dir = join(h, '.config/memory')
  homes.push(root)
  mkdirSync(dir, { recursive: true })
  mkdirSync(bin)
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  stub('uname', `echo ${system}`)
  stub('xcode-select', 'exit 0')
  const log = `echo "$(basename "$0") $*" >> '${root}/calls'`
  stub('launchctl', `${log}
case "$1" in
  print) [ -e '${root}/loaded' ] ;;
  bootstrap) ${starts ? `[ ! -e '${root}/loaded' ] && : > '${root}/loaded'` : 'exit 5'} ;;
  bootout) rm -f '${root}/loaded' ;;
esac`)
  stub('systemctl', `${log}\n${starts ? 'exit 0' : 'exit 1'}`)
  if (node) symlinkSync(node, join(bin, 'node'))
  const configure = () => writeFileSync(join(dir, 'wake-endpoints.json'), CONFIG, { mode: 0o600 })
  if (configured) configure()
  const run = (args: string[], input = '', env: Record<string, string> = {}) => new Promise<{ status: number | null; out: string }>((resolve) => {
    const child = spawn('sh', args, { cwd: h, env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: h, LANG: 'C', PYTHONDONTWRITEBYTECODE: '1', MEMORY_URL: url, CLYDE_MCP_URL: 'https://heyclyde.me/mcp', MEMORY_TOKEN: 'token', MEMORY_DEVICE: 'wake-test', ...env } })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.stdin.end(input)
    child.on('close', (status) => resolve({ status, out }))
  })
  const calls = () => {
    const path = join(root, 'calls'), said = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
    rmSync(path, { force: true })
    return said
  }
  return { h, dir, configure, calls, unit: join(h, UNIT[system]), install: () => run([INSTALL]), update: () => (writeFileSync(join(dir, 'url'), 'https://clyde.invalid\n'), run([INSTALL, '--update'])), uninstall: () => run([], UNINSTALL_SH) }
}

const domain = `gui/${process.getuid!()}`

test('on macOS the service starts when it is configured, restarts only for a new script, and goes with the uninstaller', async () => {
  const c = computer('Darwin')
  const first = await c.install()
  assert.equal(first.status, 0, first.out)
  assert.match(first.out, /Wakes: clyde-wake runs in the background/)
  assert.ok(!first.out.includes('secret'))
  const plist = readFileSync(c.unit, 'utf8')
  for (const part of ['<string>me.heyclyde.wake</string>', `<string>${join(c.dir, 'clyde-wake.mjs')}</string>`, '<key>KeepAlive</key>', '<key>ExitTimeOut</key>']) assert.ok(plist.includes(part), part)
  assert.ok(c.calls().includes(`launchctl bootstrap ${domain} ${c.unit}`))
  assert.equal(statSync(join(c.dir, 'clyde-wake.mjs')).mode & 0o777, 0o700)

  await c.install()
  assert.deepEqual(c.calls(), [`launchctl print ${domain}/me.heyclyde.wake`], 'a rerun leaves a running service alone')
  writeFileSync(join(c.dir, 'clyde-wake.mjs'), 'an older release')
  const updated = await c.update()
  assert.equal(updated.status, 0, updated.out)
  assert.ok(c.calls().includes(`launchctl kill SIGTERM ${domain}/me.heyclyde.wake`), 'a new script is started by letting the old one finish')
  assert.equal(readFileSync(c.unit, 'utf8'), plist)

  mkdirSync(join(c.dir, 'wakes'))
  for (const f of ['wakes/engineer.jsonl', 'wakes/engineer.jsonl.1', 'wake-host.json', 'clyde-wake.log']) writeFileSync(join(c.dir, f), '{}\n')
  const gone = await c.uninstall()
  assert.equal(gone.status, 0, gone.out)
  assert.ok(c.calls().includes(`launchctl bootout ${domain}/me.heyclyde.wake`))
  assert.equal(existsSync(c.unit), false)
  assert.deepEqual(readdirSync(c.dir), ['wake-endpoints.json'], 'only what the person wrote is left')
  assert.match(gone.out, /wake-endpoints\.json/)
})

test('on Linux it is a systemd user service, started and removed the same way', async () => {
  const c = computer('Linux')
  const first = await c.install()
  assert.equal(first.status, 0, first.out)
  const unit = readFileSync(c.unit, 'utf8')
  assert.match(unit, /^ExecStart="[^"]*\/node" "[^"]*a home\/\.config\/memory\/clyde-wake\.mjs" "--service"$/m)
  assert.match(unit, /^Environment="PATH=\//m)
  assert.match(unit, /^TimeoutStopSec=45$/m)
  assert.deepEqual(c.calls(), ['systemctl --user daemon-reload', 'systemctl --user enable --now clyde-wake.service', 'systemctl --user --no-block restart clyde-wake.service'])
  await c.install()
  assert.deepEqual(c.calls(), ['systemctl --user daemon-reload', 'systemctl --user enable --now clyde-wake.service'])
  mkdirSync(join(c.unit, '../default.target.wants'))
  symlinkSync(c.unit, join(c.unit, '../default.target.wants/clyde-wake.service'))
  const gone = await c.uninstall()
  assert.equal(gone.status, 0, gone.out)
  assert.deepEqual(c.calls(), ['systemctl --user disable --now clyde-wake.service', 'systemctl --user daemon-reload'])
  assert.equal(existsSync(c.unit), false)
  assert.throws(() => lstatSync(join(c.unit, '../default.target.wants/clyde-wake.service')))
})

test('without a config nothing starts, and a computer that cannot run it is set up all the same', async () => {
  for (const system of ['Darwin', 'Linux'] as const) {
    const off = computer(system, { configured: false })
    const plain = await off.install()
    assert.equal(plain.status, 0, plain.out)
    assert.ok(!plain.out.includes('Wakes:'))
    assert.deepEqual([off.calls(), existsSync(off.unit), existsSync(join(off.dir, 'clyde-wake.mjs'))], [[], false, true])
    assert.equal((await off.uninstall()).status, 0)
    assert.deepEqual(off.calls(), [])
  }
  const without = await computer('Darwin', { node: null }).install()
  assert.equal(without.status, 0, without.out)
  assert.match(without.out, /Wakes: not running\. Node 20 or newer is not on this computer/)
  const broken = await computer('Linux', { starts: false }).install()
  assert.equal(broken.status, 0, broken.out)
  assert.match(broken.out, /didn't start it\. The rest of Clyde works without it/)
  assert.match(broken.out, /^Done\./m)
})

test("a service file that isn't Clyde's is left where it is", async () => {
  const c = computer('Darwin', { configured: false })
  await c.install()
  mkdirSync(join(c.unit, '..'), { recursive: true })
  writeFileSync(c.unit, '<plist>someone else</plist>')
  assert.equal((await c.uninstall()).status, 0)
  assert.equal(readFileSync(c.unit, 'utf8'), '<plist>someone else</plist>')
  assert.deepEqual(c.calls(), [])
})
