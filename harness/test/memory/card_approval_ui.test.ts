/**
 * The two cards that say what waits on the person, access and cleanup, drawn in headless Chrome behind the stand-in chat app (ui-host.ts). No database:
 * card_approvals.test.ts covers the server's side. Each frame carries the strictest policy a host puts on a card, and nothing may trip it.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { agentNames } from '../../../memory/supabase/functions/memory/agent-names.ts'
import { cardHtml } from '../../../memory/supabase/functions/memory/ui/cards.ts'
import { CARD_JS } from '../../../memory/supabase/functions/memory/ui/script.ts'
import { findChrome, hostPage, render, XSS, type Frame } from './ui-host.ts'

const CHROME = findChrome()
const NO_CHROME = CHROME ? false : process.env.CI ? false : 'no Chrome or Chromium on this computer (set CHROME)'
const dir = mkdtempSync(join(tmpdir(), 'clyde-yes-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">`
const strict = (card: string) => cardHtml(card).replace(/<head>/i, (m) => m + CSP)

type Json = Record<string, any>
let nth = 0
const button = (kind: string) => ({ kind, approval_receipt: `receipt-${kind}-${++nth}` })
const reply = (d: Json, isError = false) => ({ content: [{ type: 'text', text: d.answer?.text ?? 'Clyde card.' }], ...(isError ? { isError } : {}), _meta: { 'clyde/card': d } })
const badge = { name: 'claude-chat', client: 'claude-ai' }
const sessions = Array.from({ length: 12 }, (_, i) => `paseo-${String(i).padStart(32, 'a')}`)
const mac = { id: 'principal:study-mac', text: 'study-mac', note: agentNames(['coach', ...sessions]).text(3), off: false }
const app = { id: 'principal:oauth:client-1', text: 'Claude', note: 'app', off: false }
const at = '2026-12-20T10:00:00.000Z'
const group = (name: string, more: Json = {}) => ({ id: `id-${name}`, name, about: ['exam-answers'], why: 'Only the tutors should see the answers.', created_at: at, by: 'coach on study-mac', members: [mac, app], reject: button('access_group_reject'), ...more })
const ask = (more: Json = {}) => ({ id: 'r-ask', agent: 'Coach', place: 'study-mac', notes: 1, why: 'To plan your week.', by: 'coach on study-mac', created_at: at, reject: button('access_request_reject'), ...more })
const joining = (more: Json = {}) => ({ id: 'r-join', group: 'study-coach', why: 'To help with the exam.', by: 'coach on study-mac', created_at: at, members: [mac, { ...app, note: 'already in' }], reject: button('access_join_reject'), ...more })
const access = (more: Json = {}) => ({ card: 'access', version: 1, badge, page: 'https://heyclyde.me/access', can_answer: true, focus: 'study-coach', requests: [ask()], joins: [joining()], groups: [group('study-coach')], active: 1, more: 0, ...more })
const erase = (more: Json = {}) => ({ id: 'r-erase', kind: 'redact', mode: 'spans', by: 'coach on study-mac', created_at: '2026-12-21T10:00:00.000Z', expires_at: '2026-12-22T10:00:00.000Z', reason: 'secret', notes: 2,
  counts: { notes: 2, archived: 1, files: 1, messages: 3, quests: 0, quest_files: 0 }, words: ['locker 4417'], word_count: 1, fields: 'title, body, evidence', list: [{ title: 'Where the exam books are', archived: false, private: false }, { title: null, archived: true, private: false }],
  warnings: ['1 other note has these words too, and keeps them.'], cancel: button('redact_cancel'), ...more })
const forget = (more: Json = {}) => ({ ...erase(), id: 'r-forget', kind: 'forget', mode: null, words: null, word_count: 0, fields: null, warnings: [], cancel: button('forget_cancel'), ...more })
const cleanup = (more: Json = {}) => ({ card: 'cleanup', version: 1, badge, page: 'https://heyclyde.me/cleanup', can_answer: true, focus: null, requests: [erase()], jobs: [], archive: null, masks: 0, forgotten: 0, ...more })
const frame = (id: string, d: Json, more: Partial<Frame> = {}): Frame => ({ id, card: d.card, html: strict(d.card), theme: 'light', result: reply(d), width: 640, ...more })

function page(frames: Frame[]) {
  const file = join(dir, `host-${++nth}.html`)
  writeFileSync(file, hostPage(frames))
  return file
}
const run = (frames: Frame[]) => render(CHROME!, page(frames), join(dir, `profile-${nth}`))
const pressed = (r: any, id: string) => r.calls.filter((c: any) => c.frame === id).map((c: any) => [c.name, c.arguments])

test('the cards never build markup from text', () => {
  assert.doesNotMatch(CARD_JS, /\.(innerHTML|outerHTML)\s*[+=]|insertAdjacentHTML|document\.write|\beval\(|new Function/)
})

test('a press sends that button\'s own receipt, and the reply draws the card as it is now', { skip: NO_CHROME }, () => {
  const a = access(), c = cleanup({ requests: [forget(), erase()] })
  const after = access({ requests: [], answer: { ok: true, status: 200, code: 'done', text: 'Said no. The notes stay locked.' } })
  const stale = cleanup({ requests: [erase()], answer: { ok: false, status: 409, code: 'stale', text: 'Nothing was changed, because this was updated after the card was drawn.' } })
  const r = run([
    frame('ask', a, { clicks: ['[data-ask="r-ask"] .c-reject'], calls: { card_approval: reply(after) } }), frame('join', a, { clicks: ['[data-ask="r-join"] .c-reject'] }),
    frame('reject', c, { clicks: ['[data-request="r-erase"] .c-reject'], calls: { card_approval: reply(stale, true) } }),
    frame('forget', c, { clicks: ['[data-request="r-forget"] .c-reject', '[data-request="r-forget"] .c-reject'] }),
  ])
  assert.deepEqual(pressed(r, 'ask'), [['card_approval', { card: 'access', approval_receipt: a.requests[0].reject.approval_receipt }]])
  assert.match(r.frames.ask.text, /Said no\. The notes stay locked\./)
  assert.doesNotMatch(r.frames.ask.text, /Coach asks to read/)
  assert.deepEqual(pressed(r, 'join'), [['card_approval', { card: 'access', approval_receipt: a.joins[0].reject.approval_receipt }]])
  assert.deepEqual(pressed(r, 'reject'), [['card_approval', { card: 'cleanup', approval_receipt: c.requests[1].cancel.approval_receipt }]])
  assert.match(r.frames.reject.text, /Nothing was changed, because this was updated/)
  assert.deepEqual(pressed(r, 'forget'), [['card_approval', { card: 'cleanup', approval_receipt: c.requests[0].cancel.approval_receipt }]], 'a double click sends once')
  for (const id of ['ask', 'join', 'reject', 'forget']) assert.doesNotMatch(r.frames[id].text, /receipt-/)
})

test('neither card has a yes or speaks of one it lacks, and each says where to give one', { skip: NO_CHROME }, () => {
  const r = run([frame('access', access()), frame('cleanup', cleanup({ requests: [erase(), forget()], jobs: [{ ...erase(), stopped: true, problem: 'It stopped.' }], archive: { lost: 2 }, masks: 3, forgotten: 1 }))])
  for (const id of ['access', 'cleanup']) {
    for (const b of r.frames[id].buttons) assert.doesNotMatch(b, /approve|confirm|allow|yes|erase|restore|revert|delete|unblock|edit|save/i, `${id}: ${b}`)
    assert.match(r.frames[id].text, /To say yes, open Approvals on Clyde's wall in Orca, or sign in on heyclyde\.me\./)
  }
  assert.doesNotMatch(r.frames.access.text, /Yes lets/)
  assert.match(r.frames.access.text, /Coach asks to read 1 locked note[\s\S]*It stays locked unless you open it to agents on study-mac\./)
  assert.match(r.frames.access.text, /already in/)
  assert.match(r.frames.cleanup.text, /Words are hidden in 3 places\. 1 forgotten set of notes can come back\. Undo either on heyclyde\.me\./)
})

test('after a yes in the chat, the card says which note opened, for which computer, and where to take it back, all of it in view', { skip: NO_CHROME }, () => {
  const title = 'Interview notes for Friday, with the questions I want to ask and what to read before', opened = (more: Json = {}) => ({ card: 'access', version: 1, badge, page: 'https://heyclyde.me/access', can_answer: false, opened: { title, place: 'studio-mac', ...more } })
  const r = run([frame('wide', opened()), frame('phone', opened(), { width: 340, theme: 'dark' }), frame('bad', opened({ title: XSS, place: XSS }))])
  for (const id of ['wide', 'phone']) {
    const text = r.frames[id].text.replace(/\s+/g, ' ')
    assert.ok(text.includes(`${title} Opened Open to agents on studio-mac. Take it back in Clyde's Approvals tab or at heyclyde.me/access.`), text)
    assert.doesNotMatch(text, /yours to decide|Waiting for you|…/)
    assert.deepEqual(r.frames[id].buttons, ['Open on heyclyde.me'])
  }
  assert.equal(r.frames.bad.injected, 0)
  assert.equal(r.xss, 0)
})

test('rejecting a new group asks again in place, and a lost answer is not sent again', { skip: NO_CHROME }, () => {
  const a = access(), first = '[data-ask="id-study-coach"] .c-danger', sure = '.c-danger--go'
  const r = run([frame('once', a, { clicks: [first] }), frame('twice', a, { clicks: [first], laterClicks: [sure] }), frame('lost', a, { clicks: [first], laterClicks: [sure], calls: { card_approval: { error: { message: 'timed out' } } } })])
  assert.deepEqual(pressed(r, 'once'), [])
  assert.match(r.frames.once.text, /Reject study-coach\? Notes saved to it stay locked\./)
  assert.ok(r.frames.once.buttons.includes('Reject it') && r.frames.once.buttons.includes('Go back'), r.frames.once.buttons.join())
  assert.deepEqual(pressed(r, 'twice'), [['card_approval', { card: 'access', approval_receipt: a.groups[0].reject.approval_receipt, permanent: true }]])
  assert.match(r.frames.lost.text, /may have gone through or not/)
  assert.equal(pressed(r, 'lost').length, 1)
})

test('words from agents and apps stay words, and a card with no answers says where the person can give one', { skip: NO_CHROME }, () => {
  const bad = { text: XSS, note: XSS, off: false, id: 'principal:x' }
  const r = run([
    frame('access', access({ requests: [ask({ agent: XSS, place: XSS, why: XSS, by: XSS })], joins: [joining({ group: XSS, why: XSS, by: XSS, members: [bad] })], groups: [group(XSS, { why: XSS, by: XSS, about: [XSS], members: [bad] })] })),
    frame('cleanup', cleanup({ requests: [erase({ by: XSS, reason: XSS, words: [XSS], fields: XSS, list: [{ title: XSS, archived: false, private: false }], warnings: [XSS] })], jobs: [{ ...erase(), stopped: true, problem: XSS }] })),
    frame('closed', { card: 'access', version: 1, badge, page: 'https://heyclyde.me/access', can_answer: false, asked: { title: `Coach asks ${XSS}`, text: 'It stays locked unless you open it to agents on study-mac.', why: XSS } }),
  ])
  for (const id of ['access', 'cleanup', 'closed']) {
    assert.equal(r.frames[id].injected, 0, id)
    assert.ok(r.frames[id].text.includes('<b class="injected">'), id)
  }
  assert.equal(r.xss, 0)
  assert.match(r.frames.closed.text, /It stays locked unless you open it to agents on study-mac[\s\S]*This is yours to decide\.[\s\S]*In Orca, open Clyde's wall and choose Approvals\. Anywhere else, sign in on heyclyde\.me\./)
  assert.doesNotMatch(r.frames.closed.text, /in the chat itself/)
  assert.deepEqual(r.frames.closed.buttons, ['Open on heyclyde.me'])
})

test('both cards fit a phone and a wide chat, light and dark, with a clean console under a strict policy', { skip: NO_CHROME }, () => {
  const long = access({ requests: [ask({ agent: 'a'.repeat(60), why: 'w'.repeat(200) })], groups: [group('a-very-long-group-name-that-goes-on-without-a-space', { members: [mac, app, { ...app, text: 'x'.repeat(80) }] })] })
  // Two pages, since headless Chrome gives up on a page with too many frames.
  for (const widths of [[320, 720], [375]]) {
    const frames = (['light', 'dark'] as const).flatMap((theme) => widths.flatMap((width) => [
      frame(`a-${theme}-${width}`, long, { theme, width }), frame(`c-${theme}-${width}`, cleanup({ requests: [erase({ words: ['y'.repeat(80)] }), forget()] }), { theme, width, clicks: ['.c-danger'] }),
    ]))
    const file = page(frames), r = render(CHROME!, file, join(dir, `profile-${nth}`))
    for (const f of frames) {
      assert.equal(r.frames[f.id].overflow, false, `${f.id} fits`)
      assert.equal(r.frames[f.id].theme, f.theme)
      assert.equal(r.frames[f.id].ready, f.card)
    }
    const log = spawnSync(CHROME!, ['--headless=new', '--use-mock-keychain', '--disable-gpu', '--no-sandbox', '--no-first-run', '--enable-logging=stderr', '--virtual-time-budget=4000', `--user-data-dir=${join(dir, `console-${nth}`)}`, '--dump-dom', `file://${file}`], { encoding: 'utf8', timeout: 60_000 })
    assert.deepEqual((log.stderr.match(/.*CONSOLE.*/g) ?? []), [])
  }
})
