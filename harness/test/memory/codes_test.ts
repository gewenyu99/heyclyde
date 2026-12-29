/** How the function shows a name something gave itself, and what it counts a caller's address as: run with `deno test`. */
import assert from 'node:assert/strict'
import { clientKey } from '../../../memory/supabase/functions/memory/auth.ts'
import { codeFor, looksLikeCode, shownName } from '../../../memory/supabase/functions/memory/codes.ts'

const show = (name: string) => shownName(name, 'code-like', 'none')

const READ_AS_A_CODE: Record<string, string[]> = {
  'as it is printed': ['ACDE-FGHJ', 'acde fghj', 'A C D E F G H J'],
  'with letters of another alphabet': ['\u0410\u0421D\u0415-FG\u041DJ', '\u0391CD\u0395-FG\u0397J'],
  'with accents and marks': ['\u00C1CDE-FGHJ', 'A\u0332C\u0332D\u0332E\u0332-FGHJ'],
  'with characters nobody sees': ['A\u034FCDE-FGHJ', 'AC\u200BDE-FGHJ', 'A\uFE0FCDE FGHJ', 'AC\u3164DE-FGHJ'],
  'in other groups': ['AC-DE-FG-HJ', 'ACD-EFG-HJ', 'AC3DE FGH'],
  'joined to something else': ['codeAC3E-FGHJ', 'ACDE-FGH7x'],
}
for (const [how, names] of Object.entries(READ_AS_A_CODE)) {
  Deno.test(`a name is read the way a person reads it: ${how}`, () => assert.deepEqual(names.map(show), names.map(() => 'code-like')))
}

Deno.test('every code the function makes looks like one', async () => {
  for (let i = 0; i < 500; i++) assert.ok(looksLikeCode(await codeFor(crypto.randomUUID())))
})

Deno.test('a name with nothing to see in it is no name', () => {
  for (const name of ['', ' ', '\u3164', '\u115F\u1160', '\u200B\u2060', '\u2800', '\u034F']) assert.equal(show(name), 'none', JSON.stringify(name))
  assert.equal(show('Tea\u200B\u202Ehouse'), 'Teahouse', 'they go, and leave no gap')
  assert.equal(show('Tea\n\thouse'), 'Tea house')
})

Deno.test('ordinary names stay as they are', () => {
  for (const name of ['Claude', 'Claude Code', 'Claude Code (plugin:github)', 'ChatGPT', 'Codex', 'Gemini CLI', 'Antigravity', 'Grok', 'Cursor', 'VS Code', 'Create Agent', 'Fetch MCP',
    'Agent App', 'MCP Inspector', 'Claude Agent Package', 'React Agent', 'Meta AI', 'n8n', 'GPT 4', 'Zo\u00EB Caf\u00E9', '\u042F\u043D\u0434\u0435\u043A\u0441 \u0410\u043B\u0438\u0441\u0430',
    '\u0928\u092E\u0938\u094D\u0924\u0947', '\u5927\u7CEF', 'macbook-pro', 'office-mac-mini', 'DESKTOP-4F7K2QX', 'build-server-04', "Ada's MacBook Pro", 'ip-172-31-44-55', 'Mac Mini M4',
    'raspberrypi', '3f2a9c4d7e5a', 'C02XK3F7JG5H']) assert.equal(show(name), name)
})

Deno.test('one network is one caller, however its address is written', async () => {
  const key = (ip: string) => clientKey(new Request('http://x/', { headers: { 'x-forwarded-for': ip } }))
  const same = async (ips: string[], want: string) => { for (const ip of ips) assert.equal(await key(ip), want, ip) }
  await same(['2001:db8::1', '2001:db8::2:1', '2001:db8::9:8:7:6', '2001:DB8:0:0:1:2:3:4', '2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8::192.0.2.1'], '2001:db8:0:0::/64')
  await same(['2001:db8:0:7::1', '2001:db8:0:7:aaaa::', '2001:db8::7:1:2:3:4'], '2001:db8:0:7::/64')
  // One with four groups written out keeps the key it always had.
  await same(['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::5'], '2001:db8:1:2::/64')
  await same(['::1'], '0:0:0:0::/64')
  await same(['203.0.113.9', '::ffff:203.0.113.9', '::ffff:cb00:7109'], '203.0.113.9')
  assert.equal(await key(''), '')
})
