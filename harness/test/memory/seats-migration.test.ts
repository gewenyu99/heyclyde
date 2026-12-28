/**
 * Tier 3: the migration that brings the ten seats, on a database that has people in it: nobody already in counts, running it
 * twice changes nothing, and the function from before it still works on it but gives no new seat.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { apply, exec, resetDatabase, SKIP, sql } from './server.ts'

const MIGRATION = '20261228100000_free_seats_by_person.sql'
const OWNER = randomUUID(), FREE = randomUUID(), PAID = randomUUID(), LOCKED = randomUUID()

before(() => {
  if (SKIP) return
  resetDatabase(MIGRATION)
  exec(`insert into memory.account (owner_id, email, email_confirmed, free_slot, country) values
      ('${OWNER}', 'owner@example.com', true, false, null), ('${FREE}', 'free.one@gmail.com', true, true, null),
      ('${PAID}', 'paid@example.com', true, false, null), ('${LOCKED}', 'visitor@example.com', true, false, 'DE');
    insert into memory.entitlement (owner_id, provider, plan, state, event_at) values
      ('${OWNER}', 'allowlist', 'owner', 'comp', now()), ('${PAID}', 'polar', 'clyde', 'paid', now());`)
  apply(MIGRATION)
})

after(() => { if (!SKIP) resetDatabase() })

const counted = () => Number(sql('select count(*)::int as n from memory.free_seat where counted')[0].n)

test('people from before the cap keep what they had and use none of the ten', { skip: SKIP }, () => {
  assert.equal(counted(), 0)
  assert.equal(Number(sql('select memory.free_seats_left() as n')[0].n), 10)
  for (const [id, says] of [[OWNER, 'plan'], [PAID, 'plan'], [FREE, 'seat']]) assert.equal(sql(`select memory.take_free_seat('${id}') as s`)[0].s, says)
  assert.equal(counted(), 0)
  assert.equal(sql(`select country from memory.account where owner_id = '${LOCKED}'`)[0].country, null)
})

test('the function from before it keeps its accounts and gives no new seat', { skip: SKIP }, () => {
  const id = randomUUID()
  exec(`insert into memory.signup_attempt (client, email) values ('1.2.3.4', 'later@example.com');
    insert into memory.account as a (owner_id, email, email_confirmed, free_slot, country, region) values ('${id}', 'later@example.com', true, false, null, null)
      on conflict (owner_id) do update set email = excluded.email;`)
  assert.equal(sql(`select memory.claim_free_seat('${id}') as s`)[0].s, false)
  assert.equal(sql(`select memory.claim_free_seat('${FREE}') as s`)[0].s, true)
  assert.equal(counted(), 0)
})

test('a second run changes nothing, not even a raised number of seats', { skip: SKIP }, () => {
  const id = randomUUID()
  exec(`insert into memory.account (owner_id, email, email_confirmed, checked) values ('${id}', 'new@example.com', true, true);
    select memory.take_free_seat('${id}');
    update memory.plan set seats = 20 where id = 'free';`)
  const all = () => JSON.stringify([sql('select * from memory.free_seat order by person'), sql('select * from memory.account order by owner_id'), sql(`select * from memory.plan where id = 'free'`),
    sql(`select memory.person_of('new@example.com') as p`)])
  const was = all()
  assert.equal(counted(), 1)
  apply(MIGRATION)
  assert.equal(all(), was)
})

test('with the key gone, a rerun stops instead of making a new one that knows nobody', { skip: SKIP }, () => {
  const rename = (was: string, to: string) => exec(`select vault.update_secret(id, null, '${to}') from vault.secrets where name = '${was}';`)
  rename('person_hash_key', 'person_hash_key_gone')
  try {
    assert.throws(() => apply(MIGRATION))
    assert.equal(Number(sql(`select count(*)::int as n from vault.secrets where name = 'person_hash_key'`)[0].n), 0)
  } finally {
    exec(`delete from vault.secrets where name = 'person_hash_key';`)
    rename('person_hash_key_gone', 'person_hash_key')
  }
  apply(MIGRATION)
})
