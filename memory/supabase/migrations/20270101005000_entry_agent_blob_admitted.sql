set lock_timeout = '5s';

alter table memory.entry_agent_blob
  add column if not exists admitted_masks uuid[] not null default '{}'::uuid[];
