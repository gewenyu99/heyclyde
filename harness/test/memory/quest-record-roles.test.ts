import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appendRecord, checkpoint, encodeRecord, ids, type Progress, requireAssignable } from '../../../memory/supabase/functions/memory/quest-record.ts'

const A = 'a'.repeat(39) + '1', B = 'b'.repeat(39) + '2', C = 'c'.repeat(39) + '3'
const START = { stage: 'work', risk: 'a late reply', next: 'run it' }
const pin = (...paths: string[]) => ({ repo: 'acme/site', paths, verify: 'npm test' })
const SKIPS = [...new Set(ids.map((id) => id[0]))].filter((family) => family !== 'B').map((family) => `${family} skip one text fixture only`)
const PROOF = { evidence: 'Run 7: two sends became one.', ...pin('src/send.ts') }

const mark = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12)
const marks = (chat: string, key: string) => ({ run: mark(chat), key: mark(key) })

function quest() {
  const rows: Progress[] = [], seat: { claim: number; passed?: boolean } = { claim: 0 }
  const add = (name: string, rev: string, extra: object, chat = `run-${name}`, key = name) => {
    const body = encodeRecord({ base: rows.length, rev, source: 'turn', ...(rows.length ? {} : START), ...extra }, 'step', marks(chat, key))
    const { now, saved } = appendRecord(rows, body, name, seat)
    rows.push({ version: saved, author: name, body, ...seat })
    seat.passed = false
    return now
  }
  return { rows, add, seat, giveBack: (passed = false) => void Object.assign(seat, { claim: seat.claim + 1, passed }), now: () => checkpoint(rows) }
}
function coded() {
  const q = quest()
  q.add('coder', A, { activity: 'implement' })
  q.add('coder', B, { from: A, handoff: 'verify' })
  return q
}

test('whoever wrote the revision cannot verify it, under that name, from that chat, or in a later run', () => {
  const q = coded()
  const claim = { activity: 'verify', ...PROOF, checks: ['B01 supported run 7'] }
  assert.throws(() => q.add('coder', B, claim), /handed verify on, so another agent takes it/)
  assert.throws(() => q.add('coder', B, claim, 'another-chat'), /another agent/)
  assert.throws(() => q.add('renamed', B, claim, 'run-coder'), /another agent/)
  assert.equal(q.now().coverage.accounted, 0)
  const now = q.add('checker', B, claim)
  assert.equal(now.evidence?.by, 'checker')
  assert.equal(now.independence, 'separate agent')
  q.add('checker', B, { checks: ['B02 contradicted a bad row blocks the batch'], ...pin('src/batch.ts'), handoff: 'implement' })
  q.add('fixer', C, { activity: 'implement', from: B, handoff: 'verify' })
  assert.throws(() => q.add('coder', C, claim), /wrote or brought in this revision/)
  assert.throws(() => q.add('fixer', C, claim), /another agent/)
  assert.deepEqual(q.now().authors, ['coder', 'fixer'])
})

test('a coder may report what it saw, and none of it makes the record ready', () => {
  const q = quest()
  q.add('coder', A, { activity: 'implement', ...PROOF, checks: ['B01 open needs a second run', 'B02 contradicted a bad row blocks the batch'] })
  assert.equal(q.now().evidence?.counts, false)
  assert.equal(q.now().independence, 'none yet')
  for (const row of ['B01 supported run 7', 'B01 irrelevant no batches', 'B03 skip no batches']) {
    assert.throws(() => q.add('coder', A, { ...pin('src/send.ts'), checks: [row] }), /Only verify or review resolves/)
  }
  q.add('coder', A, { handoff: 'verify' })
  q.add('checker', A, { activity: 'verify', ...PROOF, evidence: 'Run 8, by the checker.', checks: SKIPS })
  assert.equal(q.now().evidence?.text, 'Run 8, by the checker.')
  assert.equal(q.now().readyForReview, false)
  assert.equal(q.add('checker', A, { checks: ['B01 supported run 8', 'B02 supported run 9', 'B03 supported run 9', 'B04 supported run 9'], ...pin('src/send.ts') }).readyForReview, true)
})

test('a reviewer may open the record itself, and since nobody recorded who wrote the revision, independence is not proven', () => {
  const q = quest()
  assert.equal(q.add('lead', A, { activity: 'verify', ...PROOF, checks: ['B skip one text fixture only'] }).evidence?.counts, true)
  assert.deepEqual([q.now().independence, q.now().authors], ['not proven', undefined])
  assert.throws(() => q.add('lead', B, { from: A }), /leaves the work as it is/)
})

test('an agent that only planned can verify what another wrote', () => {
  const q = quest()
  q.add('lead', A, { activity: 'design', handoff: 'implement' })
  q.add('coder', B, { activity: 'implement', from: A, handoff: 'verify' })
  assert.equal(q.add('lead', B, { activity: 'verify', ...PROOF }, 'later-chat').evidence?.counts, true)
})

test('one session alone can finish, and the record says its independence is unverified', () => {
  const q = quest(), solo = 'no second session on this host'
  q.add('only', A, { activity: 'implement' })
  assert.throws(() => q.add('only', A, { activity: 'verify', ...PROOF }), /one agent does one activity/)
  assert.throws(() => q.add('only', A, { activity: 'verify', solo: 'n/a', ...PROOF }), /why one session/)
  const now = q.add('only', A, { activity: 'verify', solo, ...PROOF, checks: [...SKIPS, 'B skip one text fixture only'] })
  assert.deepEqual([now.readyForReview, now.independence], [true, 'unverified'])
  assert.equal(q.add('only', A, { next: 'finish' }).next, 'finish')
  assert.throws(() => q.add('only', A, { checks: ['B01 supported run 8'], ...pin('src/send.ts') }), /wrote or brought in/)
})

test('solo never takes over what another agent has or was handed', () => {
  const q = coded(), solo = 'no second session on this host'
  assert.throws(() => q.add('other', B, { activity: 'implement', solo }), /waits for verify/)
  q.add('checker', B, { activity: 'verify' })
  assert.throws(() => q.add('other', B, { activity: 'implement', solo }), /checker left verify unfinished/)
})

test('an edit reopens the checks it touches and keeps those it cannot affect', () => {
  const q = coded()
  q.add('checker', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7', 'L01 contradicted the old owner writes'] })
  q.add('checker', B, { checks: ['B02 supported run 8'], ...pin('src/batch.ts') })
  q.add('checker', B, { checks: ['B03 supported run 8'], ...pin('docs/one.md'), repo: 'acme/docs' })
  q.add('checker', B, { checks: ['P skip no pages', 'B04 open needs a second run'], handoff: 'implement' })
  const now = q.add('fixer', C, { activity: 'implement', from: B, repo: 'acme/site', changed: ['src/Send.ts', 'README.md'], handoff: 'verify' })
  assert.equal(now.coverage.accounted, 1)
  assert.doesNotMatch(now.coverage.missing, /B02/)
  assert.match(now.coverage.missing, /B01 B03-B04/)
  assert.equal(now.evidence, undefined)
  assert.deepEqual(now.claims, [{ claim: 'B02 supported', repo: 'acme/site', commit: B, paths: ['src/batch.ts'], verify: 'npm test' }])
})

test('an edit with no list of files, or a folder that holds a cited file, reopens everything it might touch', () => {
  const checked = () => {
    const q = coded()
    q.add('checker', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7'] })
    return q
  }
  const fix = (extra: object) => {
    const q = checked()
    q.add('checker', B, { handoff: 'implement' })
    return q.add('fixer', C, { activity: 'implement', from: B, ...extra }).coverage.accounted
  }
  assert.equal(fix({}), 0)
  assert.equal(fix({ repo: 'acme/site', changed: ['src'] }), 0)
  assert.equal(fix({ repo: 'acme/site', changed: ['src/send.ts.bak'] }), 1)
  assert.throws(() => checked().add('checker', B + '/run2', { from: B, repo: 'acme/site', changed: ['README.md'] }), /goes with a new one/)
})

test('results on a commit name the repository, the files and a way to check again', () => {
  const send = (extra: object, rev = A) => encodeRecord({ base: 0, rev, source: 'turn', activity: 'verify', ...START, ...extra }, 'step')
  assert.throws(() => send({ evidence: 'Run 7.' }), /need repo, paths/)
  assert.throws(() => send({ checks: ['B01 supported run 7'] }), /need repo, paths/)
  assert.throws(() => send({ ...PROOF, repo: undefined }), /need repo/)
  assert.throws(() => send({ ...PROOF, verify: undefined }), /verify/)
  assert.throws(() => send(PROOF, A.slice(0, 12)), /full commit ID/)
  assert.throws(() => send({ ...PROOF, repo: '/tmp/site' }), /owner\/name/)
  for (const path of ['/src/a.ts', '../a.ts', './a.ts', 'src/*.ts', 'src//a.ts', 'src/', 'src\\a.ts']) assert.throws(() => send({ ...PROOF, paths: [path] }), /plain paths/, path)
  assert.ok(send({ checks: ['B01 open needs a run', 'P skip no pages'] }))
  assert.throws(() => quest().add('coder', 'r1', { activity: 'implement' }), /full commit ID/)
})

test('an activity is done once: a repeat, a skipped step and a second one by the same agent are refused before work starts', () => {
  const q = coded(), may = (name: string, activity: string, run = `run-${name}`) => () => requireAssignable(q.rows, { name, ...marks(run, name) }, activity)
  assert.deepEqual(q.now().assignment, { activity: 'verify', state: 'waiting', by: undefined, since: 2 })
  assert.throws(may('second-coder', 'implement'), /waits for verify, handed on by coder/)
  assert.throws(may('releaser', 'rollout'), /waits for verify/)
  assert.throws(may('coder', 'verify'), /another agent/)
  assert.throws(may('checker', 'testing'), /activity is one of/)
  assert.doesNotThrow(may('checker', 'verify'))
  q.add('checker', B, { activity: 'verify' })
  assert.throws(may('second-coder', 'implement'), /checker left verify unfinished at version 3/)
  assert.throws(() => q.add('checker', B, { activity: 'implement' }), /one agent does one activity/)
  assert.doesNotThrow(may('checker-two', 'verify'), 'an agent that vanished can be replaced')
})

test('a verifier hands a failure back and never changes the work itself', () => {
  const q = coded()
  q.add('checker', B, { activity: 'verify', checks: ['B01 contradicted two sends'], ...pin('src/send.ts') })
  assert.throws(() => q.add('checker', C, { from: B }), /leaves the work as it is/)
  assert.equal(q.add('checker', B, { handoff: 'implement' }).assignment?.activity, 'implement')
})

test('once nothing is left to check, no further review round is handed on', () => {
  const q = coded(), last = { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B skip one text fixture only'] }
  assert.throws(() => q.add('checker', B, { ...last, handoff: 'review' }), /Complete the quest/)
  assert.equal(q.add('checker', B, last).readyForReview, true)
})

test('a new session has the activity, revision, evidence, files and next step from the record alone', () => {
  const q = coded()
  q.add('checker', B, { activity: 'verify', ...PROOF, stage: 'checking', next: 'race two sends', checks: ['B01 supported run 7'] })
  const now = JSON.parse(JSON.stringify(checkpoint(JSON.parse(JSON.stringify(q.rows)))))
  assert.deepEqual([now.stage, now.rev, now.next, now.authors], ['checking', B, 'race two sends', ['coder']])
  assert.deepEqual(now.assignment, { activity: 'verify', state: 'active', by: 'checker', since: 3 })
  assert.deepEqual(now.claims.map((claim: { claim: string; commit: string }) => [claim.claim, claim.commit]), [[PROOF.evidence, B], ['B01 supported', B]])
})

test('a retry after the chat reconnects is still the same update', () => {
  const q = coded(), again = encodeRecord({ base: 1, rev: B, from: A, source: 'turn', handoff: 'verify' }, 'step', marks('reconnected', 'coder'))
  assert.equal(appendRecord(q.rows, again, 'coder').duplicate, true)
  assert.throws(() => appendRecord(q.rows, again, 'someone'), /Stale/)
})

test('an older record stays readable, keeps its open and contradicted checks, and resolves nothing', () => {
  const old = { catalog: checkpoint([]).catalog, base: 0, rev: 'r1', source: 'turn', note: 'step', ...START, evidence: 'Run 1.', checks: ['B01 supported run 1', 'B02 open one left', 'B03 contradicted two sends'] }
  const rows = [{ version: 1, author: 'lead', body: JSON.stringify(old) }], now = checkpoint(rows)
  assert.deepEqual([now.unreadable, now.evidence?.text, now.evidence?.counts, now.coverage.accounted, now.coverage.open, now.coverage.contradicted], [undefined, 'Run 1.', false, 2, 'B02', 'B03'])
  assert.throws(() => requireAssignable(rows, { name: 'lead' }, 'verify'), /wrote or brought in/)
  const next = (name: string) => appendRecord(rows, encodeRecord({ base: 1, rev: 'r1', source: 'turn', activity: 'verify', checks: ['B02 supported run 2'] }, 'step'), name)
  assert.throws(() => next('lead'), /wrote or brought in/)
  assert.equal(next('checker').now.coverage.open, '')
})

test('whoever wrote an event that was erased may have written the revision', () => {
  const q = coded()
  q.rows[1] = { ...q.rows[1], body: '[redacted]', author: 'fixer' }
  assert.throws(() => q.add('fixer', B, { activity: 'verify', from: A, ...PROOF, checks: ['B01 supported run 7'] }), /wrote or brought in/)
})

test('the commit and paths in a claim are what git needs to name the changed and missing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claims-')), git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim()
  try {
    git('init', '-q')
    mkdirSync(join(dir, 'src'))
    for (const file of ['same', 'edited', 'moved']) writeFileSync(join(dir, 'src', file), file)
    git('add', '.')
    git('commit', '-qm', 'one')
    const rev = git('rev-parse', 'HEAD'), q = quest()
    q.add('coder', rev, { activity: 'implement', handoff: 'verify' })
    q.add('checker', rev, { activity: 'verify', evidence: 'Run 7.', repo: 'acme/site', verify: 'npm test', paths: ['src/same', 'src/edited', 'src/moved'] })
    writeFileSync(join(dir, 'src/edited'), 'new')
    renameSync(join(dir, 'src/moved'), join(dir, 'src/elsewhere'))
    const [{ commit, paths }] = q.now().claims as { commit: string; paths: string[] }[]
    assert.equal(git('diff', '--name-status', commit, '--', ...paths), 'M\tsrc/edited\nD\tsrc/moved')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a commit ID in any spelling needs its pins in every activity, and plain labels do not', () => {
  const send = (rev: string, extra: object = { evidence: 'Looks fine.' }) => encodeRecord({ base: 0, rev, source: 'turn', activity: 'verify', ...START, ...extra }, 'step')
  const letters = 'abcdef'.repeat(6) + 'abcd', digits = '1234567890'.repeat(4)
  for (const rev of [A.toUpperCase(), `git-${A}`, `git-${A.toUpperCase()}`, `commit:${A}`, `sha-${A}/run2`, letters, digits, 'F'.repeat(64)]) {
    assert.throws(() => send(rev), /need repo, paths/, rev)
    assert.equal(JSON.parse(send(rev, PROOF)).rev, rev.toLowerCase().replace(/^(git|commit|sha)[-:]/, ''), rev)
  }
  for (const rev of [A.slice(0, 7), A.slice(0, 12).toUpperCase(), letters.slice(0, 9), digits.slice(0, 8), 'git-abc1234', 'git-ABCDEFA', `${A}-dirty`, `main/${A}`, `${A}/2`]) {
    assert.throws(() => appendRecord([], send(rev, {}), 'checker'), /full commit ID/, rev)
  }
  for (const rev of ['r1', 'draft-1', 'spec-v2', 'plan', 'design', 'v1.2.3', '2026-12-30', 'git-flow', 'facade']) assert.equal(JSON.parse(send(rev)).rev, rev)
})

test('one commit spelled two ways is one revision', () => {
  const q = coded()
  assert.equal(q.add('checker', `git-${B.toUpperCase()}`, { activity: 'verify', ...PROOF }).rev, B)
  const stored = { catalog: checkpoint([]).catalog, base: 0, rev: A.toUpperCase(), source: 'turn', note: 'step', ...START }
  const rows = [{ version: 1, author: 'coder', body: JSON.stringify(stored) }]
  assert.equal(checkpoint(rows).rev, A)
  assert.equal(appendRecord(rows, encodeRecord({ base: 1, rev: B, from: A.toUpperCase(), source: 'turn', activity: 'implement' }, 'step'), 'coder').now.rev, B)
})

const FAILED = { checks: ['B03 contradicted two sends'], ...pin('src/send.ts') }

test('one revision gets one verify and one review, however often they are handed back and forth', () => {
  const q = coded(), acts = ['verify', 'review'], agents = ['one', 'two']
  let rounds = 0, stopped = ''
  for (; rounds < 12 && !stopped; rounds++) {
    try {
      requireAssignable(q.rows, { name: agents[rounds % 2] }, acts[rounds % 2])
      q.add(agents[rounds % 2], B, { activity: acts[rounds % 2], ...PROOF, checks: ['B03 supported run 7'], handoff: acts[(rounds + 1) % 2] })
    } catch (error) {
      stopped = (error as Error).message
    }
  }
  assert.equal(rounds, 2)
  assert.match(stopped, /had its one verify/)
  assert.equal(q.add('two', B, { activity: 'review', checks: [...SKIPS, 'B01-B02 skip no batches', 'B04 supported run 7'], ...PROOF }).readyForReview, true)
})

test('a failure on one revision gets one targeted recheck, and then needs a new commit', () => {
  const q = coded()
  q.add('one', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7', 'B03 contradicted two sends'], handoff: 'verify' })
  assert.deepEqual([q.now().assignment?.recheck, q.now().assignment?.state], [true, 'waiting'])
  assert.throws(() => q.add('two', B, { activity: 'verify', ...pin('src/send.ts'), checks: ['B01 supported run 8'] }), /covers only what is still open\. B01/)
  assert.throws(() => q.add('two', B, { activity: 'verify', ...FAILED, handoff: 'verify' }), /its one recheck/)
  assert.throws(() => q.add('two', B, { activity: 'verify', ...FAILED, handoff: 'verify', solo: 'nobody else is here' }), /its one recheck/)
  q.add('two', B, { activity: 'verify', ...FAILED, handoff: 'implement' })
  assert.throws(() => q.add('coder', B, { activity: 'implement', handoff: 'verify' }), /brings a new commit/)
  assert.equal(q.add('coder', C, { activity: 'implement', from: B, handoff: 'verify' }).assignment?.recheck, true)
})

test('after a repair, verify covers what was reopened and the review is not run again', () => {
  const q = coded()
  q.add('one', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7'], handoff: 'review' })
  q.add('two', B, { activity: 'review', ...FAILED, paths: ['src/price.ts'], handoff: 'implement' })
  assert.throws(() => q.add('coder', C, { activity: 'implement', from: B, repo: 'acme/site', changed: ['src/price.ts'], handoff: 'review' }), /review ran before this repair/)
  q.add('coder', C, { activity: 'implement', from: B, repo: 'acme/site', changed: ['src/price.ts'], handoff: 'verify' })
  assert.throws(() => q.add('one', C, { activity: 'verify', ...PROOF, checks: ['B01 supported run 9'] }), /covers only what is still open/)
  const done = q.add('one', C, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B02-B03 skip price table only', 'B04 supported run 9'] })
  assert.equal(done.readyForReview, true)
  assert.equal(q.add('one', C, { checks: ['B04 supported run 10'], ...pin('src/price.ts') }).readyForReview, true)
  for (const handoff of ['verify', 'review']) assert.throws(() => q.add('one', C, { handoff }), /Complete the quest/)
})

test('one agent alone gets no extra rounds by switching activity', () => {
  const q = quest(), solo = 'no second session on this host'
  q.add('only', A, { activity: 'implement' })
  q.add('only', A, { activity: 'verify', solo, ...PROOF })
  q.add('only', A, { activity: 'review', solo })
  assert.throws(() => q.add('only', A, { activity: 'verify', solo }), /had its one verify/)
})

test('the same commit under a run name keeps its results and its rounds', () => {
  const q = coded()
  q.add('one', B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B skip one text fixture only'] })
  const again = q.add('one', `${B}/run2`, { from: B })
  assert.deepEqual([again.coverage.accounted, again.readyForReview, again.evidence?.counts], [266, true, true])
  assert.throws(() => q.add('one', `${B}/run2`, { handoff: 'verify' }), /Complete the quest/)
  q.add('one', `${B}/run2`, { checks: ['B01 open look again'] })
  assert.throws(() => q.add('one', `${B}/run3`, { from: `${B}/run2`, handoff: 'verify' }), /had its one verify/)
  for (const rev of [`${B}/v2`, `${B}-2`, `${B}.2`]) assert.throws(() => q.add('one', rev, { from: `${B}/run2` }), /full commit ID/)
})

test('separate agent is said only of two credentials or two known app chats', () => {
  const chats = (coder?: string, checker?: string, coderKey = 'desk', checkerKey = 'desk') => {
    const q = quest()
    q.add('coder', A, { activity: 'implement', handoff: 'verify' }, 'one', coderKey)
    q.add('checker', A, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B skip one text fixture only'] }, 'two', checkerKey)
    const now = checkpoint(q.rows.map((row) => ({ ...row, chat: row.author === 'coder' ? coder : checker })))
    return [now.independence, now.readyForReview]
  }
  assert.deepEqual(chats(), ['not proven', true])
  assert.deepEqual(chats('app-1'), ['not proven', true])
  assert.deepEqual(chats(undefined, 'app-2'), ['not proven', true])
  assert.deepEqual(chats('app-1', 'app-2'), ['separate agent', true])
  assert.deepEqual(chats(undefined, undefined, 'desk', 'laptop'), ['separate agent', true])
  assert.deepEqual(chats('app-1', 'app-1', 'desk', 'laptop'), ['none yet', false])
})

test('one result from an unproven agent keeps the whole record from claiming a separate agent', () => {
  const q = quest()
  q.add('coder', A, { activity: 'implement', handoff: 'verify' }, 'one', 'desk')
  q.add('near', A, { activity: 'verify', ...PROOF, checks: ['B skip one text fixture only'], handoff: 'review' }, 'two', 'desk')
  assert.equal(q.add('far', A, { activity: 'review', ...PROOF, checks: SKIPS }, 'three', 'laptop').independence, 'not proven')
})

test('a record begun before session and credential marks can close, and never claims a separate agent', () => {
  const old = (rev: string) => [{ version: 1, author: 'lead', body: JSON.stringify({ catalog: checkpoint([]).catalog, base: 0, rev, source: 'turn', note: 'step', ...START }) }]
  const check = { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B skip one text fixture only'] }
  const write = (rows: Progress[], name: string, rev: string, extra: object) =>
    appendRecord(rows, encodeRecord({ base: rows.length, rev, source: 'turn', ...extra }, 'step', marks(name, name)), name, { chat: `app-${name}` }).now
  const now = write(old(A), 'checker', A, check)
  assert.deepEqual([now.readyForReview, now.independence], [true, 'not proven'])
  for (const name of ['lead', 'Lead', ' lead ']) assert.throws(() => write(old(A), name, A, check), /wrote or brought in/)
})

test('a verifier goes on with an old short commit ID, or moves to the full one', () => {
  const plain = { activity: 'verify', evidence: 'Run 8.', checks: [...SKIPS, 'B skip one text fixture only'] }
  for (const rev of ['abc1234', '20261230', 'ABC1234']) {
    const rows = [{ version: 1, author: 'lead', body: JSON.stringify({ catalog: checkpoint([]).catalog, base: 0, rev, source: 'turn', note: 'step', ...START }) }]
    const write = (next: string, extra: object) => appendRecord(rows, encodeRecord({ base: 1, rev: next, source: 'turn', ...extra }, 'step'), 'checker').now
    assert.equal(write(rev, plain).readyForReview, true, rev)
    assert.equal(write(rev, { activity: 'verify', handoff: 'implement' }).assignment?.activity, 'implement')
    const full = rev.toLowerCase() + '0'.repeat(40 - rev.length)
    assert.equal(write(full, { ...plain, ...PROOF, from: rev }).readyForReview, true, rev)
    assert.throws(() => write(C, { ...plain, ...PROOF, from: rev }), /leaves the work as it is/)
  }
})

test('the old first write is taken, and one message says what the record needs next', () => {
  const q = quest(), first = q.add('worker', 'r1', {})
  for (const word of [/activity implement/, /full commit ID/, /handoff verify/, /activity verify/, /solo/]) assert.match(first.needs!, word)
  assert.equal(q.add('worker', 'r1', { stage: 'more', evidence: 'Run 1.' }).evidence?.counts, false)
  assert.throws(() => q.add('worker', 'r1', { checks: SKIPS }), /Send activity: one agent does one/)
  assert.throws(() => q.add('worker', 'r1', { activity: 'implement' }), /full commit ID as rev, with from: "r1"/)
  assert.equal(q.add('worker', A, { from: 'r1', activity: 'implement', handoff: 'verify' }).needs, undefined)
  assert.throws(() => q.add('other', A, { next: 'x' }), /Send activity/)
  assert.throws(() => q.add('worker', A, { activity: 'verify', ...PROOF }), /another agent/)
  assert.equal(q.add('checker', A, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B skip one text fixture only'] }).readyForReview, true)
  const alone = quest()
  alone.add('worker', 'r1', {})
  assert.equal(alone.add('worker', 'r1', { activity: 'verify', solo: 'one session', evidence: 'Run 2.', checks: [...SKIPS, 'B skip one text fixture only'] }).readyForReview, true)
})

test('a blank activity counts as left out', () => {
  const send = (extra: object) => encodeRecord({ base: 0, rev: 'r1', source: 'turn', ...START, ...extra }, 'step')
  assert.equal(send({ activity: '', handoff: '' }), send({}))
  assert.throws(() => send({ activity: 'testing' }), /activity is one of/)
})

test('an erased event of a verifier does not make it an author, and one of a coder still does, even from a renamed chat', () => {
  const erased = (name: string, extra: object) => {
    const q = coded()
    q.add(name, B, { activity: 'verify', next: 'secretword', ...extra })
    q.rows[2].body = q.rows[2].body.replace('secretword', '[redacted]')
    return q
  }
  const verify = { activity: 'verify', from: B, ...PROOF, checks: [...SKIPS, 'B skip one text fixture only'] }
  const now = erased('checker', {}).add('checker', `${B}/run2`, verify)
  assert.deepEqual([now.readyForReview, now.independence, now.authors], [true, 'not proven', ['coder']])
  const q = quest()
  q.add('coder', A, { activity: 'implement', next: 'secretword' })
  q.rows[0].body = q.rows[0].body.replace('secretword', '[redacted]')
  assert.throws(() => q.add('renamed', A, { ...START, ...verify, from: undefined }, 'run-coder'), /wrote or brought in/)
})

test('whoever adds a commit as design has written it', () => {
  const q = quest()
  q.add('coder', A, { activity: 'design' })
  q.add('coder', B, { from: A, handoff: 'implement' })
  q.add('second', C, { activity: 'implement', from: B, handoff: 'verify' })
  assert.throws(() => q.add('coder', C, { activity: 'verify', ...PROOF }), /wrote or brought in/)
})

const EVERY = [...SKIPS, 'B skip one text fixture only']
const may = (q: ReturnType<typeof quest>, name: string, activity: string) => () => requireAssignable(q.rows, { name, ...marks(`run-${name}`, name), ...q.seat }, activity)

test('a finished verify that is given back is not run again, and the work can still move on', () => {
  const q = coded()
  assert.equal(q.add('one', B, { activity: 'verify', ...PROOF, checks: EVERY }).readyForReview, true)
  for (const activity of ['verify', 'review']) assert.throws(may(q, 'two', activity), /finished verify on this revision.*without activity and complete it/)
  assert.throws(() => q.add('two', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 8'] }), /nothing is left to check/)
  assert.throws(() => q.add('two', B, { activity: 'verify', solo: 'nobody else is here', ...PROOF, checks: ['B01 supported run 8'] }), /nothing is left to check/)
  assert.doesNotThrow(may(q, 'coder', 'implement'))
  assert.equal(q.add('coder', C, { activity: 'implement', from: B, handoff: 'verify' }).assignment?.state, 'waiting')
})

test('an agent that takes over a verify settles what is open and leaves what is settled', () => {
  const q = coded()
  q.add('gone', B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B01 supported run 7'] })
  assert.doesNotThrow(may(q, 'next', 'verify'))
  assert.throws(() => q.add('next', B, { activity: 'verify', ...PROOF, checks: ['A01 supported run 8', 'B02 supported run 8'] }), /covers only what is still open\. A01/)
  assert.throws(() => q.add('next', B, { activity: 'verify', checks: ['A01 open look again'] }), /A01 already has a result/)
  q.add('next', B, { activity: 'verify', ...PROOF, checks: ['B02 supported run 8'] })
  assert.throws(() => q.add('gone', B, { activity: 'verify', ...PROOF, checks: ['B02 supported run 9'] }), /covers only what is still open\. B02/)
  assert.equal(q.add('next', B, { checks: ['B03 supported run 8', 'B04 supported run 8'], ...pin('src/send.ts') }).readyForReview, true)
  assert.throws(may(q, 'gone', 'verify'), /nothing is left to check/)
})

test('a verify that failed and was given back gets its one recheck, and then needs a new commit', () => {
  const q = coded()
  q.add('one', B, { activity: 'verify', ...FAILED })
  q.add('two', B, { activity: 'verify', next: 'run it again' })
  assert.equal(q.now().assignment?.recheck, true)
  assert.doesNotThrow(may(q, 'three', 'verify'))
  q.add('three', B, { activity: 'verify', ...FAILED })
  for (const activity of ['verify', 'review', 'rollout']) assert.throws(may(q, 'four', activity), /one recheck, and a check still fails/)
  assert.throws(() => q.add('three', B, { handoff: 'verify' }), /its one recheck/)
  q.add('coder', C, { activity: 'implement', from: B, handoff: 'verify' })
  assert.equal(q.now().assignment?.recheck, true)
})

test('checks cannot be flipped back and forth by giving the quest back', () => {
  const q = coded(), names = ['one', 'two']
  let runs = 0
  for (; runs < 12; runs++) {
    try {
      const result = runs % 2 ? 'supported' : 'contradicted'
      q.add(names[runs % 2], B, { activity: 'verify', ...PROOF, checks: [`B03 ${result} run ${runs}`] })
    } catch {
      break
    }
  }
  assert.equal(runs, 3)
})

test('a review that recorded something and was given back is not run again, and one that recorded nothing can be taken over', () => {
  for (const outcome of [{ checks: ['B03 supported run 8', 'B04 supported run 8'], ...pin('src/send.ts') }, PROOF, FAILED, { decision: 'The retry key is right' }]) {
    const q = coded()
    q.add('one', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7'], handoff: 'review' })
    q.add('two', B, { activity: 'review', ...outcome })
    assert.throws(may(q, 'three', 'review'), /already reviewed this revision/)
    assert.throws(() => q.add('three', B, { activity: 'review', ...PROOF }), /already reviewed this revision/)
    assert.throws(may(q, 'three', 'rollout'), /already reviewed this revision/)
    assert.throws(may(q, 'coder', 'verify'), /wrote or brought in/)
    assert.throws(() => q.add('three', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 9'] }), /B01 already has a result/)
    assert.equal(q.add('three', B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B02 supported run 9'] }).assignment?.activity, 'verify')
  }
  const q = coded()
  q.add('one', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7'], handoff: 'review' })
  q.add('two', B, { activity: 'review', next: 'read the diff' })
  assert.equal(q.add('three', B, { activity: 'review', ...PROOF, checks: ['B01 supported run 8'] }).evidence?.counts, true)
})

test('a review given back with a failure is not run again after the repair', () => {
  const q = coded()
  q.add('one', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7'], handoff: 'review' })
  q.add('two', B, { activity: 'review', ...FAILED })
  assert.throws(() => q.add('coder', C, { activity: 'implement', from: B, handoff: 'review' }), /review ran before this repair/)
  assert.equal(q.add('coder', C, { activity: 'implement', from: B, handoff: 'verify' }).assignment?.recheck, true)
})

test('an erased follow-up note of a verifier does not make it an author, and any trace of writing does', () => {
  const erase = (q: ReturnType<typeof quest>) => {
    const last = q.rows.at(-1)!
    last.body = last.body.replace('secretword', '[redacted]')
  }
  const again = { activity: 'verify', from: B, ...PROOF, checks: EVERY }
  const checked = coded()
  checked.add('checker', B, { activity: 'verify', next: 'go' })
  checked.add('checker', B, { next: 'secretword' })
  erase(checked)
  assert.deepEqual(checked.now().authors, ['coder'])
  const done = checked.add('checker', `${B}/run2`, again)
  assert.deepEqual([done.readyForReview, done.independence], [true, 'not proven'])

  const never = quest()
  never.add('coder', B, { next: 'secretword' })
  erase(never)
  assert.throws(() => never.add('coder', B, { ...START, ...again, from: undefined }), /wrote or brought in/)

  const wrote = coded()
  wrote.add('coder', B, { solo: 'one session', activity: 'verify', next: 'secretword' })
  erase(wrote)
  assert.throws(() => wrote.add('coder', `${B}/run2`, again), /wrote or brought in/)

  const switched = coded()
  switched.add('checker', B, { activity: 'verify', ...FAILED })
  switched.add('checker', C, { from: B, solo: 'nobody else is here', activity: 'implement', next: 'secretword' })
  erase(switched)
  assert.ok(switched.now().authors?.includes('checker'))
  switched.rows.at(-1)!.body = switched.rows.at(-1)!.body.replace(/,"(?:solo|activity)":"[^"]*"/g, '')
  assert.ok(switched.now().authors?.includes('checker'), 'a new revision counts as written even when its activity is gone')
})

test('a recheck that was handed on may reopen a settled check itself, and a takeover may not', () => {
  const settled = () => {
    const q = coded()
    q.add('one', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7', 'B03 contradicted two sends'], handoff: 'verify' })
    q.add('two', B, { activity: 'verify', next: 'run it again', evidence: 'Run 8.', ...pin('src/send.ts') })
    return q
  }
  const recheck = settled()
  recheck.add('two', B, { checks: ['B01 open look again'] })
  assert.equal(recheck.add('two', B, { checks: ['B01 supported run 8'], ...pin('src/send.ts') }).coverage.open, '')
  const takeover = settled()
  assert.throws(() => takeover.add('three', B, { activity: 'verify', checks: ['B01 open look again'] }), /B01 already has a result/)
  takeover.add('three', B, { activity: 'verify', checks: ['B01 contradicted three sends'], ...pin('src/send.ts') })
  assert.throws(() => takeover.add('three', B, { checks: ['B01 supported run 9'], ...pin('src/send.ts') }), /covers only what is still open/)
})

test('the agent that finished a verify cannot run it again under a new claim, and can go on while it holds the old one', () => {
  for (const chat of ['run-one', 'new-chat']) {
    const q = coded()
    q.add('one', B, { activity: 'verify', ...PROOF, checks: EVERY })
    assert.doesNotThrow(may(q, 'one', 'verify'))
    assert.equal(q.add('one', B, { checks: ['B01 supported run 8'], ...pin('src/send.ts') }).readyForReview, true)
    q.giveBack()
    for (const activity of ['verify', 'review']) assert.throws(may(q, 'one', activity), /nothing is left to check/)
    for (const extra of [{}, { solo: 'nobody else is here' }]) {
      assert.throws(() => q.add('one', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 9'], ...extra }, chat), /nothing is left to check/)
      assert.throws(() => q.add('one', B, { ...PROOF, checks: ['B01 supported run 9'], ...extra }, chat), /nothing is left to check/)
    }
    assert.doesNotThrow(may(q, 'one', 'implement'))
    assert.equal(q.add('coder', C, { activity: 'implement', from: B, handoff: 'verify' }).rev, C)
  }
})

test('the agent that reviewed cannot review again under a new claim, and can settle the rest as verify', () => {
  const q = coded()
  q.add('one', B, { activity: 'verify', ...PROOF, checks: ['B01 supported run 7'], handoff: 'review' })
  q.add('two', B, { activity: 'review', ...PROOF, checks: ['B03 supported run 8'] })
  assert.doesNotThrow(may(q, 'two', 'review'))
  q.giveBack()
  assert.throws(may(q, 'two', 'review'), /already reviewed this revision/)
  assert.throws(() => q.add('two', B, { activity: 'review', ...PROOF, checks: ['B04 supported run 9'] }, 'new-chat'), /already reviewed this revision/)
  assert.equal(q.add('two', B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B02 supported run 9', 'B04 supported run 9'] }, 'new-chat').readyForReview, true)
})

test('an agent coming back halfway goes on with what is open and leaves what it settled', () => {
  const q = coded()
  q.add('one', B, { activity: 'verify', ...PROOF, checks: [...SKIPS, 'B01 supported run 7'] })
  q.giveBack()
  assert.doesNotThrow(may(q, 'one', 'verify'))
  assert.throws(() => q.add('one', B, { checks: ['B01 supported run 8'], ...pin('src/send.ts') }), /covers only what is still open/)
  assert.equal(q.add('one', B, { checks: ['B02 supported run 8', 'B03 supported run 8', 'B04 supported run 8'], ...pin('src/send.ts') }).readyForReview, true)
})

const FAILS = { checks: ['B04 contradicted misses the case'] }

function spentLabel(passed: boolean) {
  const q = quest()
  q.add('author', 'draft-1', { activity: 'design', handoff: 'verify' })
  q.giveBack()
  q.add('checker', 'draft-1', { activity: 'verify', evidence: 'Read it.', ...FAILS, handoff: 'design' })
  q.giveBack()
  q.add('author', 'draft-2', { activity: 'design', from: 'draft-1', handoff: 'verify' })
  q.giveBack()
  q.add('checker', 'draft-2', { activity: 'verify', evidence: 'Read it again.', ...FAILS })
  q.giveBack(passed)
  return q
}

test('a draft that failed its recheck goes on as a new draft or as code, and never for another round on the old one', () => {
  for (const passed of [true, false]) for (const name of ['author', 'fresh', 'checker']) {
    const q = spentLabel(passed), check = { activity: 'verify', evidence: 'Read it.' }
    for (const activity of ['verify', 'review', 'rollout']) {
      assert.throws(may(q, name, activity), /a check still fails.*Send activity "design" with a new label as rev and from: "draft-2", or activity "implement" with a full commit ID/)
    }
    assert.throws(() => q.add(name, 'draft-2/run2', { ...check, from: 'draft-2' }), /a check still fails/)
    assert.doesNotThrow(may(q, name, 'design'))
    assert.throws(() => q.add(name, 'draft-1', { activity: 'design', from: 'draft-2' }), /"draft-1" was used before/)
    assert.throws(() => q.add(name, 'draft-2', { activity: 'design', handoff: 'verify' }), /its one recheck.*send it as rev with from: "draft-2"/)
    assert.equal(q.add(name, 'draft-3', { activity: 'design', from: 'draft-2', handoff: 'verify' }).assignment?.state, 'waiting')
    q.giveBack()
    assert.throws(() => q.add(name, 'draft-3', check), /another agent/)
    assert.equal(q.add('someone', 'draft-3', { ...check, checks: EVERY }).readyForReview, true)
  }
  const code = spentLabel(true)
  assert.equal(code.add('author', A, { activity: 'implement', from: 'draft-2', handoff: 'verify' }).rev, A)
})

test('a draft with its verify, recheck and review spent and a check still open goes on as a new draft', () => {
  const q = quest()
  q.add('author', 'draft-1', { activity: 'design', handoff: 'verify' })
  q.giveBack()
  q.add('one', 'draft-1', { activity: 'verify', evidence: 'Read it.', ...FAILS, handoff: 'verify' })
  q.giveBack()
  q.add('two', 'draft-1', { activity: 'verify', evidence: 'Read it.', checks: ['B04 supported now'], handoff: 'review' })
  q.giveBack()
  q.add('three', 'draft-1', { activity: 'review', evidence: 'Read it.', checks: ['B01 open not sure'] })
  q.giveBack()
  for (const activity of ['verify', 'review']) assert.throws(may(q, 'fresh', activity), /activity "design" with a new label as rev and from: "draft-1"/)
  assert.equal(q.add('fresh', 'draft-2', { activity: 'design', from: 'draft-1', handoff: 'verify' }).rev, 'draft-2')
})

test('a commit that failed its recheck still needs a new commit', () => {
  const q = coded()
  q.add('one', B, { activity: 'verify', ...FAILED, handoff: 'verify' })
  q.giveBack()
  q.add('two', B, { activity: 'verify', ...FAILED })
  q.giveBack(true)
  for (const rev of ['draft-1', C]) assert.throws(() => q.add('coder', rev, { activity: 'design', from: B }), /Send activity "implement" with a new full commit ID as rev and from: "b/)
  assert.equal(q.add('coder', C, { activity: 'implement', from: B, handoff: 'verify' }).rev, C)
})

test('a verify handed on and passed back unused says what its author can send, and each of them works', () => {
  const back = () => {
    const q = coded()
    q.giveBack(true)
    q.giveBack(true)
    return q
  }
  const alone = 'the checker passed it back'
  assert.throws(may(back(), 'coder', 'implement'), /waits for verify.*Send activity "verify" and solo.*abandon_quest.*Alone, send activity "implement" and solo.*claim the quest without activity first/)
  assert.throws(may(back(), 'coder', 'verify'), /so another agent takes it.*Send activity "verify" and solo.*abandon_quest/)
  assert.equal(back().add('coder', C, { activity: 'implement', from: B, solo: alone, handoff: 'verify' }).rev, C)
  assert.equal(back().add('coder', B, { activity: 'verify', solo: alone, ...PROOF }).independence, 'unverified')
  const left = quest()
  left.add('coder', A, { activity: 'implement' })
  left.giveBack()
  assert.throws(may(left, 'fresh', 'verify'), /left implement unfinished.*Take it over with activity "implement", or pass the quest on with abandon_quest/)
  assert.equal(left.add('fresh', B, { activity: 'implement', from: A, handoff: 'verify' }).rev, B)
})

function random(seed: number) {
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  return { next, pick: <T>(from: readonly T[]) => from[Math.floor(next() * from.length)] }
}
type Walk = ReturnType<typeof quest>
const ACTS = ['specify', 'investigate', 'design', 'implement', 'verify', 'review', 'reproduce', 'rollout']
const isCommit = (rev: string) => /^[0-9a-f]{40}/.test(rev)
let made = 0
const newRev = (commit: boolean) => commit ? (++made).toString(16).padStart(40, '0') : `draft-${++made}`
const copy = (q: Walk) => {
  const twin = quest()
  twin.rows.push(...q.rows)
  Object.assign(twin.seat, q.seat)
  return twin
}
const attempt = (q: Walk, name: string, rev: string, extra: object) => {
  try {
    q.add(name, rev, extra)
    return ''
  } catch (error) {
    return (error as Error).message
  }
}
const pinned = (rev: string) => ({ evidence: 'Ran it.', ...(isCommit(rev) ? pin('src/send.ts') : {}) })

function callsIn(message: string, rev: string) {
  return [...message.matchAll(/activity "(\w+)"( with a (?:new )?(full commit ID|label) as rev)?(?: and from: "[^"]*")?( and solo)?/g)].map(([, activity, brings, kind, solo]) => ({
    rev: brings ? newRev(kind !== 'label') : rev,
    extra: { activity, ...(brings ? { from: rev } : {}), ...(solo ? { solo: 'nobody else can' } : {}) },
  }))
}

function settles(q: Walk, name: string) {
  const { rev, coverage } = q.now(), rows = (list: string, says: string) => list.split(' ').filter(Boolean).map((ids) => `${ids} ${says}`)
  const failing = ids.filter((id) => [coverage.open, coverage.contradicted].some((list) => list.split(' ').some((range) => {
    const [from, to = from] = range.split('-')
    return id >= from && id <= to
  })))
  const checks = [...rows(coverage.missing, 'skip only text here'), ...failing.map((id) => `${id} irrelevant looked again`)]
  return !attempt(q, name, rev, { activity: 'verify', ...pinned(rev), ...(checks.length ? { checks } : {}) }) && q.now().readyForReview
}

function advances(q: Walk, name: string, { rev, extra }: ReturnType<typeof callsIn>[number]) {
  const at = q.now().rev, refusal = attempt(q, name, rev, { ...extra, handoff: 'verify' })
  if (!refusal) return true
  const handoff = /Send handoff: "(\w+)"/i.exec(refusal)?.[1], brings = /A repair brings a new (commit|label): send it as rev/.exec(refusal)?.[1]
  if (brings) return !attempt(q, name, newRev(brings === 'commit'), { ...extra, from: at, handoff: 'verify' })
  return !!handoff && !attempt(q, name, rev, { ...extra, handoff })
}

function finishes(q: Walk) {
  for (let step = 0; step < 8; step++) {
    if (q.now().readyForReview) return ''
    const name = `helper-${step}`
    q.giveBack()
    if (settles(copy(q), name)) return ''
    const { rev } = q.now(), refusal = attempt(copy(q), name, rev, { activity: 'verify', ...pinned(rev) }) || attempt(copy(q), name, rev, { activity: 'review' })
    const call = callsIn(refusal, rev).find((each) => advances(copy(q), name, each))
    if (!call) return `${JSON.stringify(q.now().assignment)} on ${rev}: ${refusal}`
    advances(q, name, call)
  }
  return 'more than 8 steps'
}

test('from every state a random walk reaches, on commits and on drafts, a refusal names calls that work and the quest can be finished', () => {
  const { next, pick } = random(7), names = ['ann', 'bob', 'cat'], seen = { states: 0, refusals: 0, calls: 0 }
  for (let walk = 0; walk < 240; walk++) {
    const code = walk % 2 === 0, q = quest()
    let holder = 'ann'
    for (let step = 0; step < 12; step++) {
      if (step && next() < 0.6) {
        q.giveBack(next() < 0.4)
        holder = pick(names)
      }
      const now = q.now(), activity = now.assignment && next() < 0.5 ? now.assignment.activity : pick(ACTS), checking = ['verify', 'review', 'reproduce'].includes(activity)
      const rev = !now.version || next() < (checking ? 0.05 : 0.7) ? newRev(code || activity === 'implement') : now.rev
      const checks = ['B01', 'B02', 'B03', 'B04'].filter(() => next() < 0.45).map((id) => `${id} ${pick(['supported', 'contradicted', 'open', 'irrelevant'])} seen`)
      if (checking && next() < 0.4) checks.push(...SKIPS)
      const refusal = attempt(q, holder, rev, {
        activity, ...(now.version && rev !== now.rev ? { from: now.rev } : {}), ...(checking && checks.length ? { checks, ...pinned(rev) } : {}),
        ...(next() < 0.35 ? { handoff: pick(ACTS) } : {}), ...(next() < 0.05 ? { solo: 'nobody else can' } : {}),
      })
      if (refusal) continue
      seen.states++
      for (const [name, passed] of [['zed', true], ['zed', false], [pick(names), true], [pick(names), false]] as const) {
        const there = copy(q)
        there.giveBack(passed)
        const at = there.now().rev, calls = new Set<string>()
        if (there.now().readyForReview) continue
        for (const wanted of ACTS) for (const solo of [{}, { solo: 'nobody else can' }]) {
          const said = attempt(copy(there), name, at, { activity: wanted, ...solo })
          if (!said) continue
          seen.refusals++
          assert.match(said, /activity "|abandon_quest|complete_quest/, said)
          for (const call of callsIn(said, at)) calls.add(JSON.stringify([call.extra, call.rev === at ? '' : isCommit(call.rev) ? 'commit' : 'label', said]))
        }
        for (const entry of calls) {
          const [extra, brings, said] = JSON.parse(entry)
          seen.calls++
          assert.equal(attempt(copy(there), name, brings ? newRev(brings === 'commit') : at, extra), '', `${name} was told: ${said}`)
        }
      }
      assert.equal(finishes(copy(q)), '')
    }
  }
  assert.ok(seen.states > 500 && seen.refusals > 5000 && seen.calls > 5000, JSON.stringify(seen))
})

test('whoever wrote an earlier draft may verify the renamed one, and independence is then not proven', () => {
  const renamed = () => {
    const q = spentLabel(true)
    q.add('other', 'draft-3', { activity: 'design', from: 'draft-2', handoff: 'verify' })
    q.giveBack(true)
    return q
  }
  const check = { activity: 'verify', evidence: 'Read it.', checks: EVERY }
  const q = renamed()
  assert.deepEqual([q.now().authors, q.now().earlierDrafters], [['other', 'author'], ['author']])
  assert.throws(may(q, 'other', 'verify'), /another agent/)
  assert.doesNotThrow(may(q, 'author', 'verify'))
  const states = (name: string, chat = `run-${name}`, key = name) => {
    const now = renamed().add(name, 'draft-3', check, chat, key)
    return [now.readyForReview, now.independence]
  }
  assert.deepEqual(states('author'), [true, 'not proven'])
  assert.deepEqual(states('newname', 'new-chat', 'author'), [true, 'not proven'])
  assert.deepEqual(states('newname', 'run-author', 'elsewhere'), [true, 'not proven'])
  assert.deepEqual(states('someone'), [true, 'separate agent'])
  assert.deepEqual(states('checker'), [true, 'separate agent'])
})

test('an earlier draft writer is matched by app chat too, however many labels ago it wrote', () => {
  const q = spentLabel(true)
  for (const [from, rev] of [['draft-2', 'draft-3'], ['draft-3', 'draft-4']]) {
    q.add('other', rev, { activity: 'design', from, handoff: rev === 'draft-4' ? 'verify' : 'design', solo: 'renames it' })
    q.giveBack(true)
  }
  const verified = (chat: string) => {
    q.rows.forEach((row) => Object.assign(row, { chat: `app-${row.author}` }))
    const body = encodeRecord({ base: q.rows.length, rev: 'draft-4', source: 'turn', activity: 'verify', evidence: 'Read it.', checks: EVERY }, 'step', marks('new-chat', 'elsewhere'))
    return appendRecord(q.rows, body, 'newname', { ...q.seat, chat }).now.independence
  }
  assert.equal(verified('app-author'), 'not proven')
  assert.equal(verified('app-newname'), 'separate agent')
})

test('drafts before a commit leave the rules for commits as they are', () => {
  const q = quest()
  q.add('planner', 'draft-1', { activity: 'design', handoff: 'implement' })
  q.add('coder', A, { activity: 'implement', from: 'draft-1', handoff: 'verify' })
  assert.deepEqual([q.now().authors, q.now().earlierDrafters], [['coder'], undefined])
  assert.equal(q.add('planner', A, { activity: 'verify', ...PROOF }).independence, 'separate agent')
})
