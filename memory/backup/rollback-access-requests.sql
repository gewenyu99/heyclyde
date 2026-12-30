-- The way back from asking for access. Run it as postgres BEFORE the function from before it (803b11a) is deployed again:
--
--   DATABASE_URL='postgresql://…' node memory/backup/run-rollback.mjs            or paste this file into the SQL editor of Supabase's dashboard
--
-- That function still honours every grant and has no page to take one back, and it copies all of a note's grants to a note that replaces it.
-- So this closes what any yes opened, for every account, in one transaction:
--   1. turns off being asked in the chat,
--   2. takes back every grant with a request on it, and the copies the older function made of one,
--   3. marks those requests taken back, and ends the ones that wait,
--   4. writes each to memory.grant_audit.
-- A grant the person gave another way stays. When it can't tell a copy from one of those, it keeps it and says so in a notice.
-- It changes nothing the second time. An archived note's links are in its file and not in a table, so a copy made from one that has been
-- archived since isn't found: another reason to run this first.
begin;
set local lock_timeout = '5s';
set local search_path = memory, extensions, public;
lock table memory.access_request, memory.account_access_setting, memory.entry_grant in share row exclusive mode;

with off as (update memory.account_access_setting set in_chat_yes_enabled = false, updated_at = now() where in_chat_yes_enabled returning owner_id)
insert into memory.grant_audit (owner_id, actor, target_type, target_id, action, reason)
  select owner_id, 'migration', 'principal', 'in_chat_yes', 'chat_off', 'Clyde went back to an older version.' from off;

-- Every note a yes ever opened, with every note that came to replace it.
create temporary table reached on commit drop as
with recursive opened as (
    select r.owner_id, r.id as request, r.decided_at as opened_at, r.credential as source, g.id as entry_id from memory.access_request r
      cross join lateral (select jsonb_array_elements_text(r.granted) as id union select x.entry_id from memory.entry_grant x
        where x.owner_id = r.owner_id and x.access_request_id = r.id) g where r.state in ('yes', 'taken_back')),
  newer as (
    select owner_id, request, opened_at, source, entry_id, array[entry_id] as path from opened
    union
    select n.owner_id, n.request, n.opened_at, n.source, l.src, n.path || l.src from newer n
      join memory.link l on l.owner_id = n.owner_id and l.dst = n.entry_id and l.type = 'supersedes' where l.src <> all (n.path))
select * from newer;

-- A grant without a request is the person's own when their last word said so: on the note itself, or else on the nearest note it replaces, as
-- that stood when the copy was made. An earlier word they took back since counts for nothing, nor does one from before the yes on the note that
-- was opened, since a yes writes no grant where the person had given one.
create temporary table kept on commit drop as
select distinct g.owner_id, g.entry_id, g.source from memory.entry_grant g
  join reached r on r.owner_id = g.owner_id and r.entry_id = g.entry_id and r.source = g.source
  where g.access_request_id is null and (cardinality(r.path) = 1 or coalesce((
    select last.gave from unnest(r.path) with ordinality p(id, i)
      cross join lateral (select a.new_state->'grants' ? g.source as gave, a.created_at from memory.grant_audit a
        where a.owner_id = g.owner_id and a.target_type = 'entry' and a.action = 'apply' and a.target_id = p.id
          and (p.i = cardinality(r.path) or a.created_at <= g.created_at) order by a.created_at desc limit 1) last
      where p.i > 1 or last.created_at > r.opened_at order by p.i desc limit 1), false));

create temporary table closed on commit drop as
with gone as (
  delete from memory.entry_grant g where g.access_request_id is not null
    or (exists (select 1 from reached r where r.owner_id = g.owner_id and r.entry_id = g.entry_id and r.source = g.source and cardinality(r.path) > 1)
      and not exists (select 1 from kept k where k.owner_id = g.owner_id and k.entry_id = g.entry_id and k.source = g.source))
  returning g.owner_id, g.entry_id, g.source, g.access_request_id)
select * from gone;

insert into memory.grant_audit (owner_id, actor, target_type, target_id, action, old_state, reason)
  select owner_id, 'migration', 'entry', entry_id, 'ungrant', jsonb_strip_nulls(jsonb_build_object('request', access_request_id, 'principal', substr(source, 11))),
    'Clyde went back to an older version.' from closed;

with back as (update memory.access_request set state = 'taken_back', version = version + 1, updated_at = now() where state = 'yes' returning owner_id, id, credential)
insert into memory.grant_audit (owner_id, actor, target_type, target_id, action, old_state, new_state, reason)
  select owner_id, 'migration', 'principal', substr(credential, 11), 'access_back', '{"state": "yes"}', jsonb_build_object('request', id), 'Clyde went back to an older version.' from back;
update memory.access_request set state = 'expired', version = version + 1, updated_at = now() where state = 'waiting';
delete from memory.access_hint;

do $$
declare n int; k int;
begin
  select count(*) into n from closed;
  select count(*) into k from kept where not exists (select 1 from memory.access_request r where r.owner_id = kept.owner_id and r.granted ? kept.entry_id);
  raise notice 'closed % grant(s) a yes opened', n;
  if k > 0 then raise notice 'kept % grant(s) on newer versions that the person may have given: look at them', k; end if;
  if exists (select 1 from memory.entry_grant where access_request_id is not null) or exists (select 1 from memory.account_access_setting where in_chat_yes_enabled)
      or exists (select 1 from memory.access_request where state in ('yes', 'waiting')) then
    raise exception 'something a yes opened is still open';
  end if;
end $$;
commit;
