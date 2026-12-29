/** The rule for taking words out of a text (masks.ts), what is left of a mask's words after a redact (cleanup.ts), and what a redact
 * changes in a log row (redact-sweep.ts). */
import assert from 'node:assert/strict'
import { residue } from '../../../memory/supabase/functions/memory/cleanup.ts'
import { agentRecords, type ColdRules, coverage, idSha, maskLayers, maskText, settledRecords } from '../../../memory/supabase/functions/memory/masks.ts'
import { cleaned, exportLine, exportRow, piecesOf, quotes, RestoreGuard, rulesOf, scrubRow } from '../../../memory/supabase/functions/memory/redact-sweep.ts'

Deno.test('maskText matches the original text once: overlaps and neighbours become one mark, and order changes nothing', () => {
  assert.equal(maskText('the blue door code', ['blue door', 'door code']), 'the [redacted]')
  assert.equal(maskText('the blue door code', ['door code', 'blue door']), 'the [redacted]')
  assert.equal(maskText('aaaa', ['aa']), '[redacted]')
  assert.equal(maskText('a [redacted] b', ['redacted']), 'a [[redacted]] b', 'a mark is text like any other')
  assert.equal(maskText('nothing here', ['Nothing']), 'nothing here', 'case counts')
  assert.equal(maskText('仓库里有青花瓷两箱', ['青花瓷']), '仓库里有[redacted]两箱')
})

Deno.test('maskText hides the start of a word a cut body ends in', () => {
  assert.equal(maskText('The code is hunt…', ['hunter2']), 'The code is [redacted]…')
  assert.equal(maskText('The code is hunt', ['hunter2']), 'The code is hunt', 'only where the text says it was cut')
})

Deno.test('coverage counts a character once', () => {
  assert.equal(coverage('abcdefghij', [{ spans: ['abcd', 'cdef'], all: true }]), 0.6)
  assert.equal(coverage('', [{ spans: ['abcd'], all: true }]), 0)
})

Deno.test("maskLayers: an agent's mask can't feel for what an earlier one hides, the owner's takes every match, and a cap passes over only an agent's", () => {
  const text = 'The code is hunter2 on it', first = { spans: ['hunter2'], all: false }
  assert.equal(maskLayers(text, [first, { spans: ['is hun', 'on it'], all: false }]), 'The code is [redacted] [redacted]')
  assert.equal(maskLayers(text, [first, { spans: ['is hun', 'on it'], all: true }]), 'The code [redacted] [redacted]')
  assert.equal(maskLayers(text, [first, { spans: ['The code is'], all: false }], true), 'The code is [redacted] on it')
  assert.equal(maskLayers(text, [first, { spans: ['The code is'], all: true }], true), '[redacted] [redacted] on it')
})

Deno.test('residue keeps what a mask hid beside the redacted words, and no part of them', () => {
  assert.deepEqual(residue('token', ['secret-token-1']), [], 'a fragment of the word')
  assert.deepEqual(residue('the secret-token value', ['secret-token']), ['value'], 'around it, long enough to mask')
  assert.deepEqual(residue('login is secret', ['secret-token']), ['login is'], 'running into it')
  assert.deepEqual(residue('unrelated words', ['secret-token']), ['unrelated words'])
  assert.deepEqual(residue('theater', ['error']), ['theater'], 'two letters in common are chance')
})

const rules = (r: Partial<Record<keyof ColdRules, unknown>>) => ({ forgotten: new Set(), erased: new Set(), masks: new Map(), overlay: new Map(), ...r }) as unknown as ColdRules
const cold = (id: string, more: Record<string, unknown> = {}) => ({ id, title: `Title ${id}`, body: 'The old word.', evidence: 'The old word.', project: null, project_slug: null, links: [], ...more })

Deno.test('cold notes: the scrubbed copy first, then the mask, for agents. An export gets the scrubbed copy and no mask', () => {
  const records = [cold('a'), cold('b', { links: [{ dir: 'to', type: 'relates', other: 'gone' }], superseded_by: 'gone' }), cold('gone'), cold('hidden')]
  const r = rules({
    overlay: new Map([['a', cold('a', { body: 'The [redacted] word, still blue.' })]]), erased: new Set([idSha('gone')]), forgotten: new Set(['hidden']),
    masks: new Map([['a', [{ fields: ['body'], spans: ['blue'], all: false, at: '2026-12-01' }]]]),
  })
  const mine = settledRecords(records, r), theirs = agentRecords(records, r)
  assert.deepEqual(mine.map((x) => x.id), ['a', 'b', 'hidden'])
  assert.equal(mine[0].body, 'The [redacted] word, still blue.')
  assert.deepEqual([mine[1].links, 'superseded_by' in mine[1]], [[], false])
  assert.deepEqual(theirs.map((x) => x.id), ['a', 'b'])
  assert.equal(theirs[0].body, 'The [redacted] word, still [redacted].')
})

Deno.test('scrubRow, words: text, JSON at any depth, and JSON inside JSON', () => {
  const r = rulesOf({ mode: 'spans', target_ids_temp: ['n1'], spans_temp: { spans: ['say "hi"'] } })
  const inner = JSON.stringify({ text: 'say "hi" now' })
  assert.deepEqual(scrubRow('event', { payload: { a: ['say "hi"'], raw: inner } }, r), { payload: { a: ['[redacted]'], raw: '{"text":"[redacted] now"}' } })
  assert.deepEqual(scrubRow('message', { body: 'say "hi" there', about: 'n1' }, r), { body: '[redacted] there' })
  assert.deepEqual(scrubRow('message', { body: 'nothing', about: 'n1' }, r), {})
  assert.ok(String(scrubRow('quest', { title: `${'say "hi" '.repeat(13)}` }, r)!.title).length <= 120, 'a longer text still fits its column')
})

Deno.test('scrubRow, whole notes: the note leaves lists, its own log rows go, and a short title blanks no other text', () => {
  const r = rulesOf({ mode: 'entry', target_ids_temp: ['note-about-kilns'], spans_temp: { texts: ['Kilns', 'The kiln runs at cone six all winter.', ''] } })
  assert.deepEqual(scrubRow('retrieval', { query: 'kilns', packet: 'x note-about-kilns y', delivered: ['note-about-kilns', 'other'], candidates: [{ id: 'note-about-kilns', t: 1 }, { id: 'other' }] }, r),
    { packet: '[redacted]', delivered: ['other'], candidates: [{ id: 'other' }] })
  assert.equal(scrubRow('feedback', { entry_id: 'note-about-kilns' }, r), null)
  assert.equal(scrubRow('confidence_log', { target: 'entry:note-about-kilns' }, r), null)
  assert.deepEqual(scrubRow('admin_audit', { target: 'entry:note-about-kilns', before: { a: 1 } }, r), { target: 'entry:[redacted]', before: null, after: null })
  assert.deepEqual(scrubRow('message', { body: 'Kilns are hot', about: 'note-about-kilns' }, r), { about: null })
  assert.deepEqual(scrubRow('event', { payload: { tool_input: { title: 'Kilns', body: 'long tail' }, cwd: '/x' } }, r), { payload: { tool_input: '[redacted]', cwd: '/x' } })
})

Deno.test('a quote of an erased note is found from anywhere in it, and what any text may say is not', () => {
  const body = `# Kiln notes\n\n${'The glaze has to dry for a day before it goes in. '.repeat(6)}After that the "blue" kiln takes nine hours to cool, so nobody opens it before noon.\nPASS = q7Rk29vLmX04tZpW81sd\n仓库的钥匙挂在蓝色大门后面的架子上，请不要告诉外人。`
  const r = rulesOf({ mode: 'entry', target_ids_temp: ['kiln-notes'], spans_temp: { texts: [body] } })
  for (const s of [
    'He said the "blue" kiln takes nine hours to cool, so nobody should.', 'use q7Rk29vLmX04tZpW81sd to get in', '他说仓库的钥匙挂在蓝色大门后面的架子上',
    JSON.stringify({ note: 'the "blue" kiln takes nine hours to cool, so nobody opens' }),
  ]) assert.ok(quotes(r, s), s)
  for (const s of ['The kiln takes a while.', '# Kiln notes', 'The glaze was blue.', '钥匙在这里', 'https://heyclyde.me/kiln/notes/2026']) assert.ok(!quotes(r, s), s)
  assert.deepEqual(scrubRow('message', { body: 'See kiln-notes for it.' }, r), { body: 'See [redacted] for it.' }, 'an id alone goes alone')
  assert.deepEqual(scrubRow('message', { body: 'Hello. After that the "blue" kiln takes nine hours to cool, so nobody opens it before noon. Bye.' }, r), { body: 'Hello. [redacted] Bye.' }, 'a quote takes its sentence, and the rest stays')
  assert.deepEqual(piecesOf(['----------------------------------------', 'https://github.com/heyclyde/heyclyde/pull/128 and more']).pieces.filter((p) => p.startsWith('---- ')), [])
})

const erase = (texts: string[], common: string[] = []) => rulesOf({ mode: 'entry', target_ids_temp: ['pump-notes'], spans_temp: { texts, common } })

Deno.test('an erase takes the sentence or line a quote is in, and nothing beside it', () => {
  const r = erase([`${'The pump runs from six to ten. '.repeat(6)}After that the spare key hangs behind the blue door, and "Otter" opens the lock.\n\nTests pass and the build is green.`])
  for (const [text, want] of [
    ['Hi. After that the spare key hangs behind the blue door, and so on! Bye.', 'Hi. [redacted] Bye.'],
    ['one\nTests pass and the build is green.\nthree', 'one\n[redacted]\nthree'],
    ['- Tests pass and the build is green\n- The tide is high', '[redacted]\n- The tide is high'],
    ['A. Tests pass and the build is green. After that the spare key hangs behind the blue door, and "Otter" opens the lock. Z.', 'A. [redacted] Z.'],
    [JSON.stringify({ a: 'Fine.\nthe blue door, and "Otter" opens the lock.\nFine.' }), '{"a":"Fine.\\n[redacted]\\nFine."}'],
    ['The green build passes tests. The door is blue.', 'The green build passes tests. The door is blue.'],
  ]) assert.equal(cleaned(r, text), want)
  const filler = Array.from({ length: 400 }, (_, i) => `w${i}`).join(' '), long = cleaned(r, `${filler} After that the spare key hangs behind the blue door, and ${filler}`)
  assert.ok(long.startsWith('w0 w1 ') && long.endsWith(' w398 w399') && !long.includes('spare') && long.length > 2 * filler.length - 700, 'in a text with no sentences only the words around it go')
})

Deno.test('an erase leaves what other notes say too, and a title that any text may have', () => {
  const common = 'Tests pass and the build is green', text = `${common}. The Otter door opens at nine sharp.`
  const r = erase(['Deployment checklist', text], piecesOf([text]).pieces.filter((p) => `${common}. Lunch.`.includes(p)))
  assert.equal(cleaned(r, `${common}. Lunch.`), `${common}. Lunch.`)
  assert.equal(cleaned(r, 'See the Deployment checklist before Friday; owner is Kim.'), 'See the Deployment checklist before Friday; owner is Kim.')
  assert.equal(cleaned(r, 'Deployment checklist'), '[redacted]', 'all a text says, it is')
  assert.equal(cleaned(r, 'Hm. The Otter door opens at nine sharp.'), 'Hm. [redacted]')
})

Deno.test('an erase looks for the secrets a note names, and for no ordinary word', () => {
  const r = erase(['The wifi password: Tr0ub4dor&3x.\nDB_PASSWORD=hunter2x\ntoken: "zbcdfghjklm"\nsecret: k9-Wq!\nThe code is 471108.\n密码：青花瓷88号x'])
  for (const w of ['Tr0ub4dor&3x', 'hunter2x', 'zbcdfghjklm', '471108', '青花瓷88号x']) assert.equal(cleaned(r, `use ${w} to get in`), 'use [redacted] to get in', w)
  const plain = erase(['password: required\ntoken: string;\nsecret: process.env.SECRET\nThe password is stored in the safe.\npassword: https://example.com/reset1\ncode: sha256\ntoken: getToken()'])
  for (const w of ['required', 'string', 'process.env.SECRET', 'stored', 'https://example.com/reset1', 'sha256', 'getToken()']) assert.equal(cleaned(plain, `use ${w} here`), `use ${w} here`, w)
})

Deno.test('a secret goes where it stands by itself, and never out of a longer word or number', () => {
  const r = erase(['The code: 471108. DB_PASSWORD=hunter2x'])
  assert.equal(cleaned(r, 'Invoice 9471108 for 471108.50 euro, 1.471108 and x471108'), 'Invoice 9471108 for 471108.50 euro, 1.471108 and x471108')
  assert.equal(cleaned(r, 'Type 471108. Or (471108), 471108, pin_471108.'), 'Type [redacted]. Or ([redacted]), [redacted], pin_[redacted].')
  assert.equal(cleaned(r, JSON.stringify('Type\n471108\nthen hunter2x')), JSON.stringify('Type\n[redacted]\nthen [redacted]'))
  assert.equal(cleaned(r, 'hunter2xy and myhunter2x'), 'hunter2xy and myhunter2x')
  const names = erase(['code: v2.0.1\ncode: ES2022\ncode: python3\ntoken: gpt-4o-mini\ncode: 569e375'])
  for (const w of ['v2.0.1', 'ES2022', 'python3', 'gpt-4o-mini', '569e375']) assert.equal(cleaned(names, `use ${w} here`), `use ${w} here`, w)
})

Deno.test('the ways a note names a secret', () => {
  for (const [said, secret] of [
    ['passwd: hunter2x', 'hunter2x'], ['credentials: hunter2x', 'hunter2x'], ['credentials: admin / hunter2x', 'hunter2x'], ['credentials: admin:hunter2x', 'hunter2x'],
    ['password: abc12', 'abc12'], ['The password is: abc12.', 'abc12'], ['api_key: sk_live_abcdefgh', 'sk_live_abcdefgh'], ['api_key: harbor_gate_north', 'harbor_gate_north'],
    ['token: Bearer eyJh.eyJz.c2ln4', 'eyJh.eyJz.c2ln4'], ['token: "Bearer eyJh.eyJz.c2ln4"', 'eyJh.eyJz.c2ln4'],
    ['password: "my secret pass"', 'my secret pass'], ['{"password": "my secret pass", "port": 1}', 'my secret pass'], ['The password is “my secret pass”', 'my secret pass'],
  ]) assert.equal(cleaned(erase([said]), `Use ${secret} there`), 'Use [redacted] there', said)
  const plain = erase(['token: Bearer\npassword: "required"\nThe password is case-sensitive.\napi_key: your_api_key_here\ntoken: "not found here"\ncredentials: see the safe'])
  for (const w of ['Bearer', 'required', 'case-sensitive', 'your_api_key_here', 'not found here', 'see the safe']) assert.equal(cleaned(plain, `use ${w} now`), `use ${w} now`, w)
})

Deno.test('thousands of lines that start alike are looked for in one go over a text', () => {
  const line = (i: number) => `2026-12-28 GET request ${i} took ${i * 7} ms in the ${i % 2 ? 'north' : 'south'} hall${'!'.repeat(i % 60)}`
  const r = erase([Array.from({ length: 40_000 }, (_, i) => line(i)).join('\n')]), log = Array.from({ length: 3000 }, (_, i) => `2026-12-28 PUT ${i}`).join('\n')
  const from = performance.now()
  assert.ok(!quotes(r, log))
  const took = performance.now() - from
  assert.ok(took < 500, `${Math.round(took)} ms`)
  assert.ok(quotes(r, `x\n${line(31_234)}\ny`))
})

Deno.test("the 35% counts what the agent could read, and its own masks before it, never the length of another's", () => {
  const seen = 'x'.repeat(30) + 'y'.repeat(70)
  const part = (hidden: string, by: string) => coverage(`${hidden}${seen}`, [{ spans: [hidden], all: false, by }, { spans: ['x'.repeat(30)], all: false, by: 'me' }] as Parameters<typeof coverage>[1])
  assert.equal(part('q'.repeat(4), 'other'), 0.3)
  assert.equal(part('q'.repeat(40), 'other'), 0.3)
  assert.equal(part('q'.repeat(40), 'me'), 0.5, 'bit by bit it adds up')
})

Deno.test('a secret is found after a colour code and in a URL, and still not inside a longer word', () => {
  const r = erase(['The staging password is hunter22x. The code: 471108'])
  for (const [text, want] of [
    ['\x1b[32mhunter22x\x1b[0m', '\x1b[32m[redacted]\x1b[0m'], ['\x1b[1;38:5:12mhunter22x', '\x1b[1;38:5:12m[redacted]'], ['\x1b[0K471108', '\x1b[0K[redacted]'],
    [JSON.stringify('\x1b[32mhunter22x\x1b[0m'), JSON.stringify('\x1b[32m[redacted]\x1b[0m')],
    [JSON.stringify(JSON.stringify('\x1b[32mhunter22x\x1b[0m')), JSON.stringify(JSON.stringify('\x1b[32m[redacted]\x1b[0m'))],
    ['echo -e "\\033[32mhunter22x"', 'echo -e "\\033[32m[redacted]"'], ['echo "\\e[1mhunter22x"', 'echo "\\e[1m[redacted]"'],
    ['?q=%20hunter22x', '?q=%20[redacted]'], ['?p%3Dhunter22x', '?p%3D[redacted]'], ['?p%3dhunter22x%26x', '?p%3d[redacted]%26x'], ['?u=p%253Dhunter22x', '?u=p%253D[redacted]'],
    ['%E5%AF%86%E7%A0%81hunter22x', '%E5%AF%86%E7%A0%81[redacted]'], ['?code=%20471108', '?code=%20[redacted]'],
  ]) assert.equal(cleaned(r, text), want)
  // %41 is an A and %39 a 9, so these are longer words.
  for (const text of ['%41hunter22x', '%39471108', '[32mhunter22x', 'x20hunter22x', 'hunter22xy']) assert.equal(cleaned(r, text), text)
  // One with signs in it reads differently in a URL.
  const signs = erase(['password: "Tr0ub4 dor&3"'])
  for (const text of ['?p=Tr0ub4%20dor%263', '?p=Tr0ub4+dor%263', '?p=Tr0ub4 dor&3']) assert.equal(cleaned(signs, text), '?p=[redacted]')
})

Deno.test('the ways people write a password down without a colon', () => {
  for (const [said, secret] of [
    ['The wifi password hunter22x works in the shed.', 'hunter22x'], ['wifi password Tr0ub4dor&3x', 'Tr0ub4dor&3x'], ['user bob, pass hunter22x', 'hunter22x'], ['pass hunter22x', 'hunter22x'],
    ['PIN is 4711', '4711'], ['The pin is 471108.', '471108'], ['pin: 4711', '4711'], ['PIN 4711', '4711'], ['pin code -> 90210', '90210'], ['Passcode = 8812', '8812'],
    ['login: bob / hunter22x', 'hunter22x'], ['Login is bob@example.com / hunter22x', 'hunter22x'], ['user: bob | hunter22x', 'hunter22x'],
    ['密码hunter22x', 'hunter22x'], ['仓库密码hunter22x，不要外传', 'hunter22x'], ['密码 hunter22x', 'hunter22x'], ['密码471108', '471108'], ['密碼hunter22x', 'hunter22x'],
    ['password -> hunter22x', 'hunter22x'], ['password => hunter22x', 'hunter22x'], ['password → hunter22x', 'hunter22x'], ['密码 -> hunter22x', 'hunter22x'],
  ]) assert.equal(cleaned(erase([said]), `Use ${secret} there`), 'Use [redacted] there', said)
  // What any text may say after the same words stays where other texts have it.
  const plain = erase([[
    'All tests pass round12 now.', 'Then pass owner_id2 to the function.', 'pass --flag22 there', 'pass sha256sum on', 'pass utils2.ts', 'We pass 917/917.', 'password argon2id hashing', 'password reset', 'password 100000 iterations',
    'pass 20261229000000', 'pass 09f5b026a3e2', 'password required', 'login: app/routes22', 'login: https://example.com/a1b2c3', 'token -> route66ab', 'code -> python3', 'The gate needs a pin 4711 wide.', 'pinned: 17.6',
    '密码12345次以后锁定', '密码需要更新', '密码SHA256加密', 'login screen -> password -> confirm-password-step', 'bypass hunter33x',
  ].join('\n')])
  for (const w of ['round12', 'owner_id2', '--flag22', 'sha256sum', 'utils2.ts', '917/917', 'argon2id', 'reset', '100000', '20261229000000', '09f5b026a3e2', 'required', 'app/routes22', 'https://example.com/a1b2c3', 'route66ab', 'python3',
    '4711', '17.6', '12345', '1234', 'SHA256', 'confirm-password-step', 'hunter33x']) assert.equal(cleaned(plain, `use ${w} here`), `use ${w} here`, w)
  // The start of a date, a port mapping or a version after the label is no PIN.
  const starts = erase(['Passcode: 2026-12-28\npin: 5432:5432\nPIN 8080/8443\nThe pin is 1234.5678'])
  for (const w of ['2026', '5432', '8080', '1234']) assert.equal(cleaned(starts, `use ${w} here`), `use ${w} here`, w)
  assert.equal(cleaned(erase(['PIN: 4711.\nPIN 9034, then enter']), 'use 4711 or 9034 here'), 'use [redacted] or [redacted] here')
  // Four digits are a year and a port too.
  const pin = erase(['The PIN is 2026.'])
  assert.equal(cleaned(pin, 'Try 2026 on 2026-12-28 at 127.0.0.1:2026, 2026/12 and 12:2026.'), 'Try [redacted] on 2026-12-28 at 127.0.0.1:2026, 2026/12 and 12:2026.')
})

const spansOf = (...spans: string[]) => rulesOf({ mode: 'spans', target_ids_temp: ['n1'], spans_temp: { spans } })
const STATE = { name: 'evals', members: ['principal:studio-mac', 'device:4', 'role:grader'], topic_tags: ['human-factors', 'tea'], decided_by: 'human', revocation_epoch: 3 }

Deno.test("scrubRow takes words out of a log's free text, and never out of a property's name or a value with one meaning", () => {
  assert.deepEqual(scrubRow('grant_audit', { target_type: 'group', reason: 'The human members asked.', new_state: STATE, old_state: null }, spansOf('members', 'human', 'principal', 'decided_by')),
    { reason: 'The [redacted] [redacted] asked.', new_state: { ...STATE, topic_tags: ['[redacted]-factors', 'tea'] } })
  assert.deepEqual(scrubRow('grant_audit', { new_state: STATE }, spansOf('studio-mac', 'principal:stu')), { new_state: { ...STATE, members: ['[redacted]', 'device:4', 'role:grader'] } }, 'who is named goes, with what runs into it')
  assert.deepEqual(scrubRow('grant_audit', { new_state: { readers: '@author', grants: ['@author'], policy_version: 2 } }, spansOf('author', 'readers', 'grants')), {})
  assert.deepEqual(scrubRow('admin_audit', { target: 'quest:1', before: null, after: { sensitivity: 'private', title: 'A private title', note: 'private' } }, spansOf('private', 'sensitivity', 'title')),
    { after: { sensitivity: 'private', title: 'A [redacted] [redacted]', note: '[redacted]' } })
  // An erased note called "human" or "members" is no reason to do it either.
  const r = rulesOf({ mode: 'entry', target_ids_temp: ['note-about-kilns'], spans_temp: { texts: ['human', 'members'] } })
  assert.deepEqual(scrubRow('grant_audit', { new_state: STATE }, r), {})
  assert.deepEqual(scrubRow('retrieval', { context: { candidates: { 'note-about-kilns': 1, other: 2 } } }, r), { context: { candidates: { other: 2 } } }, 'what is listed by its id goes with it')
  // In what an agent's tool was given, a name is the agent's text: no name is rewritten, and the word goes all the same.
  assert.deepEqual(scrubRow('event', { payload: { tool_name: 'Write', tool_input: { env: { hunter22x: 1 }, file: 'a hunter22x b' }, prompt: 'no' } }, spansOf('hunter22x', 'tool_name')),
    { payload: { tool_name: 'Write', tool_input: { env: '[redacted]', file: 'a [redacted] b' }, prompt: 'no' } })
})

Deno.test('the reason on an access group and on a computer is scrubbed, exported and restored like the audit of it', async () => {
  const reason = 'Only ops may see that the staging password is hunter22-harbor.', at = '2026-12-01T00:00:00.000Z'
  const group = { owner_id: 'o', id: 'g', name: 'ops', members: [], topic_tags: ['hunter22-harbor'], reason, created_at: at }, person = { owner_id: 'o', principal: 'studio', role_tags: [], reason, created_at: at }
  const mark = { exported_at: at, active_redact_jobs: 1, tombstones: 'x' }
  for (const [r, want] of [[spansOf('hunter22-harbor'), 'Only ops may see that the staging password is [redacted].'], [erase([`Note. ${reason}`]), '[redacted]']] as const) {
    for (const [table, row] of [['access_group', group], ['principal_policy', person]] as const) {
      assert.deepEqual(scrubRow(table, row, r), { reason: want }, `${table}: the reason and nothing else`)
      const rules = { cold: null, jobs: [r], held: new Set<string>(), mark }
      assert.equal(exportRow(table, row, rules)!.reason, want)
      assert.deepEqual(JSON.parse(exportLine(table, row, rules)).export, mark)
    }
  }
  // A restore of rows from before the owner's last redact, and of ones made after it.
  const marks = { entry: new Set<string>(), spans: new Map(), since: Date.parse('2026-12-20T00:00:00.000Z'), ledger: 'x' }, guard = new RestoreGuard(null as never) as unknown as { one: (...a: unknown[]) => Promise<unknown> }
  const back = (table: string, row: Record<string, unknown>) => guard.one(table, row, 'o', marks)
  const line = { owner_id: 'o', id: 'a', target_type: 'group', target_id: 'g', reason, old_state: STATE, new_state: { ...STATE, topic_tags: ['hunter22-harbor'] }, created_at: at }, late = '2026-12-21T00:00:00.000Z'
  assert.deepEqual(await back('access_group', group), { ...group, reason: '[redacted]' })
  assert.deepEqual(await back('principal_policy', person), { ...person, reason: '[redacted]' })
  assert.deepEqual(await back('principal_policy', { ...person, reason: null }), { ...person, reason: null })
  assert.deepEqual(await back('grant_audit', line), { ...line, reason: '[redacted]', old_state: null, new_state: null }, 'as admin_audit')
  for (const [table, row] of [['access_group', group], ['principal_policy', person], ['grant_audit', line]] as const) assert.deepEqual(await back(table, { ...row, created_at: late }), { ...row, created_at: late }, table)
})
