// The apps an owner let in over OAuth, for the lists under /me.
import { root, sql } from "./db.ts";

export type ConnectedApp = { id: string; name: string; granted_at: string | null };

/** The apps the owner approved and hasn't disconnected, from their account and from Supabase Auth. */
export async function connectedApps(owner: string): Promise<ConnectedApp[]> {
  const [acc] = await sql`select to_jsonb(a)->'oauth_apps' as apps from memory.account a where a.owner_id = ${owner}::uuid`;
  const stored = (acc?.apps ?? {}) as Record<string, { id?: string; name?: string; granted_at?: string; revoked_at?: string | null }>;
  const byId = new Map<string, ConnectedApp>();
  for (const [k, v] of Object.entries(stored)) {
    if (v && !v.revoked_at) {
      const id = String(v.id ?? k);
      byId.set(id, { id, name: String(v.name ?? id), granted_at: v.granted_at ? String(v.granted_at) : null });
    }
  }
  const [{ hasConsents }] = await root`select to_regclass('auth.oauth_consents') is not null as "hasConsents"`;
  if (hasConsents) {
    const rows = await root`select c.client_id::text as id,
        coalesce(cl.client_name, c.client_id::text) as name,
        c.granted_at
      from auth.oauth_consents c
      left join auth.oauth_clients cl on cl.id = c.client_id
      where c.user_id = ${owner}::uuid and c.revoked_at is null
      order by c.granted_at desc nulls last`.catch(() => []);
    for (const r of rows) {
      const id = String(r.id);
      if (stored[id]?.revoked_at) continue;
      byId.set(id, {
        id,
        name: String(r.name ?? id),
        granted_at: r.granted_at ? new Date(r.granted_at).toISOString() : null,
      });
    }
  }
  return [...byId.values()];
}
