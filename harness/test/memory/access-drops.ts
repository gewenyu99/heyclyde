/** What a migration does to the access the person decided: the statements in it that change, take away or stop guarding who may read a
 * restricted note. A migration may add to the schema around these tables. What is in them is the person's. */
const TABLES = 'access_group|entry_grant|entry_access_policy|principal_policy'
/** The triggers, and their functions, that keep those tables as the person left them. */
const GUARDS = 'access_group_guard|entry_policy_sync|sync_entry_policy|entry_policy_kept|keep_entry_policy|entry_policy_version|bump_policy_version|bind_readers_group|bind_unbound_readers'
const at = `(?:only\\s+)?(?:"?memory"?\\s*\\.\\s*)?"?(?:${TABLES})"?(?![\\w"])`
const WRITES = 'insert\\s+into|merge\\s+into|update|delete|truncate|drop'
const RULES: [string, RegExp][] = [
  ['changes rows', new RegExp(`\\bupdate\\s+${at}`, 'i')],
  ['adds or replaces rows', new RegExp(`\\b(?:insert|merge)\\s+into\\s+${at}`, 'i')],
  ['deletes rows', new RegExp(`\\bdelete\\s+from\\s+${at}`, 'i')],
  ['empties a table', new RegExp(`\\btruncate\\b[^;]*?\\b(?:${TABLES})\\b`, 'i')],
  ['drops a table', new RegExp(`\\bdrop\\s+table\\b[^;]*?\\b(?:${TABLES})(?![\\w])`, 'i')],
  ['drops the schema', /\bdrop\s+schema\b/i],
  ['takes something off a table', new RegExp(`\\balter\\s+table\\s+(?:if\\s+exists\\s+)?${at}[^;]*?\\b(?:drop|disable|no\\s+force|rename|alter\\s+column)\\b`, 'i')],
  ['drops a trigger of one', new RegExp(`\\bdrop\\s+trigger\\b[^;]*?\\bon\\s+${at}`, 'i')],
  ['drops or replaces a guard', new RegExp(`\\b(?:drop\\s+(?:trigger|function)|create\\s+(?:or\\s+replace\\s+)?function|disable\\s+trigger)\\b[^;(]*?\\b(?:${GUARDS})\\b`, 'i')],
  ['turns triggers off', /\bdisable\s+trigger\s+(?:all|user)\b|\bsession_replication_role\b/i],
  ['changes who reads notes', /\bupdate\s+(?:only\s+)?(?:"?memory"?\s*\.\s*)?"?(?:entry|quest)"?\s[^;]*?\bset\b[^;]*?\breaders\w*"?\s*=/i],
  // SQL put together from pieces can't be read here, so one that changes rows and names these tables has to be looked at.
  ['builds a statement about one', new RegExp(`\\bexecute\\b[^;]*?\\b(?:${WRITES})\\b[\\s\\S]*?\\b(?:${TABLES})\\b(?!_)`, 'i')],
  // The name may also be put in a variable first.
  ['builds a statement about one', new RegExp(`'(?:memory\\.)?(?:${TABLES})'[\\s\\S]*?\\bexecute\\b[^;]*?\\b(?:${WRITES})\\b`, 'i')],
]

/** The SQL without its comments. Strings stay, since a statement can be in one. */
export function bare(sql: string): string {
  let out = '', depth = 0
  for (let i = 0; i < sql.length; i++) {
    const two = sql.slice(i, i + 2)
    if (depth) {
      if (two === '/*') depth++, i++
      else if (two === '*/') depth--, i++
    } else if (two === '/*') depth++, i++, out += ' '
    else if (two === '--') {
      while (i < sql.length && sql[i] !== '\n') i++
      out += '\n'
    } else if (sql[i] === "'") {
      const end = /'(?:[^']|'')*'/y
      end.lastIndex = i
      const s = end.exec(sql)?.[0] ?? sql.slice(i)
      out += s
      i += s.length - 1
    } else out += sql[i]
  }
  return out
}

/** What is wrong with a migration, or nothing. */
export function accessDrops(sql: string): string[] {
  const text = bare(sql)
  return RULES.flatMap(([what, rule]) => {
    const m = rule.exec(text)
    return m ? [`${what}: ${m[0].replace(/\s+/g, ' ').slice(0, 120)}`] : []
  })
}
