import { asTenant, root, sql } from '../../../memory/supabase/functions/memory/db.ts'
import { observerPoll, readObserverAlerts } from '../../../memory/supabase/functions/memory/workflow.ts'

const owner = crypto.randomUUID()
const scope = (over = {}) => ({ name: 'first', context: 'work', computer: 'box', projects: ['x/alpha'], agentType: 'review', strictProjects: true, principal: 'box', groupIds: [], granted: new Set<string>(), quarantined: false, anonymous: false, ...over }) as any
const tenant = <T>(f: () => Promise<T>) => asTenant(owner, f)
await root`insert into memory.account (owner_id, email, email_confirmed) values (${owner}, ${`${owner}@example.com`}, true)`

const quest = (title: string, project: string | null, readers: string | null, by: string, kind = 'quest_created') => tenant(async () => {
  const [q] = await sql`insert into memory.quest (title, brief, done_when, context, project, posted_by, posted_device, readers) values (${title}, 'b', 'd', 'work', ${project}, ${by}, 'box', ${readers}) returning id`
  await sql`select memory.quest_emit_event(${q.id}::bigint, 'work', ${readers}, null::uuid, ${kind}, ${by}, '{}'::jsonb)`
  return Number(q.id)
})
const poll = (s: any, id: string) => tenant(() => observerPoll(s, { observerId: id, realm: 'work' })).then((r) => r.events.map((e) => e.quest_id))
const alerts = (s: any, id: string) => tenant(() => readObserverAlerts(s, { observerId: id, realm: 'work' })).then((r) => r.map((a) => Number(a.quest_id)))

const beta = await quest('beta', 'y/beta', null, 'other', 'verification_failed'), alpha = await quest('alpha', 'x/alpha', null, 'other', 'verification_failed'), none = await quest('none', null, null, 'other')
const strict = await poll(scope(), 'one'), loose = await poll(scope({ strictProjects: false }), 'two'), handed = await poll(scope({ handed: new Set([`quest:${beta}`]) }), 'three')
const own = await quest('own', 'x/alpha', '@author', 'first')
const second = scope({ name: 'second' })
await quest('later', 'x/alpha', null, 'other')
const theirs = await poll(second, 'shared'), mine = await poll(scope(), 'shared'), twice = await poll(scope(), 'shared')

console.log(JSON.stringify({
  strict_sees_other_project: strict.includes(beta), strict_sees_own_project: strict.includes(alpha), strict_sees_no_project: strict.includes(none),
  loose_sees_other_project: loose.includes(beta), handed_sees_other_project: handed.includes(beta),
  second_agent_gets_its_own: !theirs.includes(own) && mine.includes(own), first_agent_gets_nothing_twice: twice.length === 0,
  alerts_for_each_agent: (await alerts(scope(), 'shared')).includes(alpha) && (await alerts(second, 'shared')).includes(alpha),
  strict_alerts_keep_to_projects: !(await alerts(scope(), 'two')).includes(beta),
}))
Deno.exit(0)
