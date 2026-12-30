set lock_timeout = '5s';

-- Structured progress is still a quest note. No second copy of the text,
-- separate access policy or retention path. Ordinary progress has no record_no.
alter table memory.quest_note add column if not exists record_no integer
  check (record_no is null or (record_no > 0 and kind = 'progress'));
create unique index if not exists quest_record_order on memory.quest_note (owner_id, quest_id, record_no)
  where record_no is not null;
