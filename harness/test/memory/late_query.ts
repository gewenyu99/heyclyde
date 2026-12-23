/** For together.test.ts (R92): work that a request left running queries after the request's transaction has ended. Prints the
 * error it gets, and how many rows it left. */
import { asTenant, root, sql } from '../../../memory/supabase/functions/memory/db.ts'

const owner = '00000000-0000-4000-8000-00000000a92e'
let release = () => {}
const gate = new Promise<void>((r) => release = r)
let late: Promise<unknown> = Promise.resolve()
const plain = await asTenant(owner, async () => {
  late = (async () => {
    await gate
    return await sql`insert into memory.burst (owner_id, hits) values (${owner}, array[now()])`
  })().then(() => 'ran', (e) => String((e as Error).message))
  return (await sql`select 1 as one`)[0].one
})
release()
const error = await late
const [{ n }] = await root`select count(*)::int as n from memory.burst where owner_id = ${owner}`
console.log(JSON.stringify({ plain, error, rows: n }))
Deno.exit(0)
