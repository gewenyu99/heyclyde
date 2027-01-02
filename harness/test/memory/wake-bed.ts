import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { jwt } from './auth.ts'
import { bearer, type bedFor, nonce, sha256 } from './bed.ts'
import { asTenant, exec, sql } from './server.ts'

type Bed = ReturnType<typeof bedFor>
export type Reply = { text: string; error: boolean }
export type Chat = { session: string; tool: (name: string, args?: Record<string, unknown>) => Promise<Reply> }
export type Bot = { name: string; token: string; chat: Chat }
export type Host = { hostId: string; wakeToken: string; token: string; endpoints: Record<string, any>[] }
export const WAKE_ON = ['urgent_quest', 'handoff', 'urgent_message']

export function wakeBed(bed: Bed) {
  function account(tag: string, plan = 'owner') {
    const id = randomUUID(), email = `wake-${tag}-${nonce()}@example.com`, computer = `box-${tag}-${nonce()}`, token = `device-${nonce()}${nonce()}`
    exec(`insert into memory.allowed_email (email, plan) values ('${email}', '${plan}');
      insert into memory.account (owner_id, email, email_confirmed) values ('${id}', '${email}', true);
      insert into memory.device (name, token_sha256, owner_id) values ('${computer}', '${sha256(token)}', '${id}');`)
    if (plan !== 'owner') exec(`insert into memory.entitlement (owner_id, provider, plan, state, event_at) values ('${id}', 'comp', '${plan}', 'comp', now())
      on conflict (owner_id) do update set plan = '${plan}', state = 'comp'`)
    const signedIn = () => bearer(jwt({ sub: id, email, jti: randomUUID() }))
    const mine = (statement: string) => {
      const out = asTenant(id, statement)
      assert.ok(Array.isArray(out), JSON.stringify(out))
      return out
    }
    const wakes = (where = 'true') => sql(`select *, extract(epoch from not_before - now())::int as waits, cardinality(begun_at) as begun from memory.wake where owner_id = '${id}' and ${where} order by created_at, wake_id`)
    const events = (quest: number) => sql(`select kind, payload_json from memory.quest_event where owner_id = '${id}' and quest_id = ${quest} order by seq`)

    async function chat(as: string, client = 'claude-code'): Promise<Chat> {
      const { session, tool } = await bed.mcp(as, client)
      return { session, tool: (name, args = {}) => tool(name, args) }
    }

    async function agent(name: string, on = token, client = `${name}-app`): Promise<Chat> {
      const c = await chat(on, client)
      const r = await c.tool('register_agent', { name, context: 'both', surface: 'test', description: `${name}, a test agent.` })
      assert.equal(r.error, false, r.text)
      return c
    }

    async function bot(name: string, { autoWake = true, sends = false, triggers = WAKE_ON, client = 'claude-code' } = {}): Promise<Bot> {
      const own = `bot-${nonce()}${nonce()}`
      exec(`insert into memory.device (name, token_sha256, owner_id, bound_agent_name, computer) values ('bot:${computer}/${name}', '${sha256(own)}', '${id}', '${name}', '${computer}')`)
      const c = await agent(name, own, client)
      exec(`update memory.agent set auto_wake = ${autoWake}, can_send_wake = ${sends}, wake_triggers = array[${triggers.map((t) => `'${t}'`).join(', ')}]::text[]
        where owner_id = '${id}' and name = '${name}'`)
      return { name, token: own, chat: c }
    }

    const post = async (path: string, body: unknown, headers: Record<string, string>) => {
      const r = await bed.call('POST', path, headers, body)
      return { status: r.status, body: JSON.parse(r.text) as Record<string, any> }
    }

    async function enroll(bots: Bot[], more: Record<string, unknown> = {}, hostId = randomUUID(), headers: Record<string, string> = {}): Promise<Host> {
      const r = await post('/wake/enroll', { host_id: hostId, endpoints: bots.map((b) => ({ agent_name: b.name, bot_token: b.token, ...more })) }, { ...bearer(token), ...headers })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      return { hostId, wakeToken: r.body.wake_token, token, endpoints: r.body.endpoints }
    }

    const wakeCall = (host: Host) => ({ ...bearer(host.token), 'x-clyde-wake-token': host.wakeToken })
    const check = async (host: Host) => {
      const r = await bed.call('GET', `/wake/check?host_id=${host.hostId}`, wakeCall(host))
      return { status: r.status, body: JSON.parse(r.text) }
    }
    const lease = async (host: Host, more: Record<string, unknown> = {}) => (await post('/wake/lease', { host_id: host.hostId, ...more }, wakeCall(host))).body
    const begin = async (host: Host, wake: Record<string, any>) => (await post('/wake/begin', { host_id: host.hostId, wake_id: wake.wake_id, lease_token: wake.lease_token }, wakeCall(host))).body
    const receipt = async (host: Host, wake: Record<string, any>, outcome: string, more: Record<string, unknown> = {}) =>
      (await post('/wake/receipt', { host_id: host.hostId, wake_id: wake.wake_id, lease_token: wake.lease_token, outcome, ...more }, wakeCall(host))).body
    async function one(host: Host) {
      const { wakes: got } = await lease(host)
      assert.equal(got.length, 1, JSON.stringify(got))
      return got[0] as Record<string, any>
    }

    async function ownerQuest(agentName: string, more: Record<string, unknown> = {}) {
      const r = await post('/me/quests', { title: `Fix the build ${nonce()}`, brief: 'The build is red.', done_when: 'It is green.', priority: 'urgent', for: agentName, ...more }, signedIn())
      assert.equal(r.status, 201, JSON.stringify(r.body))
      return { id: Number(r.body.quest.id), note: String(r.body.note) }
    }

    async function agentQuest(from: Chat, agentName: string, more: Record<string, unknown> = {}) {
      const r = await from.tool('post_quest', { title: `Fix the build ${nonce()}`, brief: 'The build is red.', done_when: 'It is green.', priority: 'urgent', for: agentName, ...more })
      assert.equal(r.error, false, r.text)
      return { id: Number(/^Posted quest #(\d+)/.exec(r.text)![1]), note: r.text }
    }

    return { id, computer, token, signedIn, mine, wakes, events, chat, agent, bot, post, enroll, wakeCall, check, lease, begin, receipt, one, ownerQuest, agentQuest }
  }
  return { account }
}

export const reconcile = () => sql('select memory.reconcile_wakes() as r')[0].r as Record<string, number>
export const leaseEnds = (wakeId: string) => exec(`update memory.wake set lease_until = now() - interval '1 second' where wake_id = '${wakeId}'`)
