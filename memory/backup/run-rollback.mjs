#!/usr/bin/env node
// Runs one of the two rollback scripts beside it, on a computer without psql:
//
//   DATABASE_URL='postgresql://…' node memory/backup/run-rollback.mjs             rollback-access-requests.sql
//   DATABASE_URL='postgresql://…' node memory/backup/run-rollback.mjs accounts    rollback-deleted-accounts.sql
//
// The address is Supabase's, from its dashboard under Connect (Direct connection, or Session pooler), with the database password in it. It is
// read from the environment only, and never printed. Nothing has to be installed: Deno, which the tests and the deploy need anyway, runs this
// with the driver the memory function uses.
//
// It says what is there before, runs the script, which is one transaction, and then looks again. Whatever goes wrong, it ends with a status
// other than 0, and an error inside the script leaves everything as it was.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DRIVER = "npm:postgres@3.4.7";
const SCRIPTS = { access: "rollback-access-requests.sql", accounts: "rollback-deleted-accounts.sql" };
const KEPT = ["access_hint", "access_hint_probe", "access_request", "access_denial", "access_group_join_request", "account_access_setting", "card_approval_use"];
const here = fileURLToPath(import.meta.url), which = process.argv[2] ?? "access";

function stop(why) {
  console.error(why);
  process.exit(1);
}
if (!Object.hasOwn(SCRIPTS, which) || process.argv.length > 3) stop("Use: node memory/backup/run-rollback.mjs [access|accounts]");
const address = process.env.DATABASE_URL ?? "";
if (!URL.canParse(address) || !/^postgres(ql)?:$/.test(new URL(address).protocol)) stop("Set DATABASE_URL to the database's postgresql:// address, in single quotes.");

if (typeof Deno === "undefined") {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync("deno", ["run", "--quiet", "--no-prompt", "--node-modules-dir=none", "--allow-net", "--allow-env", `--allow-read=${dirname(here)}`, here, which], { stdio: "inherit" });
  if (r.error) stop("This needs Deno: https://deno.com");
  process.exit(r.status ?? 1);
}

const { hostname } = new URL(address), local = ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
const { default: postgres } = await import(DRIVER);
const said = [], sql = postgres(address, { max: 1, prepare: false, connect_timeout: 15, idle_timeout: 5, ssl: local ? false : "require", onnotice: (n) => said.push(n.message) });
/** An error of the driver or the server in its own words, without the address or the password should one be in them. */
const plain = (e) => [address, decodeURIComponent(new URL(address).password)].filter(Boolean).reduce((text, secret) => text.replaceAll(secret, "[hidden]"), String(e?.message ?? e));

const counts = async () => which === "access"
  ? (await sql`select (select count(*)::int from memory.entry_grant where access_request_id is not null) as "grants a yes opened",
      (select count(*)::int from memory.entry_grant where source like 'principal:%' and access_request_id is null) as "other grants to one computer or app",
      (select count(*)::int from memory.access_request where state in ('yes', 'waiting')) as "requests open or waiting",
      (select count(*)::int from memory.account_access_setting where in_chat_yes_enabled) as "accounts with the switch on"`)[0]
  : Object.fromEntries(await Promise.all(KEPT.map(async (t) => [`${t} of deleted accounts`,
    (await sql.unsafe(`select count(*)::int as n from memory.${t} x where not exists (select 1 from memory.account a where a.owner_id = x.owner_id)`))[0].n])));
const show = (when, c) => console.log(`${when}:\n${Object.entries(c).map(([what, n]) => `  ${String(n).padStart(6)}  ${what}`).join("\n")}`);

try {
  const [me] = await sql`select current_user as name, rolsuper or rolbypassrls as all_rows from pg_roles where rolname = current_user`;
  // Without that it would see no rows, close nothing and look as if it had worked.
  if (!me.all_rows) throw new Error(`${me.name} doesn't see every account's rows. Connect as postgres.`);
  console.log(`${SCRIPTS[which]} on ${local ? "this computer" : hostname}, as ${me.name}`);
  const before = await counts();
  show("Before", before);
  await sql.unsafe(readFileSync(join(dirname(here), SCRIPTS[which]), "utf8")).simple();
  for (const line of said) console.log(`  ${line}`);
  const after = await counts();
  show("After", after);
  const left = Object.entries(after).filter(([what, n]) => n > 0 && !what.startsWith("other grants"));
  if (left.length) throw new Error(`Still there: ${left.map(([what, n]) => `${n} ${what}`).join(", ")}. Run it again.`);
  console.log("Done and checked.");
} catch (e) {
  console.error(`Failed: ${plain(e)}`);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
process.exit(process.exitCode ?? 0);
