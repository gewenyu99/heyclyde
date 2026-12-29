/**
 * The backup scripts against a local stand-in for the function, so no database is needed: export.py tries a failed step again and
 * never leaves half an export, restore.py goes nowhere it wasn't told to and reads its file as a stream, and snapshot.py reads
 * a table cut by size to its end. Nothing here can leave this computer: every address is 127.0.0.1, and the check on the live
 * project's address calls the function that decides, which sends nothing.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import { repoRoot } from '../../src/config.ts'

const BACKUP = join(repoRoot(), 'memory', 'backup')
const LIVE = 'https://wlhlncmgjqyidosunugv.supabase.co/functions/v1/memory'

/** Runs a Python program with a throwaway HOME that holds test tokens, and any proxy pointed at a closed local port. */
function python(t: TestContext, args: string[], env: Record<string, string | undefined> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'clyde-scripts-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, '.config/memory'), { recursive: true })
  for (const name of ['admin-token', 'backup-token']) writeFileSync(join(home, '.config/memory', name), 'test-token')
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn('python3', args, {
      env: { ...process.env, MEMORY_URL: undefined, HOME: home, MEMORY_BACKUP_KEY: 'drill', MEMORY_BACKUP_WAIT: '0.01',
        NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', ...env },
    })
    let out = '', err = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

type Answer = { status?: number; body?: string; headers?: Record<string, string>; cut?: boolean }

/** A local server that records each request and answers what `answer` says. cut ends the connection halfway through the body. */
async function listen(t: TestContext, answer: (url: URL, body: string) => Answer) {
  const seen: string[] = []
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req.setEncoding('utf8')) body += c
    const url = new URL(req.url!, 'http://127.0.0.1')
    seen.push(`${req.method} ${url.pathname}${url.search}`)
    const a = answer(url, body), text = a.body ?? ''
    res.writeHead(a.status ?? 200, { 'content-length': Buffer.byteLength(text), ...a.headers })
    if (a.cut) return res.write(text.slice(0, text.length / 2), () => res.destroy())
    res.end(text)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen }
}

const row = (table: string, value: unknown) => JSON.stringify({ table, row: value }) + '\n'
const exportOf = (t: TestContext, url: string) => python(t, [join(BACKUP, 'export.py')], { MEMORY_URL: url, MEMORY_BACKUP_TOKEN: 'test-token' })
const tables = (rows: number) => ({ body: JSON.stringify({ tables: [{ table: 'a', page: 2000, rows: 1 }, { table: 'b', page: 2000, rows }] }) })
const step = (table: string, ids: number[], more: Record<string, string> = {}) =>
  ({ body: ids.map((id) => row(table, { id })).join(''), headers: { 'x-rows': String(ids.length), ...more } })

test('export.py tries a failed step again, whatever way it failed', async (t) => {
  const bad: Answer[] = [{ status: 546, body: 'over the limit' }, { ...step('b', [1, 2]), cut: true }, { ...step('b', [1]), headers: { 'x-rows': '2' } }]
  const { url, seen } = await listen(t, (u) => {
    const table = u.searchParams.get('table')
    return !table ? tables(2) : table === 'a' ? step('a', [1]) : bad.shift() ?? step('b', [1, 2])
  })
  const r = await exportOf(t, url)
  assert.equal(r.code, 0, r.err)
  assert.equal(r.out, row('a', { id: 1 }) + row('b', { id: 1 }) + row('b', { id: 2 }))
  assert.equal(seen.filter((s) => s.includes('table=b')).length, 4)
  assert.match(r.err, /546/)
})

test('export.py gives up after a few tries, fails, and hands on none of the export', async (t) => {
  const { url, seen } = await listen(t, (u) => {
    const table = u.searchParams.get('table')
    return !table ? tables(2) : table === 'a' ? step('a', [1]) : { status: 546, body: 'over the limit' }
  })
  const r = await exportOf(t, url)
  assert.notEqual(r.code, 0)
  assert.equal(r.out, '', 'the rows of the tables before it would pass for a backup')
  assert.equal(seen.filter((s) => s.includes('table=b')).length, 4)
  assert.match(r.err, /b.*546/)
  assert.doesNotMatch(r.err, /Traceback/)
})

test('export.py does not repeat a request the function refused', async (t) => {
  const { url, seen } = await listen(t, () => ({ status: 401, body: 'no' }))
  const r = await exportOf(t, url)
  assert.notEqual(r.code, 0)
  assert.deepEqual([r.out, seen.length], ['', 1])
})

test('export.py goes on from the last row it got, and counts again before it calls a table short', async (t) => {
  let listed = 0
  const answer = (left: number) => (u: URL) => {
    const table = u.searchParams.get('table')
    if (!table) return tables(listed++ ? left : 3)
    if (table === 'a') return step('a', [1])
    return u.searchParams.get('after') === '["2"]' ? step('b', []) : step('b', [1, 2], { 'x-truncated': '1', 'x-next': '%5B%222%22%5D' })
  }
  // One of three rows was deleted meanwhile: what is there now came out.
  const one = await listen(t, answer(2))
  const fine = await exportOf(t, one.url)
  assert.equal(fine.code, 0, fine.err)
  assert.ok(one.seen.includes('GET /export?table=b&after=%5B%222%22%5D'), one.seen.join('\n'))
  // All three are still there, so a row is missing.
  listed = 0
  const two = await listen(t, answer(3))
  const short = await exportOf(t, two.url)
  assert.notEqual(short.code, 0)
  assert.equal(short.out, '')
  assert.match(short.err, /exported 2 of 3/)
})

/** A backup file as the nightly job makes it. */
async function sealed(t: TestContext, ndjson: string) {
  const dir = mkdtempSync(join(tmpdir(), 'clyde-sealed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const plain = join(dir, 'memory.ndjson.gz'), file = `${plain}.enc`
  writeFileSync(plain, gzipSync(ndjson))
  const code = await new Promise((resolve) => spawn('openssl', ['enc', '-aes-256-cbc', '-pbkdf2', '-iter', '600000', '-salt', '-pass', 'env:KEY', '-in', plain, '-out', file],
    { env: { ...process.env, KEY: 'drill' } }).on('close', resolve))
  assert.equal(code, 0)
  return file
}
const imports = (body: string) => ({ body: JSON.stringify({ imported: { a: body.split('\n').filter(Boolean).length }, skipped: { a: 1 } }) })
const RESTORE = join(BACKUP, 'restore.py')

test('restore.py without a target sends nothing and says what to pass', async (t) => {
  const { url, seen } = await listen(t, (_u, body) => imports(body))
  const file = await sealed(t, row('a', { id: 1 }))
  // MEMORY_URL unset, then set: another script's setting is no order to restore.
  for (const env of [{ MEMORY_URL: undefined }, { MEMORY_URL: url }]) {
    const r = await python(t, [RESTORE, file], env)
    assert.notEqual(r.code, 0)
    assert.match(r.err, /--to/)
    assert.doesNotMatch(r.err, /Traceback/)
  }
  assert.deepEqual(seen, [])
})

test('restore.py takes the live project only with one more flag', async (t) => {
  // target() decides from the arguments alone. The script itself is never run with the live address.
  const decide = (args: string[]) => python(t, ['-c', 'import sys; sys.path.insert(0, sys.argv[1]); import restore; print(restore.target(sys.argv[2:])[1])', BACKUP, ...args])
  for (const to of [LIVE, LIVE.toUpperCase().replace('HTTPS', 'https'), LIVE.replace('.co/', '.co./'), LIVE.replace('.supabase.co/functions/v1', '.functions.supabase.co'),
    'https://memory.heyclyde.me', 'https://heyclyde.me']) {
    const no = await decide(['x.enc', '--to', to])
    assert.notEqual(no.code, 0, to)
    assert.match(no.err, /--live/)
    const yes = await decide(['x.enc', '--to', to, '--live'])
    assert.deepEqual([yes.code, yes.out.trim()], [0, to], yes.err)
  }
  const local = await decide(['x.enc', '--to', 'http://127.0.0.1:1/'])
  assert.deepEqual([local.code, local.out.trim()], [0, 'http://127.0.0.1:1'], local.err)
  assert.notEqual((await decide(['x.enc', '--to', 'nowhere'])).code, 0)
})

test('restore.py sends every row to the target, and says what was left out', async (t) => {
  let got = ''
  const { url, seen } = await listen(t, (_u, body) => { got += body; return imports(body) })
  const text = row('a', { id: 1, body: 'two\u2028lines' }) + row('a', { id: 2 })
  const r = await python(t, [RESTORE, await sealed(t, text), '--to', url])
  assert.equal(r.code, 0, r.err)
  assert.equal(got, text)
  assert.deepEqual(seen, ['POST /api/v1/import'])
  assert.deepEqual(JSON.parse(r.out), { imported: { a: 2 }, skipped: { a: 1 } })
})

test('restore.py sends nothing of a file that is damaged, empty or under another key', async (t) => {
  const { url, seen } = await listen(t, (_u, body) => imports(body))
  // Over one request's worth, so a script that sent as it read would have sent some.
  const big = Array.from({ length: 600 }, (_, i) => row('a', { id: i, text: Buffer.alloc(12_000, `${i}-`).toString() })).join('')
  const cut = await sealed(t, big)
  truncateSync(cut, readFileSync(cut).length - 64)
  const cases: [string, Record<string, string>][] = [[cut, {}], [await sealed(t, ''), {}], [await sealed(t, big), { MEMORY_BACKUP_KEY: 'another' }]]
  for (const [file, env] of cases) {
    const r = await python(t, [RESTORE, file, '--to', url], env)
    assert.notEqual(r.code, 0)
    assert.doesNotMatch(r.err, /Traceback/)
  }
  assert.deepEqual(seen, [])
})

test('restore.py reads its file as a stream', async (t) => {
  let rows = 0
  const { url } = await listen(t, (_u, body) => { rows += body.split('\n').length - 1; return imports(body) })
  const file = await sealed(t, row('a', { text: 'x'.repeat(100_000) }).repeat(2_000))
  // The script as its own program, then the most memory it ever held. On Linux ru_maxrss starts at what this test's own
  // process held when it started Python, 200 MB file and all, so there it's VmHWM, which counts Python alone.
  const r = await python(t, ['-c', `import resource, runpy, sys
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
if sys.platform == "darwin":
    print(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss // 1048576)
else:
    print(next(int(l.split()[1]) for l in open("/proc/self/status") if l.startswith("VmHWM:")) // 1024)`, RESTORE, file, '--to', url])
  assert.equal(r.code, 0, r.err)
  assert.equal(rows, 2_000)
  const mb = Number(r.out.trim().split('\n').at(-1))
  assert.ok(mb < 100, `held ${mb} MB for a 200 MB backup`)
})

test('snapshot.py reads a table cut by size to its end', async (t) => {
  const entry = (id: number) => ({ id: `e${id}`, title: `E${id}`, pattern: 'p', authority: 'a', scope: 's', sensitivity: 'n', valid_from: null, project: null,
    body: '', evidence_kind: null, evidence: null })
  const { url, seen } = await listen(t, (u) => {
    if (u.pathname === '/export') {
      const table = u.searchParams.get('table')!, at = u.searchParams.get('after')
      if (table !== 'entry') return { headers: { 'x-rows': '0' } }
      const n = at ? Number(JSON.parse(at)[0]) : 0
      return { body: row('entry', entry(n + 1)), headers: { 'x-rows': '1', 'x-next': encodeURIComponent(JSON.stringify([String(n + 1)])), ...(n < 2 ? { 'x-truncated': '1' } : {}) } }
    }
    if (u.pathname.endsWith('/activity')) return { body: '{"days":[]}' }
    if (u.pathname.endsWith('/overview')) return { body: JSON.stringify({ counts: { entries: 3, links: 0, recalls: 0, events: 0, devices: 0 }, embeddings: { embedded: 0 }, health: { budget: { used: 0 } }, last: { hook: null, recall: null } }) }
    return { body: '{"items":[]}' }
  })
  const out = mkdtempSync(join(tmpdir(), 'clyde-snapshot-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const r = await python(t, [join(repoRoot(), 'memory', 'console', 'snapshot.py'), out], { MEMORY_URL: url })
  assert.equal(r.code, 0, r.err)
  assert.ok(existsSync(join(out, 'entries_0.json')))
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'entries_0.json'), 'utf8')).rows.map((e: { id: string }) => e.id), ['e1', 'e2', 'e3'])
  assert.equal(seen.filter((s) => s.includes('table=entry')).length, 3)
})

test('snapshot.py goes on after a full page that a redact left rows out of', async (t) => {
  // 2,000 rows gone through, 3 of them withheld, and not cut by size: more rows follow. An older function sends no x-next, only counts.
  for (const keyed of [true, false]) {
    const { url, seen } = await listen(t, (u) => {
      if (u.pathname === '/export') {
        const table = u.searchParams.get('table')!, second = u.searchParams.get('after') === '["2000"]' || u.searchParams.get('offset') === '2000'
        if (table !== 'link') return { headers: { 'x-rows': '0' } }
        const link = (i: number) => row('link', { src: `s${i}`, dst: 'd', type: 'relates' })
        return second ? { body: link(2001), headers: { 'x-rows': '1' } }
          : { body: Array.from({ length: 1997 }, (_, i) => link(i + 1)).join(''), headers: { 'x-rows': '2000', 'x-withheld': '3', ...(keyed ? { 'x-next': encodeURIComponent('["2000"]') } : {}) } }
      }
      if (u.pathname.endsWith('/activity')) return { body: '{"days":[]}' }
      if (u.pathname.endsWith('/overview')) return { body: JSON.stringify({ counts: { entries: 0, links: 1998, recalls: 0, events: 0, devices: 0 }, embeddings: { embedded: 0 }, health: { budget: { used: 0 } }, last: { hook: null, recall: null } }) }
      return { body: '{"items":[]}' }
    })
    const out = mkdtempSync(join(tmpdir(), 'clyde-snapshot-'))
    t.after(() => rmSync(out, { recursive: true, force: true }))
    const r = await python(t, [join(repoRoot(), 'memory', 'console', 'snapshot.py'), out], { MEMORY_URL: url })
    assert.equal(r.code, 0, r.err)
    assert.equal(JSON.parse(readFileSync(join(out, 'links_6.json'), 'utf8')).rows.at(-1).src, 's2001', 'the last page is in')
    assert.equal(seen.filter((s) => s.includes('table=link')).length, 2)
  }
})
