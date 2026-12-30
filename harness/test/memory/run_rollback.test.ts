/**
 * Tier 3: memory/backup/run-rollback.mjs, the way to run the two rollback scripts on a computer without psql. The command is the one of the
 * release notes, against a real database: it closes what a yes opened, copies included, keeps what was given by hand, turns the switch off, says
 * what it counted, and changes nothing the second time. It never prints the address or its password, and fails with a status of its own.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { repoRoot } from '../../src/config.ts'
import { DATABASE_URL, exec, resetDatabase, SKIP, sql } from './server.ts'

const RUNNER = join(repoRoot(), 'memory/backup/run-rollback.mjs'), A = 'aaaaaaaa-0000-4000-8000-0000000000a1', GONE = 'aaaaaaaa-0000-4000-8000-0000000000a2', LAP = 'principal:lap'
const run = (args: string[] = [], address: string | null = DATABASE_URL) => {
  const { DATABASE_URL: _, ...env } = process.env, r = spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8', timeout: 60_000, env: address === null ? env : { ...env, DATABASE_URL: address } })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
const count = (what: string) => sql(`select count(*)::int as n from memory.${what}`)[0].n

before(() => {
  if (SKIP) return
  resetDatabase()
  exec(`insert into memory.account (owner_id, email, email_confirmed) values ('${A}', 'a@example.com', true);
    insert into memory.account_access_setting (owner_id, in_chat_yes_enabled) values ('${A}', true);
    insert into memory.entry (owner_id, id, pattern, title, body, readers) select '${A}', i, 'observations', i, 'x', '@author' from unnest(array['opened', 'copy', 'hand', 'waits']) i;
    insert into memory.link (owner_id, src, dst, type) values ('${A}', 'copy', 'opened', 'supersedes');
    insert into memory.access_request (owner_id, id, credential, agent_name, entry_ids, granted, reason, state, version, decided_at, decision_source) values
      ('${A}', 'aaaaaaaa-0000-4000-8000-0000000000b1', '${LAP}', 'x', '[{"id": "opened", "version": 1}]', '["opened"]', 'x', 'yes', 2, now(), 'in_chat_elicit'),
      ('${A}', 'aaaaaaaa-0000-4000-8000-0000000000b2', '${LAP}', 'x', '[{"id": "waits", "version": 1}]', '[]', 'x', 'waiting', 1, null, null);
    insert into memory.entry_grant (owner_id, entry_id, source, access_request_id) values ('${A}', 'opened', '${LAP}', 'aaaaaaaa-0000-4000-8000-0000000000b1'), ('${A}', 'copy', '${LAP}', null), ('${A}', 'hand', '${LAP}', null)`)
})
after(() => {
  if (!SKIP) resetDatabase()
})
const lap = () => sql(`select entry_id from memory.entry_grant where source = '${LAP}' order by 1`).map((g) => g.entry_id)

test('it asks for an address, and says nothing of the one it was given', { skip: SKIP }, () => {
  for (const [args, address, why] of [[[], null, /Set DATABASE_URL/], [[], '', /Set DATABASE_URL/], [[], 'https://x.example', /Set DATABASE_URL/], [['everything'], DATABASE_URL, /Use: node/], [['access', 'now'], DATABASE_URL, /Use: node/]] as const) {
    const r = run([...args], address)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, why)
  }
  const wrong = new URL(DATABASE_URL)
  wrong.password = 'not-the-pa55word'
  const r = run([], wrong.href)
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /Failed: /)
  assert.doesNotMatch(r.out, /not-the-pa55word|postgresql:/)
  assert.deepEqual(lap(), ['copy', 'hand', 'opened'])
})

test('an error inside the script leaves everything as it was, and is a failure', { skip: SKIP }, () => {
  exec(`create function memory.test_no() returns trigger language plpgsql as $$ begin raise exception 'not now'; end $$; create trigger test_no before insert on memory.grant_audit for each row execute function memory.test_no()`)
  try {
    const r = run()
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /Failed: not now/)
    assert.deepEqual([lap(), count('account_access_setting where in_chat_yes_enabled')], [['copy', 'hand', 'opened'], 1])
  } finally {
    exec('drop trigger test_no on memory.grant_audit; drop function memory.test_no()')
  }
})

test('it closes what a yes opened and its copy, keeps a grant by hand, turns the switch off, and a second run changes nothing', { skip: SKIP }, () => {
  const r = run()
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Before:\n +1  grants a yes opened\n +2  other grants to one computer or app\n +2  requests open or waiting\n +1  accounts with the switch on/)
  assert.match(r.out, /closed 2 grant\(s\) a yes opened/)
  assert.match(r.out, /After:\n +0  grants a yes opened\n +1  other grants to one computer or app\n +0  requests open or waiting\n +0  accounts with the switch on\nDone and checked\.\s*$/)
  assert.deepEqual(lap(), ['hand'])
  assert.deepEqual(sql('select state from memory.access_request order by id').map((x) => x.state), ['taken_back', 'expired'])
  const audits = count('grant_audit'), again = run()
  assert.equal(again.code, 0, again.out)
  assert.deepEqual([lap(), count('grant_audit')], [['hand'], audits])
})

test('accounts: it clears the rows of an account that is gone, and no one else\'s', { skip: SKIP }, () => {
  exec(`insert into memory.account_access_setting (owner_id) values ('${GONE}'); insert into memory.access_hint_probe (owner_id, credential) values ('${GONE}', '${LAP}'), ('${A}', '${LAP}')`)
  const r = run(['accounts'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /account_access_setting: 1 row\(s\) of deleted accounts/)
  assert.deepEqual([count(`account_access_setting where owner_id = '${GONE}'`), count('access_hint_probe'), count('access_request')], [0, 1, 2])
})
