/** The receipts behind the approval cards' buttons, with no database: what one is bound to, what happens to one that was changed, and that a
 * server without a key signs and accepts nothing. Run with `deno test`. */
import assert from 'node:assert/strict'
import { agentNames as folded } from '../../../memory/supabase/functions/memory/agent-names.ts'
import { canSign, type Claims, KINDS, NoReceiptKey, readReceipt, RECEIPT_TAG, signReceipt } from '../../../memory/supabase/functions/memory/card-receipt.ts'
import { hostedCallback } from '../../../memory/supabase/functions/memory/oauth.ts'
import { agentNames } from '../../../memory/proxy/agent-names.js'
import { NOT_HOSTED } from './callbacks.ts'

const KEYS = ['MEMORY_CARD_APPROVAL_SECRET', 'SUPABASE_SERVICE_ROLE_KEY', 'MEMORY_CARD_RECEIPT_SECRET']
async function withKeys(set: Record<string, string>, fn: () => Promise<void>) {
  const was = KEYS.map((k) => [k, Deno.env.get(k)] as const)
  for (const k of KEYS) k in set ? Deno.env.set(k, set[k]) : Deno.env.delete(k)
  try {
    await fn()
  } finally {
    for (const [k, v] of was) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
  }
}
const claims = (more: Partial<Claims> = {}): Claims => ({
  owner_id: crypto.randomUUID(), app: 'oauth:app-1', kind: 'redact_cancel', target_id: crypto.randomUUID(), expected_hash: 'a'.repeat(64), exp: 2_000_000_000, jti: crypto.randomUUID(), ...more,
})

Deno.test('a receipt reads back as what was signed, for every kind', () => withKeys({ MEMORY_CARD_APPROVAL_SECRET: 'k1' }, async () => {
  assert.equal(RECEIPT_TAG, 'clyde-card-approval-v1')
  for (const kind of KINDS) {
    const c = claims({ kind, target_id: 'büro-mac' })
    assert.deepEqual(await readReceipt(await signReceipt(c)), c)
  }
}))

Deno.test('a card can only say no', async () => {
  assert.deepEqual([...KINDS], ['access_request_reject', 'access_join_reject', 'access_group_reject', 'forget_cancel', 'redact_cancel'])
  await withKeys({ MEMORY_CARD_APPROVAL_SECRET: 'k1' }, async () => {
    for (const kind of ['access_group_confirm', 'access_request_approve', 'access_join_approve', 'access_group_members', 'principal_unblock', 'principal_tags', 'forget_confirm', 'redact_confirm', 'amnestics_revert', 'forgotten_restore', 'archive_quarantine', 'in_chat_yes']) {
      assert.equal(await readReceipt(await signReceipt(claims({ kind: kind as never }))), null, kind)
    }
  })
})

Deno.test('no key: nothing is signed, nothing is accepted, and no literal stands in for one', async () => {
  let good = ''
  await withKeys({ MEMORY_CARD_APPROVAL_SECRET: 'k1' }, async () => { good = await signReceipt(claims()) })
  // No other secret of the server's stands in for this one.
  for (const set of [{}, { SUPABASE_SERVICE_ROLE_KEY: 'k1' }, { MEMORY_CARD_RECEIPT_SECRET: 'k1' }, { MEMORY_CARD_APPROVAL_SECRET: '', SUPABASE_SERVICE_ROLE_KEY: '  ' }] as Record<string, string>[]) {
    await withKeys(set, async () => {
      assert.equal(canSign(), false)
      await assert.rejects(signReceipt(claims()), NoReceiptKey)
      await assert.rejects(readReceipt(good), NoReceiptKey)
    })
  }
  for (const guess of ['clyde-card-vote-v1', 'clyde-card-approval-v1']) {
    await withKeys({ MEMORY_CARD_APPROVAL_SECRET: guess }, async () => assert.equal(await readReceipt(good), null))
  }
})

Deno.test('a changed, cut, swapped or made-up receipt is none', () => withKeys({ MEMORY_CARD_APPROVAL_SECRET: 'k1' }, async () => {
  const c = claims(), good = await signReceipt(c), [body, sig] = good.split('.')
  const pack = (v: unknown) => btoa(JSON.stringify(v)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  const parts = JSON.parse(atob(body.replaceAll('-', '+').replaceAll('_', '/')))
  for (let i = 0; i < parts.length; i++) {
    const v = [...parts]
    v[i] = i === 5 ? v[i] + 1 : i === 2 ? 'forget_cancel' : i === 6 || i === 0 || i === 3 ? crypto.randomUUID() : 'b'.repeat(64)
    assert.equal(await readReceipt(`${pack(v)}.${sig}`), null, `part ${i} changed`)
  }
  const other = await signReceipt(claims())
  for (const bad of [undefined, null, '', 7, {}, good.slice(0, -1), good + 'A', body, `.${sig}`, `${body}.${'A'.repeat(43)}`, `${body}.${other.split('.')[1]}`, ` ${good}`]) assert.equal(await readReceipt(bad), null, String(bad))
  await withKeys({ MEMORY_CARD_APPROVAL_SECRET: 'k2' }, async () => assert.equal(await readReceipt(good), null, 'another server\'s key'))
}))

Deno.test('Clyde for Orca holds itself to what the website says of agent names, written down in the plugin', () => {
  const cases = JSON.parse(Deno.readTextFileSync(new URL('../../../plugins/orca/tests/names.json', import.meta.url))) as { names: string[]; max?: number; text: string }[]
  assert.ok(cases.length > 15)
  for (const { names, max, text } of cases) for (const fold of [agentNames, folded]) assert.equal(fold(names).text(max), text, JSON.stringify([names, max]))
})

Deno.test('a hosted chat is one of the exact callbacks Claude and ChatGPT sign in through, and nothing else', () => {
  for (const uri of ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/Ab_9-x']) assert.equal(hostedCallback(uri), true, uri)
  for (const uri of NOT_HOSTED) assert.equal(hostedCallback(uri), false, uri)
})

Deno.test('the cards fold agent names exactly as the website does', () => {
  const id = (n: number) => `paseo-${String(n).padStart(32, 'a')}`, uuid = crypto.randomUUID()
  for (const list of [[], ['ann'], [id(1)], [id(1), id(2)], ['ann', 'bob', id(1), id(2), id(1)], ['a', 'b', 'c', 'd', 'e', 'f', 'g'], [uuid], ['x', uuid, id(3)], ['studio-coach', `codex:${uuid}`, '']]) {
    const [a, b] = [folded(list), agentNames(list)]
    assert.deepEqual([a.named, a.auto, a.label], [b.named, b.auto, b.label])
    for (const max of [undefined, 0, 2, 5]) assert.equal(a.text(max), b.text(max), JSON.stringify([list, max]))
  }
})
