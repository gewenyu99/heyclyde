/**
 * The two cards the person answers on, access and cleanup, drawn in headless Chrome behind the stand-in chat app (ui-host.ts). No database:
 * card_approvals.test.ts covers the server's side. Each frame carries the strictest policy a host puts on a card, and nothing may trip it.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { agentNames } from '../../../memory/supabase/functions/memory/agent-names.ts'
import { cardHtml } from '../../../memory/supabase/functions/memory/ui/cards.ts'
import { CARD_JS } from '../../../memory/supabase/functions/memory/ui/script.ts'
import { findChrome, hostPage, render, screenshot, XSS, type Frame } from './ui-host.ts'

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
const app = { id: 'principal:oauth:client-1', text: 'Claude (client-1)', note: 'app', off: false }
const group = (name: string, more: Json = {}) => ({ id: `id-${name}`, name, waiting: true, about: ['exam-answers'], why: 'Only the tutors should see the answers.', created_at: '2026-12-20T10:00:00.000Z', by: 'coach on study-mac', members: [mac], dropped: '', can_approve: true, save: button('access_group_confirm'), remove: button('access_group_delete'), ...more })
const person = (name: string, more: Json = {}) => ({ name, kind: 'computer', agents: mac.note, connected: true, blocked: false, tags: ['tutor'], groups: [], this_app: false, block: button('principal_block'), save_tags: button('principal_tags'), ...more })
const access = (more: Json = {}) => ({ card: 'access', version: 1, badge, page: 'https://heyclyde.me/access', can_answer: true, focus: 'study-coach', groups: [group('study-coach')], people: [person('study-mac')], more: { groups: 0, people: 0 }, choices: [mac, app, { id: 'role:tutor', text: 'Everything tagged tutor', note: '1 now', off: false }], ...more })
const erase = (more: Json = {}) => ({ id: 'r-erase', kind: 'redact', mode: 'spans', by: 'coach on study-mac', created_at: '2026-12-21T10:00:00.000Z', expires_at: '2026-12-22T10:00:00.000Z', reason: 'secret', notes: 2,
  counts: { notes: 2, archived: 1, files: 1, messages: 3, quests: 0, quest_files: 0 }, words: ['locker 4417'], word_count: 1, fields: 'title, body, evidence', list: [{ title: 'Where the exam books are', archived: false, private: false }, { title: null, archived: true, private: false }],
  warnings: ['1 other note has these words too, and keeps them.'], confirm: button('redact_confirm'), cancel: button('redact_cancel'), ...more })
const forget = (more: Json = {}) => ({ ...erase(), id: 'r-forget', kind: 'forget', mode: null, words: null, word_count: 0, fields: null, warnings: [], confirm: button('forget_confirm'), cancel: button('forget_cancel'), ...more })
const cleanup = (more: Json = {}) => ({ card: 'cleanup', version: 1, badge, page: 'https://heyclyde.me/cleanup', can_answer: true, focus: null, requests: [erase()], jobs: [], archive: null, masks: [], forgotten: [], more: { masks: 0, forgotten: 0 }, ...more })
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
  const approved = access({ groups: [group('study-coach', { waiting: false, save: button('access_group_members') })], answer: { ok: true, status: 200, code: 'done', text: 'Approved study-coach.' } })
  const stale = cleanup({ requests: [erase()], answer: { ok: false, status: 409, code: 'stale', text: 'Nothing was changed, because this was updated after the card was drawn.' } })
  const r = run([
    frame('approve', a, { clicks: ['.c-approve'], calls: { card_approval: reply(approved) } }),
    frame('reject', c, { clicks: ['[data-request="r-erase"] .c-reject'], calls: { card_approval: reply(stale, true) } }),
    frame('forget', c, { clicks: ['[data-request="r-forget"] .c-approve', '[data-request="r-forget"] .c-approve'] }),
  ])
  assert.deepEqual(pressed(r, 'approve'), [['card_approval', { card: 'access', approval_receipt: a.groups[0].save.approval_receipt }]])
  assert.match(r.frames.approve.text, /Approved study-coach\./)
  assert.doesNotMatch(r.frames.approve.text, /Paused until you approve/)
  assert.deepEqual(pressed(r, 'reject'), [['card_approval', { card: 'cleanup', approval_receipt: c.requests[1].cancel!.approval_receipt }]])
  assert.match(r.frames.reject.text, /Nothing was changed, because this was updated/)
  assert.deepEqual(pressed(r, 'forget'), [['card_approval', { card: 'cleanup', approval_receipt: c.requests[0].confirm.approval_receipt }]], 'a double click sends once')
  for (const id of ['approve', 'reject', 'forget']) assert.doesNotMatch(r.frames[id].text, /receipt-/)
})

test("what can't be undone asks again in place, and says permanent only on the second press", { skip: NO_CHROME }, () => {
  const c = cleanup(), a = access(), first = '[data-request="r-erase"] .c-danger', sure = '.c-danger--go'
  const r = run([
    frame('once', c, { clicks: [first] }), frame('twice', c, { clicks: [first], laterClicks: [sure] }), frame('delete', a, { clicks: ['[data-group] .c-danger'], laterClicks: [sure] }),
    frame('lost', c, { clicks: [first], laterClicks: [sure], calls: { card_approval: { error: { message: 'timed out' } } } }),
  ])
  assert.deepEqual(pressed(r, 'once'), [])
  assert.match(r.frames.once.text, /This can't be undone\./)
  assert.ok(r.frames.once.buttons.includes('Confirm permanent erase') && r.frames.once.buttons.includes('Go back'), r.frames.once.buttons.join())
  assert.deepEqual(pressed(r, 'twice'), [['card_approval', { card: 'cleanup', approval_receipt: c.requests[0].confirm.approval_receipt, permanent: true }]])
  assert.deepEqual(pressed(r, 'delete'), [['card_approval', { card: 'access', approval_receipt: a.groups[0].remove.approval_receipt, permanent: true }]])
  assert.match(r.frames.lost.text, /may have gone through or not/)
  assert.equal(pressed(r, 'lost').length, 1, 'a lost answer is not sent again')
})

test('members, hidden words, forgotten notes and unreadable batches are all answered on the card', { skip: NO_CHROME }, () => {
  const a = access(), c = cleanup({ requests: [], archive: { lost: 1, batches: ['0123456789ab'], remove: button('archive_quarantine') },
    masks: [{ title: 'Exam plan', words: 2, where: 'body', by: 'coach', created_at: '2026-12-20T10:00:00.000Z', revert: button('amnestics_revert') }],
    forgotten: [{ notes: 2, titles: ['Old exam plan'], by: 'coach', at: '2026-12-20T10:00:00.000Z', restore: button('forgotten_restore') }] })
  const folds = '.c-more', r = run([
    frame('members', a, { clicks: ['[data-group] .c-acts button:nth-child(2)', '.c-picks button'], laterClicks: ['.c-save'] }),
    frame('revert', c, { clicks: ['.c-desk ~ ' + folds, '.c-line button'] }), frame('batch', c, { clicks: ['.c-danger'], laterClicks: ['.c-danger--go'] }),
  ])
  assert.match(r.frames.members.text, /Who can read study-coach/)
  assert.deepEqual(pressed(r, 'members'), [], 'a group with nobody in it can\'t be saved')
  assert.deepEqual(pressed(r, 'revert'), [['card_approval', { card: 'cleanup', approval_receipt: c.masks[0].revert.approval_receipt }]])
  assert.deepEqual(pressed(r, 'batch'), [['card_approval', { card: 'cleanup', approval_receipt: c.archive.remove.approval_receipt, permanent: true }]])
})

test('words from agents and apps stay words, and a card with no answers says where the person can give one', { skip: NO_CHROME }, () => {
  const bad = { text: XSS, note: XSS, off: false, id: 'principal:x' }
  const r = run([
    frame('access', access({ groups: [group(XSS, { why: XSS, by: XSS, about: [XSS], members: [bad], dropped: XSS })], people: [person(XSS, { agents: XSS, tags: [XSS], groups: [XSS] })], choices: [bad] }), { clicks: ['.c-desk ~ .c-more'] }),
    frame('cleanup', cleanup({ requests: [erase({ by: XSS, reason: XSS, words: [XSS], fields: XSS, list: [{ title: XSS, archived: false, private: false }], warnings: [XSS] })], jobs: [{ ...erase(), stopped: true, problem: XSS, retry: button('redact_retry') }] })),
    frame('closed', { card: 'access', version: 1, badge, page: 'https://heyclyde.me/access', can_answer: false }),
  ])
  for (const id of ['access', 'cleanup']) {
    assert.equal(r.frames[id].injected, 0, id)
    assert.ok(r.frames[id].text.includes('<b class="injected">'), id)
  }
  assert.equal(r.xss, 0)
  assert.match(r.frames.closed.text, /This is yours to decide\.[\s\S]*In Claude or ChatGPT you can answer in the chat itself/)
  assert.deepEqual(r.frames.closed.buttons, ['Open on heyclyde.me'])
})

test('both cards fit a phone and a wide chat, light and dark, with a clean console under a strict policy', { skip: NO_CHROME }, () => {
  const long = access({ groups: [group('a-very-long-group-name-that-goes-on-without-a-space', { members: [mac, app, { ...app, text: 'x'.repeat(80) }] })] })
  const frames = (['light', 'dark'] as const).flatMap((theme) => [320, 640].flatMap((width) => [
    frame(`a-${theme}-${width}`, long, { theme, width }), frame(`c-${theme}-${width}`, cleanup({ requests: [erase({ words: ['y'.repeat(80)] }), forget()] }), { theme, width, clicks: ['.c-danger'] }),
  ]))
  const file = page(frames), r = render(CHROME!, file, join(dir, `profile-${nth}`))
  for (const f of frames) {
    assert.equal(r.frames[f.id].overflow, false, `${f.id} fits`)
    assert.equal(r.frames[f.id].theme, f.theme)
    assert.equal(r.frames[f.id].ready, f.card)
  }
  const log = spawnSync(CHROME!, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--enable-logging=stderr', '--virtual-time-budget=4000', `--user-data-dir=${join(dir, 'console')}`, '--dump-dom', `file://${file}`], { encoding: 'utf8', timeout: 60_000 })
  assert.deepEqual((log.stderr.match(/.*CONSOLE.*/g) ?? []), [])
})

// Set CLYDE_SHOTS to a folder to keep the pictures a person looks at.
test('pictures', { skip: NO_CHROME || (process.env.CLYDE_SHOTS ? false : 'CLYDE_SHOTS names no folder') }, () => {
  const to = process.env.CLYDE_SHOTS!
  mkdirSync(to, { recursive: true })
  const shoot = (name: string, frames: Frame[], height: number) => screenshot(CHROME!, page(frames), join(to, `${name}.png`), join(dir, `shot-${nth}`), 700, height)
  shoot('mcp-card-access-pending', [frame('light', access()), frame('dark', access(), { theme: 'dark' })], 860)
  shoot('mcp-card-cleanup-redact', [frame('asks', cleanup()), frame('sure', cleanup(), { theme: 'dark', clicks: ['.c-danger'] })], 1180)
})
