import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { appendRecord, catalog, checkpoint, encodeRecord, ERASED, history, ids, MAX_EVENTS, type Progress } from '../../../memory/supabase/functions/memory/quest-record.ts'

const start = { base: 0, rev: 'r1', source: 'turn-1', activity: 'verify', solo: 'one session here', stage: 'test', risk: 'duplicate effects', next: 'drop the reply' }
const evidence = 'Lost reply: retry produced one receipt, control produced two. Run 31, trace #8.'
const event = (base: number, extra = {}) =>
  encodeRecord({ base, source: 'turn-' + (base + 1), rev: 'r1', solo: 'one session here', ...extra }, 'retry experiment')
const row = (version: number, body: string): Progress => ({ author: 'lead', version, body })
const first = row(1, event(0, { ...start, decision: 'Reuse the receipt key to avoid repeats', idea: 'Consider a queue if latency grows' }))

test('a new process can recover the last decision, evidence, next check and original source without a transcript', () => {
  const rows = [first, row(2, event(1, { evidence, checks: ['B01 supported receipt 41', 'B02 open repeat with lost ACK'] })),
    row(3, event(2, { stage: 'review', next: 'verify the control' }))]
  const now = checkpoint(JSON.parse(JSON.stringify(rows)))
  assert.equal(now.version, 3)
  assert.equal(now.rev, 'r1')
  assert.equal(now.stage, 'review')
  assert.equal(now.risk, start.risk)
  assert.equal(now.next, 'verify the control')
  assert.equal(now.decision?.source, 'turn-1')
  assert.equal(now.evidence?.text, evidence)
  assert.equal(now.idea?.version, 1)
  assert.equal(now.coverage.open, 'B02')
  assert.equal(now.coverage.accounted, 2)
  assert.match(now.coverage.missing, /B03-B04/)
  const page = history(rows, 0, 2)
  assert.equal(page.events[1].evidence, evidence)
  assert.equal(page.after, 2)
  assert.deepEqual(history(rows, page.after, 2).events.map(e => e.version), [3])
  assert.equal(history(rows, 3, 2).after, null)
  for (const bad of [-1, 4, 0.5, '1']) assert.throws(() => history(rows, bad, 2), /cursor/)
  assert.throws(() => history(rows, 0, 11), /cursor/)
})

test('lost reply is idempotent even after another change, stale writers and invalid transitions cannot advance the version', () => {
  const rows = [first, row(2, event(1, { evidence }))]
  const retry = appendRecord(rows, first.body, 'lead')
  assert.deepEqual([retry.duplicate, retry.saved, retry.now.version], [true, 1, 2])
  assert.throws(() => appendRecord(rows, first.body, 'observer'), /Stale/)
  assert.throws(() => appendRecord(rows, event(1, { next: 'different' }), 'lead'), /Stale/)
  assert.throws(() => appendRecord(rows, event(3), 'lead'), /Stale/)
  assert.throws(() => appendRecord([], event(0), 'lead'), /stage/)
  assert.throws(() => appendRecord(rows, event(2, { rev: 'r2' }), 'lead'), /from/)
  assert.throws(() => appendRecord(rows, event(2, { rev: 'r2', from: 'stale' }), 'lead'), /from/)
  assert.throws(() => appendRecord(rows, event(2, { from: 'r1' }), 'lead'), /from/)
  const changed = event(2, { rev: 'r2', from: 'r1', next: 'retest' })
  const { now } = appendRecord(rows, changed, 'lead')
  assert.equal(now.evidence, undefined)
  assert.equal(now.decision?.rev, 'r1')
  assert.throws(() => appendRecord([...rows, row(3, changed)], event(3, { from: 'r2' }), 'lead'), /fresh/)
  assert.equal(rows.length, 2)
})

test('276 checks, explicit skips, unresolved findings and revisions gate review independently', () => {
  assert.equal(ids.length, 276)
  const skips = [...new Set(ids.map(k => k[0]))].filter(k => k !== 'B').map(k => k + ' skip fixture exercises only batch receipt matching')
  const firstBatch = row(1, event(0, { ...start, checks: [...skips, 'B01-B02 skip fixture returns no failed items'] }))
  const second = row(2, event(1, { checks: ['B03 contradicted mismatch on trace 6', 'B04 open need second observation'] }))
  const rows = [firstBatch, second]
  const state = checkpoint(rows)
  assert.deepEqual(state.coverage, { total: 276, accounted: 276, open: 'B04', contradicted: 'B03', missing: '' })
  assert.equal(state.readyForReview, false)
  assert.throws(() => appendRecord(rows, event(2, { checks: ['B skip no longer needed'] }), 'lead'), /individually/)
  const resolved = row(3, event(2, { checks: ['B03 supported trace 8', 'B04 supported trace 9'] }))
  rows.push(resolved)
  assert.equal(checkpoint(rows).readyForReview, false)
  rows.push(row(4, event(3, { evidence })))
  assert.equal(checkpoint(rows).readyForReview, true)
  const reset = appendRecord(rows, event(4, { from: 'r1', rev: 'r2' }), 'lead').now
  assert.equal(reset.coverage.accounted, 0)
  assert.equal(reset.readyForReview, false)
  assert.equal(reset.evidence, undefined)
  const old = [{ ...firstBatch, body: JSON.stringify({ ...JSON.parse(firstBatch.body), catalog: 'old' }) }]
  assert.equal(checkpoint(old).coverage.accounted, 0)
  assert.throws(() => appendRecord(old, event(1), 'lead'), /checklist/)
})

test('bad rows, missing events, untrusted fields and placeholders fail closed', () => {
  for (const checks of [['B'], ['B01 pass ok'], ['B01 open pending.'], ['B01 skip ???'], ['B01 skip n/a'],
    ['B01 supported x', 'B skip outside scope'], ['A–B skip no'], ['B01-B03 supported proof'], ['B05 skip no'],
    ['B04-B03 skip reversed'], ['A01-B01 skip mixed'], ['G00-G03 skip unknown'], ['Z skip absent'],
    ['B01 supported evidence\nB02 skip reasons'], ['B01 skip -'], [], 'B skip no batches']) {
    assert.throws(() => event(0, { ...start, checks }), JSON.stringify(checks))
  }
  for (const input of [undefined, [], {}, { ...start, base: -1 }, { ...start, rev: 'a b' }, { ...start, risk: '' },
    { ...start, author: 'someone' }, { ...start, evidence: 'pending' }, { ...start, evidence: 'x'.repeat(501) }]) assert.throws(() => encodeRecord(input, 'note'))
  assert.throws(() => encodeRecord(start, 'x'.repeat(1999)), /2000/)
  assert.throws(() => checkpoint([row(2, event(1))]), /Missing/)
  for (const body of ['erased', '', '[redacted]', 'null', '7', '[]', event(1), event(0).replace('"r1"', '"[redacted]"'), event(0).replace('"note"', '"x"')]) {
    const now = checkpoint([row(1, body)])
    assert.deepEqual([now.version, now.unreadable, now.coverage.accounted, now.readyForReview], [1, 1, 0, false], body)
  }
})

test('redacts before storage, canonicalizes key order and preserves non-ASCII evidence', () => {
  const a = encodeRecord({ ...start, decision: '重试', evidence: 'Bearer ' + 'x'.repeat(30) }, 'note')
  const b = encodeRecord({ evidence: 'Bearer ' + 'x'.repeat(30), decision: '重试', ...start }, 'note')
  assert.equal(a, b)
  assert.doesNotMatch(a, /xxxxxxxxxx/)
  assert.match(a, /redacted/)
  assert.equal(checkpoint([row(1, a)]).decision?.text, '重试')
})

const families = [...new Set(ids.map((k) => k[0]))]
const all = families.map((k) => k + ' skip fixture touches one text file')

test('the catalogue is the one the public ADHDao checklist has, and every place that names the count agrees', () => {
  // checks.py start REV at the pinned hash prints these IDs, in families from 01 up.
  assert.equal(catalog, '2cb3854a1c0e')
  assert.equal(createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 12), 'f7f426249941')
  const has = Object.fromEntries(families.map((f) => [f, ids.filter((k) => k[0] === f).length]))
  assert.deepEqual(has, { A: 22, B: 4, C: 40, D: 30, E: 18, G: 34, L: 16, N: 14, P: 16, R: 12, S: 31, T: 20, U: 10, X: 9 })
  // The checks added last are taken one by one too.
  const added = ['C40 supported trace 1', 'L10 supported trace 2', 'P16 irrelevant no pages here', 'S10-S30 skip no shards here', 'S31 supported trace 3']
  assert.equal(checkpoint([row(1, event(0, { ...start, checks: added }))]).coverage.accounted, 25)
  const root = new URL('../../../', import.meta.url)
  for (const [file, says] of [['memory/API.md', 'all 276 IDs'], ['plugins/orca/bot/SOUL.md', 'all 276 checks'], ['plugins/orca/bot/ENGINEER-SOUL.md', 'all 276 checks'],
    ['plugins/orca/core/prompt.ts', 'QUEST_RECORD_CHECK_COUNT = 276']]) assert.ok(readFileSync(new URL(file, root), 'utf8').includes(says), file)
})

test('an event the owner erased never blocks a quest, and nothing from before it counts', () => {
  const full = row(1, event(0, { ...start, decision: 'Keep the key', evidence, checks: all })), blank = row(2, '[redacted]')
  assert.equal(checkpoint([full]).readyForReview, true)
  const now = checkpoint([full, blank])
  assert.deepEqual([now.readyForReview, now.coverage.accounted, now.evidence, now.unreadable, now.rev], [false, 0, undefined, 1, 'r1'])
  assert.equal(now.decision?.text, 'Keep the key')
  assert.deepEqual(history([full, blank], 1, 3).events, [{ unreadable: true, version: 2, author: 'lead' }])
  // What the lost event said is unknown, so the work goes on under a new revision and is checked again.
  const add = (extra: object, rows = [full, blank]) => appendRecord(rows, event(rows.length, { activity: 'verify', ...extra }), 'lead')
  assert.throws(() => add({ evidence, checks: all }), /can't be read/)
  assert.throws(() => add({ rev: 'r1', from: 'r1' }), /can't be read/)
  assert.throws(() => add({ rev: 'r2' }), /can't be read/)
  assert.equal(add({ rev: 'r2', from: 'r1', evidence, checks: all }).now.readyForReview, true)
  // With no readable event left it starts over, in the same record.
  assert.throws(() => add({ rev: 'r2' }, [row(1, '')]), /Start with/)
  assert.throws(() => add({ ...start, base: 1, from: 'r1' }, [row(1, '')]), /send from/)
  assert.equal(add({ ...start, base: 1 }, [row(1, '')]).saved, 2)
  // One erased in the middle leaves the later ones, and only those count.
  const later = row(3, event(2, { rev: 'r2', from: 'r1', checks: ['B01 supported trace 4'] }))
  assert.deepEqual([checkpoint([full, blank, later]).coverage.accounted, checkpoint([row(1, ''), row(2, event(1, { checks: ['B01 supported trace 4'] }))]).coverage.accounted], [1, 1])
  // Words taken out of a check row make that event unreadable, and don't stop the next.
  const torn = row(1, full.body.replace('A skip fixture', '[redacted] fixture'))
  assert.deepEqual([checkpoint([torn]).unreadable, checkpoint([torn]).readyForReview], [1, false])
})

test('null counts as left out, and a record has a last event', () => {
  const nulls = { ...start, from: null, idea: null, decision: null, evidence: null, checks: null }
  assert.equal(encodeRecord(nulls, 'note'), encodeRecord(start, 'note'))
  assert.throws(() => encodeRecord({ ...start, base: null }, 'note'), /base/)
  const rows = [first, ...Array.from({ length: MAX_EVENTS - 1 }, (_, i) => row(i + 2, event(i + 1)))]
  assert.equal(checkpoint(rows).version, MAX_EVENTS)
  assert.throws(() => appendRecord(rows, event(MAX_EVENTS), 'lead'), /full at 500 events\. One more fits only if/)
  // One more, if it leaves nothing open, and none after that.
  for (const extra of [{ evidence }, { checks: all }, { evidence, checks: all.slice(1) }, { evidence, checks: [...all.filter((c) => c[0] !== 'B'), 'B01-B03 skip no batches', 'B04 open one is left'] }]) {
    assert.throws(() => appendRecord(rows, event(MAX_EVENTS, extra), 'lead'), /full/, JSON.stringify(extra).slice(0, 80))
  }
  const last = event(MAX_EVENTS, { evidence, checks: all }), done = appendRecord(rows, last, 'lead')
  assert.deepEqual([done.saved, done.now.readyForReview], [MAX_EVENTS + 1, true])
  const ended = [...rows, row(MAX_EVENTS + 1, last)]
  assert.equal(appendRecord(ended, last, 'lead').duplicate, true)
  assert.throws(() => appendRecord(ended, event(MAX_EVENTS + 1, { evidence }), 'lead'), /Post a new quest/)
  assert.equal(appendRecord(rows, rows[MAX_EVENTS - 1].body, 'lead').duplicate, true)
  const before = performance.now()
  checkpoint(rows)
  assert.ok(performance.now() - before < 1000)
})

test('any event an erase touched is unreadable to every reader alike, valid JSON or not', () => {
  assert.equal(ERASED, /REPLACEMENT = "(.*)"/.exec(readFileSync(new URL('../../../memory/supabase/functions/memory/masks.ts', import.meta.url), 'utf8'))![1])
  const full = row(1, event(0, { ...start, evidence, checks: all }))
  const said = row(2, event(1, { checks: ['B02 supported Page answers 200. The office opens at seven', 'B03 contradicted mismatch on trace 6. Second run agreed.'] }))
  // Cut from the quote to the end of its sentence, across the rows: one row is left, and it says nothing of B03.
  const cut = { ...said, body: said.body.replace(/The office.*trace 6\./, ERASED) }
  assert.equal(JSON.parse(cut.body).checks.length, 1)
  assert.equal(checkpoint([full, said]).coverage.contradicted, 'B03')
  const proof = { ...full, body: full.body.replace(evidence, ERASED) }
  // Rows left without their result or reason, with no mark in them.
  const torn = (r: Progress, from: string, to: string) => ({ ...r, body: r.body.replace(from, to) })
  const small = row(1, event(0, { ...start, checks: ['B01 supported trace 1'] })), mid = row(2, event(1, { checks: ['B02 supported trace 2'] }))
  for (const [rows, what] of [[[full, cut], 'cut across rows'], [[proof], 'evidence'], [[torn(small, 'B01 supported trace 1', 'B01')], 'first row torn'],
    [[full, torn(mid, 'B02 supported trace 2', 'supported trace 2')], 'later row torn'], [[torn(small, '"rev":"r1"', '"rev":7')], 'fields torn']] as const) {
    const now = checkpoint([...rows]), at = rows.length, first = at === 1
    assert.deepEqual([now.version, now.unreadable, now.readyForReview, now.coverage.accounted, now.evidence], [at, 1, false, 0, undefined], what)
    assert.deepEqual(history([...rows], at - 1, 1).events, [{ unreadable: true, version: at, author: 'lead' }], what)
    const add = (extra: object) => appendRecord([...rows], event(at, { activity: 'verify', evidence, checks: all, ...extra }), 'lead')
    assert.throws(() => add({}), first ? /Start with stage/ : /can't be read/, what)
    assert.throws(() => add({ rev: 'r2' }), first ? /Start with stage/ : /can't be read/, what)
    const { base: _, ...again } = start
    assert.equal(add(first ? again : { rev: 'r2', from: 'r1' }).now.readyForReview, true, what)
  }
  // An old catalogue's rows aren't judged by this one's IDs. They are readable, and count for nothing.
  const old = row(1, small.body.replace(catalog, 'aaaaaaaaaaaa').replace('B01', 'Q01'))
  assert.deepEqual([checkpoint([old]).unreadable, checkpoint([old]).coverage.accounted, checkpoint([old]).rev], [undefined, 0, 'r1'])
})

test("an update can't hold the mark of an erase, so nobody makes their own event unreadable, and a masked secret is no such mark", () => {
  for (const [extra, note] of [[{ decision: `keep ${ERASED}` }, 'note'], [{ checks: [`B01 supported ${ERASED}`] }, 'note'], [{ evidence: ERASED }, 'note'], [{ source: ERASED }, 'note'], [{}, `see ${ERASED}`]] as const) {
    assert.throws(() => encodeRecord({ ...start, ...extra }, note), /mark left where words were erased/)
  }
  for (const evidence of ['Got [redacted:secret] back', 'Bearer ' + 'x'.repeat(30)]) {
    const now = checkpoint([row(1, encodeRecord({ ...start, evidence }, 'note'))])
    assert.match(now.evidence!.text, /\[redacted:/)
    assert.equal(now.unreadable, undefined)
  }
})

const SINCE_258 = ['E12', 'E13', 'E14', 'E15', 'E16', 'E17', 'E18', 'X09']
const SINCE_266 = ['G34', 'L12', 'L13', 'L14', 'L15', 'L16', 'N11', 'N12', 'N13', 'N14']
const OLDER = [
  { old: 'c0d7bd5fc610', total: 258, hash: '581ea8802fb6', added: ids.filter((id) => [...SINCE_258, ...SINCE_266].includes(id)) },
  { old: 'ef2c848b1b7a', total: 266, hash: 'b2ae9de9f874', added: SINCE_266 },
]
const begunOn = (old: string, extra = {}) => row(1, event(0, { ...start, ...extra }).replace(catalog, old))
const goOn = (rows: Progress[], extra = {}) => {
  const body = encodeRecord({ base: rows.length, source: 'turn-' + (rows.length + 1), rev: 'r1', solo: 'one session here', ...extra }, 'retry experiment', {}, rows)
  const { now } = appendRecord(rows, body, 'lead')
  rows.push(row(rows.length + 1, body))
  return now
}

for (const { old, total, hash, added } of OLDER) {
  test(`a record begun on the ${total} checks keeps its results, goes on and is ready on those ${total}`, () => {
    const ready = checkpoint([begunOn(old, { evidence, checks: all })])
    assert.deepEqual([ready.catalog, ready.coverage.total, ready.coverage.accounted, ready.readyForReview], [old, total, total, true])
    const rows = [begunOn(old, { checks: ['A skip no agents here', 'B01-B03 skip no batches', 'B04 contradicted trace 5'] })]
    assert.deepEqual([goOn(rows, { next: 'settle the rest' }).coverage.accounted, checkpoint(rows).coverage.contradicted], [26, 'B04'])
    assert.throws(() => goOn(rows, { checks: all }), /individually/)
    for (const id of added) assert.throws(() => goOn(rows, { checks: [`${id} supported trace 6`] }), /Unknown check/)
    const now = goOn(rows, { evidence, checks: ['B04 supported trace 7', ...all.filter((c) => !/^[AB]/.test(c))] })
    assert.deepEqual([now.coverage, now.readyForReview, now.catalog], [{ total, accounted: total, missing: '', open: '', contradicted: '' }, true, old])
    assert.ok(rows.every(({ body }) => JSON.parse(body).catalog === old))
    const moved = goOn(rows, { rev: 'r2', from: 'r1' })
    assert.deepEqual([moved.catalog, moved.coverage.total, moved.coverage.accounted], [old, total, 0])
  })

  test(`the ${total} checks are today's without the ${added.length} added since`, () => {
    const oldIds = checkpoint([begunOn(old)]).coverage.missing.split(' ').flatMap((part) => {
      const [first, last = first] = part.split('-')
      return ids.slice(ids.indexOf(first), ids.indexOf(last) + 1)
    })
    assert.deepEqual(ids.filter((id) => !oldIds.includes(id)), added)
    assert.equal(createHash('sha256').update(oldIds.join('\n')).digest('hex').slice(0, 12), hash)
  })

  test(`a lost reply on the ${total} checks is still the same update, and an erased event keeps that checklist`, () => {
    const first = begunOn(old, { checks: ['B01 supported trace 1'] }), again = encodeRecord({ ...start, checks: ['B01 supported trace 1'] }, 'retry experiment', {}, [first])
    assert.equal(appendRecord([first], again, 'lead').duplicate, true)
    const rows = [first, row(2, ERASED)]
    assert.deepEqual([checkpoint(rows).catalog, checkpoint(rows).coverage.accounted], [old, 0])
    const now = goOn(rows, { rev: 'r2', from: 'r1', activity: 'verify', evidence, checks: all })
    assert.deepEqual([now.catalog, now.readyForReview], [old, true])
  })
}

test('a new record needs all 276, and leaving the newest ones out never makes it ready', () => {
  const rows: Progress[] = [], older = ['G01-G33 skip no requests', 'L01-L11 skip no workers', 'N01-N10 skip no load', ...all.filter((c) => !/^[GLN]/.test(c))]
  const now = goOn(rows, { ...start, evidence, checks: older })
  assert.deepEqual([now.catalog, now.coverage.total, now.coverage.accounted, now.coverage.missing, now.readyForReview], [catalog, 276, 266, 'G34 L12-L16 N11-N14', false])
  assert.equal(goOn(rows, { checks: ['G34 supported trace 9', 'L12-L16 skip no workers', 'N11-N14 skip no load'] }).readyForReview, true)
})
