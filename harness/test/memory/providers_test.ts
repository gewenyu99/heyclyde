/** Which sign-in providers are on, as the function reads them from Supabase Auth: run with `deno test` against a stand-in fetch. */
import assert from 'node:assert/strict'
import { enabledProviders } from '../../../memory/supabase/functions/memory/oauth.ts'

Deno.test('an answer without a provider list is never cached, and never replaces the last list', async () => {
  const real = globalThis.fetch, clock = Date.now, was = Deno.env.get('MEMORY_OAUTH_PROVIDERS')
  let now = clock(), asked = 0, answer = () => new Response('{}', { status: 500 })
  Deno.env.delete('MEMORY_OAUTH_PROVIDERS')
  globalThis.fetch = (() => { asked++; return Promise.resolve(answer()) }) as typeof fetch
  Date.now = () => now
  const on = (external: Record<string, boolean>) => () => Response.json({ external })
  try {
    // Down with no list yet, then back: the very next call has the list.
    assert.deepEqual(await enabledProviders(), [])
    answer = on({ google: true, github: true, apple: true })
    assert.deepEqual(await enabledProviders(), ['google', 'github'])
    assert.equal(asked, 2)
    // A list is kept for a minute.
    assert.deepEqual(await enabledProviders(), ['google', 'github'])
    assert.equal(asked, 2)
    // After that, no answer, an answer that isn't JSON and one with no list all leave the last list standing.
    now += 61_000
    for (const bad of [() => new Response('{}', { status: 500 }), () => new Response('busy'), () => Response.json({}), () => { throw new TypeError('no network') }]) {
      answer = bad
      assert.deepEqual(await enabledProviders(), ['google', 'github'])
    }
    assert.equal(asked, 6)
    // A real answer replaces it, also when a provider was switched off.
    answer = on({ google: true, github: false })
    assert.deepEqual(await enabledProviders(), ['google'])
  } finally {
    globalThis.fetch = real
    Date.now = clock
    if (was !== undefined) Deno.env.set('MEMORY_OAUTH_PROVIDERS', was)
  }
})
