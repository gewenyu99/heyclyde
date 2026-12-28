-- A sign-in belongs to the place it started: an install to the terminal that shows its code, an app's sign-in to the
-- browser window that asked. Only hashes of the code, the browser's cookie and the confirming browser's proof are kept.
-- Every column is additive and optional, so the function from before this migration keeps working. Idempotent: safe to rerun.
--
-- Give up on a lock after 5 seconds rather than make every request queue behind this one (R94).
set lock_timeout = '5s';

-- code_hash: the code the terminal shows. computer: the name it gave. tries: codes tried and not right. proof_hash: the
-- browser that typed the right one. failed: why the install ended, for the terminal to say.
alter table memory.install_claim
  add column if not exists code_hash text,
  add column if not exists computer text,
  add column if not exists tries integer not null default 0,
  add column if not exists proof_hash text,
  add column if not exists failed text;

-- starter: the browser that started it. code_hash and tries: as above, for the window's code. sent_to: the masked address an
-- email went to, null when none did. deciding_at: an Allow or Deny being carried out. held_redirect: where an app approved
-- before goes, kept until Allow. failed: why it ended.
alter table memory.oauth_consent
  add column if not exists starter text,
  add column if not exists code_hash text,
  add column if not exists tries integer not null default 0,
  add column if not exists sent_to text,
  add column if not exists deciding_at timestamptz,
  add column if not exists held_redirect text,
  add column if not exists failed text;
