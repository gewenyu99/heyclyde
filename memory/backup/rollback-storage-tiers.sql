begin;
set local lock_timeout = '5s';

do $$
declare waiting integer;
begin
  select count(*) into waiting from memory.blob where state = 'pending';
  if waiting > 0 then
    raise exception '% new files still wait for their own keys. Run POST /redact/sweep with the newer function, then run this again.', waiting;
  end if;
end $$;

do $$
declare t text;
begin
  foreach t in array array['entry_blob', 'quest_blob', 'message_blob'] loop
    execute format('drop trigger if exists released_by_delete on memory.%I', t);
    execute format('drop trigger if exists released_by_update on memory.%I', t);
  end loop;
end $$;

alter table memory.message_blob drop constraint if exists message_blob_owner_id_sha256_fkey;
alter table memory.message_blob add constraint message_blob_owner_id_sha256_fkey
  foreign key (owner_id, sha256) references memory.blob (owner_id, sha256) on delete cascade;
delete from memory.upload where upload_id is not null;
select memory.allow_bucket_size(524288000);
commit;
