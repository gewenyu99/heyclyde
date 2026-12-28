/**
 * Tier 1: memory's Cloudflare Worker (memory/proxy/worker.js), with fetch stubbed. R38 (#42): the country headers the function
 * trusts for the blocked-country checks come from request.cf, never from the client.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import worker from '../../memory/proxy/worker.js'

test('the Worker overwrites country headers from request.cf', async () => {
  const seen: Headers[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    seen.push(new Headers(init.headers))
    return new Response('ok')
  }) as typeof fetch
  try {
    const req = new Request('https://memory.heyclyde.me/mcp', { method: 'POST', body: '{}', headers: { 'cf-ipcountry': 'US', 'cf-region-code': 'ON', 'cf-connecting-ip': '203.0.113.9' } })
    Object.defineProperty(req, 'cf', { value: { country: 'DE', regionCode: 'BE' } })
    await worker.fetch(req, { PROXY_SECRET: 'test-secret' })
    const bare = new Request('https://memory.heyclyde.me/mcp', { method: 'POST', body: '{}', headers: { 'cf-ipcountry': 'US', 'cf-region-code': 'ON' } })
    await worker.fetch(bare, { PROXY_SECRET: 'test-secret' })
  } finally {
    globalThis.fetch = real
  }
  assert.equal(seen[0].get('cf-ipcountry'), 'DE')
  assert.equal(seen[0].get('cf-region-code'), 'BE')
  assert.equal(seen[0].get('x-memory-client'), '203.0.113.9')
  assert.equal(seen[0].get('x-memory-proxy'), 'test-secret')
  // No request.cf: the client's own claims are dropped, not passed on.
  assert.equal(seen[1].get('cf-ipcountry'), null)
  assert.equal(seen[1].get('cf-region-code'), null)
})

test("a browser at the address of the owner's data lands on its page, and a call with a token goes to the function", async () => {
  const seen: string[] = [], real = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    seen.push(String(url))
    return Response.json({ requests: [] })
  }) as typeof fetch
  const ask = (path: string, headers: Record<string, string>) => worker.fetch(new Request(`https://heyclyde.me${path}`, { headers }), { PROXY_SECRET: 'test-secret' })
  try {
    for (const page of ['/access', '/cleanup']) {
      const r = await ask(`/me${page}`, { accept: 'text/html' })
      assert.deepEqual([r.status, r.headers.get('location'), r.headers.get('cache-control')], [302, page, 'no-store'])
      const shell = await ask(page, { accept: 'text/html' })
      assert.equal(shell.status, 200)
      assert.doesNotMatch(String(shell.headers.get('content-security-policy')), /unsafe-inline/)
    }
    assert.deepEqual(seen, [], 'neither asks the function for anything')
    assert.equal((await ask('/me/cleanup', { accept: 'text/html', authorization: 'Bearer x' })).status, 200)
    assert.equal((await ask('/me/cleanup/archive', { accept: 'text/html' })).status, 200)
  } finally {
    globalThis.fetch = real
  }
  assert.deepEqual(seen.map((u) => new URL(u).pathname.replace(/^.*(?=\/me\/)/, '')), ['/me/cleanup', '/me/cleanup/archive'])
})
