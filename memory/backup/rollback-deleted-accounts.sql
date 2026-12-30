-- Only while the function from before asking for access (803b11a) serves for good. Its account deletion doesn't know these seven tables, so
-- their rows of an account that is gone stay behind. Run this as postgres after each deletion, or once a day:
--
--   DATABASE_URL='postgresql://…' node memory/backup/run-rollback.mjs accounts   or paste this file into the SQL editor of Supabase's dashboard
--
-- It deletes the rows of owners that have no account, and no one else's. entry_grant goes with a request it names.
begin;
set local lock_timeout = '5s';
do $$
declare t text; n bigint;
begin
  foreach t in array array['access_hint', 'access_hint_probe', 'access_request', 'access_denial', 'access_group_join_request', 'account_access_setting', 'card_approval_use'] loop
    execute format('delete from memory.%I x where not exists (select 1 from memory.account a where a.owner_id = x.owner_id)', t);
    get diagnostics n = row_count;
    raise notice '%: % row(s) of deleted accounts', t, n;
  end loop;
end $$;
commit;
