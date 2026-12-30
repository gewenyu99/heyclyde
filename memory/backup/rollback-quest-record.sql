-- The way back from ADHDao quest records (20261230130000_quest_record.sql). There are two steps, and the first is nearly always enough.
--
-- 1. Go back to the code of the release before them (662e579). No SQL. That function runs on the schema as it is, and the records wait for the
--    next release. In one commit on main:
--    a. Stop ADHDao agent runs first, and take Clyde for Orca 0.5.30 and any bot's SOUL.md that got the ADHDao line back too. The older
--       update_quest takes no record: it drops one and still answers "Noted on quest #N", so what an agent sends that way is lost.
--    b. Put the tree back to 662e579, but keep memory/supabase/migrations/20261230130000_quest_record.sql. The database has it applied, and
--       without the file the next `supabase db push` refuses to run.
--    c. Add the released version to SERVER_SURFACE_HASHES in memory/supabase/functions/memory/version.ts, or version.test.ts stops the deploy:
--         "20261230.2": "5b0b5e6870666d59cb3ecba7e8d8a2b5dbbbbf2ed9086a3f8ba597608eb113a0",
--    Harness then runs on that commit, and when it passes deploy-memory follows by itself. By hand: gh workflow run deploy-memory --ref main
--
-- 2. Take the column out too. This is rarely needed. Run this file as postgres, only once the older function serves, since the newer one reads
--    the column: paste it into the SQL editor of Supabase's dashboard. It takes out the column, its check and its index, and nothing else. No
--    note is deleted, but record numbers are lost for good: each event stays as an ordinary progress note with its text, and going forward
--    again doesn't make it a record. So export first when a record still matters. A backup made while the column was there names it on every
--    quest note, and only loads where the column is. It changes nothing the second time.
--    To go forward again, run 20261230130000_quest_record.sql by hand before the newer function is deployed: Supabase has it down as applied,
--    so no deploy runs it again.
begin;
set local lock_timeout = '5s';

do $$
declare n bigint := 0;
begin
  if exists (select 1 from pg_attribute where attrelid = 'memory.quest_note'::regclass and attname = 'record_no' and not attisdropped) then
    execute 'select count(*) from memory.quest_note where record_no is not null' into n;
  end if;
  raise notice '% record event(s) stay as ordinary progress notes', n;
end $$;

drop index if exists memory.quest_record_order;
alter table memory.quest_note drop column if exists record_no;
commit;
